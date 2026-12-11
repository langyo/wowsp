/** Unit tests for the below-hull combat status rows heuristics. */
import { describe, expect, it } from "vitest";
import {
  buildShipStatusIndex,
  shipStatusAt,
  type ShellImpact,
  type ShipStatusSource,
} from "./shipStatusModel";
import { fmtSecs } from "./HoloShipStatus";
import type { EntityTrajectory, ShellLaunchEvent, TorpedoLaunch } from "@/api";
import { fakeAs } from "@/test-utils/fakes";

const launch = (
  time: number,
  ownerId: number,
  paramsId = 0,
): ShellLaunchEvent =>
  fakeAs<ShellLaunchEvent>({
    time,
    ownerId,
    paramsId,
    salvoId: 0,
    shotId: 0,
    x: 0,
    y: 0,
    z: 0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    serverTimeLeft: 0,
    speed: 0,
    gunBarrelId: 0,
  });

const torpLaunch = (
  time: number,
  ownerId: number,
  pos?: { x?: number; z?: number },
): TorpedoLaunch =>
  fakeAs<TorpedoLaunch>({
    time,
    ownerId,
    paramsId: 0,
    salvoId: 0,
    shotId: 0,
    x: pos?.x ?? 0,
    y: 0,
    z: pos?.z ?? 0,
    dirX: 1,
    dirY: 0,
    dirZ: 0,
    armed: true,
  });

/** Minimal ship trajectory: entityType 2 with a straight-line sample run. */
const ship = (
  entityId: number,
  opts?: {
    hp?: { time: number; value: number }[];
    x?: number;
    death?: number;
  },
): EntityTrajectory => {
  const x = opts?.x ?? 0;
  return {
    entityId,
    samples: [
      { time: 0, entityId, vehicleId: 0, x, y: 0, z: 0, yaw: 0 },
      { time: 600, entityId, vehicleId: 0, x, y: 0, z: 0, yaw: 0 },
    ],
    kind: {
      entityType: 2,
      vehicleId: 0,
      initialX: x,
      initialY: 0,
      initialZ: 0,
      creationTime: 0,
    },
    hpSamples: opts?.hp,
    deathTime: opts?.death,
  };
};

const src = (over: Partial<ShipStatusSource>): ShipStatusSource => ({
  trajectories: [],
  shellLaunches: [],
  torpedoes: [],
  shellImpacts: [],
  torpImpacts: [],
  smokes: [],
  ...over,
});

const impact = (over: Partial<ShellImpact>): ShellImpact => ({
  t: 10,
  x: 0,
  z: 0,
  ownerId: 99,
  ammo: "HE",
  ...over,
});

describe("fighter-patrol cover under the hull", () => {
  it("shows a ward chip while the fighter's patrol window is open", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(7)],
        wards: [{ time: 10, ownerId: 7, squadronId: 42, radius: 500 }],
        wardRemoves: [{ time: 40, planeId: 42 }],
      }),
    );
    const during = shipStatusAt(idx.get(7), 20);
    expect(during?.wards).toHaveLength(1);
    // Window is closed before the add and after the remove.
    expect(shipStatusAt(idx.get(7), 5)?.wards).toBeUndefined();
    expect(shipStatusAt(idx.get(7), 45)?.wards).toBeUndefined();
  });

  it("attributes the ward to the owning ship only", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(7), ship(8)],
        wards: [{ time: 10, ownerId: 7, squadronId: 42, radius: 500 }],
      }),
    );
    expect(shipStatusAt(idx.get(7), 20)?.wards).toHaveLength(1);
    expect(shipStatusAt(idx.get(8), 20)?.wards).toBeUndefined();
  });
});

