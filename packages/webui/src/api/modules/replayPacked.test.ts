/**
 * decodeReplayStreamPacked — the MessagePack leg of the replay-stream IPC
 * (see streams.rs read_replay_positions). Pins:
 *   - a packed stream round-trips into the exact TS shape the JSON leg
 *     produced (camelCase keys, numbers, optional families);
 *   - the defensive leaves fold accepts BOTH shapes the decoder could hand
 *     back (v3 ships a plain record; a Map folds into the same record).
 */
import { describe, expect, it } from "vitest";
import { encode as msgpackEncode } from "@msgpack/msgpack";
import { decodeReplayStreamPacked } from "./replay";

function pack(obj: unknown): ArrayBuffer {
  const u8 = msgpackEncode(obj);
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

describe("decodeReplayStreamPacked", () => {
  it("round-trips a representative stream into the JSON-leg shape", () => {
    const wire = {
      trajectories: [
        {
          entityId: 42,
          kind: { entityType: 2, vehicleId: 7, initialX: 1.5, initialY: 0, initialZ: -2.5 },
          samples: [
            { time: 1, entityId: 42, vehicleId: 7, x: 0.5, y: 0, z: -1.25, yaw: 0.25 },
          ],
          hpSamples: [{ time: 1, value: 42000 }],
        },
      ],
      recorderVehicleId: 42,
      // Depth-charge launches (E29) ride the same packed leg as torpedoes:
      // camelCase keys, the full per-charge field set.
      depthCharges: [
        {
          time: 38.5,
          ownerId: 42,
          paramsId: 4158636752,
          salvoId: 9,
          shotId: 3,
          x: 102.5,
          y: 0,
          z: -2048.25,
          dirX: 0,
          dirY: 0,
          dirZ: 1,
          armed: true,
        },
      ],
      // Plane-projectile bomb packs (E29) ride the same leg: camelCase
      // keys, the full per-pack header and nested per-bomb impacts.
      planeBombs: [
        {
          time: 120.5,
          bombParamsId: 4158636752,
          squadronId: 631854,
          x: 102.5,
          y: 30,
          z: -2048.25,
          fallTime: 6.5,
          timeLeft: 4,
          impacts: [
            { shotId: 0, x: 150, y: 5, z: -2100.5, planeIndex: 1 },
            { shotId: 1, x: 152, y: 6, z: -2102.5, planeIndex: 2 },
          ],
        },
      ],
      leaves: { "42": 55.5 },
    };
    const out = decodeReplayStreamPacked(pack(wire));
    expect(out.trajectories.length).toBe(1);
    const traj = out.trajectories[0]!;
    expect(traj.kind?.entityType).toBe(2);
    expect(traj.hpSamples?.[0]?.value).toBe(42000);
    expect(out.recorderVehicleId).toBe(42);
    // Both legs must agree on the leaves record shape consumers index into.
    expect(out.leaves).toEqual({ "42": 55.5 });
    // The depth-charge pack survives the msgpack leg field-for-field.
    expect(out.depthCharges?.length).toBe(1);
    const dc = out.depthCharges![0]!;
    expect(dc.ownerId).toBe(42);
    expect(dc.salvoId).toBe(9);
    expect(dc.shotId).toBe(3);
    expect(dc.paramsId).toBe(4158636752);
    expect(dc.x).toBeCloseTo(102.5, 5);
    expect(dc.z).toBeCloseTo(-2048.25, 5);
    expect(dc.dirZ).toBe(1);
    expect(dc.armed).toBe(true);
    // The plane-bomb pack survives the msgpack leg field-for-field, incl.
    // the nested impact list.
    expect(out.planeBombs?.length).toBe(1);
    const pb = out.planeBombs![0]!;
    expect(pb.time).toBeCloseTo(120.5, 5);
    expect(pb.bombParamsId).toBe(4158636752);
    expect(pb.squadronId).toBe(631854);
    expect(pb.x).toBeCloseTo(102.5, 5);
    expect(pb.y).toBeCloseTo(30, 5);
    expect(pb.z).toBeCloseTo(-2048.25, 5);
    expect(pb.fallTime).toBeCloseTo(6.5, 5);
    expect(pb.timeLeft).toBe(4);
    expect(pb.impacts.length).toBe(2);
    expect(pb.impacts[0]!.shotId).toBe(0);
    expect(pb.impacts[0]!.x).toBeCloseTo(150, 5);
    expect(pb.impacts[0]!.z).toBeCloseTo(-2100.5, 5);
    expect(pb.impacts[0]!.planeIndex).toBe(1);
    expect(pb.impacts[1]!.shotId).toBe(1);
    expect(pb.impacts[1]!.y).toBeCloseTo(6, 5);
    expect(pb.impacts[1]!.planeIndex).toBe(2);
  });

  it("keeps the defensive leaves fold a no-op for the v3 record shape", () => {
    // The wire always carries STRING keys now (Rust leaves_string_keys);
    // v3 decodes those into the plain record below. Integer-keyed msgpack
    // maps decode to {} in v3 (entries dropped), which is exactly why the
    // Rust side stringifies — this pins that the fold does not disturb the
    // healthy path.
    const out = decodeReplayStreamPacked(
      pack({ trajectories: [], leaves: { "7": 1.5, "42": 55.5 } }),
    );
    expect(out.leaves).toEqual({ "7": 1.5, "42": 55.5 });
  });
});
