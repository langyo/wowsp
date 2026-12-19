/** Pins the model artifact: the coefficients baked into ../../winProb are the
 *  ones `scripts/experiments/winprob_train.py` actually produces. The trainer
 *  lives in the workspace (it needs a crawled replay corpus and a vortex
 *  scrape, neither of which belongs in the repo), so a drift between the two
 *  would otherwise be invisible — a re-run of the trainer that changes the
 *  weights must fail HERE, not in a user's battle.
 *
 * Regenerate these from the trainer's `.npz`; every value below was read off
 * it at 17 significant digits, so the exact-equality check is meaningful.
 */
import { describe, expect, it } from "vitest";

import { winProbEligible, winprobFeatures, winProbability } from "./winProb";

/** The trainer's standardised-space ridge coefficients (feature order:
 *  d_alive, d_hp, d_caps, paper_wr, d_alive_g, d_hp_g, d_caps_g,
 *  paper_wr_fade). */
const TRAINED_W = [
  0.014033442730953414, 0.1189651529146227, 0.05841447948672128,
  0.19960701117448365, 0.025790065035069934, 0.18140699331135401,
  0.12066483239133315, 0.1259799262506399,
];

/** The trainer's per-feature standardisation scales. */
const TRAINED_SD = [
  0.15243119778959327, 0.11961853373786309, 0.5073156696420057,
  0.03474841286132031, 0.11802797077327719, 0.09010874079334355,
  0.35538489492982794, 0.015875579322430607,
];

/** Reproduce the model from the PINNED numbers — the reference the shipped
 *  `winProbability` must agree with to the last bit. */
function referenceProbability(features: number[]): number {
  let logit = 0;
  for (let i = 0; i < TRAINED_W.length; i += 1) {
    logit += (features[i]! / TRAINED_SD[i]!) * TRAINED_W[i]!;
  }
  return 1 / (1 + Math.exp(-logit));
}

const NEUTRAL = { wr: 0.5, known: 0 };

describe("baked model artifact", () => {
  it("matches the trainer's coefficients bit for bit", () => {
    const state = {
      us: { alive: 5, roster: 7, hp: 40_000, hpMax: 70_000, caps: 2 },
      them: { alive: 6, roster: 7, hp: 55_000, hpMax: 70_000, caps: 1 },
      t: 480,
    };
    const us = { wr: 0.56, known: 7 };
    const them = { wr: 0.47, known: 7 };
    const f = winprobFeatures(state, us, them);
    // Pure arithmetic on both sides: the shipped implementation and the
    // pinned reconstruction must be the SAME number, not merely close.
    expect(winProbability(state, us, them)).toBe(referenceProbability(f));
  });

  it("keeps the feature vector in the trained order and width", () => {
    const f = winprobFeatures(
      {
        us: { alive: 4, roster: 6, hp: 30_000, hpMax: 60_000, caps: 1 },
        them: { alive: 6, roster: 6, hp: 60_000, hpMax: 60_000, caps: 2 },
        t: 300,
      },
      NEUTRAL,
      NEUTRAL,
    );
    // A width change would silently shift every coefficient onto the wrong
    // feature — the one failure mode a bake can hide completely.
    expect(f).toHaveLength(TRAINED_W.length);
    expect(f).toHaveLength(TRAINED_SD.length);
    // The ORDER, pinned as a LITERAL vector. A length check alone cannot see
    // a slot swap (or a redefined feature) that stays self-consistent with
    // the weights — the baked model would then score the wrong thing while
    // every other assertion in this file still passed.
    //
    // Trained order:
    //   dAlive, dHp, dCaps, paperWr, dAliveG, dHpG, dCapsG, paperWrFade
    // For this input:
    //   alive = 4/6 - 6/6 = -1/3, hp = 0.5 - 1 = -1/2,
    //   caps = (1-2)/(1+2) = -1/3, wr = 0.5 - 0.5 = 0,
    //   g = 1 - e^(-300/420).
    expect(f.map((v) => Number(v.toPrecision(15)))).toEqual([
      -0.333333333333333,
      -0.5,
      -0.333333333333333,
      0,
      -0.170152780147682,
      -0.255229170221523,
      -0.170152780147682,
      0,
    ]);
  });

  it("still refuses PvE", () => {
    // The artifact contract covers the gating too: a model that scored an
    // operation would be a review-blocking regression, not a taste call.
    expect(
      winProbEligible({
        matchGroup: "pve",
        scenario: "PCVO011_OP_10_s10_USS_CL",
        eventType: "PCVO011_OP_10_s10_USS_CL",
        vehicles: [{ name: "a", relation: 0 }],
      } as never),
    ).toBe(false);
  });
});
