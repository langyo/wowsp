/**
 * Unit tests for the aircraft layer's construction passes (planeWarfare.ts):
 * the trail/type/idx tables (buildPlaneTrails) and the per-squadron GLB
 * model pools (buildPlaneFormations).
 *
 * The pool tests pin the two fixes the dots/×1 reports demanded: EVERY
 * squadron of a shared airframe gets its own pool (the old seenKey dedupe
 * left all-but-the-first as Points), and the pool is sized by the DECODED
 * launch size (SquadronCreate.numPlanes) — the GameParams group count is
 * the attack-group size (often 1) and never the flying strength.
 * The merge tests pin the sparse-3D-stream fix: a squadron whose
 * receive_updateSquadron stream stops at launch must keep its anchor trail
 * alive on the minimap centre track (padded at both ends), or the aircraft
 * vanished from every view 5 s after launch.
 *
 * propMarker + modelLoader are mocked: pool geometry is irrelevant here,
 * and the repo tree ships no plane GLBs for the real resolvers to find.
 */
import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { ref } from "vue";

// Orientation table stub: the tests drive the sign per case (see the
// "counter-rotates" test); everything else behaves as nose +Z.
const planeForwardState = vi.hoisted(() => ({ sign: 1 as 1 | -1 | 0 }));
vi.mock("./modelLoader", () => ({
  resolvePlaneModelUrl: vi.fn((idx: string | undefined) =>
    idx ? `/models/planes/${idx}.glb` : null),
  planeForwardSign: vi.fn(() => planeForwardState.sign),
}));
vi.mock("./propMarker", () => ({
  // A proto shaped like a loaded GLB: one mesh carrying a material, so the
  // per-pool tint pass has something to recolor.
  buildPropMarker: vi.fn(async () => {
    const mesh = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({ color: 0x123456 }),
    );
    mesh.name = "boundingbox";
    const group = new THREE.Group();
    group.add(mesh);
    return group;
  }),
}));

import type {
  MinimapSquadronAdd,
  MinimapSquadronMove,
  MinimapSquadronRemove,
  SquadronCreate,
  SquadronPlane,
} from "@/api";
import type { MapInternals } from "./mapInternals";
import { planeTrailExpiry } from "./planeFormation";
import type { EntityTrajectory, PositionSample } from "@/api";
import {
  PLANE_CARD_LABEL_ID_BASE,
  WING_CARD_STICKY_S,
  buildPlaneFormations,
  buildPlaneTrails,
  buildPlaneWardAnchors,
  cardRideCandidates,
  cardWingAt,
  isScoutAirframeIndex,
  isScoutParamsId,
  planeCardVisibleAt,
  planeReturningAt,
  resolvePlaneCarriers,
  stableWingPick,
  wardAnchorAt,
  wardCardAnchor,
} from "./planeWarfare";
import planeTypesRaw from "@/data/plane_types.json";

/** Real plane_types.json entries (baked GameParams): PJAF408 is the
 *  attack-group-size-1 trap (count: 1), PJAF208 a size-9 airframe. */
const WARD_PARAMS_ID = 3866984144; // PJAF408, GameParams count 1
const TOP_FIGHTER_PARAMS_ID = 4076699344; // PJAF208, GameParams count 9
const UNKNOWN_PARAMS_ID = 1; // absent from plane_types.json
/** The VIII Shokaku's TOP torpedo squadron (PJAB208_Shokaku_top): the
 *  14.5.0.0 reference replay's FIRST launch (t = 30.7 s, paramsId 4076830416),
 *  whose GameParams species is "Bomber" with torpedo ammunition. */
const SHOKAKU_TORPEDO_PARAMS_ID = 4076830416;
const SHOKAKU_TORPEDO_STOCK_PARAMS_ID = 4181688016; // PJAB108_Shokaku_stock

const create = (
  planeId: number,
  paramsId: number,
  numPlanes?: number,
  totalNumPlanes?: number,
): SquadronCreate => ({
  time: 10,
  planeId,
  paramsId,
  ...(numPlanes != null ? { numPlanes } : {}),
  ...(totalNumPlanes != null ? { totalNumPlanes } : {}),
  x: 0,
  y: 100,
  z: 0,
});

const add = (planeId: number, paramsId: number): MinimapSquadronAdd => ({
  time: 10,
  planeId,
  ownerId: 7,
  teamId: 1,
  paramsId,
  x: 0,
  z: 0,
});

const sp = (planeId: number, index: number, time: number): SquadronPlane => ({
  time,
  planeId,
  index,
  x: index * 5,
  y: 100,
  z: 0,
  yaw: 0,
});

/** A 3D airborne sample at an explicit pose. */
const spAt = (
  planeId: number,
  index: number,
  time: number,
  x: number,
  y: number,
  z: number,
  yaw = 0,
): SquadronPlane => ({ time, planeId, index, x, y, z, yaw });

/** A minimap centre sample (add) at an explicit time/position. */
const addAt = (
  planeId: number,
  time: number,
  x: number,
  z: number,
): MinimapSquadronAdd => ({
  time,
  planeId,
  ownerId: 7,
  teamId: 1,
  paramsId: TOP_FIGHTER_PARAMS_ID,
  x,
  z,
});

/** A minimap centre-track move at an explicit time/position. */
const move = (
  planeId: number,
  time: number,
  x: number,
  z: number,
): MinimapSquadronMove => ({ time, planeId, x, z });

/** A trail pair long enough for the grouping sampler. */
const trail = (planeId: number, index = 0) => ({
  id: planeId * 16 + index,
  samples: [sp(planeId, index, 10), sp(planeId, index, 20)],
});

/** Minimal internals: only the fields the two passes touch. */
const makeCtx = (props: {
  squadronCreates?: SquadronCreate[];
  squadronPlanes?: SquadronPlane[];
  minimapSquadronAdds?: MinimapSquadronAdd[];
  minimapSquadronMoves?: MinimapSquadronMove[];
  minimapSquadronRemoves?: MinimapSquadronRemove[];
}) =>
  ({
    props: {
      squadronCreates: props.squadronCreates ?? [],
      squadronPlanes: props.squadronPlanes ?? [],
      minimapSquadronAdds: props.minimapSquadronAdds ?? [],
      minimapSquadronMoves: props.minimapSquadronMoves ?? [],
      minimapSquadronRemoves: props.minimapSquadronRemoves ?? [],
    },
    api: { value: null },
    markerEpoch: 1,
    planeTrails: [],
    planeCloudSlots: new Map(),
    planeMeshes: new Map(),
    planeFormations: new Map(),
    planeLaunchPoses: new Map(),
    minimapTrailEnd: new Map(),
    planeTypesById: new Map(),
  planeRoleByTrail: new Map(),
    planeIndexById: new Map(),
    planeRoleById: new Map(),
  }) as unknown as MapInternals; /* ts-escape-ok: test double — partial holographic map context */

