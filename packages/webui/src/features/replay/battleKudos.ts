/**
 * Post-battle review evaluation (赛后评价) — the pure decision layer behind
 * the /live page's bottom dock card (LiveBattleKudos). Every settled battle
 * gets a `BattleReview`: praise when it cleared the player's OWN pre-battle
 * average on the SAME ship in the SAME mode, a supportive encouragement when
 * that history exists and the battle fell short, and a neutral, unrated
 * report when there is not enough history — never a blind grade, never a
 * bad grade and never silence. The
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
 *  - a `KudosBaseline` frozen BEFORE the battle ended, off the player's own
 *    history on that ship in the battle's own mode: the upstream career
 *    bucket where one exists (random / ranked / co-op, read before the
 *    battle ends), or the local replay ledger's decoded rows for the modes
 *    without a bucket (asymmetric, operations, brawls, events). Never a
 *    cross-mode, cross-ship, server-wide or AI-derived grade.
 */
import type { LocalBattle, ShipModeCareerRow } from "@/api";
import { modeKey } from "@/utils/modeColors";
import { foldAchievementNames } from "./achievementFold";
import type { SelfStatsModel } from "./liveSelfStats";

/** The battle types that carry a SAME-MODE career bucket upstream, named as
 *  `lookupPlayerShipModeStats` takes them: random battles ("pvp"), ranked,
 *  and co-op ("cooperative" — the game's `pve` document). Every other mode
 *  (asymmetric, operations, brawls, events, ...) has no matching career
 *  bucket and is modeled from the local replay ledger instead. */
export type KudosMode = "pvp" | "ranked" | "cooperative";

/** Pre-battle averages from the player's own history on ONE ship in ONE mode
 *  (an upstream career bucket where one exists, otherwise the local replay
 *  ledger's rows for that same ship and mode). */
export interface KudosBaseline {
  /** Career battles in the bucket (the sample the averages rest on). */
  battles: number;
  avgDamage: number;
  avgFrags: number;
  /** Historical PR on this ship in this mode bucket when the app defines a
   *  PR caliber for it: random battles under either algorithm, ranked under
   *  the winrate algorithm. Null where no PR exists (PvE families, ranked
   *  under expected) — never borrowed from another mode or fabricated. It is
   *  reference context printed with the history; the tone thresholds stay on
   *  damage/frags so every mode with a same-caliber history is graded alike. */
  pr?: number | null;
  /** Where the history came from: the upstream career bucket, or the local
   *  replay ledger for modes without one. */
  origin?: "career" | "local";
}

export type KudosDim = "damage" | "frags";

/** The praise headline tiers, by the strongest above-average ratio: `good`
 *  from the highlight threshold, `great` and `stellar` at their own marks. */
export type KudosTier = "good" | "great" | "stellar";

/** The card's voice. `praise` marks a battle that cleared the player's own
 *  usual level in the same mode on the same ship; `encourage` is the
 *  supportive voice for a battle with that history that fell short; `neutral`
 *  is the unrated report when there is no usable same-mode same-ship history
 *  (or the result did not join) — figures only, never "keep going". */
export type ReviewTone = "praise" | "encourage" | "neutral";

/** The displayed tier: a praise tier, the encouragement tier, or neutral. */
export type ReviewTier = KudosTier | "encourage" | "neutral";

/** Which evidence chose the tone: the player's own pre-battle average on the
 *  same ship in the same mode (the only grounded praise/encouragement
 *  signal), or neither — the neutral unrated fallback. The AI score is
 *  display-only and never picks the voice. */
export type ReviewSource = "baseline" | "default";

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
  return key === "pvp" || key === "ranked" || key === "cooperative";
}

/** Whether a battle mode is eligible for a local replay-ledger history model.
 *  Training rooms, sandboxes and custom rooms against bots are practice
 *  spaces, not comparable battles — they always stay neutral. */
export function supportsKudosHistory(mode: string): boolean {
  return mode.length > 0 && mode !== "training" && mode !== "sandbox" && mode !== "room_bots";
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

/** Parse a battle start stamp into its local calendar date + epoch ms.
 *  Accepted spellings:
 *  - the live arena raw descriptor: `DD.MM.YYYY HH:MM[:SS]` (production
 *    tempArenaInfo spelling — see battleClock.ts);
 *  - the replay filename: `YYYYMMDD[_HHMMSS]`, compact `YYYYMMDDTHHMMSS`;
 *  - ISO local `YYYY-MM-DD[T ]HH:MM[:SS]`, or any other Date.parse input.
 *  `ms` is null when the stamp carries only a date. */
interface ParsedBattleStamp {
  dateKey: string;
  ms: number | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localEpoch(
  year: string,
  month: string,
  day: string,
  hh?: string,
  mm?: string,
  ss?: string,
): number | null {
  if (hh === undefined) return null;
  const t = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hh),
    Number(mm ?? "0"),
    Number(ss ?? "0"),
  ).getTime();
  return Number.isFinite(t) ? t : null;
}

