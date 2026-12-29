/** Tests for the post-battle kudos evaluation (features/replay/battleKudos):
 *  the baseline gate, the per-dimension highlight rules, the tier ladder,
 *  the achievement fold and the printed ratio. Each case pins the rule,
 *  threshold or bucket pick its title names. */
import { describe, expect, it } from "vitest";

import type { ShipModeCareerRow } from "@/api";
import {
  fallbackBattleReview,
  KUDOS_FRAG_EXCESS,
  KUDOS_GREAT_RATIO,
  KUDOS_HIGHLIGHT_RATIO,
  KUDOS_MIN_BASELINE_BATTLES,
  KUDOS_STELLAR_RATIO,
  REVIEW_AI_GREAT_SCORE,
  REVIEW_AI_GOOD_SCORE,
  REVIEW_AI_MIN_COVERAGE,
  REVIEW_AI_STELLAR_SCORE,
  aiReviewTierOf,
  evaluateBattleKudos,
  evaluateBattleReview,
  isKudosMode,
  kudosAchievementsOf,
  kudosBaselineOf,
  kudosRatioLabel,
  kudosTierOf,
  type KudosBaseline,
} from "./battleKudos";
import type { SelfStatsModel } from "./liveSelfStats";

function modelOf(over: Partial<SelfStatsModel> = {}): SelfStatsModel {
  return {
    selfName: "Me",
    selfShipId: 4180049440,
    selfEntityId: 1,
    selfPlayerId: 10,
    battleTime: 900,
    damageSource: "server",
    damage: 0,
    planeDamage: 0,
    hits: 0,
    spotDamage: null,
    potentialDamage: null,
    taken: 0,
    hpRatio: null,
    sunk: false,
    frags: 0,
    dealt: [],
    received: [],
    damageComp: [],
    achievements: [],
    final: {
      exp: 1800,
      ribbons: [],
      killerName: null,
      killerShipId: null,
      myKills: [],
      selfSettled: true,
    },
    ...over,
  };
}

/** One battle type's career row on the sailed ship: 200 battles,
 *  100 000 average damage, 1.2 average frags. The backend read it off that
 *  battle type's own documents, so the mode is already applied here. */
function careerRow(over: Partial<ShipModeCareerRow> = {}): ShipModeCareerRow {
  return {
    shipId: 4180049440,
    battles: 200,
    damageCaused: 20_000_000,
    frags: 240,
    ...over,
  };
}

/** 200 battles, 100 000 average damage, 1.2 average frags. */
const BASE: KudosBaseline = { battles: 200, avgDamage: 100_000, avgFrags: 1.2 };

describe("kudosBaselineOf", () => {
  it("pins the contract's own numbers", () => {
    // Every other case derives its expectations from the exported constants,
    // which keeps it honest about the arithmetic and blind to the values.
    // These are the values the design contract states: this is the line
    // that names a drifted constant as a number. MUT:threshold-values — a
    // 1.2 or a 1.6 in place of the two ratios goes red on this line first.
    expect(KUDOS_MIN_BASELINE_BATTLES).toBe(10);
    expect(KUDOS_HIGHLIGHT_RATIO).toBe(1.25);
    expect(KUDOS_FRAG_EXCESS).toBe(1);
    expect(KUDOS_GREAT_RATIO).toBe(1.5);
    expect(KUDOS_STELLAR_RATIO).toBe(2);
  });

  it("derives the averages off the battle type's career totals", () => {
    expect(kudosBaselineOf(careerRow())).toEqual({
      battles: 200,
      avgDamage: 100_000,
      avgFrags: 1.2,
    });
  });

  it("reads a ranked career row off the same arithmetic", () => {
    const ranked = careerRow({ battles: 40, damageCaused: 4_400_000, frags: 60 });
    expect(kudosBaselineOf(ranked)).toEqual({
      battles: 40,
      avgDamage: 110_000,
      avgFrags: 1.5,
    });
  });

  it(`requires ${KUDOS_MIN_BASELINE_BATTLES} career battles in the bucket`, () => {
    // MUT:baseline-battles — the gate is inclusive at its mark; a `<` in
    // place of the comparison sends the ten-battle row to null here.
    expect(kudosBaselineOf(careerRow({ battles: KUDOS_MIN_BASELINE_BATTLES }))).toEqual({
      battles: 10,
      avgDamage: 2_000_000,
      avgFrags: 24,
    });
    expect(kudosBaselineOf(careerRow({ battles: KUDOS_MIN_BASELINE_BATTLES - 1 }))).toBeNull();
  });

  it("answers null for junk counters", () => {
    expect(kudosBaselineOf(careerRow({ battles: Number.NaN }))).toBeNull();
    expect(kudosBaselineOf(careerRow({ damageCaused: -1 }))).toBeNull();
    expect(kudosBaselineOf(careerRow({ frags: Number.POSITIVE_INFINITY }))).toBeNull();
  });
});

