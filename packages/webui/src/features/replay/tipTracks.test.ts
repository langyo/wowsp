import { describe, expect, it } from "vitest";

import type { StaticMoment } from "@/api";
import { shipTypeOf } from "@/utils/shipClass";

import {
  gridCellOf,
  mapSpaceIdOf,
  TIP_TRACK_WINDOW_S,
  tipTrackPlots,
  type ReplayTrackSource,
} from "./tipTracks";

/** A 1 km square map with the game's 10x10 grid semantics. */
const BOUNDS = { minX: 0, maxX: 1000, minZ: 0, maxZ: 1000 };

function sample(time: number, x: number, z: number, entityId = 1, yaw = 0) {
  return { time, entityId, vehicleId: entityId, x, y: 0, z, yaw };
}

function moment(t: number, enemyId?: number): StaticMoment {
  return {
    t,
    category: "missedOpportunity",
    weight: 1,
    hpFrac: null,
    speedKt: null,
    enemiesObserved: 1,
    nearestEnemy: enemyId == null ? null : { entityId: enemyId, distM: 9000, bearingRelRad: 0.5, inRange: true },
    fired: null,
    fireProb: null,
    moveSector: 0,
    advisedSector: 0,
    advisedProb: 0,
    inst: 0,
    fireAlignment: null,
    moveAlignment: 0,
    confidence: 1,
    hpLostWindow: null,
    hpFracAfter: null,
  };
}

function src(over: Partial<ReplayTrackSource> = {}): ReplayTrackSource {
  return {
    trajectories: [],
    arenaPlayers: [
      { entityId: 1, teamId: 0, isSelf: true },
      { entityId: 2, teamId: 0 },
      { entityId: 3, teamId: 1 },
    ],
    selfTeam: 0,
    recorderVehicleId: 1,
    mapName: "spaces/map_1",
    ...over,
  };
}

