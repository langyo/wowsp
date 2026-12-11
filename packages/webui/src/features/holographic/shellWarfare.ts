/**
 * Shell + torpedo warfare construction, extracted verbatim from the heart
 * of HolographicMap.tsx's rebuildActors: the ballistic shell-state table
 * (artillery-shot stream with the explosion-proximity fallback, shot-kill
 * joining and unjoined-splash snapping), the fixed GPU trace-slot pool, the
 * straight-running torpedo meshes with their homing-guidance tables, and
 * the GLB prop swaps that replace the primitive placeholders.
 */
import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { shellAmmoOf } from "./tactical/shellTypes";
import { buildPropMarker } from "./propMarker";
import { resolvePropModelUrl } from "./modelLoader";
import { sampleAt } from "./trajectoryMath";
import { DEPTH_CHARGE_LIFE_S, depthChargeEndT, strikeZoneEndT, strikeZoneTint, strikeZoneTintFromRole, STRIKE_TINT_NUM } from "./minimapFx";
import { SEA_SURFACE_Y } from "./depthGauge";
import { resolveRoleQuick, type MapInternals } from "./mapInternals";
import type { EntityTrajectory, ExplosionEvent, ShotKillEvent, TorpedoSteer } from "@/api";

/** Shot-kill lookup for one (owner, shot) pair within a flight window —
 *  see buildShellStates for the matching rules. */
export type KillFor = (
  ownerId: number,
  shotId: number,
  t0: number,
  t1: number,
) => ShotKillEvent | null;

/** Build the shell flight states (see ShellTraceState in mapInternals.ts).
 *  Returns the shot-kill lookup built from the same receiveShotKills stream
 *  — the torpedo builder joins its fish with the very same table. */