describe("buildPlaneTrails", () => {
  it("maps a create's paramsId to every formation slot's idx", () => {
    const ctx = makeCtx({ squadronCreates: [create(100, TOP_FIGHTER_PARAMS_ID)] });
    buildPlaneTrails(ctx);
    expect(ctx.planeIndexById.get(100 * 16)).toBe("PJAF208");
    expect(ctx.planeIndexById.get(100 * 16 + 3)).toBe("PJAF208");
    expect(ctx.planeTypesById.get(100 * 16)).toBe("fighter");
  });

  it("joins minimap-only squadrons (the 2D stream names the same paramsId)", () => {
    const ctx = makeCtx({ minimapSquadronAdds: [add(200, TOP_FIGHTER_PARAMS_ID)] });
    buildPlaneTrails(ctx);
    expect(ctx.planeIndexById.get(200 * 16)).toBe("PJAF208");
    // The minimap-only squadron also grows a centre trail (index 0).
    expect(ctx.planeTrails.some((tr) => tr.id === 200 * 16)).toBe(true);
  });

  it("repairs a slot poisoned by a paramsId plane_types.json misses", () => {
    // The 3D stream names an unknown paramsId first; the minimap stream's
    // good one for the SAME planeId must still land the model idx (the old
    // first-writer-wins guard made the miss permanent).
    const ctx = makeCtx({
      squadronCreates: [create(300, UNKNOWN_PARAMS_ID)],
      minimapSquadronAdds: [add(300, TOP_FIGHTER_PARAMS_ID)],
    });
    buildPlaneTrails(ctx);
    expect(ctx.planeIndexById.get(300 * 16)).toBe("PJAF208");
  });

  it("keeps the good idx when only the second stream misses", () => {
    const ctx = makeCtx({
      squadronCreates: [create(310, TOP_FIGHTER_PARAMS_ID)],
      minimapSquadronAdds: [add(310, UNKNOWN_PARAMS_ID)],
    });
    buildPlaneTrails(ctx);
    expect(ctx.planeIndexById.get(310 * 16)).toBe("PJAF208");
  });

  it("keeps a good type when the OTHER stream's paramsId misses the table", () => {
    // The minimap stream runs LAST, and the old code wrote its "attack"
    // fallback unconditionally — a table miss there downgraded the family the
    // create stream had just resolved for the very same planeId. "Last
    // DEFINED writer wins" only holds if a miss writes nothing at all.
    const ctx = makeCtx({
      squadronCreates: [create(320, TOP_FIGHTER_PARAMS_ID)],
      minimapSquadronAdds: [add(320, UNKNOWN_PARAMS_ID)],
    });
    buildPlaneTrails(ctx);
    expect(ctx.planeTypesById.get(320 * 16)).toBe("fighter");
  });

  it("leaves the family UNSET when no stream resolves the paramsId", () => {
    // A typeless slot is the honest answer — the old "attack" default is a
    // WRONG family: it painted the skip-bomber icon over an unknown airframe
    // (a scout whose paramsId the table does not carry), the reported
    // "疑似侦察机却显示为轰炸机". Consumers keep their own `?? "attack"` icon
    // fallback; the CARD keeps the wing's last KNOWN family instead.
    const ctx = makeCtx({
      squadronCreates: [create(330, UNKNOWN_PARAMS_ID)],
      minimapSquadronAdds: [add(330, UNKNOWN_PARAMS_ID)],
    });
    buildPlaneTrails(ctx);
    expect(ctx.planeTypesById.has(330 * 16)).toBe(false);
    expect(ctx.planeIndexById.has(330 * 16)).toBe(false);
  });

  it("joins the Shokaku torpedo squadrons to the torpedo family", () => {
    // The reported replay: both streams name the torpedo airframe, and the
    // minimap icon / hover label / timeline marker must read torpedo.
    const ctx = makeCtx({
      squadronCreates: [
        create(340, SHOKAKU_TORPEDO_PARAMS_ID),
        create(341, SHOKAKU_TORPEDO_STOCK_PARAMS_ID),
      ],
      minimapSquadronAdds: [
        add(340, SHOKAKU_TORPEDO_PARAMS_ID),
        add(341, SHOKAKU_TORPEDO_STOCK_PARAMS_ID),
      ],
    });
    buildPlaneTrails(ctx);
    expect(ctx.planeTypesById.get(340 * 16)).toBe("torpedo");
    expect(ctx.planeTypesById.get(341 * 16)).toBe("torpedo");
    expect(ctx.planeIndexById.get(340 * 16)).toBe("PJAB208");
    expect(ctx.planeIndexById.get(341 * 16)).toBe("PJAB108");
  });

  it("clears the previous replay's stale idx entries", () => {
    const ctx = makeCtx({});
    // A dead replay's leftover: same small trail id, different airframe.
    ctx.planeIndexById.set(400 * 16, "PJXX999");
    ctx.planeTypesById.set(400 * 16, "bomber");
    buildPlaneTrails(ctx);
    expect(ctx.planeIndexById.has(400 * 16)).toBe(false);
    expect(ctx.planeTypesById.has(400 * 16)).toBe(false);
  });
});