describe("isKudosMode", () => {
  it("accepts exactly random and ranked", () => {
    expect(isKudosMode("pvp")).toBe(true);
    expect(isKudosMode("ranked")).toBe(true);
    for (const key of ["cooperative", "operation", "clan", "brawl", "training", "room_bots", ""]) {
      expect(isKudosMode(key)).toBe(false);
    }
  });
});

describe("evaluateBattleKudos", () => {
  it("stays silent without the authoritative results", () => {
    // A live estimate is never praised. MUT:final-gate — dropping the
    // `final` check in evaluateBattleKudos lets this case through.
    const live = modelOf({ damage: 300_000, frags: 5, final: null });
    expect(evaluateBattleKudos(live, BASE)).toBeNull();
  });

  it("stays silent when the results' own row failed to join", () => {
    // MUT:self-settled — a results payload without the recorder's row
    // leaves damage and frags at their live values; judging on `final`
    // alone lets this case through.
    const unjoined = modelOf({
      damage: 300_000,
      frags: 5,
      final: {
        exp: null,
        ribbons: [],
        killerName: null,
        killerShipId: null,
        myKills: [],
        selfSettled: false,
      },
    });
    expect(evaluateBattleKudos(unjoined, BASE)).toBeNull();
  });

  it("withholds praise on an average battle", () => {
    // MUT:highlight-ratio — the praise verdict is withheld above the
    // highlight ratio; comparing with `<=` lets it through. (v2 still shows
    // the review card, with an encouragement tone instead.)
    expect(evaluateBattleKudos(modelOf({ damage: 100_000, frags: 1 }), BASE)).toBeNull();
  });

  it(`lists damage once it reaches ${KUDOS_HIGHLIGHT_RATIO}× the player's average`, () => {
    const at = KUDOS_HIGHLIGHT_RATIO * BASE.avgDamage;
    expect(evaluateBattleKudos(modelOf({ damage: at }), BASE)?.highlights).toEqual([
      { dim: "damage", value: at, avg: BASE.avgDamage, ratio: KUDOS_HIGHLIGHT_RATIO },
    ]);
    expect(evaluateBattleKudos(modelOf({ damage: at - 1 }), BASE)).toBeNull();
  });

  it("keeps a zero-damage battle off the card even against a zero-ish average", () => {
    // MUT:damage-guards — the `avgDamage > 0` and `damage > 0` guards are
    // what keep a zero-damage battle silent when the average reads 0.
    expect(evaluateBattleKudos(modelOf({ damage: 0 }), { ...BASE, avgDamage: 0 })).toBeNull();
    expect(evaluateBattleKudos(modelOf({ damage: 10 }), { ...BASE, avgDamage: 0 })).toBeNull();
  });

  it("requires a whole ship over the average before frags count", () => {
    // 2 vs 1.2 = 1.67× and +0.8 ships: the ratio clears, the margin falls
    // short. MUT:frag-excess — without the margin clause this case lists.
    expect(evaluateBattleKudos(modelOf({ frags: 2 }), BASE)).toBeNull();
    // 3 vs 1.2 = 2.5× and +1.8 ships.
    expect(evaluateBattleKudos(modelOf({ frags: 3 }), BASE)?.highlights).toEqual([
      { dim: "frags", value: 3, avg: 1.2, ratio: 2.5 },
    ]);
    // One kill over a 0.2-average ship is a 5× ratio but only +0.8 ships.
    expect(evaluateBattleKudos(modelOf({ frags: 1 }), { ...BASE, avgFrags: 0.2 })).toBeNull();
  });

  it("counts frags at exactly one whole ship over a whole-number average", () => {
    // A 10-battle, 10-frag career averages 1.0; two kills are +1.0 and 2.0×.
    const base = kudosBaselineOf(careerRow({ battles: 10, frags: 10 }))!;
    expect(evaluateBattleKudos(modelOf({ frags: 2 }), base)?.highlights).toEqual([
      { dim: "frags", value: 2, avg: 1, ratio: 2 },
    ]);
  });

  it("lists damage before frags when both clear", () => {
    const out = evaluateBattleKudos(modelOf({ damage: 180_000, frags: 3 }), BASE);
    expect(out?.highlights.map((h) => h.dim)).toEqual(["damage", "frags"]);
  });

  it(`tiers the verdict by the strongest ratio (${KUDOS_HIGHLIGHT_RATIO} / ${KUDOS_GREAT_RATIO} / ${KUDOS_STELLAR_RATIO})`, () => {
    expect(evaluateBattleKudos(modelOf({ damage: 130_000 }), BASE)?.tier).toBe("good");
    expect(evaluateBattleKudos(modelOf({ damage: 160_000 }), BASE)?.tier).toBe("great");
    expect(evaluateBattleKudos(modelOf({ damage: 210_000 }), BASE)?.tier).toBe("stellar");
    // A strong frag line can carry the tier on its own.
    expect(evaluateBattleKudos(modelOf({ damage: 130_000, frags: 4 }), BASE)?.tier).toBe(
      "stellar",
    );
  });

  it("reads concrete battles off the contract's own numbers", () => {
    // The ladder in plain figures against a 100 000 average, each rung one
    // point either side of its mark. MUT:tier-marks — a ratio mark that
    // moved sends the battle on its line to the neighbouring tier.
    expect(evaluateBattleKudos(modelOf({ damage: 124_999 }), BASE)).toBeNull();
    expect(evaluateBattleKudos(modelOf({ damage: 125_000 }), BASE)?.tier).toBe("good");
    expect(evaluateBattleKudos(modelOf({ damage: 149_999 }), BASE)?.tier).toBe("good");
    expect(evaluateBattleKudos(modelOf({ damage: 150_000 }), BASE)?.tier).toBe("great");
    expect(evaluateBattleKudos(modelOf({ damage: 199_999 }), BASE)?.tier).toBe("great");
    expect(evaluateBattleKudos(modelOf({ damage: 200_000 }), BASE)?.tier).toBe("stellar");
  });

  it("carries only the notable achievement grades, folded by name", () => {
    const out = evaluateBattleKudos(
      modelOf({
        damage: 150_000,
        achievements: [
          { time: 100, name: "重创", grade: "heroic", key: "PCH004_Dreadnought" },
          { time: 300, name: "第一滴血", grade: "honorable", key: "PCH016_FirstBlood" },
          { time: 450, name: "重创", grade: "heroic", key: "PCH004_Dreadnought" },
          { time: 500, name: "战斗英雄", grade: "common" },
          { time: 600, name: "公测老兵", grade: "service_medal" },
          { time: 700, name: "协同作战", grade: "squad" },
        ],
      }),
      BASE,
    );
    expect(out?.achievements).toEqual([
      { name: "重创", count: 2 },
      { name: "第一滴血", count: 1 },
    ]);
  });

  it("leaves the detonation medal off the card", () => {
    // MUT:no-praise — the medal is issued to the ship that blew up, so a
    // card that lists it congratulates the player for it; dropping the
    // exclusion from kudosAchievementsOf puts it back into the list below.
    // An achievement without a bundle key is matched by nothing and stays.
    const out = evaluateBattleKudos(
      modelOf({
        damage: 150_000,
        achievements: [
          { time: 100, name: "爆破手", grade: "honorable", key: "PCH019_Detonated" },
          { time: 300, name: "第一滴血", grade: "honorable", key: "PCH016_FirstBlood" },
          { time: 450, name: "未知成就", grade: "honorable" },
        ],
      }),
      BASE,
    );
    expect(out?.achievements).toEqual([
      { name: "第一滴血", count: 1 },
      { name: "未知成就", count: 1 },
    ]);
  });

  it("returns a verdict with no achievements when none were earned", () => {
    expect(evaluateBattleKudos(modelOf({ damage: 150_000 }), BASE)?.achievements).toEqual([]);
  });

  it("does not mutate the model it judges", () => {
    const m = modelOf({ damage: 150_000 });
    const before = JSON.stringify(m);
    evaluateBattleKudos(m, BASE);
    expect(JSON.stringify(m)).toBe(before);
  });
});