export function buildShellStates(ctx: MapInternals): KillFor {
  // Shell flight states: ballistic arcs from launch to impact. Primary
  // source: the avatar's receiveArtilleryShots stream (per-shell muzzle
  // point, server aim point and flight time — no guessing). Fallback for
  // streams without it (pre-table replays): reconstruct flights from the
  // receiveExplosions impact points by proximity-matching a firing ship.
  const shellAmmoColor = (paramsId?: number) => shellAmmoOf(paramsId).color;
  if (ctx.props.shellLaunches.length > 0) {
    for (const sh of ctx.props.shellLaunches) {
      const dist = Math.hypot(sh.targetX - sh.x, sh.targetZ - sh.z);
      ctx.shellStates.push({
        t0: sh.time,
        // Flight time from the server's own clock (raw units — battle
        // seconds = value / 2.75, the minimap_renderer calibration).
        t1: sh.time + sh.serverTimeLeft / 2.75,
        // Ballistic height: steep enough to read as a shell arc, growing
        // with range (a flat 10-unit curve looks like a laser beam).
        h: Math.min(420, 60 + dist * 0.16),
        from: new THREE.Vector3(sh.x, 0, -sh.z),
        to: new THREE.Vector3(sh.targetX, 0, -sh.targetZ),
        color: shellAmmoColor(sh.paramsId),
        ownerId: sh.ownerId,
        shotId: sh.shotId,
        joined: false, // set by the kill-join pass below
      });
    }
  } else {
    // Fallback — for every explosion find the nearest ship that was
    // alive, within 15 km, and pointed within ~25° of the impact at the
    // estimated launch time; draw a ballistic arc from its position to
    // the impact point (launch time estimated with ~800 m/s muzzle
    // velocity).
    const shipForImpact = (e: ExplosionEvent) => {
      let best: { tr: EntityTrajectory; score: number; t0: number; h: number } | null = null;
      for (const tr of ctx.props.trajectories) {
        if (tr.kind?.entityType !== 2 || tr.samples.length < 2) continue;
        const s = sampleAt(tr, e.time);
        if (!s) continue;
        const dist = Math.hypot(s.x - e.x, s.z - e.z);
        // A main-battery round can't come from 300 m away — requiring a
        // minimum range rejects near-impact ships that merely sail past
        // the splash (those read as short, flat, "not a shell" streaks).
        if (dist < 300 || dist > 15000) continue;
        const flightT = Math.min(8, Math.max(0.8, dist / 800));
        const t0 = e.time - flightT;
        const s0 = sampleAt(tr, t0);
        if (!s0) continue;
        const dx = e.x - s0.x;
        const dz = e.z - s0.z;
        const aim = Math.atan2(dx, dz);
        let dYaw = Math.abs(aim - s0.yaw);
        if (dYaw > Math.PI) dYaw = 2 * Math.PI - dYaw;
        if (dYaw > 0.45) continue; // ~25°
        const score = dist + dYaw * 4000;
        if (!best || score < best.score) {
          best = { tr, score: score, t0, h: Math.min(420, 60 + dist * 0.16) };
        }
      }
      return best;
    };
    // The enemy ship nearest the impact point at impact time, INSIDE the
    // launch-direction cone — arcs end at the TARGET SHIP (not the bare
    // water splash) so they read as fire against the opposing fleet. The
    // cone keeps the endpoint on the shell's actual heading: a nearby
    // enemy that is off to the side must not bend the arc sideways.
    const targetShipAt = (e: ExplosionEvent, from: { x: number; z: number }) => {
      let best: { x: number; z: number } | null = null;
      let bestD = 500;
      const baseAim = Math.atan2(e.x - from.x, e.z - from.z);
      for (const tr of ctx.props.trajectories) {
        if (tr.kind?.entityType !== 2 || resolveRoleQuick(ctx, tr) !== "enemy") continue;
        const s = sampleAt(tr, e.time);
        if (!s) continue;
        const d = Math.hypot(s.x - e.x, s.z - e.z);
        if (d > bestD) continue;
        const aim = Math.atan2(s.x - from.x, s.z - from.z);
        let dAim = Math.abs(aim - baseAim);
        if (dAim > Math.PI) dAim = 2 * Math.PI - dAim;
        if (dAim > 0.35) continue; // ~20° cone around the launch heading
        bestD = d;
        best = { x: s.x, z: s.z };
      }
      return best;
    };
    for (const e of ctx.props.explosions) {
      const match = shipForImpact(e);
      if (!match) continue;
      const launch = sampleAt(match.tr, match.t0);
      const target = targetShipAt(e, {
        x: launch?.x ?? e.x,
        z: launch?.z ?? e.z,
      });
      ctx.shellStates.push({
        t0: match.t0,
        t1: e.time,
        h: match.h,
        // Launch point is fixed at the firing ship's position at t0 —
        // using a later position would drag the arc across the map.
        from: launch ? new THREE.Vector3(launch.x, 0, -launch.z) : null,
        to: new THREE.Vector3(target?.x ?? e.x, 0, -(target?.z ?? e.z)),
        color: shellAmmoColor(e.paramsId),
        ownerId: match.tr.entityId,
        shotId: null,
        joined: false,
      });
    }
  }
  // Projectile kills (receiveShotKills) joined by (owner, shot): each
  // shell's arc endpoint snaps onto the victim at the ACTUAL hit instant —
  // the server aim point is where the shell would splash; the kill
  // position is where it connected. Flight end tightens to the hit too.
  const killsByOwnerShot = new Map<string, ShotKillEvent[]>();
  for (const k of ctx.props.shotKills) {
    const key = `${k.ownerId}:${k.shotId}`;
    const list = killsByOwnerShot.get(key);
    if (list) list.push(k);
    else killsByOwnerShot.set(key, [k]);
  }
  for (const list of killsByOwnerShot.values()) list.sort((a, b) => a.time - b.time);
  const killFor = (
    ownerId: number,
    shotId: number,
    t0: number,
    t1: number,
  ): ShotKillEvent | null => {
    const list = killsByOwnerShot.get(`${ownerId}:${shotId}`);
    if (!list) return null;
    // Shot ids recycle across salvos, so the window must be TIGHT: a kill
    // matches when it lands within the flight and no later than ~1s past
    // the predicted splash (kill times align with serverTimeLeft/2.75 to
    // well under a second; impacts BEFORE the predicted end are real —
    // the shell hit a closer ship than it was aimed at). Anything later
    // belongs to the next salvo reusing the same shot id.
    for (const k of list) {
      if (k.time >= t0 && k.time <= t1 + 1) return k;
    }
    return null;
  };
  for (const st of ctx.shellStates) {
    if (st.shotId == null) continue;
    const k = killFor(st.ownerId, st.shotId, st.t0, st.t1);
    if (!k) continue;
    st.to.set(k.x, 0, -k.z);
    if (k.time > st.t0) st.t1 = k.time;
    st.joined = true;
  }
  // Unjoined shells (misses / bounced / shattered — no receiveShotKills
  // entry): the aim point is only a launch-time prediction, so the tail
  // trailing past the target into empty water is noise. When a ship sits
  // at the predicted splash point at landing time, end the arc at that
  // ship instead — the shell is visually absorbed by the hull.
  const shipAt = (x: number, z: number, t: number, excludeId: number) => {
    let best: { x: number; z: number; d: number } | null = null;
    for (const tr of ctx.props.trajectories) {
      if (tr.kind?.entityType !== 2 || tr.entityId === excludeId) continue;
      const sp = sampleAt(tr, t);
      if (!sp) continue;
      const d = Math.hypot(sp.x - x, sp.z - z);
      if (d <= 200 && (!best || d < best.d)) best = { x: sp.x, z: sp.z, d };
    }
    return best;
  };
  for (const st of ctx.shellStates) {
    if (st.joined || !st.from) continue;
    const p = shipAt(st.to.x, -st.to.z, st.t1, st.ownerId);
    if (p) st.to.set(p.x, 0, -p.z);
  }
  return killFor;
}

