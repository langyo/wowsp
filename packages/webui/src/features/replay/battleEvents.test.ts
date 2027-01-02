/** Tests for the notable battle-event derivation (battleEvents): the zone
 *  ownership walk (capture vs flip vs dedup vs pre-birth skip), the
 *  notable-sink filter (carrier / tier-XI battleship only, class-exact),
 *  the recorder-relative side attribution and the unknown-team fallbacks.
 *  Fixtures mirror the real wire shape (EntityTrajectory + kind +
 *  capSamples in thousandths). */
import { describe, expect, it } from "vitest";

import type { EntityTrajectory } from "@/api";
import { battleEventsOf, type BattleEventSource } from "./battleEvents";

function zoneTraj(over: Partial<EntityTrajectory> = {}): EntityTrajectory {
  return {
    kind: {
      creationTime: -1,
      entityType: 14,
      initialTeam: -1,
      controlPointIndex: 0,
      initialX: 0,
      initialY: 0,
      initialZ: 0,
      vehicleId: 100,
    },
    entityId: 100,
    samples: [],
    ...over,
  } as EntityTrajectory;
}

function shipTraj(over: Partial<EntityTrajectory> = {}): EntityTrajectory {
  return {
    entityId: 1,
    kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 1, shipId: 10 },
    deathTime: 300,
    samples: [],
    ...over,
  } as EntityTrajectory;
}

function src(over: Partial<BattleEventSource> = {}): BattleEventSource {
  return {
    trajectories: [],
    arenaPlayers: [
      { entityId: 1, teamId: 0, isSelf: true, shipParamsId: 10 },
      { entityId: 2, teamId: 1, shipParamsId: 20 },
    ],
    selfTeam: 0,
    ...over,
  };
}

