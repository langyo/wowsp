/**
 * Post-battle review evaluation (赛后评价) — the pure decision layer behind
 * the /live page's bottom dock card (LiveBattleKudos). Every settled battle
 * gets a `BattleReview`: praise when it cleared the player's OWN pre-battle
 * average (random/ranked) or the AI whole-game bar (other modes), otherwise
 * a supportive encouragement — never a bad grade and never silence. The
 * original praise-only `evaluateBattleKudos` remains underneath; the v1
 * highlight rules, tier rules and achievement fold are unchanged (see
 * docs/en/designs/battle-kudos.md).
 *
 * The baseline is the player's own record on purpose: it is the comparison
 * a player can check (the same per-ship career the ship-scoped roster
 * columns read), and the one that cannot turn into pressure on anyone
 * else — no other player, no opponent ranking, no target hint.
 *
 * Inputs, assembled by stores/battleKudos:
 *  - `SelfStatsModel` at `phase === "final"` — the settled replay's
 *    BattleResults figures (features/replay/liveSelfStats);
 *  - a `KudosBaseline` frozen BEFORE the battle ended, off the player's
 *    career counters on that ship in the battle's own battle type (one
 *    `KudosBaseline` read — the backend picks the documents);
 *  - the local AI whole-game agreement score (features/replay/reviewAi).
 */
import type { ShipModeCareerRow } from "@/api";
import { foldAchievementNames } from "./achievementFold";
import type { SelfStatsModel } from "./liveSelfStats";

/** The battle types that carry an own career baseline, named as
 *  `lookupPlayerShipModeStats` takes them: random battles ("pvp") and ranked.
 *  Every other mode (co-op, operations, brawls, events, training rooms) has
 *  no matching career bucket and is evaluated from the AI score instead. */
export type KudosMode = "pvp" | "ranked";

/** Pre-battle career averages on one ship, in one mode bucket. */
export interface KudosBaseline {
  /** Career battles in the bucket (the sample the averages rest on). */
  battles: number;
  avgDamage: number;
  avgFrags: number;
}

export type KudosDim = "damage" | "frags";

/** The praise headline tiers, by the strongest above-average ratio: `good`
 *  from the highlight threshold, `great` and `stellar` at their own marks. */
export type KudosTier = "good" | "great" | "stellar";

/** The card's voice. `praise` marks a battle that cleared the player's own
 *  usual level (or the AI decision bar where no own baseline exists);
 *  `encourage` is the supportive voice for every other settled battle — the
 *  card always appears for a settled battle and never grades it as a loss. */
export type ReviewTone = "praise" | "encourage";

/** The displayed tier: a praise tier, or the single encouragement tier. */
export type ReviewTier = KudosTier | "encourage";

/** Which evidence chose the tone: the player's own pre-battle average, the
 *  AI whole-game score (used only when no own baseline exists), or neither
 *  (the neutral supportive fallback). */
export type ReviewSource = "baseline" | "ai" | "default";

/** One dimension that cleared the player's usual level. */
export interface KudosHighlight {
  dim: KudosDim;
  /** The battle's own figure. */
  value: number;
  /** The player's pre-battle average on this ship. */
  avg: number;
  /** `value / avg` — the tier's input and the printed ratio. */
  ratio: number;
}

export interface KudosVerdict {
  tier: KudosTier;
  /** Damage first, frags second — fixed display order. */
  highlights: KudosHighlight[];
  /** The battle's notable achievements, folded by name in earn order. */
  achievements: { name: string; count: number }[];
}

/** The complete post-battle evaluation the /live card renders. It is built
 *  for every settled battle (unlike `KudosVerdict`, which exists only when
 *  the player cleared their own average). */
export interface BattleReview {
  tone: ReviewTone;
  tier: ReviewTier;
  source: ReviewSource;
  /** Dimensions that cleared the player's pre-battle average (praise only). */
  highlights: KudosHighlight[];
  achievements: { name: string; count: number }[];
  /** The battle's settled figures (unjoined results keep the model's
   *  best-effort values and `settled` false). */
  damage: number;
  frags: number;
  sunk: boolean;
  settled: boolean;
  /** False only on the no-model fallback card: there are no battle figures
   *  to show (the value fields are zero placeholders). Normal reviews omit
   *  this property and carry figures. */
  statsAvailable?: boolean;
}

/** Career battles a baseline needs before it may back a claim: below this
 *  the average is a handful of results, not a level. */
export const KUDOS_MIN_BASELINE_BATTLES = 10;
/** A dimension clears when the battle figure reaches this multiple of the
 *  player's own average. */
export const KUDOS_HIGHLIGHT_RATIO = 1.25;
/** Frags additionally need this many whole ships over the average: the
 *  ratio alone would call one kill on a 0.2-average ship a 5× game. */