describe("buildPlaneTrails minimap-stream merge", () => {
  it("pads an existing anchor trail at both ends, leaving the 3D middle intact", () => {
    // The 14.5.0.0 Shokaku reference: receive_updateSquadron stops at launch
    // while the sortie track only lives in the minimap centre stream. The
    // index-0 trail must span the REAL sortie, or planeTrailExpiry kills the
    // formation 5 s after the last 3D sample and no camera mode shows it.
    const three3d = [
      spAt(500, 0, 10, -100, 1, -400),
      spAt(500, 0, 20, -98, 1.5, -395),
    ];
    const ctx = makeCtx({
      squadronPlanes: [
        ...three3d,
        spAt(500, 1, 10, -90, 1, -410),
        spAt(500, 1, 20, -88, 1.5, -405),
      ],
      minimapSquadronAdds: [addAt(500, 8, 0, 0)],
      minimapSquadronMoves: [
        move(500, 12, 10, 0), // inside the 3D span → dropped (no interleave)
        move(500, 30, 20, 10), // after the 3D span → padded
        move(500, 40, 20, 30), // after the 3D span → padded
      ],
    });
    buildPlaneTrails(ctx);
    const anchor = ctx.planeTrails.find((tr) => tr.id === 500 * 16)!;
    // Ascending merged timeline: minimap-before, the untouched 3D middle,
    // minimap-after.
    expect(anchor.samples.map((s) => s.time)).toEqual([8, 10, 20, 30, 40]);
    // The 3D launch samples are the very same objects, in their own slots.
    expect(anchor.samples[1]).toBe(three3d[0]);
    expect(anchor.samples[2]).toBe(three3d[1]);
    // Padded minimap samples: synthetic altitude 20 + explicit pose.
    expect(anchor.samples[0]).toMatchObject({ x: 0, y: 20, z: 0 });
    expect(anchor.samples[3]).toMatchObject({ x: 20, y: 20, z: 10 });
    expect(anchor.samples[4]).toMatchObject({ x: 20, y: 20, z: 30 });
    // The move INSIDE the 3D span was not interleaved.
    expect(anchor.samples.some((s) => s.time === 12)).toBe(false);
    // ...and the wingman's 3D trail was left alone entirely.
    const wing = ctx.planeTrails.find((tr) => tr.id === 500 * 16 + 1)!;
    expect(wing.samples.map((s) => s.time)).toEqual([10, 20]);
    // The trail now lives to 40 s (+5 s grace) instead of the old 3D-only
    // expiry at 20 s (+5 s) — the formation survives the whole sortie.
    expect(planeTrailExpiry(anchor.samples[4].time, ctx.minimapTrailEnd.get(500))).toBe(45);
    // Heading derived from the MINIMAP path's neighbours: atan2(dx, dz).
    expect(anchor.samples[0].yaw).toBeCloseTo(Math.PI / 2); // (10−0, 0−0)
    expect(anchor.samples[3].yaw).toBeCloseTo(Math.atan2(10, 30)); // (20−10, 30−0)
    expect(anchor.samples[4].yaw).toBeCloseTo(0); // (0, 20)
  });

  it("derives the heading for a minimap-only centre trail", () => {
    // Minimap packets carry no heading. Without the derivation the recorded
    // view and the follow camera's anchor fallback would fly every
    // minimap-only squadron at yaw 0.
    const ctx = makeCtx({
      minimapSquadronAdds: [addAt(600, 10, 0, 0)],
      minimapSquadronMoves: [move(600, 20, 20, 0), move(600, 30, 20, 20)],
    });
    buildPlaneTrails(ctx);
    const trail = ctx.planeTrails.find((tr) => tr.id === 600 * 16)!;
    expect(trail.samples.map((s) => s.time)).toEqual([10, 20, 30]);
    // Calibrated convention: atan2(dx, dz) over the centre path's neighbours.
    expect(trail.samples[0].yaw).toBeCloseTo(Math.PI / 2); // (20, 0)
    expect(trail.samples[1].yaw).toBeCloseTo(Math.atan2(20, 20)); // (20, 20)
    expect(trail.samples[2].yaw).toBeCloseTo(0); // (0, 20)
    // The existing minimap-only contract (single list, y = 20) is unchanged.
    for (const s of trail.samples) expect(s.y).toBe(20);
  });

  it("records the PRE-merge launch pose for the grouping inference", () => {
    // buildPlaneFormations clusters the launch poses; sampling the merged
    // trail instead would mix the padded centre-track pose with the
    // wingmen's launch poses and flip the wedge layout (14 of 64
    // multi-member squadrons on the reference capture).
    const ctx = makeCtx({
      squadronPlanes: [
        spAt(700, 0, 10, -100, 1, -400),
        spAt(700, 0, 20, -98, 1.5, -395),
      ],
      minimapSquadronAdds: [addAt(700, 6, 50, 60)],
      minimapSquadronMoves: [move(700, 8, 52, 62)],
    });
    buildPlaneTrails(ctx);
    const anchor = ctx.planeTrails.find((tr) => tr.id === 700 * 16)!;
    // The trail itself IS padded at the front with the centre track...
    expect(anchor.samples[0].time).toBe(6);
    expect(anchor.samples[0]).toMatchObject({ x: 50, z: 60 });
    // ...while the grouping pose stays the 3D launch pose.
    expect(ctx.planeLaunchPoses.get(700 * 16)).toEqual({ x: -100, z: -400 });
  });

  it("derives yaw 0 and a launch pose for a single-sample minimap trail", () => {
    const ctx = makeCtx({ minimapSquadronAdds: [add(800, TOP_FIGHTER_PARAMS_ID)] });
    buildPlaneTrails(ctx);
    const centre = ctx.planeTrails.find((tr) => tr.id === 800 * 16)!;
    expect(centre.samples).toHaveLength(1);
    expect(centre.samples[0].yaw).toBe(0);
    expect(ctx.planeLaunchPoses.get(800 * 16)).toEqual({ x: 0, z: 0 });
  });

  it("does not pad minimap samples that coincide with the 3D span boundaries", () => {
    const ctx = makeCtx({
      squadronPlanes: [spAt(900, 0, 10, 0, 1, 0), spAt(900, 0, 20, 0, 1, 0)],
      minimapSquadronAdds: [addAt(900, 10, 0, 0)],
      minimapSquadronMoves: [move(900, 20, 0, 0), move(900, 30, 0, 0)],
    });
    buildPlaneTrails(ctx);
    const anchor = ctx.planeTrails.find((tr) => tr.id === 900 * 16)!;
    // Strictly-before/after only: an equal boundary time is already covered
    // by a 3D sample, so the merge must not double-insert it.
    expect(anchor.samples.map((s) => s.time)).toEqual([10, 20, 30]);
  });
});