/** Samples per arc. Finer than the old 28 so the moving head gradient (5% of
 *  the path) crosses several segments instead of stretching one. Not aligned
 *  to the head: the gradient is evaluated per vertex and interpolated across
 *  the segment, so the peak lands on the last sample behind the shell
 *  (≥ ~0.37 of the 0.5 head alpha) rather than exactly on it. */
export const SHELL_TRACE_SAMPLES = 64;
/** Trail base alpha — the whole trajectory rests at this ghost strength. */
export const SHELL_TRAIL_BASE_ALPHA = 0.1;
/** Alpha AT the shell's current position (the head of the drawn trail). */
export const SHELL_TRAIL_HEAD_ALPHA = 0.5;
/** Fraction of the path behind the shell that the head gradient spans. */
export const SHELL_TRAIL_HEAD_SPAN = 0.05;

/** Per-vertex alpha of the shell trail: `k` is the sample's fraction along
 *  the path (0 = launch, 1 = impact), `p` the shell's CURRENT fraction. The
 *  whole path rests at the 10% base so it reads as one faint arc, and the
 *  `SHELL_TRAIL_HEAD_SPAN` right behind the shell ramps up to 50% at `p`
 *  and decays to the base — the bright stretch tracks where the shell is
 *  now, it does not paint the whole flight at full strength. */
export function shellTrailAlpha(k: number, p: number): number {
  const behind = p - k;
  // behind < 0 = ahead of the shell (base ghost); behind == 0 is the shell
  // itself — the peak of the gradient.
  if (behind < 0 || behind >= SHELL_TRAIL_HEAD_SPAN) return SHELL_TRAIL_BASE_ALPHA;
  return (
    SHELL_TRAIL_HEAD_ALPHA -
    (SHELL_TRAIL_HEAD_ALPHA - SHELL_TRAIL_BASE_ALPHA) * (behind / SHELL_TRAIL_HEAD_SPAN)
  );
}

/** Fixed pool of trace GPU objects (see buildShellStates). */
export function buildShellTracePool(ctx: MapInternals, scene: THREE.Scene) {
  // Fixed pool of trace GPU objects. Only a few dozen shells are airborne
  // at once even in heavy matches, so 220 slots cover the busiest frames;
  // overflow shells are simply not drawn that frame.
  // Shared cone geometry for in-flight shells (tip pointing +Y; oriented
  // along the trajectory tangent each frame for a smooth arc).
  const shellGeom = new THREE.ConeGeometry(0.9, 4, 8);
  ctx.shellTraceSlots = [];
  if (ctx.shellStates.length > 0) {
    for (let i = 0; i < 220; i++) {
      const curveArr = new Float32Array(SHELL_TRACE_SAMPLES * 3);
      const tintArr = new Float32Array(SHELL_TRACE_SAMPLES * 4);
      // The arc positions are rewritten every frame, so the build-time
      // bounding sphere (computed over the zero-filled buffer) goes stale
      // immediately — a sphere at the origin radius 0 culled arcs whose
      // launch point sat off-screen. Culling is disabled instead of paying
      // a per-frame recompute for a handful of visible slots.
      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute("position", new THREE.BufferAttribute(curveArr, 3));
      // 4-component vertex colors = per-vertex alpha (three's USE_COLOR_ALPHA):
      // the base 10% ghost with the bright head stretch (see shellTrailAlpha).
      lineGeo.setAttribute("color", new THREE.BufferAttribute(tintArr, 4));
      const lineMat = new THREE.LineBasicMaterial({
        transparent: true,
        vertexColors: true,
        depthWrite: false,
      });
      const line = new THREE.Line(lineGeo, lineMat);
      line.frustumCulled = false;
      line.visible = false;
      scene.add(line);
      // In-flight shell: a pointed cone sliding along the arc (swapped
      // for the real shell GLB once loaded; driven identically).
      const shell = new THREE.Mesh(
        shellGeom,
        new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.95, depthWrite: false }),
      );
      shell.visible = false;
      scene.add(shell);
      ctx.shellTraceSlots.push({ line, lineMat, shell });
      ctx.trajectoryLines.push(line);
    }
  }
}