describe("gun / torpedo salvo cooldowns", () => {
  it("shows a brief flash after a lone salvo (no reload info)", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1)],
        shellLaunches: [launch(100, 1)],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 100.5);
    expect(snap?.actions).toContainEqual(
      expect.objectContaining({ key: "gun", phase: "flash" }),
    );
    expect(idx.size).toBe(1);
  });

  it("renders a reload bar until the next salvo and hides it past the cap", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1)],
        shellLaunches: [launch(100, 1), launch(130, 1)],
      }),
    );
    const mid = shipStatusAt(idx.get(1), 115);
    expect(mid?.actions).toContainEqual(
      expect.objectContaining({ key: "gun", phase: "cooldown", secs: 15 }),
    );
    // Halfway through the reload → half the bar remaining.
    expect(mid?.actions[0].frac).toBeCloseTo(0.5, 1);
    // Past the flash the trailing salvo keeps at most ONE chip: its own
    // gap now projects the cooldown (≤ 1 covers the projected bar).
    expect(shipStatusAt(idx.get(1), 135)?.actions.length ?? 0).toBeLessThanOrEqual(1);
  });

  it("does not mistake air-dropped torpedoes for the ship's tubes", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1)],
        torpedoes: [torpLaunch(50, 77)],
      }),
    );
    expect(shipStatusAt(idx.get(1), 51)?.actions ?? []).toHaveLength(0);
  });

  it("carries each salvo's shell family for the gun tile icon", () => {
    // Real params ids from data/shell_types.json (203 mm HE / AP shells).
    const HE = 4292854768;
    const AP = 4293903344;
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1)],
        shellLaunches: [
          launch(100, 1, HE),
          launch(100.5, 1, HE), // same burst — one salvo
          launch(130, 1, AP),
        ],
      }),
    );
    // During the first salvo's flash AND its reload the tile stays HE.
    expect(shipStatusAt(idx.get(1), 100.3)?.actions).toContainEqual(
      expect.objectContaining({ key: "gun", ammo: "HE" }),
    );
    expect(shipStatusAt(idx.get(1), 115)?.actions).toContainEqual(
      expect.objectContaining({ key: "gun", ammo: "HE" }),
    );
    // The second salvo flips the sprite.
    expect(shipStatusAt(idx.get(1), 130.5)?.actions).toContainEqual(
      expect.objectContaining({ key: "gun", ammo: "AP" }),
    );
  });
});

describe("hit pills", () => {
  it("shows shell ammo + damage for an impact that dropped HP", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 9, value: 20000 },
              { time: 10.5, value: 17400 },
            ],
          }),
        ],
        shellImpacts: [impact({ t: 10, x: 0, z: 0, ownerId: 99, ammo: "AP" })],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 10.6);
    expect(snap?.hits).toHaveLength(1);
    expect(snap?.hits[0]).toMatchObject({
      kind: "shell",
      ammo: "AP",
      dmg: 2600,
      count: 1,
      sourceId: 99,
      t: 10,
    });
  });

  it("stays silent for splashes that took no HP", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1, { hp: [{ time: 0, value: 20000 }] })],
        shellImpacts: [impact({ t: 10 })],
      }),
    );
    expect(shipStatusAt(idx.get(1), 10.5)?.hits ?? []).toHaveLength(0);
  });

  it("does not attribute a ship's own impacts to itself", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 9, value: 20000 },
              { time: 10.5, value: 17400 },
            ],
          }),
        ],
        shellImpacts: [impact({ ownerId: 1 })],
      }),
    );
    expect(shipStatusAt(idx.get(1), 10.5)?.hits ?? []).toHaveLength(0);
  });

  it("splits two simultaneous impacts without double-counting drops", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 9, value: 20000 },
              { time: 10.2, value: 18500 },
              { time: 10.6, value: 17000 },
            ],
          }),
        ],
        shellImpacts: [
          impact({ t: 10.1, ammo: "HE" }),
          impact({ t: 10.5, ammo: "AP" }),
        ],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 10.7);
    expect(snap?.hits).toHaveLength(2);
    const total = snap!.hits.reduce((s, h) => s + h.dmg, 0);
    expect(total).toBe(3000);
  });
});