describe("buildPlaneFormations", () => {
  it("builds a pool for EVERY squadron sharing an airframe and role", async () => {
    // Three squadrons of the SAME type on the SAME side: the old seenKey
    // dedupe built one pool and left the others as dots.
    const ctx = makeCtx({
      squadronCreates: [
        create(1, WARD_PARAMS_ID, 6),
        create(2, WARD_PARAMS_ID, 6),
        create(3, WARD_PARAMS_ID, 6),
      ],
    });
    ctx.planeTrails = [trail(1), trail(2), trail(3)];
    for (const tr of ctx.planeTrails) ctx.planeIndexById.set(tr.id, "PJAF408");
    const scene = new THREE.Scene();
    ctx.api = ref({ scene }) as unknown as MapInternals["api"]; /* ts-escape-ok: test double — api ref holding only the scene */
    buildPlaneFormations(ctx, scene, ctx.markerEpoch);
    await vi.waitFor(() => expect(ctx.planeMeshes.size).toBe(3));
  });

  it("reports the AIRFRAME full strength even when fewer planes launched", async () => {
    // A depleted hangar launches 4 of the airframe's 9: the HUD denominator
    // and the panel grid must stay at the AIRFRAME size (nine cells, five
    // grey), not collapse to the launched count (2026-11-12 review: 全部都按
    // 满编组来，而且是按该机种的角度).
    const ctx = makeCtx({
      squadronCreates: [create(1, TOP_FIGHTER_PARAMS_ID, 4, 4)],
    });
    ctx.planeTrails = [trail(1)];
    ctx.planeIndexById.set(1 * 16, "PJAF208");
    const scene = new THREE.Scene();
    ctx.api = ref({ scene }) as unknown as MapInternals["api"]; /* ts-escape-ok: test double — api ref holding only the scene */
    buildPlaneFormations(ctx, scene, ctx.markerEpoch);
    await vi.waitFor(() => expect(ctx.planeMeshes.get(1)).toBeDefined());
    expect(ctx.planeFormations.get(1)?.count).toBe(4);
    // PJAF208 is a nine-plane airframe in plane_types.json.
    expect(ctx.planeFormations.get(1)?.full).toBe(9);
  });

  it("sizes the pool by the decoded launch size, not the GameParams group count", async () => {
    // PJAF408's GameParams count is 1 — the attack-group size that used to
    // render ONE model per squadron. Six planes actually launched.
    const ctx = makeCtx({
      squadronCreates: [create(1, WARD_PARAMS_ID, 6, 9)],
    });
    ctx.planeTrails = [trail(1)];
    ctx.planeIndexById.set(1 * 16, "PJAF408");
    const scene = new THREE.Scene();
    ctx.api = ref({ scene }) as unknown as MapInternals["api"]; /* ts-escape-ok: test double — api ref holding only the scene */
    buildPlaneFormations(ctx, scene, ctx.markerEpoch);
    await vi.waitFor(() => expect(ctx.planeMeshes.get(1)).toBeDefined());
    expect(ctx.planeFormations.get(1)?.count).toBe(6);
    expect(ctx.planeMeshes.get(1)).toHaveLength(6);
  });

  it("falls back to the GameParams count when the decoded stream is absent", async () => {
    // Pre-field create payloads (no numPlanes/totalNumPlanes): the old
    // fallback is preserved — formation size from plane_types.json.
    const ctx = makeCtx({
      squadronCreates: [create(1, TOP_FIGHTER_PARAMS_ID)],
    });
    ctx.planeTrails = [trail(1)];
    ctx.planeIndexById.set(1 * 16, "PJAF208");
    const scene = new THREE.Scene();
    ctx.api = ref({ scene }) as unknown as MapInternals["api"]; /* ts-escape-ok: test double — api ref holding only the scene */
    buildPlaneFormations(ctx, scene, ctx.markerEpoch);
    await vi.waitFor(() => expect(ctx.planeMeshes.get(1)).toBeDefined());
    expect(ctx.planeFormations.get(1)?.count).toBe(9);
  });

  it("drops a pool resolved after an epoch bump (stale build)", async () => {
    const ctx = makeCtx({ squadronCreates: [create(1, WARD_PARAMS_ID, 6)] });
    ctx.planeTrails = [trail(1)];
    ctx.planeIndexById.set(1 * 16, "PJAF408");
    const scene = new THREE.Scene();
    ctx.api = ref({ scene }) as unknown as MapInternals["api"]; /* ts-escape-ok: test double — api ref holding only the scene */
    buildPlaneFormations(ctx, scene, 1);
    ctx.markerEpoch = 2; // a rebuild started while the clone was in flight
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.planeMeshes.size).toBe(0);
  });

  it("tints the pool at LOAD time from the FINAL role", async () => {
    // User report: the recorder's own aircraft rendered RED. The pool is
    // tinted when the GLB resolves, which is long after resolvePlaneCarriers
    // filled planeRoleById — reading the role captured when the build
    // STARTED (the empty-map default "enemy") painted every finished pool
    // wrong. Team rule: self white, ally green, enemy red.
    const ctx = makeCtx({
      squadronCreates: [create(1, WARD_PARAMS_ID, 2), create(2, WARD_PARAMS_ID, 2)],
    });
    ctx.planeTrails = [trail(1), trail(2)];
    for (const tr of ctx.planeTrails) {
      ctx.planeIndexById.set(tr.id, "PJAF408");
    }
    ctx.planeRoleById.set(1, "self");
    ctx.planeRoleById.set(2, "ally");
    const scene = new THREE.Scene();
    ctx.api = ref({ scene }) as unknown as MapInternals["api"]; /* ts-escape-ok: test double — api ref holding only the scene */
    buildPlaneFormations(ctx, scene, ctx.markerEpoch);
    await vi.waitFor(() => expect(ctx.planeMeshes.size).toBe(2));
    const meshOf = (planeId: number) =>
      ctx.planeMeshes.get(planeId)![0].children[0] as THREE.Mesh;
    const colorOf = (planeId: number) =>
      (meshOf(planeId).material as THREE.MeshBasicMaterial).color.getHex();
    expect(colorOf(1)).toBe(0xffffff);
    expect(colorOf(2)).toBe(0x4ade80);
    // The pools own their materials (propMarker's cache shares one proto
    // per URL): tinting one squadron must not recolor the other side.
    expect(meshOf(1).material).not.toBe(meshOf(2).material);
  });

  it("counter-rotates a nose-−Z model so every aircraft flies nose-first", async () => {
    // The pack is authored BOTH ways (plane_forward.json: 482 of 872 face
    // −Z). The pool turns the −Z half 180° inside the proto so the shared
    // placement convention (rotation.y = π − yaw, nose at local +Z) holds.
    planeForwardState.sign = -1;
    const ml = await import("./modelLoader");
    expect(ml.planeForwardSign("PJAF408")).toBe(-1);
    const ctx = makeCtx({ squadronCreates: [create(1, WARD_PARAMS_ID, 1)] });
    ctx.planeTrails = [trail(1)];
    ctx.planeIndexById.set(1 * 16, "PJAF408");
    const scene = new THREE.Scene();
    ctx.api = ref({ scene }) as unknown as MapInternals["api"]; /* ts-escape-ok: test double — api ref holding only the scene */
    buildPlaneFormations(ctx, scene, ctx.markerEpoch);
    await vi.waitFor(() => expect(ctx.planeMeshes.get(1)).toBeDefined());
    const { buildPropMarker } = await import("./propMarker");
    expect(vi.mocked(buildPropMarker)).toHaveBeenLastCalledWith(
      expect.objectContaining({ yawOffset: Math.PI }),
    );
    expect(ctx.planeMeshes.get(1)).toBeDefined();
    // A +Z model passes no offset.
    planeForwardState.sign = 1;
    const ctx2 = makeCtx({ squadronCreates: [create(2, WARD_PARAMS_ID, 1)] });
    ctx2.planeTrails = [trail(2)];
    ctx2.planeIndexById.set(2 * 16, "PJAF408");
    ctx2.api = ref({ scene }) as unknown as MapInternals["api"]; /* ts-escape-ok: test double — api ref holding only the scene */
    buildPlaneFormations(ctx2, scene, ctx2.markerEpoch);
    await vi.waitFor(() => expect(ctx2.planeMeshes.get(2)).toBeDefined());
    expect(vi.mocked(buildPropMarker)).toHaveBeenLastCalledWith(
      expect.objectContaining({ yawOffset: 0 }),
    );
  });
});
/* ── Homeward-bound (post-strike) gating readers ─────────────────────────
 * planeReturningAt is the one join every aircraft surface shares (2D painter,
 * label projection, marker pass); planeCardVisibleAt is the floating card's
 * visibility, which must drop for a wing that is flying home while the
 * MODEL keeps rendering. */

const CARRIER_ID = 700;
const T_RETURN = 45; // the leg is proven at t = 40 (planeFormation's tests)

/** A parked carrier; a real CV makes ~10 m/s against the wing's ~60. */
const carrierTrack = (): PositionSample[] =>
  Array.from({ length: 121 }, (_, i) => ({
    time: i,
    entityId: CARRIER_ID,
    vehicleId: 0,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
  }));

/** Out at 60 m/s, a −35° dive at t 21/22, then home. */
function sortie(planeId: number, returning: boolean): SquadronPlane[] {
  const samples: SquadronPlane[] = [];
  for (let t = 0; t <= 48; t++) {
    const x = returning ? (t <= 20 ? 60 * t : t < 23 ? 1200 : 1200 - 60 * (t - 23)) : 60 * t;
    samples.push({
      time: t,
      planeId,
      index: 0,
      x,
      y: 20,
      z: 0,
      yaw: 0,
      pitch: returning && t > 20 && t < 23 ? -35 : 0,
    });
  }
  return samples;
}

/** The ctx slices the two readers consume. */
function planeCtx(
  sorties: Array<[planeId: number, returning: boolean]>,
): MapInternals {
  const ctx = makeCtx({});
  const obj = ctx as unknown as { /* ts-escape-ok: test double — partial stand-in for the typed object */
    planeTrails: { id: number; samples: SquadronPlane[] }[];
    planeCarrierOf: Map<number, number | null>;
    trajById: Map<number, EntityTrajectory>;
    planeLabelOfPlane: Map<number, number>;
  };
  obj.planeTrails = sorties.map(([planeId, returning]) => ({
    id: planeId * 16,
    samples: sortie(planeId, returning),
  }));
  obj.planeCarrierOf = new Map(sorties.map(([planeId]) => [planeId, CARRIER_ID]));
  obj.trajById = new Map([
    [CARRIER_ID, { entityId: CARRIER_ID, samples: carrierTrack() } as EntityTrajectory],
  ]);
  obj.planeLabelOfPlane = new Map(sorties.map(([planeId]) => [planeId, 9000 + CARRIER_ID]));
  return ctx;
}