/** Torpedo meshes + wakes with guidance tables; fish stop at their kill. */
export function buildTorpedoTraces(
  ctx: MapInternals,
  scene: THREE.Scene,
  killFor: KillFor,
) {
  // Torpedoes: straight white capsules from the firing ship's position at
  // launch time along the launch direction, running at the true engine
  // speed (~7 u/s ≈ 60 kn; see the per-frame loop). Each torpedo carries
  // a white wake line so it reads at full-map zoom.
  const torpedoGeom = new THREE.CapsuleGeometry(0.9, 4, 2, 8);
  const torpedoMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 1,
    depthWrite: false,
  });
  const wakeGeom = new THREE.BufferGeometry();
  wakeGeom.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(6), 3),
  );
  const wakeMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
  });
  // The template itself never reaches the GPU (every fish clones it);
  // release it once the loop below has finished.
  const wakeTemplate = wakeGeom;
  // Torpedo guidance updates keyed by (owner, shot) — the pair uniquely
  // identifies one fish across its salvo.
  const steerByFish = new Map<string, TorpedoSteer[]>();
  for (const st of ctx.props.torpedoSteers) {
    const key = `${st.ownerId}:${st.shotId}`;
    const list = steerByFish.get(key);
    if (list) list.push(st);
    else steerByFish.set(key, [st]);
  }
  for (const list of steerByFish.values()) list.sort((a, b) => a.time - b.time);
  for (const tp of ctx.props.torpedoes) {
    const mesh = new THREE.Mesh(torpedoGeom, torpedoMat);
    // Per-fish wake geometry (a clone owns its own position buffer): the
    // single shared buffer this used to pass made every visible fish
    // overwrite the SAME two vertices, so all wakes drew whichever segment
    // was written last.
    const wake = new THREE.Line(wakeGeom.clone(), wakeMat);
    mesh.visible = false;
    wake.visible = false;
    scene.add(mesh);
    scene.add(wake);
    ctx.torpedoMeshes.push({
      mesh,
      wake,
      t0: tp.time,
      endT: tp.time + 240,
      base: new THREE.Vector3(tp.x, 0, -tp.z),
      dir: new THREE.Vector3(tp.dirX, 0, -tp.dirZ).normalize(),
      steers: steerByFish.get(`${tp.ownerId}:${tp.shotId}`) ?? [],
      steerIdx: 0,
      launchT0: tp.time,
      launchBase: new THREE.Vector3(tp.x, 0, -tp.z),
      launchDir: new THREE.Vector3(tp.dirX, 0, -tp.dirZ).normalize(),
      ownerId: tp.ownerId,
      shotId: tp.shotId,
      killX: null,
      killZ: null,
    });
  }
  // Torpedoes stop at their kill: a fish that connects detonates instead
  // of running out its full ~240 s lane. Absolute end time — steering
  // rebases t0 forward, so a relative life would extend the swim past
  // the detonation. The kill position rides along for the below-hull
  // status rows' torpedo-hit attribution.
  for (const tm of ctx.torpedoMeshes) {
    const k = killFor(tm.ownerId, tm.shotId, tm.t0, tm.t0 + 240);
    if (k) {
      tm.endT = Math.max(tm.t0, k.time);
      tm.killX = k.x;
      tm.killZ = k.z;
    }
  }
  wakeTemplate.dispose();
}

/** Orange of the depth-charge marker (the HUD fire tint) — the canvas twin
 *  lives in minimapFx's DEPTH_CHARGE_COLOR_CSS; change both together. */
export const DEPTH_CHARGE_COLOR_NUM = 0xff9f43;

/** Impact-extent padding (world m) for the bombing-rect marker: the wire's
 *  per-bomb impact points ARE the aim spread — the marker hugs them with a
 *  little water on every side instead of guessing a fixed reticle size
 *  (squadron size / drop altitude make the real areas vary). */
