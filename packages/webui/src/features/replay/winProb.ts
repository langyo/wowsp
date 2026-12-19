/**
 * Live win-probability estimate.
 *
 * One number for the recorder's side, re-read as the battle moves: how many
 * ships each side still has, how much hull is left, who holds the capture
 * points — plus the one thing the state CANNOT know at the opening bell, the
 * two teams' career paper strength.
 *
 * ## One implementation, two windows
 *
 * The estimate is shown by the `/live` roster panel and by the click-through
 * Tab overlay. Both import THIS module, and both feed it the same inputs: the
 * battle state pre-folded by `wowsp_replay_core::winprob::fold_state` (the
 * container decode is seconds-scale CPU work and must happen once per battle,
 * never per window — see `commands/live_winprob.rs`), plus the roster's own
 * career numbers each surface already fetched for its columns.
 *
 * ## The model
 *
 * A logistic regression over eight differential features (see
 * [`winProbability`]). The coefficients are BAKED here on purpose: the model
 * is eight multiplies, the alternative (ONNX Runtime) would dwarf the
 * inference cost, and a frozen constant is the only form in which a reviewed
 * number can be audited against its training run. `winProbArtifact.test.ts`
 * pins them against the trainer's own artifact.
 *
 * Provenance: `scripts/experiments/winprob_train.py` (in-repo; the corpus it
 * needs — 2 269 crawled replays plus a vortex roster scrape — is not). The
 * trainer standardises before the ridge penalty and reports grouped 5-fold
 * CV AUC 0.658, held-out 0.653 (mirrored) / 0.723 (real labels) on 1 663
 * battles, rising to ~0.79 late and ~0.64 in the opening three minutes. Those
 * numbers are why this ships as an ESTIMATE with a hover explanation, never
 * as a verdict.
 *
 * ## Symmetry
 *
 * Every feature is a differential, so swapping the two teams flips p to
 * 1 − p exactly — a hard property of a win probability, and the reason the
 * intercept is zero and the standardisation centre is zero. It also cancels
 * the upload site's skew (replays posted online skew ~90/10 to wins), which a
 * single-sided model would smuggle straight into the live readout.
 *
 * ## What this is NOT
 *
 * PvE has no such estimate: an operation's opposition is scripted, so a win
 * probability over it would be a number about nothing. Every entry point here
 * refuses PvE shapes (see [`winProbEligible`]).
 */
import type { ArenaInfo } from "@/api";
import {
  hasSingleTeamRoster,
  isCoopBattle,
  isOperationBattle,
  isTutorialPveBattle,
} from "@/utils/modeColors";

/** Ridge coefficients, standardised feature space, in training order:
 *  `dAlive, dHp, dCaps, paperWr, dAliveG, dHpG, dCapsG, paperWrFade`. */
const WEIGHTS: readonly number[] = [
  0.014033442730953414, 0.1189651529146227, 0.05841447948672128, 0.19960701117448365,
  0.025790065035069934, 0.18140699331135401, 0.12066483239133315, 0.1259799262506399,
];

/** Standardisation scale per feature (flattened in the same order). The
 *  CENTRE is zero for every feature — not a fitted mean: symmetric
 *  differentials have mean 0 by construction, and centring on the training
 *  set's own skew would bake the upload bias back in. */
const SCALE: readonly number[] = [
  0.15243119778959327, 0.11961853373786309, 0.5073156696420057, 0.03474841286132031,
  0.11802797077327719, 0.09010874079334355, 0.35538489492982794, 0.015875579322430607,
];

/** The time gate's pace, seconds: g(t) = 1 − e^(−t/τ). Fixed at training
 *  time (a hyperparameter, not per-battle state), so the live readout and the
 *  corpus disagree about nothing. */
const GATE_TAU_S = 420;

/** One side's aggregate — the shape both the training rows and the live
 *  state frame speak (`WinprobSideState`). */
export interface WinprobSide {
  /** Ships still in the fight. */
  alive: number;
  /** Ships the side started with. */
  roster: number;
  /** Hull still afloat, summed over the living ships. */
  hp: number;
  /** The side's total starting health. */
  hpMax: number;
  /** Capture points this side holds. */
  caps: number;
}

/** Both sides plus the battle clock. */
export interface WinprobState {
  us: WinprobSide;
  them: WinprobSide;
  /** Battle seconds elapsed. */
  t: number;
}