describe("hit pills merge by damage source", () => {
  it("merges one attacker's same-ammo hits into one pill with summed damage + count", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 9, value: 20000 },
              { time: 10.2, value: 18500 }, // 1500
              { time: 10.6, value: 17600 }, // 900
            ],
          }),
        ],
        shellImpacts: [
          impact({ t: 10.1, ammo: "HE", ownerId: 99 }),
          impact({ t: 10.5, ammo: "HE", ownerId: 99 }),
        ],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 10.7);
    expect(snap?.hits).toHaveLength(1);
    expect(snap?.hits[0]).toMatchObject({
      kind: "shell",
      ammo: "HE",
      sourceId: 99,
      dmg: 2400,
      count: 2,
      t: 10.5,
    });
  });

  it("keeps a different attacker as a separate pill", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 9, value: 20000 },
              { time: 10.2, value: 18500 },
              { time: 10.6, value: 17600 },
            ],
          }),
        ],
        shellImpacts: [
          impact({ t: 10.1, ammo: "HE", ownerId: 99 }),
          impact({ t: 10.5, ammo: "HE", ownerId: 88 }),
        ],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 10.7);
    expect(snap?.hits).toHaveLength(2);
    // Newest impact first; each source keeps its own single-hit pill.
    expect(snap?.hits.map((h) => h.sourceId)).toEqual([88, 99]);
    expect(snap?.hits.map((h) => h.count)).toEqual([1, 1]);
    expect(snap?.hits.map((h) => h.dmg)).toEqual([900, 1500]);
  });

  it("keeps the same attacker's HE and AP as separate sources", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 9, value: 20000 },
              { time: 10.2, value: 18500 },
              { time: 10.6, value: 17600 },
            ],
          }),
        ],
        shellImpacts: [
          impact({ t: 10.1, ammo: "HE", ownerId: 99 }),
          impact({ t: 10.5, ammo: "AP", ownerId: 99 }),
        ],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 10.7);
    expect(snap?.hits).toHaveLength(2);
    expect(snap?.hits).toMatchObject([
      { sourceId: 99, ammo: "AP", count: 1, dmg: 900 },
      { sourceId: 99, ammo: "HE", count: 1, dmg: 1500 },
    ]);
  });

  it("shows only the newest HIT_CAP groups (old sources drop off)", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 0, value: 20000 },
              { time: 10.2, value: 19500 },
              { time: 10.5, value: 19000 },
              { time: 10.8, value: 18500 },
              { time: 11.1, value: 18000 },
            ],
          }),
        ],
        shellImpacts: [
          impact({ t: 10.1, ammo: "HE", ownerId: 11 }),
          impact({ t: 10.4, ammo: "HE", ownerId: 12 }),
          impact({ t: 10.7, ammo: "HE", ownerId: 13 }),
          impact({ t: 11.0, ammo: "HE", ownerId: 14 }),
        ],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 11.2);
    expect(snap?.hits).toHaveLength(3);
    expect(snap?.hits.map((h) => h.sourceId)).toEqual([14, 13, 12]);
  });

  it("stops merging a source once its impact leaves the display TTL", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 0, value: 20000 },
              { time: 10.2, value: 19000 },
              { time: 13.2, value: 18000 },
            ],
          }),
        ],
        shellImpacts: [
          impact({ t: 10, ammo: "HE", ownerId: 99 }),
          impact({ t: 13, ammo: "HE", ownerId: 99 }),
        ],
      }),
    );
    // Both impacts are the same source, but the first is 3.3 s old: only
    // the fresh hit shows (not a merged dmg of 2000).
    const snap = shipStatusAt(idx.get(1), 13.3);
    expect(snap?.hits).toHaveLength(1);
    expect(snap?.hits[0]).toMatchObject({ sourceId: 99, dmg: 1000, count: 1, t: 13 });
  });
});