export const STRIKE_RECT_PAD_M = 25;
/** Fallback area for a pack whose impacts did not spread (a single impact
 *  point): the game's bombing reticle is roughly this across. */
export const STRIKE_RECT_FALLBACK_M = 130;

/** Consumable strike zones: one hollow area outline + label sprite per
 *  plane-bomb pack (user request 2026-12-11 — any consumable-projected
 *  ordnance onto a designated area renders like the smoke markers, but
 *  hollow + square, with a countdown, a what-is-this label and the firing
 *  side's tint). The rect hugs the pack's impact-point extent; the tint
 *  joins the pack's squadron to its entity's team slot. World-sized on
 *  purpose: the zone IS a patch of water, not a screen overlay. */
export function buildStrikeZones(ctx: MapInternals, scene: THREE.Scene) {
  if ((ctx.props.planeBombs?.length ?? 0) === 0) return;
  const squadronTeam = new Map<number, number | null>();
  for (const tr of ctx.props.trajectories) {
    if (tr.kind?.entityType !== 4) continue;
    squadronTeam.set(tr.entityId, tr.kind.teamId ?? null);
  }
  // The minimap squadron stream keys the SAME PLANE_ID the bomb packs name
  // and carries both the owner and the team outright — the most direct
  // join for packs whose squadron never made it into planeRoleById.
  const minimapTeam = new Map<number, number | null>();
  for (const add of ctx.props.minimapSquadronAdds ?? []) {
    minimapTeam.set(add.planeId, add.teamId ?? null);
  }
  for (const pb of ctx.props.planeBombs ?? []) {
    // Impact-point extent → the marker's rect (axis-aligned: the wire
    // carries no run-direction; the spread itself is the information).
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const im of pb.impacts) {
      minX = Math.min(minX, im.x); maxX = Math.max(maxX, im.x);
      minZ = Math.min(minZ, im.z); maxZ = Math.max(maxZ, im.z);
    }
    let w = STRIKE_RECT_FALLBACK_M;
    let d = STRIKE_RECT_FALLBACK_M;
    if (pb.impacts.length > 0 && Number.isFinite(minX)) {
      w = Math.max(60, maxX - minX + STRIKE_RECT_PAD_M * 2);
      d = Math.max(60, maxZ - minZ + STRIKE_RECT_PAD_M * 2);
    }
    // The squadron's firing side, resolved through three joins in order of
    // trust: the carrier role planeWarfare already resolved (white self /
    // green ally / red enemy), the minimap squadron stream's own team slot
    // keyed by the same PLANE_ID (E29's squadronId), and finally the
    // squadron entity's create-state team. Unknown stays grey.
    const tint =
      strikeZoneTintFromRole(ctx.planeRoleById.get(pb.squadronId)) ??
      strikeZoneTint(
        minimapTeam.get(pb.squadronId) ??
          squadronTeam.get(pb.squadronId) ??
          null,
        ctx.arenaSelfTeam,
      );
    // Outline: a 5-point rect loop (closed) on the sea plane, world-sized,
    // drawn as a Line2 so the outline keeps a constant ~2px screen width —
    // a 1px WebGL hairline vanished against the sea at chase distances.
    const hw = w / 2, hd = d / 2;
    const loopGeom = new LineGeometry();
    loopGeom.setPositions([
      -hw, 0, -hd, hw, 0, -hd, hw, 0, hd, -hw, 0, hd, -hw, 0, -hd,
    ]);
    const loopMat = new LineMaterial({
      color: STRIKE_TINT_NUM[tint],
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      depthTest: false,
      linewidth: 2, // screen px (worldUnits defaults to false)
    });
    const loop = new Line2(loopGeom, loopMat);
    loop.renderOrder = 6; // over the sea film (5), under overlay rings (7)
    loop.frustumCulled = false;
    loop.position.set(pb.x, SEA_SURFACE_Y, -pb.z);
    loop.visible = false;
    // Resolution uniform refresh rides the overlay scale pass (labelOverlay).
    ctx.overlayLineMats.push(loopMat);
    // Label sprite: what-is-this line + impact countdown, repainted only
    // when the displayed second changes (the cap-letter sprite's gate).
    // The canvas texture is assigned up front — the repaint path only
    // flips map.needsUpdate, which would throw on a mapless material.
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 128;
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: new THREE.CanvasTexture(canvas),
        transparent: true,
        depthWrite: false,
        depthTest: false,
      }),
    );
    sprite.userData.canvas = canvas;
    sprite.userData.text = "";
    sprite.renderOrder = 6;
    sprite.position.set(pb.x, SEA_SURFACE_Y + 26, -pb.z);
    sprite.visible = false;
    scene.add(loop);
    scene.add(sprite);
    ctx.strikeZones.push({
      kind: "bomb",
      shape: "rect",
      w,
      d,
      t0: pb.time,
      endT: strikeZoneEndT(pb.time, pb.timeLeft),
      x: pb.x,
      z: pb.z,
      tint,
      loop,
      sprite,
    });
  }
}

