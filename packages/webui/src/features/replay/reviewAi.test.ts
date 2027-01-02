/** reviewAi — the pure extraction of the AI evidence behind the /live
 *  review card's tips. Pins the recorder-only guard, the suspicious-category
 *  filter, priority + weight ordering, time-ordered top-N display, the
 *  folded count and the carrier/submarine coverage rule. */
import { describe, expect, it } from "vitest";

import type { StaticMoment, StaticReport } from "@/api";
import { REVIEW_MAX_TIPS, WEAK_WINDOW_GRACE_S, summarizeReviewReport } from "./reviewAi";

function moment(
  category: StaticMoment["category"],
  tSec: number,
  weight: number,
): StaticMoment {
  return {
    t: tSec,
    category,
    weight,
    hpFrac: 0.6,
    speedKt: 24,
    enemiesObserved: 2,
    nearestEnemy: { entityId: 20, distM: 9000, bearingRelRad: 0, inRange: true },
    fired: category === "forcedShot" || category === "damageRealized",
    fireProb: 0.5,
    moveSector: 1,
    advisedSector: 2,
    advisedProb: 0.4,
    inst: category === "weakWindow" ? 0.2 : 0.7,
    fireAlignment: 0.6,
    moveAlignment: 0.6,
    confidence: 0.8,
    hpLostWindow: null,
    hpFracAfter: 0.5,
  };
}

function report(opts: {
  moments?: StaticMoment[];
  coverage?: number;
  wholeGame?: number | null;
  fireApplicable?: boolean;
  fallbackFrom?: number;
  includeRow?: boolean;
  entityId?: number;
  isRecorder?: boolean;
} = {}): StaticReport {
  const coverage = opts.coverage ?? 0.9;
  const wholeGame = opts.wholeGame === undefined ? 0.72 : opts.wholeGame;
  const entry = {
    entityId: 1,
    shipId: 10,
    shipClass: "Battleship",
    fireApplicable: opts.fireApplicable ?? true,
    torpedoApplicable: true,
    name: "Amagi",
    playerName: "Me",
    teamId: 0 as const,
    isRecorder: opts.isRecorder ?? true,
    diedAt: null,
    coverage: {
      aliveFrom: 0,
      aliveTo: 800,
      samples: 200,
      gapSeconds: 800 * (1 - coverage),
      completeness: coverage,
      gapSegments: [],
    },
    whole:
      wholeGame == null
        ? null
        : {
            wholeGame,
            wholeFire: 0.8,
            wholeMove: 0.6,
            contribution: null,
            contributionShots: null,
            torpedo: null,
          },
    outcome: null,
  };
  return {
    replayPath: "battle.wowsreplay",
    replayId: "replay-id",
    mapName: null,
    gameMode: null,
    durationS: 800,
    losLoaded: false,
    modelSources: { fire: "pack", moveModel: "pack", torpedoModel: null },
    entityId: opts.entityId ?? 1,
    ...(opts.fallbackFrom !== undefined ? { fallbackFrom: opts.fallbackFrom } : {}),
    roster: opts.includeRow === false ? [] : [entry],
    timeline: [],
    moments: opts.moments ?? [],
  };
}