describe("damage-over-time chips", () => {
  it("counts a fire down from the class base (30 s), not the observed span", () => {
    const hp = [{ time: 0, value: 20000 }];
    for (let i = 0; i < 10; i++) {
      hp.push({ time: 20 + i, value: 20000 - (i + 1) * 150 });
    }
    const idx = buildShipStatusIndex(
      src({ trajectories: [ship(1, { hp })] }),
    );
    // Ignited at t=20, class-less ship → 30 s base: at t=25 that's 25 s
    // left (the old behaviour read 5 s — the observed burn length).
    const snap = shipStatusAt(idx.get(1), 25);
    expect(snap?.dots).toContainEqual({ key: "fire", secs: 25, frac: 25 / 30 });
  });

  it("classifies ticks against the arena build health, not the late-spotted stream peak", () => {
    // First observed at 6000/40000 after taking damage elsewhere: against
    // the stream peak every 500-HP burn tick reads as a shell hit and the
    // fire never lights; the authoritative total keeps it a DoT tick.
    const hp = [{ time: 0, value: 6000 }];
    for (let i = 0; i < 5; i++) {
      hp.push({ time: 40 + i, value: 6000 - (i + 1) * 500 });
    }
    const byPeak = buildShipStatusIndex(src({ trajectories: [ship(1, { hp })] }));
    expect(shipStatusAt(byPeak.get(1), 44)?.dots ?? []).toHaveLength(0);
    const byArena = buildShipStatusIndex(
      src({
        trajectories: [ship(1, { hp })],
        maxHpByEntity: new Map([[1, 40000]]),
      }),
    );
    expect(shipStatusAt(byArena.get(1), 44)?.dots).toContainEqual(
      expect.objectContaining({ key: "fire" }),
    );
  });

  it("uses the 60 s fire base for battleships, carriers and hybrids", () => {
    const hp = [{ time: 0, value: 60000 }];
    for (let i = 0; i < 13; i++) {
      hp.push({ time: 100 + i, value: 60000 - (i + 1) * 150 });
    }
    for (const type of ["Battleship", "AirCarrier", "Auxiliary"]) {
      const idx = buildShipStatusIndex(
        src({
          trajectories: [ship(1, { hp })],
          shipTypes: new Map([[1, type]]),
        }),
      );
      const snap = shipStatusAt(idx.get(1), 110);
      expect(snap?.dots).toContainEqual(
        expect.objectContaining({ key: "fire", secs: 50 }),
      );
    }
  });

  it("uses the 30 s flood base for carriers and submarines", () => {
    const hp = [{ time: 0, value: 20000 }];
    for (let i = 0; i < 8; i++) {
      hp.push({ time: 30 + i, value: 20000 - (i + 1) * 200 });
    }
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1, { hp })],
        torpImpacts: [{ t: 28, x: 0, z: 0, ownerId: 99 }],
        shipTypes: new Map([[1, "AirCarrier"]]),
      }),
    );
    expect(shipStatusAt(idx.get(1), 32)?.dots).toContainEqual(
      expect.objectContaining({ key: "flood", secs: 28 }),
    );
  });

  it("re-anchors chained fires instead of vanishing at the base boundary", () => {
    const hp = [{ time: 0, value: 40000 }];
    for (let i = 0; i < 60; i++) {
      hp.push({ time: 20 + i, value: 40000 - (i + 1) * 150 });
    }
    const idx = buildShipStatusIndex(src({ trajectories: [ship(1, { hp })] }));
    // One continuous tick run from t=20 (base 30): the second ignition
    // anchors at t=50, so the chip must still show at t=55 — counting its
    // own fresh 30 s (25 left), not the dead first window.
    const late = shipStatusAt(idx.get(1), 55);
    expect(late?.dots).toContainEqual(expect.objectContaining({ key: "fire" }));
    expect(late?.dots[0].secs).toBeCloseTo(25, 5);
  });

  it("ends the chip when the ticks fall silent (early DCP)", () => {
    const hp = [
      { time: 0, value: 20000 },
      { time: 20, value: 19850 },
      { time: 21, value: 19700 },
      { time: 22, value: 19550 },
    ];
    const idx = buildShipStatusIndex(src({ trajectories: [ship(1, { hp })] }));
    // Still inside the tick-gap grace after the last tick → counting.
    expect(shipStatusAt(idx.get(1), 23)?.dots).toContainEqual(
      expect.objectContaining({ key: "fire" }),
    );
    // Ticks silent past the gap → extinguished, chip gone (even though the
    // 30 s base hasn't elapsed).
    expect(shipStatusAt(idx.get(1), 27)?.dots ?? []).toHaveLength(0);
  });

  it("keeps fractional seconds for the sub-ten tail of a burn", () => {
    const hp = [{ time: 0, value: 20000 }];
    for (let i = 0; i < 24; i++) {
      hp.push({ time: 100 + i, value: 20000 - (i + 1) * 150 });
    }
    const idx = buildShipStatusIndex(src({ trajectories: [ship(1, { hp })] }));
    const snap = shipStatusAt(idx.get(1), 121.7);
    expect(snap?.dots[0].secs).toBeCloseTo(8.3, 2);
  });

  it("arms flooding after a nearby torpedo detonation", () => {
    const hp = [{ time: 0, value: 20000 }];
    for (let i = 0; i < 8; i++) {
      hp.push({ time: 30 + i, value: 20000 - (i + 1) * 200 });
    }
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1, { hp })],
        torpImpacts: [{ t: 28, x: 0, z: 0, ownerId: 99 }],
      }),
    );
    expect(shipStatusAt(idx.get(1), 32)?.dots).toContainEqual(
      expect.objectContaining({ key: "flood", secs: 38 }),
    );
  });

  it("keeps a burn labelled fire when the torpedo lands on someone else", () => {
    const hp = [{ time: 0, value: 20000 }];
    for (let i = 0; i < 8; i++) {
      hp.push({ time: 30 + i, value: 20000 - (i + 1) * 200 });
    }
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1, { hp, x: 0 })],
        // Same arming window, but the fish connected 5 km away.
        torpImpacts: [{ t: 28, x: 5000, z: 0, ownerId: 99 }],
      }),
    );
    expect(shipStatusAt(idx.get(1), 32)?.dots).toContainEqual(
      expect.objectContaining({ key: "fire" }),
    );
  });

  it("ignores lone small drops (one-off damage, not a burn)", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 0, value: 20000 },
              { time: 10, value: 19900 },
            ],
          }),
        ],
      }),
    );
    expect(shipStatusAt(idx.get(1), 12)?.dots ?? []).toHaveLength(0);
  });
});

