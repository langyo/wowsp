/** The live win-probability composition: the Rust state frame folded with the
 *  roster's own career numbers through the shared model. No container decode
 *  and no stats API here — every case drives the frame directly. */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ArenaInfo } from "@/api";
import { useLiveWinprob, type WinprobStateFrame } from "./useLiveWinprob";

function arena(over: Partial<ArenaInfo> = {}): ArenaInfo {
  return {
    matchGroup: "pvp",
    scenario: "domination_3point",
    eventType: "StandardBattle",
    dateTime: "01.01.2026 12:00:00",
    mapName: "Map",
    playerName: "me",
    vehicles: [
      { id: 1, name: "me", relation: 0, shipId: 1 },
      { id: 2, name: "mate", relation: 1, shipId: 2 },
      { id: 3, name: "foe", relation: 2, shipId: 3 },
      { id: 4, name: "foe2", relation: 2, shipId: 4 },
    ],
    ...over,
  } as ArenaInfo;
}

function side(alive: number, roster: number, hp: number, hpMax: number, caps = 0) {
  return { alive, roster, hp, hpMax, caps };
}

function frame(over: Partial<WinprobStateFrame> = {}): WinprobStateFrame {
  return {
    battle: "01.01.2026 12:00:00",
    t: 300,
    us: side(2, 2, 60_000, 60_000, 1),
    them: side(2, 2, 60_000, 60_000, 1),
    unjoined: 0,
    ...over,
  };
}

const NO_STATS = new Map();

function make(input: {
  arena?: ArenaInfo | null;
  stats?: Map<number, unknown>;
  elapsed?: number | null;
} = {}) {
  return useLiveWinprob({
    arena: () => (input.arena === undefined ? arena() : input.arena),
    stats: () => (input.stats ?? NO_STATS) as never,
    elapsed: () => (input.elapsed === undefined ? 300 : input.elapsed),
  });
}

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => setActivePinia(createPinia()));

describe("useLiveWinprob", () => {
  it("has no reading before a state frame arrives", () => {
    const wp = make();
    expect(wp.current.value).toBeNull();
    expect(wp.history.value).toEqual([]);
  });

  it("reads the frame into an estimate", () => {
    const wp = make();
    wp.accept(frame());
    const v = wp.current.value;
    expect(v).not.toBeNull();
    expect(v!).toBeGreaterThanOrEqual(0);
    expect(v!).toBeLessThanOrEqual(1);
  });

  it("lands on 0.5 for a symmetric state", () => {
    const wp = make();
    wp.accept(frame());
    expect(wp.current.value!).toBeCloseTo(0.5, 12);
  });

  it("favours the side with more hull and points", () => {
    const wp = make();
    wp.accept(
      frame({ us: side(2, 2, 60_000, 60_000, 2), them: side(1, 2, 5_000, 60_000, 0) }),
    );
    expect(wp.current.value!).toBeGreaterThan(0.6);
  });

  it("carries a paper-strength edge into an even opening", () => {
    // The whole reason the paper term exists: at spawn the state is empty,
    // and who the teams are is the only signal left.
    const wp = make({
      elapsed: 30,
      stats: new Map([
        [1, { winrate: 58, battles: 1000 }],
        [2, { winrate: 58, battles: 1000 }],
        [3, { winrate: 47, battles: 1000 }],
        [4, { winrate: 47, battles: 1000 }],
      ]),
    });
    wp.accept(frame({ t: 30 }));
    const v = wp.current.value!;
    expect(v).toBeGreaterThan(0.5);
    expect(v).toBeLessThan(0.95);
  });

  it("refuses a PvE battle", () => {
    const wp = make({ arena: arena({ eventType: "PCVO011_OP_10_s10_USS_CL" }) });
    wp.accept(frame());
    expect(wp.eligible.value).toBe(false);
    expect(wp.current.value).toBeNull();
  });

  it("refuses a co-op battle", () => {
    const wp = make({ arena: arena({ matchGroup: "pve_coop", scenario: "cooperative" }) });
    wp.accept(frame());
    expect(wp.eligible.value).toBe(false);
  });

  it("drops a frame belonging to another battle", () => {
    const wp = make();
    wp.accept(frame({ battle: "02.01.2026 12:00:00" }));
    expect(wp.frame.value).toBeNull();
    expect(wp.current.value).toBeNull();
  });

  it("samples the history on the model's 30 s grid", () => {
    const wp = make();
    // Two frames inside one grid slot collapse to a single sample.
    wp.accept(frame({ t: 300 }));
    wp.accept(frame({ t: 305 }));
    expect(wp.history.value.map((p) => p.t)).toEqual([300]);
    wp.accept(frame({ t: 331 }));
    expect(wp.history.value.map((p) => p.t)).toEqual([300, 330]);
  });

  it("keeps the history bounded to one battle's span", () => {
    const wp = make();
    for (let t = 30; t <= 3600; t += 30) wp.accept(frame({ t }));
    // 60 samples covering 25 minutes, capped to the model's 1500 s
    // (50-sample) window.
    expect(wp.history.value.length).toBeLessThanOrEqual(51);
    expect(wp.history.value[wp.history.value.length - 1]!.t).toBe(3600);
    expect(wp.history.value[0]!.t).toBeGreaterThanOrEqual(3600 - 1500);
  });

  it("stays a probability through a whole battle", () => {
    const wp = make();
    for (const t of [0, 30, 300, 900, 1500]) {
      wp.accept(frame({ t }));
      const v = wp.current.value;
      if (v != null) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
  });
});