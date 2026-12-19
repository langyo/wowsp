/**
 * LIVE WIN-PROBABILITY ON THE IN-GAME TAB OVERLAY.
 *
 * The overlay window is click-through (`set_ignore_cursor_events(true)`) and
 * has no Vue / no Pinia: it cannot run a hover tooltip, and it must not run a
 * replay decode or a stats fetch against a running game. So it only PAINTS:
 *
 *  - the battle STATE frame comes from the Rust source
 *    (`commands/live_winprob.rs` → `wowsp://winprob-state`), which tails the
 *    in-progress container and folds it to per-side counts. It runs whether
 *    or not any tab is open, so this window never depends on the /live page;
 *  - the PAPER strength comes from the roster stats THIS page already fetched
 *    for its own chips (no second lookup);
 *  - the model is the shared `features/replay/winProb` module — one
 *    implementation for both windows, so they cannot disagree.
 *
 * The chip's PLACEMENT is the gap between the two column heads: each side's
 * head row sits just outside the game table's own edge, so the space between
 * them is this window's version of the panel's centre band.
 */
import {
  teamPaper,
  winProbEligible,
  winProbability,
  type TeamPaper,
  type WinprobSide,
} from "@/features/replay/winProb";
import { sameBattle } from "@/stores/liveBuilds";

/** Cross-window event carrying the folded battle state from Rust. */
export const WINPROB_STATE_EVENT = "wowsp://winprob-state";

/** One live-state frame, mirroring `WinprobFrame` on the wire. */
export interface OverlayWinprobState {
  /** Battle stamp (the arena's dateTime). */
  battle: string;
  /** Newest battle second the container carries. */
  t: number;
  us: WinprobSide;
  them: WinprobSide;
  /** Ships the fold could not place on a side (diagnostic only). */
  unjoined: number;
}

/** What this page already knows about each roster name's career. */
export interface OverlayPaperStat {
  winrate: number | null;
  battles: number | null;
}

/** The roster shape the overlay's own `ArenaInfo` mirror carries. */
export interface OverlayRoster {
  matchGroup?: string | null;
  scenario?: string | null;
  eventType?: string | null;
  dateTime?: string | null;
  vehicles: { id?: number | null; name: string; relation: number }[];
}

let state: OverlayWinprobState | null = null;

/** Accept a state frame; a null clears it. */
export function acceptWinprobState(next: OverlayWinprobState | null): void {
  state = next;
}

/** Drop the estimate — a new battle starts with no reading until Rust
 *  broadcasts one. */
export function resetWinprob(): void {
  state = null;
}

/** Drop a frame belonging to a battle the page is no longer showing. */
export function syncWinprobBattle(dateTime: string | null | undefined): void {
  if (state == null) return;
  // The frame's stamp and the arena's come from two writers that may spell
  // one battle differently; compare with the app's identity tolerance.
  if (dateTime == null || state.battle === "" || !sameBattle(state.battle, dateTime)) state = null;
}

/** The estimate for the battle on screen, or null when there is none to
 *  paint (PvE, or no state frame yet). */
export function overlayWinprob(
  arena: OverlayRoster | null,
  statOf: (name: string) => OverlayPaperStat | null | undefined,
  aiName: (name: string) => boolean,
): number | null {
  if (arena == null || state == null) return null;
  // The frame must belong to the battle this page is showing. The listener
  // path calls `syncWinprobBattle` on an arena change, but that is one
  // producer: a frame that arrives out of order — or one whose descriptor
  // carried no stamp at all (`live_winprob.rs` emits `""` then) — must not
  // paint against whatever battle happens to be on screen.
  if (state.battle === "" || !sameBattle(state.battle, arena.dateTime)) return null;
  if (!winProbEligible(arena)) return null;
  const lookup = (name: string) => statOf(name) ?? undefined;
  const paperUs: TeamPaper = teamPaper(arena.vehicles, lookup, aiName, true);
  const paperThem: TeamPaper = teamPaper(arena.vehicles, lookup, aiName, false);
  return winProbability({ us: state.us, them: state.them, t: state.t }, paperUs, paperThem);
}

/** Percentage text for a probability, or null when there is no estimate. */
export function formatWinprob(p: number | null): string | null {
  if (p == null || !Number.isFinite(p)) return null;
  return `${Math.round(Math.min(1, Math.max(0, p)) * 100)}%`;
}