describe("kudosAchievementsOf", () => {
  it("reads an absent achievements list as none", () => {
    expect(kudosAchievementsOf({ ...modelOf(), achievements: undefined as never })).toEqual([]);
  });
});

describe("kudosTierOf", () => {
  it("switches tier exactly at the marks", () => {
    expect(kudosTierOf(KUDOS_HIGHLIGHT_RATIO)).toBe("good");
    expect(kudosTierOf(KUDOS_GREAT_RATIO - 0.001)).toBe("good");
    expect(kudosTierOf(KUDOS_GREAT_RATIO)).toBe("great");
    expect(kudosTierOf(KUDOS_STELLAR_RATIO - 0.001)).toBe("great");
    expect(kudosTierOf(KUDOS_STELLAR_RATIO)).toBe("stellar");
  });
});

describe("kudosRatioLabel", () => {
  it("prints one floored decimal below ten", () => {
    expect(kudosRatioLabel(1.8)).toBe("1.8×");
    expect(kudosRatioLabel(1.25)).toBe("1.2×");
    expect(kudosRatioLabel(2.999)).toBe("2.9×");
  });

  it("prints whole numbers from ten up", () => {
    expect(kudosRatioLabel(10)).toBe("10×");
    expect(kudosRatioLabel(14.97)).toBe("14×");
  });
});