describe("fmtSecs", () => {
  it("shows one decimal below ten seconds, whole seconds above", () => {
    expect(fmtSecs(8.34)).toBe("8.3");
    expect(fmtSecs(9.94)).toBe("9.9");
    // Threshold at 9.95: rounding must never print "10.0" below "10".
    expect(fmtSecs(9.95)).toBe("10");
    expect(fmtSecs(10)).toBe("10");
    expect(fmtSecs(15.2)).toBe("16");
    expect(fmtSecs(60)).toBe("60");
  });
});

describe("smoke + repair attribution", () => {
  it("joins a smoke cluster to the nearest ship and shows its lifetime", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1, { x: 0 })],
        smokes: [{ t0: 40, endT: 130, x: 50, z: 0 }],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 50);
    expect(snap?.actions).toContainEqual(
      expect.objectContaining({ key: "smoke", phase: "active" }),
    );
    // Halfway through the 90 s lifetime → ~80 s left.
    expect(snap?.actions[0].secs).toBe(80);
  });

  it("marks HP-rise spans as repair windows", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [
          ship(1, {
            hp: [
              { time: 0, value: 10000 },
              { time: 60, value: 9500 },
              { time: 61, value: 9800 },
              { time: 62, value: 10100 },
              { time: 64, value: 10150 },
            ],
          }),
        ],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 61.5);
    expect(snap?.actions).toContainEqual(
      expect.objectContaining({ key: "repair", phase: "active" }),
    );
  });
});

describe("submarine per-room torpedo chips (bow / stern)", () => {
  /** The test ship sits at the origin facing +z (yaw 0 — the stream
   *  heading unit vector is (sin yaw, cos yaw)), so a fish spawning at
   *  z=+30 rides the bow tubes and z=-25 the stern tubes. Two salvos per
   *  room establish the 60 s gap the reload projection reads. */
  const ROOMS_SRC = () =>
    src({
      trajectories: [ship(7)],
      shipTypes: new Map([[7, "Submarine"]]),
      torpedoes: [
        torpLaunch(10, 7, { z: 30 }),
        torpLaunch(70, 7, { z: 30 }),
        torpLaunch(40, 7, { z: -25 }),
        torpLaunch(100, 7, { z: -25 }),
      ],
    });

  it("splits both tube rooms into their own numbered cooldown chips", () => {
    const idx = buildShipStatusIndex(ROOMS_SRC());
    // t=80: bow drains toward its next salvo (70+60−80 = 50 s left),
    // stern toward 100 (20 s left) — both tiles show at once, bow first.
    const mid = shipStatusAt(idx.get(7), 80);
    const torps = mid?.actions.filter((a) => a.key === "torp") ?? [];
    expect(torps).toHaveLength(2);
    expect(torps[0]).toMatchObject({ tube: 1, phase: "cooldown", secs: 50 });
    expect(torps[1]).toMatchObject({ tube: 2, phase: "cooldown", secs: 20 });
  });

  it("flashes and cools each room on its own clock", () => {
    const idx = buildShipStatusIndex(ROOMS_SRC());
    // t=71: the bow just re-fired (flash), the stern is still mid-reload.
    const snap = shipStatusAt(idx.get(7), 71);
    const torps = snap?.actions.filter((a) => a.key === "torp") ?? [];
    expect(torps).toHaveLength(2);
    expect(torps[0]).toMatchObject({ tube: 1, phase: "flash" });
    expect(torps[1]).toMatchObject({ tube: 2, phase: "cooldown" });
  });

  it("keeps the merged single chip when only one room ever fired", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(7)],
        shipTypes: new Map([[7, "Submarine"]]),
        torpedoes: [torpLaunch(10, 7, { z: 30 }), torpLaunch(70, 7, { z: 30 })],
      }),
    );
    const mid = shipStatusAt(idx.get(7), 80);
    const torps = mid?.actions.filter((a) => a.key === "torp") ?? [];
    expect(torps).toHaveLength(1);
    expect(torps[0].tube).toBeUndefined();
    expect(torps[0].phase).toBe("cooldown");
  });

  it("never splits surface ships even with two-sided spawn offsets", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(7)],
        shipTypes: new Map([[7, "Destroyer"]]),
        torpedoes: [
          torpLaunch(10, 7, { z: 30 }),
          torpLaunch(40, 7, { z: -25 }),
        ],
      }),
    );
    const mid = shipStatusAt(idx.get(7), 50);
    const torps = mid?.actions.filter((a) => a.key === "torp") ?? [];
    expect(torps).toHaveLength(1);
    expect(torps[0].tube).toBeUndefined();
  });
});

