/**
 * Tests for the 点亮 / 灭点 sighting model (spotting.ts): the pure derivation
 * behind the replay view's yellow exclamation badge.
 *
 * Contract pinned here (user spec, 2026-12-11):
 *
 *  - an ENEMY is lit while its last position sample is still fresh (the
 *    recorder side's visibility), and the explicit E11 vision stream wins
 *    over that inference whenever it has an opinion;
 *  - an ALLY / the RECORDER is lit only inside a main-battery firing bloom —
 *    the game's 「开火后倒计时 20s」 rule — and that sighting carries the
 *    灭点 countdown;
 *  - only MAIN-battery shells from SHIP muzzles open a bloom: secondaries
 *    (barrel id ≥ 32) and aircraft ordnance (high muzzle) never do;
 *  - the barrels of one click group into ONE bloom starting at its first
 *    shell, and the badge's seconds round up (19.6 → 20, never a frozen 0).
 */
import { describe, expect, it } from "vitest";

import {
  FIRING_BLOOM_S,
  buildFiringBloomIndex,
  firingBloomAt,
  formatSpotRemain,
  indexVisionByEntity,
  isMainBatteryShell,
  spotStateAt,
} from "./spotting";
import { UNSEEN_GAP_S } from "./trajectoryMath";
import type { ShellLaunchEvent, VisionEvent } from "@/api";

/** One artillery shell; `y` and `gunBarrelId` are the two fields the
 *  main-battery cut reads, the rest is filler the model never touches. */
function shell(
  time: number,
  ownerId: number,
  opts: { y?: number; gunBarrelId?: number } = {},
): ShellLaunchEvent {
  return {
    time,
    ownerId,
    paramsId: 1,
    salvoId: 1,
    shotId: 1,
    x: 0,
    y: opts.y ?? 2,
    z: 0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    serverTimeLeft: 0,
    speed: 800,
    gunBarrelId: opts.gunBarrelId ?? 0,
  };
}

function vision(time: number, entityId: number, visible: boolean): VisionEvent {
  return { time, entityId, visible, packedData: visible ? 1 : 0x8000_0000 };
}

describe("main-battery cut", () => {
  it("accepts a ship gun and rejects secondaries and aircraft ordnance", () => {
    expect(isMainBatteryShell({ y: 2, gunBarrelId: 0 })).toBe(true);
    expect(isMainBatteryShell({ y: 2, gunBarrelId: 31 })).toBe(true);
    // Secondary battery / flak groups and the 0x7FFF sentinel.
    expect(isMainBatteryShell({ y: 2, gunBarrelId: 32 })).toBe(false);
    expect(isMainBatteryShell({ y: 2, gunBarrelId: 0x7fff })).toBe(false);
    // Aircraft ordnance: a high muzzle is never a ship's main battery.
    expect(isMainBatteryShell({ y: 40, gunBarrelId: 0 })).toBe(false);
  });
});

describe("buildFiringBloomIndex", () => {
  it("groups one click's barrels into a single 20 s bloom from the first shell", () => {
    const idx = buildFiringBloomIndex([
      shell(10, 7),
      shell(10.2, 7),
      shell(10.4, 7),
    ]);
    const blooms = idx.get(7)!;
    expect(blooms).toHaveLength(1);
    expect(blooms[0].t0).toBe(10);
    expect(blooms[0].t1).toBe(10 + FIRING_BLOOM_S);
  });

  it("keeps one click whole even when its packs trickle past a second", () => {
    // Sequential turret fire: packs 0.1-0.3 s apart, a broadside spread ~1.5 s
    // (fire_dataset.rs's evidence). All within SALVO_WINDOW_S of the burst
    // START, so still one bloom.
    const idx = buildFiringBloomIndex([
      shell(10, 7),
      shell(10.9, 7),
      shell(11.8, 7),
    ]);
    expect(idx.get(7)).toHaveLength(1);
    expect(idx.get(7)![0].t0).toBe(10);
  });

  it("restarts the countdown on rolling fire, one bloom per burst", () => {
    // One salvo every 2.5 s: with the window anchored at the burst start
    // these are four blooms, and the countdown restarts with each one -
    // the game's shot-timer behaviour.
    const idx = buildFiringBloomIndex([
      shell(10, 7),
      shell(12.5, 7),
      shell(15, 7),
      shell(17.5, 7),
    ]);
    expect(idx.get(7)!.map((b) => b.t0)).toEqual([10, 12.5, 15, 17.5]);
    const mid = spotStateAt({ role: "ally", t: 17.6, blooms: idx.get(7) });
    expect(mid.spot).toBe(true);
    // Counting down from the LATEST burst, not the first of the roll.
    expect(mid.remain).toBeCloseTo(FIRING_BLOOM_S - 0.1, 5);
  });

  it("opens a second bloom once the barrels clear the grouping window", () => {
    const idx = buildFiringBloomIndex([shell(10, 7), shell(40, 7)]);
    expect(idx.get(7)!.map((b) => b.t0)).toEqual([10, 40]);
  });

  it("keeps each owner's salvos apart even when they interleave in time", () => {
    const idx = buildFiringBloomIndex([
      shell(10, 7),
      shell(10.1, 9),
      shell(10.2, 7),
      shell(10.3, 9),
    ]);
    expect(idx.get(7)).toHaveLength(1);
    expect(idx.get(9)).toHaveLength(1);
    expect(idx.get(9)![0].t0).toBe(10.1);
  });

  it("ignores secondaries and aircraft ordnance entirely", () => {
    const idx = buildFiringBloomIndex([
      shell(10, 7, { gunBarrelId: 32 }),
      shell(12, 7, { y: 60 }),
    ]);
    expect(idx.size).toBe(0);
  });

  it("answers an empty index for a replay with no launch stream", () => {
    expect(buildFiringBloomIndex([]).size).toBe(0);
    expect(buildFiringBloomIndex(null).size).toBe(0);
    expect(buildFiringBloomIndex(undefined).size).toBe(0);
  });
});