describe("tipTrackPlots", () => {
  it("slices each track to the 60 s window before the tip moment", () => {
    const source = src({
      trajectories: [
        { entityId: 1, samples: Array.from({ length: 31 }, (_, i) => sample(i * 10, i * 10, 0)) },
      ],
    });
    const plots = tipTrackPlots(source, [moment(100)], BOUNDS);
    expect(plots).toHaveLength(1);
    // Samples at 40..100 s only — 7 points, the pre-window half minute gone.
    expect(plots![0].tracks[0].points.map((p) => p.x)).toEqual([40, 50, 60, 70, 80, 90, 100]);
    expect(TIP_TRACK_WINDOW_S).toBe(60);
  });

  it("ends a track at the wreck and drops ships sunk before the window", () => {
    const source = src({
      trajectories: [
        { entityId: 1, samples: [sample(30, 0, 0), sample(60, 5, 0), sample(90, 10, 0)] },
        { entityId: 2, samples: [sample(40, 0, 50), sample(70, 5, 50), sample(95, 9, 50)], deathTime: 72 },
        { entityId: 3, samples: [sample(35, 0, 100), sample(80, 5, 100)], deathTime: 36 },
      ],
    });
    const plots = tipTrackPlots(source, [moment(100)], BOUNDS);
    const byId = new Map(plots![0].tracks.map((t) => [t.entityId, t]));
    // Own ship: only the in-window samples (t=30 predates the window).
    expect(byId.get(1)!.points).toEqual([{ x: 5, z: 0, yaw: 0 }, { x: 10, z: 0, yaw: 0 }]);
    // Entity 2: sunk at 72 s — drawn up to the wreck, never past it.
    expect(byId.get(2)!.points).toEqual([{ x: 0, z: 50, yaw: 0 }, { x: 5, z: 50, yaw: 0 }]);
    // Entity 3: sunk before the window opened (36 <= 40) — absent.
    expect(byId.has(3)).toBe(false);
  });

  it("resolves both teams' score at the tip moment from the timeline", () => {
    const source = src({
      scoreEvents: [
        { time: 40, teamId: 0, score: 990 },
        { time: 40, teamId: 1, score: 995 },
        { time: 80, teamId: 0, score: 960 },
        { time: 95, teamId: 1, score: 940 },
      ],
      teamWinScore: 1000,
    });
    // At t=100: the own team's last event is 80 (960), the enemy's 95 (940).
    const plots = tipTrackPlots(source, [moment(100)], BOUNDS);
    expect(plots![0].score).toEqual({ self: 960, enemy: 940, win: 1000 });
    // Before any score event landed there is nothing to read — the whole
    // row stays off (never a fabricated 0 : 0).
    const early = tipTrackPlots(source, [moment(20)], BOUNDS);
    expect(early![0].score).toBeNull();
    // Unknown recorder team (no explicit side AND no isSelf roster row):
    // the split is a guess — the readout stays null.
    const teamless = tipTrackPlots(
      src({
        selfTeam: null,
        recorderVehicleId: null,
        arenaPlayers: [
          { entityId: 1, teamId: 0 },
          { entityId: 2, teamId: 0 },
          { entityId: 3, teamId: 1 },
        ],
        scoreEvents: source.scoreEvents,
        teamWinScore: 1000,
      }),
      [moment(100)],
      BOUNDS,
    );
    expect(teamless![0].score).toBeNull();
    // No timeline at all (non-domination / unpinned version): null.
    expect(tipTrackPlots(src(), [moment(100)], BOUNDS)![0].score).toBeNull();
  });

  it("marks the own ship at the moment and the nearest enemy snapshot", () => {
    const source = src({
      trajectories: [
        { entityId: 1, samples: [sample(90, 100, 200), sample(100, 110, 210)] },
        { entityId: 3, samples: [sample(100, 400, 500)] },
      ],
    });
    const plots = tipTrackPlots(source, [moment(100, 3)], BOUNDS);
    expect(plots![0].marker).toEqual({ x: 110, z: 210, yaw: 0 });
    expect(plots![0].enemyMarker).toEqual({ x: 400, z: 500, yaw: 0 });
    expect(plots![0].tracks.map((t) => t.side).sort()).toEqual(["enemy", "self"]);
  });

  it("sides every rostered ship off the arena broadcast, isSelf too", () => {
    const source = src({ selfTeam: null, recorderVehicleId: null,
      trajectories: [
        { entityId: 1, samples: [sample(10, 0, 0)] },
        { entityId: 2, samples: [sample(10, 0, 0)] },
        { entityId: 3, samples: [sample(10, 0, 0)] },
      ] });
    const plots = tipTrackPlots(source, [moment(10)], BOUNDS);
    const byId = new Map(plots![0].tracks.map((t) => [t.entityId, t.side]));
    expect(byId.get(1)).toBe("self"); // isSelf, recorderVehicleId absent
    expect(byId.get(2)).toBe("ally");
    expect(byId.get(3)).toBe("enemy");
  });

  it("keeps only rostered ships when the broadcast exists, all otherwise", () => {
    const rostered = src({
      trajectories: [
        { entityId: 1, samples: [sample(10, 0, 0)] },
        { entityId: 99, samples: [sample(10, 0, 0)] },
      ] });
    expect(tipTrackPlots(rostered, [moment(10)], BOUNDS)![0].tracks).toHaveLength(1);
    const unrostered = src({ arenaPlayers: null,
      trajectories: [
        { entityId: 1, samples: [sample(10, 0, 0)] },
        { entityId: 99, samples: [sample(10, 0, 0)] },
      ] });
    expect(tipTrackPlots(unrostered, [moment(10)], BOUNDS)![0].tracks).toHaveLength(2);
  });

  it("uses the real map rect as the view when known, fits the window otherwise", () => {
    const source = src({
      trajectories: [{ entityId: 1, samples: [sample(50, 100, 100), sample(100, 200, 150)] }],
    });
    expect(tipTrackPlots(source, [moment(100)], BOUNDS)![0].view).toEqual(BOUNDS);
    const fitted = tipTrackPlots(source, [moment(100)], null)![0];
    expect(fitted.view.minX).toBeLessThan(100);
    expect(fitted.cell).toBeNull(); // a fitted box has no honest game grid
  });

  it("labels the marker with the game grid cell over the real bounds", () => {
    const source = src({
      trajectories: [{ entityId: 1, samples: [sample(100, 250, 750)] }],
    });
    // Column C (250/1000 -> 2), row 3 (north quarter -> (1000-750)/1000 = 2).
    expect(tipTrackPlots(source, [moment(100)], BOUNDS)![0].cell).toBe("C3");
  });

  it("returns null without source or tips, and strides long tracks", () => {
    expect(tipTrackPlots(null, [moment(10)], BOUNDS)).toBeNull();
    expect(tipTrackPlots(src(), [], BOUNDS)).toBeNull();
    const dense = src({
      trajectories: [{ entityId: 1, samples: Array.from({ length: 400 }, (_, i) => sample(i, i, 0)) }],
    });
    const drawn = tipTrackPlots(dense, [moment(200)], BOUNDS)![0].tracks[0].points;
    expect(drawn.length).toBeLessThanOrEqual(81);
    expect(drawn[drawn.length - 1]).toEqual({ x: 200, z: 0, yaw: 0 }); // endpoint kept
  });

  it("clamps the window at battle start and strides sub-second-dense tracks", () => {
    // t=30 clamps the window to [0, 30] — samples from 0 are kept.
    const clamp = src({
      trajectories: [{ entityId: 1, samples: [sample(0, 0, 0), sample(15, 1, 0), sample(30, 2, 0)] }],
    });
    expect(tipTrackPlots(clamp, [moment(30)], BOUNDS)![0].tracks[0]!.points.map((q) => q.x)).toEqual([0, 1, 2]);

    // 121 in-window samples at 0.5 s cadence stride down to the budget,
    // the endpoint kept — the stride branch actually runs.
    const dense = src({
      trajectories: [{
        entityId: 1,
        samples: Array.from({ length: 601 }, (_, i) => sample(i * 0.5, i * 0.5, 0)),
      }],
    });
    const drawn = tipTrackPlots(dense, [moment(300)], BOUNDS)![0].tracks[0]!.points;
    expect(drawn.length).toBeLessThanOrEqual(81);
    expect(drawn[drawn.length - 1]).toEqual({ x: 300, z: 0, yaw: 0 });
  });

  it("resolves each ship's class for the replay renderer's glyph", () => {
    const source = src({
      arenaPlayers: [
        { entityId: 1, teamId: 0, isSelf: true, shipParamsId: 4292851696 },
        { entityId: 2, teamId: 0 },
      ],
      trajectories: [
        { entityId: 1, samples: [sample(10, 0, 0)] },
        { entityId: 2, samples: [sample(10, 0, 0)] },
      ],
    });
    const tracks = tipTrackPlots(source, [moment(10)], BOUNDS)![0].tracks;
    const byId = new Map(tracks.map((tr) => [tr.entityId, tr.type]));
    expect(byId.get(1)).toBe(shipTypeOf(4292851696));
    expect(byId.get(1)).toBe("AirCarrier");
    expect(byId.get(2)).toBe(""); // no shipParamsId — the cruiser fallback
  });

  it("renders an empty plot when the window holds no samples", () => {
    const source = src({
      trajectories: [{ entityId: 1, samples: [sample(100, 10, 10), sample(110, 12, 10)] }],
    });
    const plot = tipTrackPlots(source, [moment(50)], BOUNDS)![0];
    expect(plot.tracks).toHaveLength(0);
    expect(plot.marker).toBeNull();
    expect(plot.enemyMarker).toBeNull();
  });

  it("derives the self team from the recorder entry and never drops its track", () => {
    const source = src({
      arenaPlayers: [
        { entityId: 1, teamId: 0 },
        { entityId: 2, teamId: 0 },
        { entityId: 3, teamId: 1 },
      ],
      selfTeam: null,
      trajectories: [
        { entityId: 1, samples: [sample(10, 0, 0)] },
        { entityId: 2, samples: [sample(10, 0, 0)] },
        { entityId: 3, samples: [sample(10, 0, 0)] },
      ],
    });
    const byId = new Map(tipTrackPlots(source, [moment(10)], BOUNDS)![0].tracks.map((t) => [t.entityId, t.side]));
    expect(byId.get(1)).toBe("self"); // pinned by the recorder's own row
    expect(byId.get(2)).toBe("ally");
    expect(byId.get(3)).toBe("enemy");

    // Roster join drift: the recorder's row is missing, its own track stays.
    const drift = src({
      arenaPlayers: [
        { entityId: 2, teamId: 0 },
        { entityId: 3, teamId: 1 },
      ],
      selfTeam: 0,
      trajectories: [
        { entityId: 1, samples: [sample(10, 0, 0)] },
        { entityId: 2, samples: [sample(10, 0, 0)] },
      ],
    });
    const driftTracks = tipTrackPlots(drift, [moment(10)], BOUNDS)![0].tracks;
    expect(driftTracks.map((t) => t.entityId).sort((a, b) => a - b)).toEqual([1, 2]);
    expect(driftTracks.find((t) => t.entityId === 1)!.side).toBe("self");
  });
});

describe("gridCellOf / mapSpaceIdOf", () => {
  it("pins the grid arithmetic edges", () => {
    expect(gridCellOf(0, 1000, BOUNDS)).toBe("A1");
    expect(gridCellOf(999, 0, BOUNDS)).toBe("J10");
    expect(gridCellOf(-5, 500, BOUNDS)).toBe("A6"); // clamped
    expect(gridCellOf(500, 500, { minX: 0, maxX: 0, minZ: 0, maxZ: 0 })).toBeNull();
  });

  it("strips the spaces/ prefix", () => {
    expect(mapSpaceIdOf("spaces/map_15_2")).toBe("map_15_2");
    expect(mapSpaceIdOf("MAP_22")).toBe("MAP_22");
    expect(mapSpaceIdOf(null)).toBeNull();
    expect(mapSpaceIdOf("")).toBeNull();
  });
});