describe("planeReturningAt", () => {
  it("reports a proven post-strike return leg", () => {
    const ctx = planeCtx([[41, true]]);
    expect(planeReturningAt(ctx, ctx.planeTrails[0], 39)).toBe(false);
    expect(planeReturningAt(ctx, ctx.planeTrails[0], T_RETURN)).toBe(true);
  });

  it("keeps a strike-bound wing rendered", () => {
    const ctx = planeCtx([[41, false]]);
    expect(planeReturningAt(ctx, ctx.planeTrails[0], T_RETURN)).toBe(false);
  });

  it("reads an unresolved carrier / missing trajectory as not returning", () => {
    // Unknown must render exactly as today — never a guessed suppression.
    expect(planeReturningAt({}, { id: 41 * 16, samples: sortie(41, true) }, T_RETURN)).toBe(false);
    expect(
      planeReturningAt(
        { planeCarrierOf: new Map([[41, null]]), trajById: new Map() },
        { id: 41 * 16, samples: sortie(41, true) },
        T_RETURN,
      ),
    ).toBe(false);
    expect(
      planeReturningAt(
        { planeCarrierOf: new Map([[41, CARRIER_ID]]), trajById: new Map() },
        { id: 41 * 16, samples: sortie(41, true) },
        T_RETURN,
      ),
    ).toBe(false);
  });
});

describe("planeCardVisibleAt", () => {
  const LABEL_ID = 9000 + CARRIER_ID;

  it("hides the floating card while every sortie of the carrier is returning", () => {
    const ctx = planeCtx([[41, true], [42, true]]);
    expect(planeCardVisibleAt(ctx, LABEL_ID, T_RETURN)).toBe(false);
  });

  it("keeps the card while an outbound sortie is still flying", () => {
    const ctx = planeCtx([[41, true], [42, false]]);
    expect(planeCardVisibleAt(ctx, LABEL_ID, T_RETURN)).toBe(true);
  });

  it("keeps the card before the return is proven, and after the wing is gone", () => {
    const ctx = planeCtx([[41, true]]);
    expect(planeCardVisibleAt(ctx, LABEL_ID, 30)).toBe(true); // still proving
    // Past the shared planeTrailExpiry window the card hides for the old
    // reason (nothing airborne) — the returning gate must not resurrect it.
    expect(planeCardVisibleAt(ctx, LABEL_ID, 100)).toBe(false);
  });

  it("ignores another carrier's sorties", () => {
    const ctx = planeCtx([[41, true]]);
    expect(planeCardVisibleAt(ctx, LABEL_ID + 1, T_RETURN)).toBe(false);
  });
});

/* ── Item C: the fighter-patrol deployment anchor ─────────────────────────
 * The 14.5 reference capture's first carrier patrol: the fighter consumable
 * fires at t = 82.4 (id 9, 600 s), the wing appears at 82.7 and the ward ring
 * (the patrol circle) is added at 97.2 — a 14.8 s deployment during which the
 * card must sit on the CIRCLE with a countdown, not follow the flying-out
 * wing. After arrival it stays on the circle while that wing mans it.
 */
describe("buildPlaneWardAnchors / wardCardAnchor", () => {
  const CARRIER = 845628;
  const WING = 1203;
  const LABEL_ID = PLANE_CARD_LABEL_ID_BASE + CARRIER;

  function wardCtx(overrides: {
    picked?: number | null;
    wingSamples?: number[];
    wardRemoves?: { time: number; planeId: number }[];
  } = {}): MapInternals {
    const ctx = makeCtx({
      squadronCreates: [
        { ...create(WING, WARD_PARAMS_ID), time: 82.4, x: 10, z: 0 },
      ],
      minimapSquadronAdds: [
        { ...add(WING, WARD_PARAMS_ID), time: 82.4, ownerId: CARRIER },
      ],
    });
    const obj = ctx as unknown as { /* ts-escape-ok: test double — partial stand-in for the typed object */
      planeTrails: { id: number; samples: SquadronPlane[] }[];
      planeLabelCarriers: Map<number, number | null>;
      planeWardAnchors: Map<number, unknown>;
      props: Record<string, unknown>;
    };
    const times = overrides.wingSamples ?? [97.9, 110, 131.9];
    obj.planeTrails = [
      {
        id: WING * 16,
        samples: times.map((t) => spAt(WING, 0, t, 165, 100, 249)),
      },
    ];
    obj.planeLabelCarriers = new Map([[LABEL_ID, CARRIER]]);
    obj.planeWardAnchors = new Map();
    obj.props.wards = [
      { time: 97.2, ownerId: CARRIER, squadronId: WING, teamId: 0, x: 191, y: 100, z: 218, radius: 100, wardType: 1 },
    ];
    obj.props.wardRemoves = overrides.wardRemoves ?? [];
    obj.props.consumableUses = [
      { time: 82.4, entityId: CARRIER, usageType: 0, consumableId: 9, duration: 600 },
    ];
    buildPlaneWardAnchors(ctx);
    return ctx;
  }

  it("opens the deployment at the consumable and closes it at arrival", () => {
    const ctx = wardCtx();
    const anchor = wardAnchorAt(ctx, LABEL_ID, 90);
    expect(anchor).not.toBeNull();
    expect(anchor!.t0).toBeCloseTo(82.4);
    expect(anchor!.arriveAt).toBeCloseTo(97.9);
    expect(anchor!.planeId).toBe(WING);
    expect(anchor!.planeType).toBe("fighter");
    // The circle's own centre carries the label, not the wing's position.
    expect(anchor!.x).toBe(191);
    expect(anchor!.z).toBe(218);
  });

  it("anchors the card on the circle during deployment, whatever the pick", () => {
    const ctx = wardCtx();
    // No formation pick yet: the countdown card still belongs to the area.
    expect(wardCardAnchor(ctx, LABEL_ID, null, 90)).not.toBeNull();
    // A different sortie of the same carrier launched mid-deployment — the
    // circle still wins while the fighters are flying out.
    expect(wardCardAnchor(ctx, LABEL_ID, 999, 90)).not.toBeNull();
  });

  it("keeps the circle only while the ward's own wing mans it", () => {
    const ctx = wardCtx();
    expect(wardCardAnchor(ctx, LABEL_ID, WING, 110)).not.toBeNull();
    // A torpedo/bomber sortie picked later keeps its own anchor.
    expect(wardCardAnchor(ctx, LABEL_ID, 999, 110)).toBeNull();
    // Past the wing's last sample (+grace) the anchor is gone.
    expect(wardAnchorAt(ctx, LABEL_ID, 140)).toBeNull();
  });

  it("falls back to the ward's own add when no consumable precedes it", () => {
    const ctx = wardCtx();
    (ctx.props as unknown as { consumableUses: unknown[] }).consumableUses = []; /* ts-escape-ok: test double — partial stand-in for the typed object */
    buildPlaneWardAnchors(ctx);
    expect(wardAnchorAt(ctx, LABEL_ID, 97.2)!.t0).toBeCloseTo(97.2);
  });

  it("ignores a stale consumable (older than the deployment lookback)", () => {
    const ctx = wardCtx();
    (ctx.props as unknown as { consumableUses: unknown[] }).consumableUses = [ /* ts-escape-ok: test double — partial stand-in for the typed object */
      { time: 10, entityId: CARRIER, usageType: 0, consumableId: 9, duration: 600 },
    ];
    buildPlaneWardAnchors(ctx);
    expect(wardAnchorAt(ctx, LABEL_ID, 97.5)!.t0).toBeCloseTo(97.2);
  });

  it("ends the anchor at the ward remove", () => {
    const ctx = wardCtx({ wardRemoves: [{ time: 115, planeId: WING }] });
    expect(wardAnchorAt(ctx, LABEL_ID, 114)).not.toBeNull();
    expect(wardAnchorAt(ctx, LABEL_ID, 116)).toBeNull();
  });
});