describe("battleEventsOf — zone ownership", () => {
  it("emits capture for the first owner of a neutral zone and flips after", () => {
    const source = src({
      trajectories: [
        zoneTraj({
          kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: 1, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 },
          capSamples: [
            { time: 120, value: 0 },
            { time: 300, value: 1 },
            { time: 500, value: 0 },
          ],
        }),
      ],
    });
    const events = battleEventsOf(source);
    expect(events).toEqual([
      { t: 120, kind: "capture", side: "self", zone: "B" },
      { t: 300, kind: "flip", side: "enemy", zone: "B" },
      { t: 500, kind: "flip", side: "self", zone: "B" },
    ]);
  });

  it("emits nothing for a zone held from match start (no samples)", () => {
    const source = src({
      trajectories: [
        zoneTraj({
          kind: { creationTime: -1, entityType: 14, initialTeam: 0, controlPointIndex: 0, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 },
        }),
      ],
    });
    expect(battleEventsOf(source)).toEqual([]);
  });

  it("dedups repeated ownership samples (no echo events)", () => {
    // Consecutive samples naming the SAME slot are echoes, not events:
    // the dedup guard must collapse them into one capture.
    const source = src({
      trajectories: [
        zoneTraj({
          capSamples: [
            { time: 120, value: 0 },
            { time: 150, value: 0 },
            { time: 180, value: 0 },
            { time: 300, value: 1 },
            { time: 330, value: 1 },
          ],
        }),
      ],
    });
    const events = battleEventsOf(source);
    expect(events).toEqual([
      { t: 120, kind: "capture", side: "self", zone: "A" },
      { t: 300, kind: "flip", side: "enemy", zone: "A" },
    ]);
  });

  it("drops junk ownership values and samples before a mid-battle zone spawn", () => {
    const source = src({
      trajectories: [
        zoneTraj({
          kind: { creationTime: 90, entityType: 14, initialTeam: -1, controlPointIndex: 0, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 },
          capSamples: [
            { time: 10, value: 0 },
            { time: 95, value: 7 },
            { time: 120, value: 1 },
          ],
        }),
      ],
    });
    const events = battleEventsOf(source);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ t: 120, kind: "capture", side: "enemy", zone: "A" });
  });

  it("letters zones by control point index, not encounter order", () => {
    const source = src({
      trajectories: [
        zoneTraj({ entityId: 300, kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 300 }, capSamples: [{ time: 60, value: 0 }] }),
        zoneTraj({ entityId: 100, kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: 0, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 }, capSamples: [{ time: 60, value: 1 }] }),
      ],
    });
    const events = battleEventsOf(source);
    expect(events.map((e) => e.zone)).toEqual(["A", "C"]);
    // zone A flipped to the enemy slot, zone C to the own slot.
    expect(events.map((e) => e.side)).toEqual(["enemy", "self"]);
  });

  it("treats the seeded initial team as the owner, not a capture event", () => {
    // A zone the own side holds from match start never samples its seed;
    // the seeded owner state is what makes the later enemy push read as a
    // FLIP, not a capture (one mutation away: seeding to null).
    const source = src({
      trajectories: [
        zoneTraj({
          kind: { creationTime: -1, entityType: 14, initialTeam: 0, controlPointIndex: 0, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 },
          capSamples: [
            { time: 120, value: 0 },
            { time: 300, value: 1 },
          ],
        }),
      ],
    });
    expect(battleEventsOf(source)).toEqual([
      { t: 300, kind: "flip", side: "enemy", zone: "A" },
    ]);
  });

  it("never lets a strike zone's health pool steal a fallback letter", () => {
    // Old replays carry no point index: letters fall back to the position
    // over the map's OWN capture-point classifier (capZones.isCaptureZone)
    // — a strike target's decaying health stream (high start, monotonic to
    // zero) must not join the list or the letters diverge from the rings.
    const source = src({
      trajectories: [
        {
          ...zoneTraj({
            entityId: 50,
            kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: undefined, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 50 },
          }),
          capProgress: [
            { time: 10, value: 1200 },
            { time: 30, value: 800 },
            { time: 60, value: 0 },
          ],
        },
        zoneTraj({
          entityId: 100,
          kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: undefined, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 },
          capSamples: [{ time: 90, value: 0 }],
        }),
      ],
    });
    expect(battleEventsOf(source)).toEqual([
      { t: 90, kind: "capture", side: "self", zone: "A" },
    ]);
  });

  it("ignores property-0 samples riding non-zone entities", () => {
    // The decoder writes capSamples for ANY entity's property-0 stream —
    // the entity-type gate (13/14, the map's own ring-list gate) is what
    // keeps a stray vehicle sample from stealing a fallback letter or
    // faking a capture dot.
    const source = src({
      trajectories: [
        {
          ...shipTraj({ entityId: 40, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 40, shipId: 10 } }),
          capSamples: [{ time: 60, value: 0 }],
        },
        zoneTraj({
          entityId: 100,
          kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: undefined, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 },
          capSamples: [{ time: 90, value: 0 }],
        }),
      ],
    });
    expect(battleEventsOf(source)).toEqual([
      { t: 90, kind: "capture", side: "self", zone: "A" },
    ]);
  });

  it("letters past J without clamping, exactly like the map rings", () => {
    // capLetter has no J clamp — an 11-point layout keeps counting (K);
    // the old min(9, …) fork collapsed K onto J and diverged from the map.
    const trajectories = Array.from({ length: 11 }, (_, i) =>
      zoneTraj({
        entityId: 100 + i,
        kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: i, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 + i },
        capSamples: [{ time: 60, value: 1 }],
      }),
    );
    const events = battleEventsOf(src({ trajectories }));
    expect(events.map((e) => e.zone)).toEqual(
      Array.from({ length: 11 }, (_, i) => String.fromCharCode(65 + i)),
    );
  });

  it("resolves the side from the isSelf row when the stream omits selfTeam", () => {
    // Chain hop 2: no explicit side, but the roster carries the recorder's
    // isSelf row — the zone falls to the enemy slot, never to neutral.
    const source = src({
      selfTeam: null,
      trajectories: [zoneTraj({ capSamples: [{ time: 90, value: 1 }] })],
    });
    expect(battleEventsOf(source)).toEqual([
      { t: 90, kind: "capture", side: "enemy", zone: "A" },
    ]);
  });

  it("resolves the side from the recorder vehicle's roster row as the last hop", () => {
    // Chain hop 3 (the 2027-01-02 drift fix): a version-drifted arena
    // broadcast without an isSelf row still names the recorder's vehicle —
    // the same row the plots resolve their own side from.
    const source = src({
      selfTeam: null,
      recorderVehicleId: 9,
      arenaPlayers: [{ entityId: 9, teamId: 0, shipParamsId: 10 }],
      trajectories: [zoneTraj({ capSamples: [{ time: 90, value: 0 }] })],
    });
    expect(battleEventsOf(source)).toEqual([
      { t: 90, kind: "capture", side: "self", zone: "A" },
    ]);
  });
});