describe("evaluateBattleReview", () => {
  it("pins the AI tone thresholds and coverage floor", () => {
    expect(REVIEW_AI_GOOD_SCORE).toBe(0.6);
    expect(REVIEW_AI_GREAT_SCORE).toBe(0.75);
    expect(REVIEW_AI_STELLAR_SCORE).toBe(0.85);
    expect(REVIEW_AI_MIN_COVERAGE).toBe(0.25);
  });

  it("reviews a decoded model even without merged BattleResults, never using the baseline", () => {
    const out = evaluateBattleReview(
      modelOf({ final: null, damage: 80_000, frags: 1 }),
      BASE,
      null,
    );
    expect(out).toMatchObject({
      tone: "encourage",
      tier: "encourage",
      source: "default",
      highlights: [],
      damage: 80_000,
      frags: 1,
      settled: false,
    });
    expect(out.statsAvailable).toBeUndefined();
  });

  it("builds a no-figures fallback review from AI evidence when no model exists", () => {
    const low = fallbackBattleReview({ wholeGame: 0.4, coverage: 1 });
    expect(low).toEqual({
      tone: "encourage",
      tier: "encourage",
      source: "ai",
      highlights: [],
      achievements: [],
      damage: 0,
      frags: 0,
      sunk: false,
      settled: false,
      statsAvailable: false,
    });
    const high = fallbackBattleReview({ wholeGame: 0.9, coverage: 0.8 });
    expect(high).toMatchObject({ tone: "praise", tier: "stellar", source: "ai" });
    expect(high.statsAvailable).toBe(false);
    expect(fallbackBattleReview(null)).toMatchObject({
      tone: "encourage",
      tier: "encourage",
      source: "default",
      statsAvailable: false,
    });
  });

  it("praises a baseline-cleared battle and copies the figures", () => {
    const out = evaluateBattleReview(
      modelOf({ damage: 180_000, frags: 2 }),
      BASE,
      { wholeGame: 0.4, coverage: 1 },
    );
    expect(out).toEqual({
      tone: "praise",
      tier: "great",
      source: "baseline",
      highlights: [{ dim: "damage", value: 180_000, avg: 100_000, ratio: 1.8 }],
      achievements: [],
      damage: 180_000,
      frags: 2,
      sunk: false,
      settled: true,
    });
  });

  it("encourages a baseline battle that cleared nothing, keeping its figures", () => {
    const out = evaluateBattleReview(
      modelOf({
        damage: 70_000,
        frags: 1,
        achievements: [{ time: 3, name: "干脆的打击", grade: "heroic" }],
      }),
      BASE,
      { wholeGame: 0.95, coverage: 1 },
    );
    expect(out).toMatchObject({
      tone: "encourage",
      tier: "encourage",
      source: "baseline",
      highlights: [],
      damage: 70_000,
      frags: 1,
      settled: true,
    });
    expect(out!.achievements).toEqual([{ name: "干脆的打击", count: 1 }]);
  });

  it("never uses the baseline when the recorder row did not join the settled results", () => {
    const unjoined = modelOf({
      damage: 200_000,
      frags: 4,
      final: { exp: null, ribbons: [], killerName: null, killerShipId: null, myKills: [], selfSettled: false },
    });
    expect(evaluateBattleReview(unjoined, BASE, { wholeGame: 0.9, coverage: 1 })).toMatchObject({
      tone: "praise",
      tier: "stellar",
      source: "ai",
      settled: false,
      damage: 200_000,
      frags: 4,
    });
    expect(evaluateBattleReview(unjoined, BASE, null)).toMatchObject({
      tone: "encourage",
      tier: "encourage",
      source: "default",
      settled: false,
    });
  });

  it("uses the AI score only without a usable baseline and above the coverage floor", () => {
    for (const [score, tier] of [
      [0.6, "good"],
      [0.75, "great"],
      [0.85, "stellar"],
    ] as const) {
      expect(aiReviewTierOf(score)).toBe(tier);
      expect(
        evaluateBattleReview(modelOf({ damage: 50_000, frags: 0 }), null, {
          wholeGame: score,
          coverage: 0.25,
        }),
      ).toMatchObject({ tone: "praise", tier, source: "ai" });
    }
    expect(aiReviewTierOf(0.5999)).toBeNull();
    expect(
      evaluateBattleReview(modelOf(), null, { wholeGame: 0.59, coverage: 0.9 }),
    ).toMatchObject({ tone: "encourage", source: "ai" });
    expect(
      evaluateBattleReview(modelOf(), null, { wholeGame: 0.9, coverage: 0.249 }),
    ).toMatchObject({ tone: "encourage", source: "default" });
    expect(evaluateBattleReview(modelOf(), null, { wholeGame: null, coverage: 1 })).toMatchObject({
      tone: "encourage",
      source: "default",
    });
    expect(evaluateBattleReview(modelOf(), null, null)).toMatchObject({
      tone: "encourage",
      source: "default",
    });
  });

  it("never lets achievements alone choose praise", () => {
    const out = evaluateBattleReview(
      modelOf({
        damage: 20_000,
        frags: 0,
        achievements: [
          { time: 1, name: "第一滴血", grade: "heroic" },
          { time: 2, name: "爆破手", grade: "honorable", key: "PCH019_Detonated" },
        ],
      }),
      null,
      { wholeGame: 0.3, coverage: 1 },
    );
    expect(out).toMatchObject({ tone: "encourage", tier: "encourage", source: "ai" });
    expect(out!.achievements).toEqual([{ name: "第一滴血", count: 1 }]);
  });

  it("carries sink state through", () => {
    const out = evaluateBattleReview(modelOf({ sunk: true, damage: 40_000, frags: 0 }), null, null);
    expect(out!.sunk).toBe(true);
  });
});