function parseBattleStamp(value: string | null): ParsedBattleStamp | null {
  if (value === null) return null;
  const text = value.trim();
  if (!text) return null;
  let m = text.match(/^(\d{2})\.(\d{2})\.(\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    return {
      dateKey: `${m[3]}-${m[2]}-${m[1]}`,
      ms: localEpoch(m[3]!, m[2]!, m[1]!, m[4], m[5], m[6]),
    };
  }
  m = text.match(/^(\d{4})(\d{2})(\d{2})(?:[ _T]?(\d{2})(\d{2})(\d{2})?)?$/);
  if (m) {
    return {
      dateKey: `${m[1]}-${m[2]}-${m[3]}`,
      ms: localEpoch(m[1]!, m[2]!, m[3]!, m[4], m[5], m[6]),
    };
  }
  m = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    return {
      dateKey: `${m[1]}-${m[2]}-${m[3]}`,
      ms: localEpoch(m[1]!, m[2]!, m[3]!, m[4], m[5], m[6]),
    };
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return {
    dateKey: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    ms,
  };
}

/** Whether two spellings name the same battle start. Full stamps compare the
 *  local INSTANT with a 5-minute tolerance (the replay filename carries the
 *  battle start, the arena descriptor is stamped at load a few seconds later);
 *  a date-only stamp excludes that whole local day (conservative: dropping
 *  today's rows is safer than folding the battle into its own baseline);
 *  unparseable stamps fall back to exact equality — never a digit prefix,
 *  which would misread `DD.MM.YYYY` as `YYYYMMDD` and drop whole days. */
function sameBattleStamp(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return false;
  const left = parseBattleStamp(a);
  const right = parseBattleStamp(b);
  if (left === null || right === null) return a.trim() === b.trim();
  if (left.dateKey !== right.dateKey) return false;
  if (left.ms === null || right.ms === null) return true;
  return Math.abs(left.ms - right.ms) <= 5 * 60 * 1000;
}

/** The same ship's own history in ONE mode, built from the local replay
 *  ledger's decoded rows (the source for modes whose career bucket does not
 *  exist upstream — asymmetric, operations, brawls, events). Rows are matched
 *  by the SAME `modeKey` inputs the live battle used (match group, scenario,
 *  battle script AND the header's roster counters: bot count, scripted-unit
 *  count, single-team roster flag) and by ship id; the battle itself is
 *  excluded by its dateTime stamp, so a scan that runs past settlement can
 *  never fold this battle into its own baseline. Fewer than
 *  `KUDOS_MIN_BASELINE_BATTLES` clean rows (or junk counters) yield null —
 *  the review stays neutral instead of inventing a level. */
export function localKudosBaseline(
  rows: readonly LocalBattle[],
  mode: string,
  shipId: number,
  battleDateTime: string | null,
): KudosBaseline | null {
  const matched = rows.filter(
    (row) =>
      row.shipId === shipId &&
      (battleDateTime === null || !sameBattleStamp(row.dateTime, battleDateTime)) &&
      modeKey(
        row.matchGroup,
        row.scenario,
        row.eventType,
        row.botCount,
        row.scriptedUnitCount,
        row.singleTeamRoster,
      ) === mode &&
      Number.isFinite(row.damage) &&
      row.damage >= 0 &&
      Number.isFinite(row.frags) &&
      row.frags >= 0,
  );
  if (matched.length < KUDOS_MIN_BASELINE_BATTLES) return null;
  let damage = 0;
  let frags = 0;
  for (const row of matched) {
    damage += row.damage;
    frags += row.frags;
  }
  const battles = matched.length;
  return {
    battles,
    avgDamage: damage / battles,
    avgFrags: frags / battles,
    pr: null,
    origin: "local",
  };
}

/** The headline tier of one ratio. */
export function kudosTierOf(ratio: number): KudosTier {
  if (ratio >= KUDOS_STELLAR_RATIO) return "stellar";
  if (ratio >= KUDOS_GREAT_RATIO) return "great";
  return "good";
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

/** Evaluate one finished battle for the /live card — every decoded model
 *  yields a review, never null (a model without a merged BattleResults is
 *  still a review, marked `settled: false`, never a baseline verdict). The
 *  order is deliberate:
 *
 *   1. A valid pre-battle baseline that the battle cleared → praise, tiered by
 *      the strongest ratio (the original kudos contract);
 *   2. a valid baseline that was NOT cleared → encouragement (never a bad
 *      grade), with the battle's figures still shown;
 *   3. no usable baseline or no settled self row → a neutral, unrated report
 *      (figures only — never praise, never "keep going").
 *
 * Praise via the baseline still requires the server-settled self row; a
 * result whose recorder row failed to join is never praised as a beat over
 * average. The returned review always carries the model's battle numbers so
 * the card never renders empty. A model decoded without a final results
 * payload is still reviewed (estimated figures, no baseline verdict) — the
 * card must never hang in its loading state waiting for a final row that
 * will never arrive.
 *
 * The AI whole-game score is deliberately NOT a tone signal anywhere: it
 * measures agreement with model-expected decisions, not performance, and
 * the decision models are trained on human random-battle play — in PvE
 * families a low agreement is the model's blind spot, not the player's
 * fault. The score stays on the card as informational context beside the
 * tips. Nor is a missing history a verdict: without a same-mode same-ship
 * baseline the review is neutral, so a 176k asymmetric game never reads as
 * "keep going" just because no comparable history exists. */
export function evaluateBattleReview(
  model: SelfStatsModel,
  baseline: KudosBaseline | null,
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

  return { ...base, tone: "neutral", tier: "neutral", source: "default" };
}

/** The no-model fallback when neither the replay parse produced a model nor
 *  the watchdog received one: the card still appears with the neutral
 *  unrated report and no invented battle figures. */
export function fallbackBattleReview(): BattleReview {
  return {
    tone: "neutral",
    tier: "neutral",
    source: "default",
    highlights: [],
    achievements: [],
    damage: 0,
    frags: 0,
    sunk: false,
    settled: false,
    statsAvailable: false,
  };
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