/* ── Item D: scout wings carry no card ────────────────────────────────────
 * A catapult spotter belongs to its hull: no per-carrier aircraft card may be
 * created for it, and the wing must not enter the per-plane → label map.
 */
describe("resolvePlaneCarriers scout exclusion", () => {
  const SCOUT_PARAMS_ID = 4288085712; // PJAS006_Aichi_E16A1, type "scout"
  const SHIP = 7;

  function carrierCtx(paramsId: number): MapInternals {
    const ctx = makeCtx({
      squadronCreates: [create(500, paramsId)],
      minimapSquadronAdds: [{ ...add(500, paramsId), ownerId: SHIP }],
    });
    const obj = ctx as unknown as { /* ts-escape-ok: test double — partial stand-in for the typed object */
      shipMarkers: { userData: Record<string, unknown> }[];
      trajById: Map<number, EntityTrajectory>;
      planeLabelCarriers: Map<number, number | null>;
      planeLabelOfPlane: Map<number, number>;
      planeCarrierOf: Map<number, number | null>;
      planeRoleById: Map<number, string>;
      planeWardAnchors: Map<number, unknown>;
      props: Record<string, unknown>;
    };
    obj.shipMarkers = [{ userData: { entityId: SHIP, role: "self" } }];
    obj.trajById = new Map([
      [
        SHIP,
        {
          entityId: SHIP,
          samples: [{ time: 0, entityId: SHIP, vehicleId: 0, x: 5, y: 0, z: 5, yaw: 0 }],
        } as EntityTrajectory,
      ],
    ]);
    obj.planeLabelCarriers = new Map();
    obj.planeLabelOfPlane = new Map();
    obj.planeCarrierOf = new Map();
    obj.planeRoleById = new Map();
    obj.planeWardAnchors = new Map();
    obj.props.wards = [];
    obj.props.wardRemoves = [];
    obj.props.consumableUses = [];
    return ctx;
  }

  it("keeps a fighter wing on the carrier card", () => {
    const ctx = carrierCtx(WARD_PARAMS_ID);
    resolvePlaneCarriers(ctx, [], new Map());
    expect(ctx.planeLabelCarriers.size).toBe(1);
    expect(ctx.planeLabelOfPlane.get(500)).toBe(PLANE_CARD_LABEL_ID_BASE + SHIP);
  });

  it("starts the card on the carrier's NEWEST wing, not its first sortie", () => {
    // The reference Shokaku launches a torpedo wing at 30.7 s and a WARD
    // fighter wing at 82.4 s; the old accumulation kept whichever iterated
    // first, which is exactly the "fighter label renders as a torpedo plane"
    // report. The card is born on the newest wing and the per-frame content
    // pass then follows the picked wing.
    const ctx = carrierCtx(SHOKAKU_TORPEDO_PARAMS_ID);
    const torpedo = create(500, SHOKAKU_TORPEDO_PARAMS_ID);
    const fighter = { ...create(501, WARD_PARAMS_ID), time: 82.4 };
    (ctx.props as unknown as { squadronCreates: unknown[] }).squadronCreates = [ /* ts-escape-ok: test double — partial stand-in for the typed object */
      torpedo,
      fighter,
    ];
    (ctx.props as unknown as { minimapSquadronAdds: unknown[] }).minimapSquadronAdds = [ /* ts-escape-ok: test double — partial stand-in for the typed object */
      { ...add(500, SHOKAKU_TORPEDO_PARAMS_ID), time: 30.7, ownerId: SHIP },
      { ...add(501, WARD_PARAMS_ID), time: 82.4, ownerId: SHIP },
    ];
    // resolvePlaneCarriers PUSHES its own card objects into the label array.
    const labels: { entityId: number; planeType?: string }[] = [];
    resolvePlaneCarriers(ctx, labels as never, new Map());
    expect(labels).toHaveLength(1);
    expect(labels[0].entityId).toBe(PLANE_CARD_LABEL_ID_BASE + SHIP);
    expect(labels[0].planeType).toBe("fighter");
  });

  it("creates NO card for a scout-only ship and keeps it out of the label map", () => {
    const ctx = carrierCtx(SCOUT_PARAMS_ID);
    resolvePlaneCarriers(ctx, [], new Map());
    expect(ctx.planeLabelCarriers.size).toBe(0);
    expect(ctx.planeLabelOfPlane.has(500)).toBe(false);
    // The wing itself still exists for the model/role passes.
    expect(ctx.planeCarrierOf.get(500)).toBe(SHIP);
  });

  it("recognises the scout family from the baked paramsId", () => {
    expect(isScoutParamsId(SCOUT_PARAMS_ID)).toBe(true);
    expect(isScoutParamsId(WARD_PARAMS_ID)).toBe(false);
    expect(isScoutParamsId(null)).toBe(false);
  });
});


/* ── Item B: the card's wing pick is STABLE across a mid-air re-created wing
 * The 14.5.0.0 Shokaku capture re-adds squadrons mid-air: a survivor group
 * appears with a fresh planeId and lives 1.9–3.4 s. activeSquadronOf's
 * "newest launch wins" handed the card to that group for its whole life — the
 * wrong-family flash ("出现一下就又消失了"). The pick is now a pure
 * hysteresis: the newest wing must have been airborne for
 * WING_CARD_STICKY_S before taking the card from an older one still flying.
 */