describe("battleEventsOf — notable sinkings", () => {
  // Real ids from the baked offline table (ship_names.json).
  const CV_ID = 3_256_858_064; // Orlov — tier X AirCarrier
  const SUPER_BB_ID = 3_247_388_368; // Satsuma (old) — tier XI Battleship
  const TIER8_BB_ID = 3_248_437_232; // tier VIII Battleship — NOT notable
  const CRUISER_ID = 3_247_355_344; // tier X Cruiser — NOT notable

  it("marks carrier and super-battleship sinks with recorder-relative sides", () => {
    const source = src({
      trajectories: [
        shipTraj({ entityId: 1, deathTime: 100, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 1, shipId: CV_ID } }),
        shipTraj({ entityId: 2, deathTime: 200, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 2, shipId: SUPER_BB_ID } }),
        shipTraj({ entityId: 3, deathTime: 300, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 3, shipId: CV_ID } }),
      ],
      arenaPlayers: [
        { entityId: 1, teamId: 0, isSelf: true, shipParamsId: CV_ID },
        { entityId: 2, teamId: 0, shipParamsId: SUPER_BB_ID },
        { entityId: 3, teamId: 1, shipParamsId: CV_ID },
      ],
    });
    const events = battleEventsOf(source);
    expect(events).toEqual([
      { t: 100, kind: "cv-sunk", side: "self" },
      { t: 200, kind: "super-bb-sunk", side: "self" },
      { t: 300, kind: "cv-sunk", side: "enemy" },
    ]);
  });

  it("never marks ordinary battleships or cruisers, even at tier X", () => {
    const source = src({
      trajectories: [
        shipTraj({ entityId: 1, deathTime: 100, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 1, shipId: TIER8_BB_ID } }),
        shipTraj({ entityId: 2, deathTime: 200, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 2, shipId: CRUISER_ID } }),
      ],
      arenaPlayers: [
        { entityId: 1, teamId: 0, shipParamsId: TIER8_BB_ID },
        { entityId: 2, teamId: 1, shipParamsId: CRUISER_ID },
      ],
    });
    expect(battleEventsOf(source)).toEqual([]);
  });

  it("never marks tier-XI super cruisers or destroyers as 超战 sinks", () => {
    // The offline DB has 23 tier-XI non-battleship hulls — tier alone would
    // sweep them in; the exact-class clause is what keeps 超战 = BB only.
    const SUPER_CRUISER_ID = 3_247_355_152;
    const SUPER_DESTROYER_ID = 3_360_569_040;
    const source = src({
      trajectories: [
        shipTraj({ entityId: 100, deathTime: 100, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100, shipId: SUPER_CRUISER_ID } }),
        shipTraj({ entityId: 200, deathTime: 200, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 200, shipId: SUPER_DESTROYER_ID } }),
      ],
      arenaPlayers: [
        { entityId: 100, teamId: 0, shipParamsId: SUPER_CRUISER_ID },
        { entityId: 200, teamId: 1, shipParamsId: SUPER_DESTROYER_ID },
      ],
    });
    expect(battleEventsOf(source)).toEqual([]);
  });

  it("stays silent on sinks of hulls the offline DB cannot classify", () => {
    const source = src({
      trajectories: [shipTraj({ entityId: 9, deathTime: 50, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 9, shipId: 999_999 } })],
      arenaPlayers: [{ entityId: 9, teamId: 1, shipParamsId: 999_999 }],
    });
    expect(battleEventsOf(source)).toEqual([]);
  });

  it("reads the neutral variant when neither side is derivable", () => {
    // An unjoinable broadcast: no isSelf row and the sunk hull unlisted —
    // both dots go neutral instead of guessing a side.
    const source = src({
      selfTeam: null,
      recorderVehicleId: null,
      arenaPlayers: [{ entityId: 2, teamId: 1, shipParamsId: CV_ID }],
      trajectories: [
        zoneTraj({ capSamples: [{ time: 90, value: 0 }] }),
        shipTraj({ entityId: 2, deathTime: 150, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 2, shipId: CV_ID } }),
      ],
    });
    expect(battleEventsOf(source)).toEqual([
      { t: 90, kind: "capture", side: "neutral", zone: "A" },
      { t: 150, kind: "cv-sunk", side: "neutral" },
    ]);
  });

  it("classifies a sink whose hull id only the arena broadcast carries", () => {
    // Version-drifted create state: no shipId on the kind — the roster
    // row's shipParamsId is what keeps the carrier marked.
    const source = src({
      trajectories: [
        shipTraj({ entityId: 2, deathTime: 120, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 2 } }),
      ],
      arenaPlayers: [
        { entityId: 1, teamId: 0, isSelf: true, shipParamsId: 10 },
        { entityId: 2, teamId: 1, shipParamsId: CV_ID },
      ],
    });
    expect(battleEventsOf(source)).toEqual([{ t: 120, kind: "cv-sunk", side: "enemy" }]);
  });

  it("reads the create packet's team when the arena broadcast omits the hull", () => {
    // Scripted operation waves spawn hulls the arena broadcast never lists;
    // the create state's teamId is the authoritative side then (the same
    // fallback the map's roster side reads).
    const source = src({
      trajectories: [
        shipTraj({ entityId: 30, deathTime: 140, kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 30, shipId: CV_ID, teamId: 1 } }),
      ],
      arenaPlayers: [{ entityId: 1, teamId: 0, isSelf: true, shipParamsId: 10 }],
    });
    expect(battleEventsOf(source)).toEqual([{ t: 140, kind: "cv-sunk", side: "enemy" }]);
  });
});