export const KUDOS_FRAG_EXCESS = 1;
/** The `great` tier's ratio mark. */
export const KUDOS_GREAT_RATIO = 1.5;
/** The `stellar` tier's ratio mark. */
export const KUDOS_STELLAR_RATIO = 2;

/** The AI whole-game agreement bar used for the tone ONLY when the player
 *  has no own baseline for this battle type. It is a supportive heuristic,
 *  not a player rating: the report itself calls the score an AI model
 *  agreement, and the card prints the score beside the tone. */
export const REVIEW_AI_GOOD_SCORE = 0.6;
export const REVIEW_AI_GREAT_SCORE = 0.75;
export const REVIEW_AI_STELLAR_SCORE = 0.85;
/** The minimum recorder observation coverage before the AI score may choose
 *  the tone; below it the card uses the neutral supportive voice and only
 *  shows the tips that were observed. */
export const REVIEW_AI_MIN_COVERAGE = 0.25;

/** Achievement grades that earn a line on the card: the game's combat
 *  achievements (heroic) and its honorable mentions. Battle medals,
 *  service badges and squad ribbons stay on the full self report. */
export const KUDOS_ACHIEVEMENT_GRADES: ReadonlySet<string> = new Set([
  "heroic",
  "honorable",
]);

/** Notable-grade achievements that are no praise. The detonation medal
 *  (爆破手) is issued TO the ship that blew up — on a card that only
 *  exists to say "well played" it would read as congratulations for the
 *  worst thing that happened all battle. */
export const KUDOS_EXCLUDED_ACHIEVEMENTS: ReadonlySet<string> = new Set([
  "PCH019_Detonated",
]);

export function isKudosMode(key: string): key is KudosMode {
  return key === "pvp" || key === "ranked";
}

/** The player's pre-battle averages off one battle type's career row (the
 *  backend already read it off the battle type's own documents), or null
 *  when it is too thin or carries junk counters. */
export function kudosBaselineOf(row: ShipModeCareerRow): KudosBaseline | null {
  const { battles, damageCaused, frags } = row;
  if (!Number.isFinite(battles) || battles < KUDOS_MIN_BASELINE_BATTLES) {
    return null;
  }
  if (
    !Number.isFinite(damageCaused) ||
    damageCaused < 0 ||
    !Number.isFinite(frags) ||
    frags < 0
  ) {
    return null;
  }
  return {
    battles,
    avgDamage: damageCaused / battles,
    avgFrags: frags / battles,
  };
}

/** The headline tier of one ratio. */
export function kudosTierOf(ratio: number): KudosTier {
  if (ratio >= KUDOS_STELLAR_RATIO) return "stellar";
  if (ratio >= KUDOS_GREAT_RATIO) return "great";
  return "good";
}

/** The praise tier of an AI whole-game score, or null below the good bar. */
export function aiReviewTierOf(score: number): KudosTier | null {
  if (score >= REVIEW_AI_STELLAR_SCORE) return "stellar";
  if (score >= REVIEW_AI_GREAT_SCORE) return "great";
  if (score >= REVIEW_AI_GOOD_SCORE) return "good";
  return null;
}

/** The battle's notable achievements, duplicates folded into `name ×n` —
 *  the self report's own fold, over the notable grades only, minus the
 *  ones that are no praise. */
export function kudosAchievementsOf(
  model: SelfStatsModel,
): { name: string; count: number }[] {
  return foldAchievementNames(
    (model.achievements ?? [])
      .filter((a) => KUDOS_ACHIEVEMENT_GRADES.has(a.grade))
      .filter((a) => !KUDOS_EXCLUDED_ACHIEVEMENTS.has(a.key ?? "")),
  );
}

/** Judge the praise part of one finished battle. Null — no baseline praise —
 *  unless the model carries the server's settled figures AND at least one
 *  dimension cleared the player's pre-battle average. */
export function evaluateBattleKudos(
  model: SelfStatsModel,
  baseline: KudosBaseline,
): KudosVerdict | null {
  // A live estimate is not a result. Neither is a results payload whose own
  // row failed to join: damage and frags then kept their live values.
  if (!model.final?.selfSettled) return null;
  const highlights: KudosHighlight[] = [];

  if (baseline.avgDamage > 0 && Number.isFinite(model.damage) && model.damage > 0) {
    const ratio = model.damage / baseline.avgDamage;
    if (ratio >= KUDOS_HIGHLIGHT_RATIO) {
      highlights.push({
        dim: "damage",
        value: model.damage,
        avg: baseline.avgDamage,
        ratio,
      });
    }
  }

  if (baseline.avgFrags > 0 && Number.isFinite(model.frags) && model.frags > 0) {
    const ratio = model.frags / baseline.avgFrags;
    // Battle frags are whole ships, so an exact one-ship margin (an average
    // that is itself a whole number) subtracts exactly — no slack needed.
    const excess = model.frags - baseline.avgFrags;
    if (ratio >= KUDOS_HIGHLIGHT_RATIO && excess >= KUDOS_FRAG_EXCESS) {
      highlights.push({
        dim: "frags",
        value: model.frags,
        avg: baseline.avgFrags,
        ratio,
      });
    }
  }

  if (highlights.length === 0) return null;
  const best = Math.max(...highlights.map((h) => h.ratio));
  return {
    tier: kudosTierOf(best),
    highlights,
    achievements: kudosAchievementsOf(model),
  };
}

