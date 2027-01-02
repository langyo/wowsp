/**
 * Post-battle review — pure extraction of the AI evidence behind the /live
 * card's "疑似失误" tips. The heavy replay decode + model scoring stay in
 * the existing `decision_static_report` backend (the AI battle report's one
 * shared scoring pass); this module only reads its already-localized-neutral
 * static report:
 *
 *  - the recorder's own roster entry supplies the whole-game agreement score
 *    and observation coverage — never another player's perspective; when the
 *    backend fell back from the recorder (`fallbackFrom`), the report is NOT
 *    about the person reading the card, so no score and no tips are taken;
 *  - the moments already classified as suspicious (`missedOpportunity`,
 *    `forcedShot`, `weakWindow`) become the tips, ordered by category
 *    priority then selection weight, with the top few re-sorted by battle
 *    time for reading order;
 *  - carriers / submarines have no fire model coverage (`fireApplicable`
 *    false): their fire-category moments are ignored and their whole-game
 *    score is reported as null (movement-only is not a whole-battle grade).
 *
 * The UI owns all phrasing and localization. Nothing here invents a tip:
 * only moments the model itself flagged become tips, and the count beyond
 * the display budget is returned so the card can say there is more in the
 * full AI report.
 */
import type { StaticMoment, StaticReport } from "@/api";

export type SuspiciousMomentCategory = Extract<
  StaticMoment["category"],
  "missedOpportunity" | "forcedShot" | "weakWindow"
>;

/** More suspicious windows than this fold into a count line. */
export const REVIEW_MAX_TIPS = 3;

/** First-minute grace for LOW-SCORE windows (weakWindow only): at battle
 *  start every hull is still leaving port, so a movement-model "low score"
 *  before this second is the spawn transit, not a misplay — flagging it
 *  read as blame for simply crossing the map (2027-01-02 report). The fire
 *  categories keep no grace: a forced shot needs an actually fired shot,
 *  and a missed opportunity needs an enemy already in range — both are real
 *  evidence whenever they occur. */
export const WEAK_WINDOW_GRACE_S = 60;

/** Category priority: a passed-up firing window first, then a forced shot,
 *  then a low-score window (the weakest evidence of the three). */
const TIP_PRIORITY: Record<SuspiciousMomentCategory, number> = {
  missedOpportunity: 0,
  forcedShot: 1,
  weakWindow: 2,
};

/** Categories driven by the fire model; omitted when the hull is not
 *  covered by it. */
const FIRE_TIP_CATEGORIES: ReadonlySet<string> = new Set([
  "missedOpportunity",
  "forcedShot",
]);

/** The recorder-perspective evidence the review card may display. */
export interface AiReviewSummary {
  /** Whole-game agreement in [0, 1]; null when the fire model does not cover
   *  this hull or the roster row carries no whole-game score. */
  wholeGame: number | null;
  /** Fire agreement in [0, 1], null off covered ships. */
  wholeFire: number | null;
  /** Movement agreement in [0, 1], null when the row has no whole score. */
  wholeMove: number | null;
  /** Covered fraction of the recorder's alive interval, in [0, 1]. */
  coverage: number;
  /** Whether the fire component applies to this hull. */
  fireApplicable: boolean;
  /** Suspicious moments picked for display, in battle-time order. */
  tips: StaticMoment[];
  /** Suspicious moments left beyond the display budget. */
  moreTips: number;
}

const clamp01 = (v: number): number =>
  Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;

export function isSuspiciousMoment(
  m: Pick<StaticMoment, "category">,
): m is StaticMoment & { category: SuspiciousMomentCategory } {
  return (
    m.category === "missedOpportunity" ||
    m.category === "forcedShot" ||
    m.category === "weakWindow"
  );
}

/** Summarize one static report for the card. Null when the report is not
 *  about the recorder (fallback perspective or a missing roster row). */
export function summarizeReviewReport(
  report: StaticReport,
  maxTips: number = REVIEW_MAX_TIPS,
): AiReviewSummary | null {
  if (report.fallbackFrom != null) return null;
  const own = report.roster.find((r) => r.entityId === report.entityId);
  // The Rust fallback also runs when the recorder is unknown (`recorder=None`);
  // it then returns `fallbackFrom: None` while the report is about another
  // roster row. Require the matched row to actually be the recorder so another
  // player's score/tips can never be shown as the reader's.
  if (!own || !own.isRecorder) return null;
  const whole = own.whole;
  const fireApplicable = own.fireApplicable;
  const candidates = report.moments
    .filter(isSuspiciousMoment)
    .filter((m) => fireApplicable || !FIRE_TIP_CATEGORIES.has(m.category))
    // The spawn-transit grace: weak windows inside the first minute are
    // dropped from the card entirely (they stay in the full AI report).
    .filter((m) => m.category !== "weakWindow" || m.t >= WEAK_WINDOW_GRACE_S)
    .sort(
      (a, b) =>
        TIP_PRIORITY[a.category] - TIP_PRIORITY[b.category] ||
        b.weight - a.weight ||
        a.t - b.t,
    );
  const budget = Math.max(0, Math.floor(maxTips));
  const tips = candidates
    .slice(0, budget)
    .sort((a, b) => a.t - b.t || TIP_PRIORITY[a.category] - TIP_PRIORITY[b.category]);
  return {
    wholeGame: fireApplicable && whole ? clamp01(whole.wholeGame) : null,
    wholeFire:
      fireApplicable && whole
        ? whole.wholeFire != null
          ? clamp01(whole.wholeFire)
          : null
        : null,
    wholeMove: whole ? clamp01(whole.wholeMove) : null,
    coverage: clamp01(own.coverage.completeness),
    fireApplicable,
    tips,
    moreTips: candidates.length - tips.length,
  };
}