describe("stableWingPick (scrub-stable hysteresis)", () => {
  it("keeps the OLDER airborne wing while the newer one is younger than the window", () => {
    const wings = [
      { planeId: 7, born: 0, lastSample: 100 },
      { planeId: 9, born: 20, lastSample: 100 }, // a mid-air re-created group
    ];
    // Both up at t = 21..22 — the card must still describe wing 7.
    expect(stableWingPick(wings, 20)).toBe(7);
    expect(stableWingPick(wings, 21)).toBe(7);
    expect(stableWingPick(wings, 22)).toBe(7);
    // 3 s after the newer wing appeared, it takes the card (and keeps it).
    expect(stableWingPick(wings, 22.99)).toBe(7);
    expect(stableWingPick(wings, 23)).toBe(9);
    expect(stableWingPick(wings, 40)).toBe(9);
  });

  it("is a pure function of t: evaluation order never changes the answer", () => {
    const wings = [
      { planeId: 7, born: 0, lastSample: 100 },
      { planeId: 9, born: 20, lastSample: 100 },
      { planeId: 11, born: 26, lastSample: 100 },
    ];
    const times = [30, 0, 23, 26, 21, 29, 100];
    const forward = times.map((t) => stableWingPick(wings, t));
    const backward = times
      .slice()
      .reverse()
      .map((t) => stableWingPick(wings.slice().reverse(), t))
      .reverse();
    expect(forward).toEqual(backward);
    // Reversing the CANDIDATE order changes nothing either.
    expect(forward).toEqual(times.map((t) => stableWingPick(wings.slice().reverse(), t)));
    expect(forward).toEqual([11, 7, 9, 9, 7, 11, 11]);
  });

  it("answers the only live wing at once (no 3 s blank card after a gap)", () => {
    expect(stableWingPick([{ planeId: 7, born: 50, lastSample: 90 }], 50)).toBe(7);
    expect(stableWingPick([{ planeId: 7, born: 50, lastSample: 90 }], 51)).toBe(7);
    expect(stableWingPick([], 50)).toBeNull();
  });

  it("never TAKES the card for a wing whose stream already stopped (grace window)", () => {
    // Wing 9 launched at 20 and its last sample was at 22: it may linger on a
    // card it already holds, but inside planeTrailExpiry's grace it must not
    // steal the card from the older, still-flying wing 7.
    const wings = [
      { planeId: 7, born: 0, lastSample: 100 },
      { planeId: 9, born: 20, lastSample: 22 },
    ];
    for (let t = 20; t <= 27; t++) expect(stableWingPick(wings, t)).toBe(7);
  });

  it("never rides a wing inside its own 3 s window when an older one is up", () => {
    // Sweep a whole synthetic sortie set: whenever the answer is not the
    // OLDEST live wing it must be at least WING_CARD_STICKY_S old.
    const wings = [
      { planeId: 1, born: 0, lastSample: 100 },
      { planeId: 2, born: 12, lastSample: 100 },
      { planeId: 3, born: 13, lastSample: 100 }, // two mid-air groups in a row
      { planeId: 4, born: 30, lastSample: 100 },
    ];
    for (let t = 0; t <= 60; t++) {
      const live = wings.filter((w) => w.born <= t);
      const pick = stableWingPick(live, t)!;
      const oldest = live.reduce((a, b) => (b.born < a.born ? b : a));
      expect(pick).not.toBeNull();
      if (pick !== oldest.planeId) {
        const chosen = live.find((w) => w.planeId === pick)!;
        expect(t - chosen.born).toBeGreaterThanOrEqual(WING_CARD_STICKY_S);
      }
    }
  });
});

describe("cardWingAt / cardRideCandidates (the card's own pick)", () => {
  const LABEL = PLANE_CARD_LABEL_ID_BASE + CARRIER_ID;

  /** A ctx whose carrier owns the wings [planeId, born, lastSample]. */
  function rideCtx(
    wings: Array<[number, number, number]>,
    opts: { scout?: number[] } = {},
  ): MapInternals {
    const ctx = makeCtx({});
    const obj = ctx as unknown as { /* ts-escape-ok: test double — partial stand-in for the typed object */
      planeTrails: { id: number; samples: SquadronPlane[] }[];
      planeCarrierOf: Map<number, number | null>;
      trajById: Map<number, EntityTrajectory>;
      planeLabelCarriers: Map<number, number | null>;
      planeTypesById: Map<number, string>;
      minimapTrailEnd: Map<number, number>;
    };
    obj.planeTrails = wings.map(([planeId, born, last]) => ({
      id: planeId * 16,
      samples: Array.from({ length: last - born + 1 }, (_, i) =>
        spAt(planeId, 0, born + i, 60 * i, 100, 0),
      ),
    }));
    obj.planeCarrierOf = new Map(wings.map(([planeId]) => [planeId, CARRIER_ID]));
    obj.trajById = new Map([
      [CARRIER_ID, { entityId: CARRIER_ID, samples: carrierTrack() } as EntityTrajectory],
    ]);
    obj.planeLabelCarriers = new Map([[LABEL, CARRIER_ID]]);
    obj.minimapTrailEnd = new Map();
    obj.planeTypesById = new Map();
    for (const planeId of opts.scout ?? []) obj.planeTypesById.set(planeId * 16, "scout");
    return ctx;
  }

  it("holds the older wing for the whole life of a mid-air re-created group", () => {
    // Wing 9 appears at 20 s and is gone by 23 s (a short re-created group);
    // wing 7 has been up since 0.
    const ctx = rideCtx([[7, 0, 60], [9, 20, 22]]);
    // Wing 9 is a candidate for 20..27 s (its own life + the trail grace), yet
    // it never takes the card: it is younger than the window while flying and
    // already stopped afterwards.
    for (let t = 20; t <= 27; t++) expect(cardWingAt(ctx, LABEL, t)).toBe(7);
    expect(cardRideCandidates(ctx, CARRIER_ID, 24).map((c) => c.planeId)).toEqual([7, 9]);
  });

  it("switches once the newer wing has been airborne for the window", () => {
    const ctx = rideCtx([[7, 0, 60], [9, 20, 60]]);
    expect(cardWingAt(ctx, LABEL, 22)).toBe(7);
    expect(cardWingAt(ctx, LABEL, 23)).toBe(9);
  });

  it("never picks a scout wing", () => {
    const ctx = rideCtx([[7, 0, 60], [9, 20, 60]], { scout: [9] });
    // The scout is the newer launch, but it is not a sensible pick at all.
    expect(cardWingAt(ctx, LABEL, 40)).toBe(7);
    const scoutOnly = rideCtx([[9, 20, 60]], { scout: [9] });
    expect(cardWingAt(scoutOnly, LABEL, 40)).toBeNull();
  });

  it("never picks a homeward-bound wing", () => {
    const ctx = makeCtx({});
    const obj = ctx as unknown as { /* ts-escape-ok: test double — partial stand-in for the typed object */
      planeTrails: { id: number; samples: SquadronPlane[] }[];
      planeCarrierOf: Map<number, number | null>;
      trajById: Map<number, EntityTrajectory>;
      planeLabelCarriers: Map<number, number | null>;
      planeTypesById: Map<number, string>;
      minimapTrailEnd: Map<number, number>;
    };
    obj.planeTrails = [
      { id: 7 * 16, samples: sortie(7, false) },
      { id: 9 * 16, samples: sortie(9, true) },
    ];
    obj.planeCarrierOf = new Map([[7, CARRIER_ID], [9, CARRIER_ID]]);
    obj.trajById = new Map([
      [CARRIER_ID, { entityId: CARRIER_ID, samples: carrierTrack() } as EntityTrajectory],
    ]);
    obj.planeLabelCarriers = new Map([[LABEL, CARRIER_ID]]);
    obj.minimapTrailEnd = new Map();
    obj.planeTypesById = new Map();
    expect(cardWingAt(ctx, LABEL, T_RETURN)).toBe(7);
  });

  it("is null for a carrier join it does not own", () => {
    const ctx = rideCtx([[7, 0, 60]]);
    expect(cardWingAt(ctx, LABEL + 1, 30)).toBeNull();
  });
});

