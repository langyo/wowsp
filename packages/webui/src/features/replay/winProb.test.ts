/** The win-probability model: feature construction, antisymmetry (the hard
 *  p → 1 − p contract), the time gate, the paper-strength rollup and the PvE
 *  refusal. */
import { describe, expect, it } from "vitest";

import {
  stateGate,
  teamPaper,
  winProbEligible,
  winProbability,
  winprobFeatures,
  type TeamPaper,
  type WinprobState,
} from "./winProb";

const NEUTRAL: TeamPaper = { wr: null, known: 0 };

function side(alive: number, roster: number, hp: number, hpMax: number, caps = 0) {
  return { alive, roster, hp, hpMax, caps };
}

function state(over: Partial<WinprobState> = {}): WinprobState {
  return {
    us: side(6, 6, 60_000, 60_000, 1),
    them: side(6, 6, 60_000, 60_000, 1),
    t: 600,
    ...over,
  };
}

describe("winprobFeatures", () => {
  it("flips every feature's sign when the sides swap", () => {
    const s = state({
      us: side(5, 7, 40_000, 70_000, 2),
      them: side(6, 6, 50_000, 60_000, 1),
    });
    const us = { wr: 0.56, known: 7 };
    const them = { wr: 0.48, known: 7 };
    const a = winprobFeatures(s, us, them);
    const swapped = winprobFeatures({ us: s.them, them: s.us, t: s.t }, them, us);
    expect(swapped.map((v) => -v)).toEqual(a);
  });

  it("reads zero for a perfectly symmetric opening state", () => {
    const f = winprobFeatures(state({ t: 0 }), { wr: 0.5, known: 7 }, { wr: 0.5, known: 7 });
    expect(f.every((v) => v === 0)).toBe(true);
  });

  it("treats an unknown team as an average team", () => {
    const known = winprobFeatures(state(), { wr: 0.5, known: 7 }, { wr: 0.5, known: 7 });
    const unknown = winprobFeatures(state(), NEUTRAL, NEUTRAL);
    expect(unknown).toEqual(known);
  });

  it("normalises the cap differential by the points in play", () => {
    // 2-vs-1 on a three-point map reads +1/3, not +1 — the same claim a
    // five-point map's 3-vs-2 (+1/5) does not make.
    const f = winprobFeatures(
      state({ us: side(5, 5, 50_000, 50_000, 2), them: side(5, 5, 50_000, 50_000, 1) }),
      NEUTRAL,
      NEUTRAL,
    );
    expect(f[2]).toBeCloseTo(1 / 3, 10);
  });

  it("reads zero caps while every point is neutral", () => {
    const f = winprobFeatures(
      state({ us: side(5, 5, 50_000, 50_000, 0), them: side(5, 5, 50_000, 50_000, 0) }),
      NEUTRAL,
      NEUTRAL,
    );
    expect(f[2]).toBe(0);
  });
});

describe("stateGate", () => {
  it("starts at zero and never decreases", () => {
    expect(stateGate(0)).toBe(0);
    expect(stateGate(-30)).toBe(0);
    let prev = -1;
    for (const t of [0, 30, 120, 300, 600, 1200]) {
      const g = stateGate(t);
      expect(g).toBeGreaterThanOrEqual(prev);
      prev = g;
    }
  });

  it("stays inside (0, 1] — 1 only in the limit", () => {
    for (const t of [1, 100, 1200]) {
      const g = stateGate(t);
      expect(g).toBeGreaterThan(0);
      expect(g).toBeLessThan(1);
    }
    // The gate saturates to 1 in double precision once the exponent is large
    // enough — that is the intended endpoint, not a leak.
    expect(stateGate(1e6)).toBe(1);
  });
});