describe("per-weapon reload caps and trailing projection", () => {
  it("shows a long DD torpedo reload the gun cap used to hide", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1)],
        torpedoes: [torpLaunch(100, 1), torpLaunch(190, 1)],
      }),
    );
    const mid = shipStatusAt(idx.get(1), 150);
    expect(mid?.actions).toContainEqual(
      expect.objectContaining({ key: "torp", phase: "cooldown", secs: 40 }),
    );
    expect(mid?.actions[0].frac).toBeCloseTo(40 / 90, 3);
  });

  it("keeps draining the reload after the trailing salvo from the ship's own gaps", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1)],
        shellLaunches: [launch(40, 1), launch(70, 1)],
      }),
    );
    // Last salvo fired at 70; the observed 30 s gap projects the reload —
    // 5 s later the bar still drains with 25 s left (it used to vanish).
    expect(shipStatusAt(idx.get(1), 75)?.actions).toContainEqual(
      expect.objectContaining({ key: "gun", phase: "cooldown", secs: 25 }),
    );
    // Past the projected reload the chip is gone again.
    expect(shipStatusAt(idx.get(1), 101)?.actions ?? []).toHaveLength(0);
  });

  it("does not project a reload for a ship's first-ever salvo", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1)],
        shellLaunches: [launch(100, 1)],
      }),
    );
    expect(shipStatusAt(idx.get(1), 105)?.actions ?? []).toHaveLength(0);
  });
});

describe("smoke attribution follows the laying ship", () => {
  /** A smoker steaming down the +x line: x = 100·t. Sample gaps stay
   *  under UNSEEN_GAP_S (4 s) so sampleAt interpolates instead of
   *  freezing at the last known pose. */
  const mover: EntityTrajectory = {
    entityId: 1,
    samples: Array.from({ length: 16 }, (_, i) => ({
      time: i * 2,
      entityId: 1,
      vehicleId: 0,
      x: i * 200,
      y: 0,
      z: 0,
      yaw: 0,
    })),
    kind: {
      entityType: 2,
      vehicleId: 0,
      initialX: 0,
      initialY: 0,
      initialZ: 0,
      creationTime: 0,
    },
  };

  it("keeps the chip on a smoker that steamed away from its first puff", () => {
    // Two per-entity seeds on the ship's own track. The OLD cluster-anchor
    // join measured the second seed against the FIRST puff (1000 m away —
    // past the 400 m reach) and dropped its window; per-entity attribution
    // joins each seed where it spawned.
    const idx = buildShipStatusIndex(
      src({
        trajectories: [mover],
        smokes: [
          { t0: 10, endT: 100, x: 1000, z: 0 },
          { t0: 20, endT: 110, x: 2000, z: 0 },
        ],
      }),
    );
    const snap = shipStatusAt(idx.get(1), 25);
    expect(snap?.actions).toContainEqual(
      expect.objectContaining({ key: "smoke", phase: "active" }),
    );
    // The touching windows merged into one chip ending at the later entity.
    expect(snap?.actions[0].secs).toBe(85);
  });

  it("stays unattributed when no ship is near any seed", () => {
    const idx = buildShipStatusIndex(
      src({
        trajectories: [ship(1, { x: 0 })],
        smokes: [{ t0: 10, endT: 100, x: 5000, z: 0 }],
      }),
    );
    expect(shipStatusAt(idx.get(1), 25)?.actions ?? []).toHaveLength(0);
  });
});