/** The AI evidence the review tone may read. `wholeGame` is null for ships
 *  the fire model does not cover (carriers / submarines): their movement-only
 *  score is not a whole-battle verdict, the same rule postBattleAiScore
 *  applies. */
export interface ReviewAiEvidence {
  wholeGame: number | null;
  coverage: number;
}

/** Evaluate one finished battle for the /live card — every decoded model
 *  yields a review, never null (a model without a merged BattleResults is
 *  still a review, marked `settled: false`, never a baseline verdict). The
 *  order is deliberate:
 *
 *   1. A valid pre-battle baseline that the battle cleared → praise, tiered by
 *      the strongest ratio (the original kudos contract);
 *   2. a valid baseline that was NOT cleared → encouragement (never a bad
 *      grade), with the battle's figures still shown;
 *   3. no baseline (other battle types, missing career data, or an unjoined
 *      result) → AI whole-game score when the recorder was covered enough:
 *      at/above the good bar it praises, below it it encourages;
 *   4. no usable evidence at all → the neutral supportive fallback.
 *
 * Praise via the baseline still requires the server-settled self row; a
 * result whose recorder row failed to join is never praised as a beat over
 * average. The returned review always carries the model's battle numbers so
 * the card never renders empty. A model decoded without a final results
 * payload is still reviewed (estimated figures, no baseline verdict) — the
 * card must never hang in its loading state waiting for a final row that
 * will never arrive. */
export function evaluateBattleReview(
  model: SelfStatsModel,
  baseline: KudosBaseline | null,
  ai: ReviewAiEvidence | null,
): BattleReview {
  const achievements = kudosAchievementsOf(model);
  const settled = model.final?.selfSettled ?? false;
  const base = {
    highlights: [] as KudosHighlight[],
    achievements,
    damage: model.damage,
    frags: model.frags,
    sunk: model.sunk,
    settled,
  };

  if (baseline && settled) {
    const kudos = evaluateBattleKudos(model, baseline);
    if (kudos) {
      return {
        ...base,
        tone: "praise",
        tier: kudos.tier,
        source: "baseline",
        highlights: kudos.highlights,
      };
    }
    return { ...base, tone: "encourage", tier: "encourage", source: "baseline" };
  }

  if (ai && ai.wholeGame != null && ai.coverage >= REVIEW_AI_MIN_COVERAGE) {
    const tier = aiReviewTierOf(ai.wholeGame);
    if (tier) {
      return { ...base, tone: "praise", tier, source: "ai" };
    }
    return { ...base, tone: "encourage", tier: "encourage", source: "ai" };
  }

  return { ...base, tone: "encourage", tier: "encourage", source: "default" };
}

/** The no-model fallback when neither the replay parse produced a model nor
 *  the watchdog received one: the card still appears and still gives a
 *  supportive/AI-toned review, with no invented battle figures. */
export function fallbackBattleReview(ai: ReviewAiEvidence | null): BattleReview {
  const base: BattleReview = {
    tone: "encourage",
    tier: "encourage",
    source: "default",
    highlights: [],
    achievements: [],
    damage: 0,
    frags: 0,
    sunk: false,
    settled: false,
    statsAvailable: false,
  };
  if (ai && ai.wholeGame != null && ai.coverage >= REVIEW_AI_MIN_COVERAGE) {
    const tier = aiReviewTierOf(ai.wholeGame);
    return tier
      ? { ...base, tone: "praise", tier, source: "ai" }
      : { ...base, tone: "encourage", tier: "encourage", source: "ai" };
  }
  return base;
}

/** The printed ratio ("1.8×"), floored to one decimal below ten and to a
 *  whole number above it — the printed figure stays at or under the true
 *  ratio, so rounding cannot round a game up. */
export function kudosRatioLabel(ratio: number): string {
  if (ratio >= 10) return `${Math.floor(ratio)}×`;
  return `${(Math.floor(ratio * 10) / 10).toFixed(1)}×`;
}

/** One highlight's printed figures, localized: damage in whole points on
 *  both sides, ships sunk as whole ships against a one-decimal average. */
export function kudosFiguresOf(
  h: KudosHighlight,
  locale: string,
): { value: string; avg: string } {
  const whole = (n: number) => Math.round(n).toLocaleString(locale);
  const avg =
    h.dim === "frags"
      ? h.avg.toLocaleString(locale, {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        })
      : whole(h.avg);
  return { value: whole(h.value), avg };
}