describe("winProbability", () => {
  it("is exactly antisymmetric", () => {
    const us: TeamPaper = { wr: 0.61, known: 7 };
    const them: TeamPaper = { wr: 0.44, known: 7 };
    const s = state({
      us: side(4, 7, 30_000, 70_000, 2),
      them: side(7, 7, 68_000, 70_000, 0),
      t: 480,
    });
    const forward = winProbability(s, us, them);
    const backward = winProbability({ us: s.them, them: s.us, t: s.t }, them, us);
    expect(forward + backward).toBeCloseTo(1, 12);
  });

  it("lands on 0.5 for a symmetric state whatever the clock", () => {
    for (const t of [0, 60, 600, 1800]) {
      expect(winProbability(state({ t }), NEUTRAL, NEUTRAL)).toBeCloseTo(0.5, 12);
    }
  });

  it("favours the side with more hull left", () => {
    const p = winProbability(
      state({ us: side(7, 7, 70_000, 70_000), them: side(3, 7, 10_000, 70_000) }),
      NEUTRAL,
      NEUTRAL,
    );
    expect(p).toBeGreaterThan(0.7);
  });

  it("carries a paper-strength edge into the opening bell", () => {
    // The whole point of the paper terms: at t = 30 s the state is the spawn
    // state, and who the teams are is the only signal left.
    const p = winProbability(
      state({ t: 30 }),
      { wr: 0.58, known: 7 },
      { wr: 0.47, known: 7 },
    );
    expect(p).toBeGreaterThan(0.55);
    expect(p).toBeLessThan(0.95);
  });

  it("hands the state the later word and fades the paper term", () => {
    const us: TeamPaper = { wr: 0.58, known: 7 };
    const them: TeamPaper = { wr: 0.47, known: 7 };
    const early = winProbability(state({ t: 30 }), us, them);
    const late = winProbability(state({ t: 900 }), us, them);
    expect(late).toBeLessThan(early);
  });

  it("stays a probability on extreme inputs", () => {
    const p = winProbability(
      state({
        us: side(7, 7, 200_000, 70_000, 9),
        them: side(0, 7, -5, 70_000, 0),
        t: 5,
      }),
      { wr: 0.99, known: 7 },
      { wr: 0.01, known: 7 },
    );
    expect(p).toBeGreaterThanOrEqual(0);
    expect(p).toBeLessThanOrEqual(1);
  });
});

describe("teamPaper", () => {
  const stats = new Map([
    ["vet", { winrate: 60, battles: 20_000 }],
    ["rookie", { winrate: 40, battles: 50 }],
    ["hidden", { winrate: null, battles: null }],
  ]);
  const statOf = (name: string) => stats.get(name);
  const never = () => false;

  it("weights by battles so a veteran outvotes a newcomer", () => {
    const p = teamPaper(
      [
        { name: "vet", relation: 0 },
        { name: "rookie", relation: 1 },
      ],
      statOf,
      never,
      true,
    );
    expect(p.known).toBe(2);
    expect(p.wr).toBeCloseTo((60 * 20_000 + 40 * 50) / 20_050 / 100, 8);
  });

  it("splits sides on the roster's relation", () => {
    const vehicles = [
      { name: "vet", relation: 0 },
      { name: "rookie", relation: 1 },
      { name: "hidden", relation: 2 },
    ];
    expect(teamPaper(vehicles, statOf, never, true).known).toBe(2);
    // Only the enemy's hidden entry is on the other side → no data.
    expect(teamPaper(vehicles, statOf, never, false)).toEqual({ wr: null, known: 0 });
  });

  it("skips bots and hidden profiles", () => {
    const p = teamPaper(
      [
        { name: "vet", relation: 0 },
        { name: ":Bot:0", relation: 1 },
        { name: "hidden", relation: 1 },
      ],
      statOf,
      (n) => n.startsWith(":"),
      true,
    );
    expect(p).toEqual({ wr: 0.6, known: 1 });
  });

  it("counts one known player on a roster full of strangers", () => {
    const p = teamPaper([{ name: "vet", relation: 0 }], statOf, never, true);
    expect(p).toEqual({ wr: 0.6, known: 1 });
  });
});

describe("winProbEligible", () => {
  const arena = (over: Record<string, unknown>) =>
    ({
      matchGroup: "pvp",
      scenario: "domination_3point",
      eventType: "StandardBattle",
      vehicles: [{ name: "a", relation: 0 }],
      ...over,
    }) as never;

  it("accepts a random battle", () => {
    expect(winProbEligible(arena({}))).toBe(true);
  });

  it("refuses an operation", () => {
    expect(winProbEligible(arena({ eventType: "PCVO011_OP_10_s10_USS_CL" }))).toBe(false);
  });

  it("refuses the scripted tutorial shapes", () => {
    expect(winProbEligible(arena({ scenario: "first_battle" }))).toBe(false);
    expect(winProbEligible(arena({ scenario: "low_lvl_operation_1" }))).toBe(false);
  });

  it("refuses co-op", () => {
    expect(winProbEligible(arena({ matchGroup: "pve_coop", scenario: "cooperative" }))).toBe(false);
  });

  it("refuses a missing roster", () => {
    expect(winProbEligible(null)).toBe(false);
  });
});