/** Paper strength: a team's battle-weighted career win rate, 0..1. `null`
 *  when the roster's stats have not landed (or are all hidden) — the model
 *  then takes the neutral 0.5, which is the right prior: an unknown team is
 *  an average team. */
export interface TeamPaper {
  wr: number | null;
  /** Players whose stats went into the mean (diagnostics only). */
  known: number;
}

/** How much a state differential has had time to mean anything. At t = 0 the
 *  state is the spawn state and says nothing; by ~10 minutes it is fully
 *  trusted. */
export function stateGate(t: number): number {
  return 1 - Math.exp(-Math.max(t, 0) / GATE_TAU_S);
}

/** The feature vector, in trained order. Exported for the tests that pin the
 *  antisymmetry contract. */
export function winprobFeatures(
  state: WinprobState,
  paperUs: TeamPaper,
  paperThem: TeamPaper,
): number[] {
  const { us, them, t } = state;
  const g = stateGate(t);
  const fade = 1 - g;
  const alive = us.alive / Math.max(us.roster, 1) - them.alive / Math.max(them.roster, 1);
  const hp =
    (us.hpMax > 0 ? us.hp / us.hpMax : 0) - (them.hpMax > 0 ? them.hp / them.hpMax : 0);
  // The cap differential normalises by the points in play, not by a fixed
  // count: maps field 3 to 5 points and a 3-vs-5 reading is not the same
  // claim. Zero points owned (all neutral) reads as zero — correct.
  const owned = us.caps + them.caps;
  const caps = owned > 0 ? (us.caps - them.caps) / owned : 0;
  const wr = (paperUs.wr ?? 0.5) - (paperThem.wr ?? 0.5);
  return [alive, hp, caps, wr, alive * g, hp * g, caps * g, wr * fade];
}

/** Probability the RECORDER's side wins, 0..1. */
export function winProbability(
  state: WinprobState,
  paperUs: TeamPaper,
  paperThem: TeamPaper,
): number {
  const f = winprobFeatures(state, paperUs, paperThem);
  let logit = 0;
  for (let i = 0; i < WEIGHTS.length; i += 1) {
    logit += (f[i]! / SCALE[i]!) * WEIGHTS[i]!;
  }
  return 1 / (1 + Math.exp(-logit));
}

/** Roll a roster's per-player career numbers into one paper-strength figure.
 *  Battle-weighted (total wins over total battles), the same aggregate the
 *  corpus trained on and the one that lets a 20 000-battle veteran outvote a
 *  40-battle newcomer without a tuning knob. */
export function teamPaper<T extends { name: string; relation: number }>(
  vehicles: readonly T[],
  statOf: (name: string) => { winrate: number | null; battles: number | null } | undefined,
  aiName: (name: string) => boolean,
  /** `true` = ally rows (relation 0/1), `false` = enemy rows (relation ≥ 2). */
  allies: boolean,
): TeamPaper {
  let wins = 0;
  let battles = 0;
  let known = 0;
  for (const v of vehicles) {
    if ((v.relation < 2) !== allies) continue;
    if (aiName(v.name)) continue;
    const st = statOf(v.name);
    if (!st || st.winrate == null || st.battles == null || st.battles <= 0) continue;
    wins += (st.winrate / 100) * st.battles;
    battles += st.battles;
    known += 1;
  }
  return { wr: battles > 0 ? wins / battles : null, known };
}

/** PvE verdict for the estimate — an operation's opposition is scripted, so a
 *  win probability over it would be a number about nothing. Covers every
 *  family the app already classifies as PvE: story operations, the scripted
 *  tutorial shapes, and co-op. */
export function winProbEligible(
  arena: Pick<ArenaInfo, "matchGroup" | "scenario" | "eventType" | "vehicles"> | null,
): boolean {
  if (!arena) return false;
  const names = arena.vehicles.map((v) => v.name);
  const single = hasSingleTeamRoster(arena.vehicles);
  const mg = arena.matchGroup;
  const sc = arena.scenario;
  const et = arena.eventType;
  if (isOperationBattle(mg, sc, et, names, single)) return false;
  if (isTutorialPveBattle(mg, sc, et)) return false;
  if (isCoopBattle(mg, sc, et, names, single)) return false;
  return true;
}