describe("firingBloomAt", () => {
  const blooms = buildFiringBloomIndex([shell(10, 7)]).get(7);

  it("holds the bloom for the full exposure window", () => {
    expect(firingBloomAt(blooms, 9.9)).toBeNull();
    expect(firingBloomAt(blooms, 10)?.t0).toBe(10);
    expect(firingBloomAt(blooms, 29.9)?.t0).toBe(10);
    expect(firingBloomAt(blooms, 30)).toBeNull();
  });

  it("reads a missing bucket as no bloom", () => {
    expect(firingBloomAt(undefined, 10)).toBeNull();
    expect(firingBloomAt([], 10)).toBeNull();
  });
});

describe("enemy sighting", () => {
  it("is lit while the last position sample is fresh", () => {
    const lit = spotStateAt({ role: "enemy", t: 12, lastSampleT: 11 });
    expect(lit.spot).toBe(true);
    // No active exposition to count down for a passive sighting.
    expect(lit.remain).toBeNull();
  });

  it("goes dark once the sample gap passes the un-spotted threshold", () => {
    const dark = spotStateAt({
      role: "enemy",
      t: 11 + UNSEEN_GAP_S + 0.5,
      lastSampleT: 11,
    });
    expect(dark.spot).toBe(false);
  });

  it("is dark before the first sighting", () => {
    expect(spotStateAt({ role: "enemy", t: 5, lastSampleT: 9 }).spot).toBe(false);
    expect(spotStateAt({ role: "enemy", t: 5, lastSampleT: null }).spot).toBe(false);
  });

  it("lets the explicit vision stream override the gap inference", () => {
    // The server said hidden even though a sample arrived a beat ago.
    const hidden = spotStateAt({
      role: "enemy",
      t: 11,
      lastSampleT: 11,
      vision: [vision(10.9, 5, false)],
    });
    expect(hidden.spot).toBe(false);
  });

  it("refuses a stale visible event left over from an earlier sighting", () => {
    // Event at t=5 is older than the last sample (t=11): it describes the
    // PREVIOUS sighting, so the gap rule must decide — not a stale `true`.
    const stale = spotStateAt({
      role: "enemy",
      t: 20,
      lastSampleT: 11,
      vision: [vision(5, 5, true)],
    });
    expect(stale.spot).toBe(false);
  });

  it("refuses a stale hidden event once the ship is seen again", () => {
    // Mirror of the case above: a hidden sentinel from an OLD dark stretch
    // must not keep a ship dark while its samples stream again (the ship
    // re-spotted at t≈55 and has been lit ever since).
    const stale = spotStateAt({
      role: "enemy",
      t: 100.5,
      lastSampleT: 100,
      vision: [vision(50, 5, false)],
    });
    expect(stale.spot).toBe(true);
  });

  it("keeps trusting a hidden sentinel that opened the current gap", () => {
    // The 15.8 evidence: every >4 s sample gap carries a hidden event at its
    // start. That sentinel is INSIDE the sighting window, so it stays
    // authoritative — the ship is dark for the whole gap.
    const dark = spotStateAt({
      role: "enemy",
      t: 25,
      lastSampleT: 9,
      vision: [vision(9, 5, false)],
    });
    expect(dark.spot).toBe(false);
  });
});

describe("ally / self sighting", () => {
  const blooms = buildFiringBloomIndex([shell(10, 7)]).get(7);

  it("is lit only inside the firing bloom, with the 灭点 countdown", () => {
    expect(spotStateAt({ role: "ally", t: 9, blooms }).spot).toBe(false);
    const lit = spotStateAt({ role: "ally", t: 12, blooms });
    expect(lit.spot).toBe(true);
    expect(lit.remain).toBeCloseTo(18, 5);
  });

  it("treats the recorder like any other friendly hull", () => {
    const lit = spotStateAt({ role: "self", t: 10, blooms });
    expect(lit.spot).toBe(true);
    expect(lit.remain).toBeCloseTo(FIRING_BLOOM_S, 5);
  });

  it("never lights up without a bloom", () => {
    expect(spotStateAt({ role: "ally", t: 12 }).spot).toBe(false);
  });
});

describe("formatSpotRemain", () => {
  it("rounds up so the badge starts at 20 and never freezes on 0", () => {
    expect(formatSpotRemain(19.6)).toBe("20");
    expect(formatSpotRemain(20)).toBe("20");
    expect(formatSpotRemain(0.4)).toBe("1");
    expect(formatSpotRemain(0)).toBe("0");
    expect(formatSpotRemain(-1)).toBe("0");
  });
});

describe("indexVisionByEntity", () => {
  it("buckets per entity and sorts each bucket by time", () => {
    const map = indexVisionByEntity([
      vision(12, 5, false),
      vision(4, 5, true),
      vision(9, 6, true),
    ]);
    expect([...map.keys()].sort()).toEqual([5, 6]);
    expect(map.get(5)!.map((e) => e.time)).toEqual([4, 12]);
  });

  it("answers an empty map for an absent stream", () => {
    expect(indexVisionByEntity([]).size).toBe(0);
    expect(indexVisionByEntity(null).size).toBe(0);
    expect(indexVisionByEntity(undefined).size).toBe(0);
  });
});
