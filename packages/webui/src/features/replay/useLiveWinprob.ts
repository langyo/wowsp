/**
 * The live win-probability estimate — inputs folded into one number.
 *
 * Three inputs, all owned elsewhere:
 *
 *  - **battle state** from the Rust live-state source
 *    (`commands/live_winprob.rs` → `wowsp://winprob-state`), which tails the
 *    in-progress replay container once per growth step, folds it to per-side
 *    counts (`wowsp_replay_core::winprob`), refuses PvE, and broadcasts. It
 *    runs whether or not any window is open, so neither surface depends on
 *    the other.
 *  - **paper strength** off the roster's own career numbers — the very stats
 *    each surface already fetched for its columns.
 *  - **the battle clock**, for the model's time gate and the curve's axis.
 *
 * The model and the PvE gating live in `./winProb`. This module only folds.
 */
import { computed, ref, type ComputedRef } from "vue";

import type { ArenaInfo } from "@/api";
import { isAiName, type RosterStat } from "@/composables/useRosterStats";
import { sameBattle } from "@/stores/liveBuilds";
import { teamPaper, winProbEligible, winProbability, type WinprobSide } from "./winProb";

/** One live-state frame on the wire, as `WinprobFrame` serializes. */
export interface WinprobStateFrame {
  /** Battle stamp (the replay descriptor's dateTime) — a frame for another
   *  battle is dropped by the consumer. */
  battle: string;
  /** Newest battle second the container carries. */
  t: number;
  /** The recorder's side. */
  us: WinprobSide;
  /** The other side. */
  them: WinprobSide;
  /** Ships the fold could not place on a side (diagnostic only). */
  unjoined: number;
}

/** Cross-window event name carrying {@link WinprobStateFrame}. */
export const WINPROB_STATE_EVENT = "wowsp://winprob-state";

/** The model's sample grid, matching the corpus extractor's: one reading per
 *  30 battle seconds. */
const SAMPLE_STEP_S = 30;

/** How much history the curve keeps. One battle runs to 20 minutes; the cap
 *  keeps a long match (or a stuck clock) from growing the series unbounded
 *  while still covering a full battle. */
const HISTORY_CAP_S = 1500;

export interface WinprobPoint {
  /** Battle seconds. */
  t: number;
  /** 0..1 — the recorder's side to win. */
  p: number;
}

export interface LiveWinprobModel {
  /** The current estimate (0..1), or null when there is none to show. */
  current: ComputedRef<number | null>;
  /** The estimated history, oldest first. */
  history: ComputedRef<WinprobPoint[]>;
  /** Whether this battle is one the model speaks about at all. */
  eligible: ComputedRef<boolean>;
  /** The state frame the estimate is reading (null = none yet). */
  frame: ComputedRef<WinprobStateFrame | null>;
  /** Accept a live-state frame from the Rust source. */
  accept: (next: WinprobStateFrame | null) => void;
}

export function useLiveWinprob(input: {
  arena: () => ArenaInfo | null;
  stats: () => ReadonlyMap<number, RosterStat>;
  elapsed: () => number | null;
}): LiveWinprobModel {
  /** The newest frame for the battle on screen. */
  const frame = ref<WinprobStateFrame | null>(null);
  /** The estimate's history, keyed by battle second so a re-render at the
   *  same second replaces rather than duplicates. */
  const history = ref<WinprobPoint[]>([]);
  let lastSampleT = -1;
  /** The battle stamp the history belongs to. `null` while the arena has not
   *  arrived yet — an empty stamp must NOT count as a battle, or the panel's
   *  arena clearing between battles would wipe the curve and then re-wipe it
   *  on the next battle's first frame. */
  let historyBattle: string | null = null;

  const eligible = computed(() => winProbEligible(input.arena()));

  /** One side's paper strength off the roster's own stat map. */
  function paper(allies: boolean) {
    const vehicles = input.arena()?.vehicles ?? [];
    const stats = input.stats();
    const byName = new Map<string, RosterStat | undefined>();
    for (const v of vehicles) byName.set(v.name, stats.get(v.id));
    return teamPaper(vehicles, (name) => byName.get(name), isAiName, allies);
  }

  /** Start a fresh curve for `battle`. */
  function resetCurve(battle: string | null): void {
    historyBattle = battle;
    history.value = [];
    lastSampleT = -1;
  }

  const current = computed<number | null>(() => {
    const f = frame.value;
    const now = input.elapsed();
    if (!eligible.value || f == null || now == null) return null;
    // The frame's OWN battle second drives the model — it is a snapshot of
    // the container and may lag the wall clock by one poll, while the clock
    // only has to prove the battle is still being read.
    return winProbability(
      { us: f.us, them: f.them, t: f.t },
      paper(true),
      paper(false),
    );
  });

  function accept(next: WinprobStateFrame | null): void {
    const arena = input.arena();
    const battle = arena?.dateTime ?? null;
    // The frame and the arena stamp come from two writers (the replay
    // container's descriptor vs tempArenaInfo / the probe's synthesized
    // stamp), which may spell the same battle differently — compare them with
    // the app's battle-identity tolerance, not string equality.
    if (next == null || battle == null || next.battle === "" || !sameBattle(next.battle, battle)) {
      frame.value = null;
      // Both sides of this comparison are arena-sourced stamps (same writer),
      // so plain inequality is exact here — unlike the frame-vs-arena join
      // above, which spans two writers.
      if (battle != null && historyBattle !== battle) resetCurve(battle);
      return;
    }
    frame.value = next;
    if (historyBattle == null) historyBattle = battle;
    else if (!sameBattle(historyBattle, battle)) resetCurve(battle);
    // Only battles the model speaks about grow the curve.
    if (!eligible.value) return;
    // Sample onto the model's 30 s grid: the time gate is smooth, so a
    // reading between grid points would only add noise to the curve.
    const slot = Math.floor(next.t / SAMPLE_STEP_S) * SAMPLE_STEP_S;
    if (slot === lastSampleT) return;
    lastSampleT = slot;
    const p = current.value;
    if (p == null) return;
    const pts = history.value.filter((pt) => pt.t >= next.t - HISTORY_CAP_S);
    pts.push({ t: slot, p });
    history.value = pts;
  }

  return {
    current,
    history: computed(() => history.value),
    eligible,
    frame: computed(() => frame.value),
    accept,
  };
}