/* ── Item C: the card is themed by the WING'S OWNER ROLE ─────────────────
 * The card used to be born with role "self" whatever the carrier was, so an
 * ENEMY wing's card painted the recorder's own look (white border, green HP
 * fill) — the "红色飞机却绿色血条+白色边框" report. The role now rides the
 * same planeRoleById join the plane tint does, and markerUpdate refreshes it
 * from the carrier label every tick.
 */
describe("resolvePlaneCarriers card role (enemy wings paint hostile)", () => {
  const SHIP = 7;
  const LABEL_ID = PLANE_CARD_LABEL_ID_BASE + SHIP;

  function carrierRoleCtx(carrierRole: string | null): MapInternals {
    const ctx = makeCtx({
      squadronCreates: [create(500, WARD_PARAMS_ID)],
      minimapSquadronAdds: [{ ...add(500, WARD_PARAMS_ID), ownerId: SHIP }],
    });
    const obj = ctx as unknown as { /* ts-escape-ok: test double — partial stand-in for the typed object */
      shipMarkers: { userData: Record<string, unknown> }[];
      trajById: Map<number, EntityTrajectory>;
      planeLabelCarriers: Map<number, number | null>;
      planeLabelOfPlane: Map<number, number>;
      planeCarrierOf: Map<number, number | null>;
      planeRoleById: Map<number, string>;
      planeWardAnchors: Map<number, unknown>;
      props: Record<string, unknown>;
    };
    obj.shipMarkers = [
      { userData: { entityId: SHIP, ...(carrierRole ? { role: carrierRole } : {}) } },
    ];
    obj.trajById = new Map([
      [
        SHIP,
        {
          entityId: SHIP,
          samples: [{ time: 0, entityId: SHIP, vehicleId: 0, x: 5, y: 0, z: 5, yaw: 0 }],
        } as EntityTrajectory,
      ],
    ]);
    obj.planeLabelCarriers = new Map();
    obj.planeLabelOfPlane = new Map();
    obj.planeCarrierOf = new Map();
    obj.planeRoleById = new Map();
    obj.planeWardAnchors = new Map();
    obj.props.wards = [];
    obj.props.wardRemoves = [];
    obj.props.consumableUses = [];
    return ctx;
  }

  function cardFor(ctx: MapInternals): {
    entityId: number;
    role: string;
    planeType?: string | null;
  } {
    const labels: { entityId: number; role: string; planeType?: string | null }[] = [];
    resolvePlaneCarriers(ctx, labels as never, new Map());
    expect(labels).toHaveLength(1);
    expect(labels[0].entityId).toBe(LABEL_ID);
    return labels[0];
  }

  it("gives an ENEMY carrier's card the enemy role", () => {
    expect(cardFor(carrierRoleCtx("enemy")).role).toBe("enemy");
  });

  it("keeps ally / self roles for friendly wings", () => {
    expect(cardFor(carrierRoleCtx("self")).role).toBe("self");
    expect(cardFor(carrierRoleCtx("ally")).role).toBe("ally");
  });

  it("defaults an unresolved hull to enemy (the air owner's hostile default)", () => {
    expect(cardFor(carrierRoleCtx(null)).role).toBe("enemy");
  });

  it("starts the card with NO family when the paramsId misses the table", () => {
    // A miss must not manufacture a family (the old "attack" default) — the
    // first content tick fills it from the wing actually ridden.
    const ctx = carrierRoleCtx("enemy");
    (ctx.props as unknown as { squadronCreates: unknown[] }).squadronCreates = [ /* ts-escape-ok: test double — partial stand-in for the typed object */
      create(500, UNKNOWN_PARAMS_ID),
    ];
    (ctx.props as unknown as { minimapSquadronAdds: unknown[] }).minimapSquadronAdds = [ /* ts-escape-ok: test double — partial stand-in for the typed object */
      { ...add(500, UNKNOWN_PARAMS_ID), ownerId: SHIP },
    ];
    expect(cardFor(ctx).planeType).toBeNull();
  });
});

/* ── Item D: scout AIRFRAMES the family column misses ────────────────────
 * The scout exclusion reads the baked family first, but the AIRFRAME INDEX
 * spells the role too (P + nation + AS). A row baked from the GameParams
 * species — or a future bake that drops the family — would otherwise sail
 * past the exclusion and paint a bomber card for a spotter.
 */
describe("isScoutAirframeIndex / isScoutParamsId coverage", () => {
  it("recognises the AS family on the index and nothing else", () => {
    for (const idx of [
      "PJAS011_Nakajima_E8N_SUZUYA",
      "PSAS022_IMAM_RO42_T8",
      "PBAS001_Walrus",
      "PAAS014_Vought_OS2U",
      "PXAS001_Mitsubishi_Ki_57",
      "PWAS001_IMAM_RO43",
      "PVAS005_VOUGHT_OS2U",
    ]) {
      expect(isScoutAirframeIndex(idx)).toBe(true);
    }
    for (const idx of [
      "PJAB208_Shokaku_top",
      "PJAD902_ASW_T8",
      "PJAF408_Lexington_stock_WARD",
      "PAAD900_ASW",
      "PXAB001_B5N2",
      "PJAL710_AKAGI",
      "",
      null,
      undefined,
    ]) {
      expect(isScoutAirframeIndex(idx as string | null | undefined)).toBe(false);
    }
  });

  it("classifies EVERY baked AS-family airframe as a scout", () => {
    // The bake guard: whatever the family column says, an AS-family airframe
    // is a catapult spotter. This is the fence the reported "scout renders as
    // a bomber" needed — it fails the day a re-bake mislabels one.
    const rows = Object.entries(
      planeTypesRaw as Record<string, { index: string; type: string }>,
    ).filter(([, row]) => isScoutAirframeIndex(row.index));
    expect(rows.length).toBeGreaterThan(90);
    const missed = rows.filter(([paramsId]) => !isScoutParamsId(Number(paramsId)));
    expect(missed.map(([, row]) => row.index)).toEqual([]);
  });

  it("keeps unknown paramsIds out of the scout rule (nothing to classify)", () => {
    expect(isScoutParamsId(UNKNOWN_PARAMS_ID)).toBe(false);
  });
});

describe("cardRideCandidates ASW exclusion", () => {
  it("never rides a depth-charge (role asw) wing", async () => {
    // The Shokaku corpus's ASW wings: PJAD902_ASW_T8-family rows carry
    // role "asw" with a "dive" family — they are utility wings.
    const { cardRideCandidates } = await import("./planeWarfare");
    const aswEntry = Object.entries(
      planeTypesRaw as Record<string, { type: string; role?: string }>,
    ).find(([, row]) => row.role === "asw");
    expect(aswEntry).toBeDefined();
    const family = (aswEntry![1] as { type: string }).type;
    const ctx = {
      planeTrails: [
        {
          id: 100 * 16,
          samples: [
            { time: 10, x: 0, z: 0 },
            { time: 200, x: 500, z: 0 },
          ],
        },
      ],
      minimapTrailEnd: new Map(),
      planeCarrierOf: new Map([[100, 7]]),
      trajById: new Map(),
      planeTypesById: new Map([[100 * 16, family]]),
      planeRoleByTrail: new Map([[100 * 16, "asw"]]),
    } as unknown as Parameters<typeof cardRideCandidates>[0]; /* ts-escape-ok: test double — partial fixture of Parameters */
    const out = cardRideCandidates(ctx, 7, 150);
    expect(out).toEqual([]);
  });
});