describe("summarizeReviewReport", () => {
  it("drops weak windows inside the first-minute grace, keeps later ones and fire categories", () => {
    // MUT:spawn-grace — at battle start every hull is still leaving port, so
    // a weakWindow at 00:37 is spawn transit, not a misplay; the same window
    // at the grace boundary is real evidence, and fire categories never take
    // the grace (a forced shot needs an actually fired shot).
    const summary = summarizeReviewReport(
      report({
        moments: [
          moment("weakWindow", 37, 3),
          moment("weakWindow", WEAK_WINDOW_GRACE_S - 1, 3),
          moment("weakWindow", WEAK_WINDOW_GRACE_S, 2),
          moment("weakWindow", 300, 2),
          moment("forcedShot", 40, 3),
          moment("missedOpportunity", 45, 3),
        ],
      }),
    )!;

    const shown = summary.tips.map((m) => `${m.category}@${m.t}`);
    expect(shown).toContain(`forcedShot@40`);
    expect(shown).toContain(`missedOpportunity@45`);
    expect(shown).toContain(`weakWindow@${WEAK_WINDOW_GRACE_S}`);
    expect(shown).not.toContain("weakWindow@300");
    expect(shown.some((s) => s.startsWith("weakWindow@3"))).toBe(false);
    // The folded count is computed AFTER the grace filter: the only dropped
    // candidate beyond the budget is the later weak window.
    expect(summary.moreTips).toBe(1);
  });

  it("takes the recorder's score, coverage and component scores", () => {
    const out = summarizeReviewReport(report({ coverage: 0.8, wholeGame: 0.72 }));
    expect(out).not.toBeNull();
    expect(out!.wholeGame).toBe(0.72);
    expect(out!.wholeFire).toBe(0.8);
    expect(out!.wholeMove).toBe(0.6);
    expect(out!.coverage).toBe(0.8);
    expect(out!.fireApplicable).toBe(true);
    expect(out!.tips).toEqual([]);
    expect(out!.moreTips).toBe(0);
  });

  it("discards a report that fell back to another player's perspective", () => {
    const out = summarizeReviewReport(
      report({ fallbackFrom: 7, moments: [moment("missedOpportunity", 100, 2)] }),
    );
    expect(out).toBeNull();
  });

  it("discards a report with no roster row for the recorder", () => {
    expect(summarizeReviewReport(report({ includeRow: false }))).toBeNull();
  });

  it("discards a recorder-less fallback whose fallbackFrom is absent but whose row is another player", () => {
    // Rust's resolve_default_perspective also falls back when recorder=None,
    // returning fallbackFrom=None while entityId points at a non-recorder row.
    expect(
      summarizeReviewReport(
        report({
          isRecorder: false,
          moments: [moment("missedOpportunity", 100, 2)],
        }),
      ),
    ).toBeNull();
  });

  it("keeps only suspicious moments and orders by priority, then weight", () => {
    const out = summarizeReviewReport(
      report({
        moments: [
          moment("damageRealized", 10, 9),
          moment("strongWindow", 20, 8),
          moment("weakWindow", 300, 1.9),
          moment("forcedShot", 200, 1.5),
          moment("forcedShot", 250, 2.5),
          moment("missedOpportunity", 120, 1.8),
          moment("missedOpportunity", 100, 2.2),
        ],
      }),
    );
    expect(out!.tips.map((m) => [m.category, m.t])).toEqual([
      ["missedOpportunity", 100],
      ["missedOpportunity", 120],
      ["forcedShot", 250],
    ]);
    expect(out!.moreTips).toBe(2);
  });

  it("re-sorts the chosen top-3 into battle-time order, not priority order", () => {
    const out = summarizeReviewReport(
      report({
        moments: [
          moment("missedOpportunity", 300, 2.2),
          moment("forcedShot", 100, 1.9),
          moment("weakWindow", 200, 1.4),
        ],
      }),
    );
    expect(out!.tips.map((m) => [m.category, m.t])).toEqual([
      ["forcedShot", 100],
      ["weakWindow", 200],
      ["missedOpportunity", 300],
    ]);
  });

  it("caps the display list and reports the remainder", () => {
    expect(REVIEW_MAX_TIPS).toBe(3);
    const moments = [0, 100, 200, 300, 400].map((t) =>
      moment("missedOpportunity", t, 2 - t / 1000),
    );
    const out = summarizeReviewReport(report({ moments }));
    expect(out!.tips.map((m) => m.t)).toEqual([0, 100, 200]);
    expect(out!.moreTips).toBe(2);
  });

  it("honours a caller's smaller budget while keeping the remainder count", () => {
    const out = summarizeReviewReport(
      report({
        moments: [
          moment("missedOpportunity", 40, 2),
          moment("forcedShot", 30, 2),
        ],
      }),
      1,
    );
    expect(out!.tips.map((m) => m.t)).toEqual([40]);
    expect(out!.moreTips).toBe(1);
  });

  it("omits fire tips and the whole-game score on hulls the fire model does not cover", () => {
    const out = summarizeReviewReport(
      report({
        fireApplicable: false,
        moments: [
          moment("missedOpportunity", 100, 2.2),
          moment("forcedShot", 200, 2),
          moment("weakWindow", 300, 1.4),
        ],
      }),
    );
    expect(out!.wholeGame).toBeNull();
    expect(out!.wholeFire).toBeNull();
    expect(out!.wholeMove).toBe(0.6);
    expect(out!.fireApplicable).toBe(false);
    expect(out!.tips.map((m) => m.category)).toEqual(["weakWindow"]);
  });

  it("clamps coverage into [0, 1] and keeps a missing whole-game row nullable", () => {
    expect(summarizeReviewReport(report({ coverage: 1.4 }))!.coverage).toBe(1);
    expect(summarizeReviewReport(report({ coverage: -0.2 }))!.coverage).toBe(0);
    const noWhole = summarizeReviewReport(report({ wholeGame: null }));
    expect(noWhole!.wholeGame).toBeNull();
    expect(noWhole!.wholeFire).toBeNull();
    expect(noWhole!.wholeMove).toBeNull();
  });
});