/** Depth-charge markers: per drop an orange body dot plus the vertical
 *  leader line from the sea surface down to the sinking charge — the
 *  underwater counterpart of the torpedo lane (user request 2026-12-11:
 *  depth charges were never drawn at all). Motion is the deterministic
 *  sink model in minimapFx (one wire snapshot per charge, no sink
 *  timeline); the kill join ends a charge that connects at the hit. */
export function buildDepthChargeTraces(
  ctx: MapInternals,
  scene: THREE.Scene,
  killFor: KillFor,
) {
  if ((ctx.props.depthCharges?.length ?? 0) === 0) return;
  const dotGeom = new THREE.SphereGeometry(1.8, 8, 6);
  const dotMat = new THREE.MeshBasicMaterial({
    color: DEPTH_CHARGE_COLOR_NUM,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
  });
  const lineMat = new THREE.LineBasicMaterial({
    color: DEPTH_CHARGE_COLOR_NUM,
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
    depthTest: false,
  });
  for (const dc of ctx.props.depthCharges ?? []) {
    const dot = new THREE.Mesh(dotGeom, dotMat);
    const line = new THREE.Line(
      new THREE.BufferGeometry().setAttribute(
        "position",
        new THREE.BufferAttribute(new Float32Array(2 * 3), 3),
      ),
      lineMat,
    );
    line.renderOrder = 6; // over the sea film (5), under overlay rings (7)
    line.frustumCulled = false; // endpoints rewritten per tick
    dot.visible = false;
    line.visible = false;
    scene.add(dot);
    scene.add(line);
    ctx.depthCharges.push({
      t0: dc.time,
      endT: depthChargeEndT(dc.time, killFor(dc.ownerId, dc.shotId, dc.time, dc.time + DEPTH_CHARGE_LIFE_S + 1)?.time ?? null),
      x: dc.x,
      z: dc.z,
      dot,
      line,
    });
  }
}

/** Swap the primitive placeholders for the real game models (baked GLBs
 *  from scripts/model_convert/bake_planes.py). Each swap keeps driving the
 *  replacement exactly like the primitive it replaces. */
export function swapTracePropModels(
  ctx: MapInternals,
  scene: THREE.Scene,
  epoch: number,
) {
  // Swap the primitive placeholders for the real game models (baked GLBs
  // from scripts/model_convert/bake_planes.py). Each swap keeps driving
  // the replacement exactly like the primitive it replaces.
  const shellPropUrl = resolvePropModelUrl("shell");
  if (shellPropUrl) {
    for (const slot of ctx.shellTraceSlots) {
      buildPropMarker({ url: shellPropUrl, color: 0xffffff, axis: "y", targetLen: 4 })
        .then((g) => {
          if (epoch !== ctx.markerEpoch || !ctx.api.value?.scene) return;
          g.visible = slot.shell.visible;
          g.position.copy(slot.shell.position);
          g.quaternion.copy(slot.shell.quaternion);
          scene.add(g);
          scene.remove(slot.shell);
          slot.shell = g;
          ctx.api.value?.requestRender();
        })
        .catch(() => { /* keep the cone fallback */ });
    }
  }
  const torpedoPropUrl = resolvePropModelUrl("torpedo");
  if (torpedoPropUrl) {
    for (const tm of ctx.torpedoMeshes) {
      buildPropMarker({ url: torpedoPropUrl, color: 0xffffff, axis: "y", targetLen: 5, opacity: 1 })
        .then((g) => {
          if (epoch !== ctx.markerEpoch || !ctx.api.value?.scene) return;
          g.visible = tm.mesh.visible;
          g.position.copy(tm.mesh.position);
          g.quaternion.copy(tm.mesh.quaternion);
          scene.add(g);
          scene.remove(tm.mesh);
          tm.mesh = g;
          ctx.api.value?.requestRender();
        })
        .catch(() => { /* keep the capsule fallback */ });
    }
  }
}
