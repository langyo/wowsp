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
 *
 * OPT-IN: the estimate rides `liveWinprobEnabled` (the statsPrefs blob this
 * page already re-reads on every `wowsp://stats-prefs-changed` broadcast —
 * overlayPrefs.ts reads the rest of it; this module owns the one flag
 * because it is the only consumer). The flag ships OFF, so an untouched
 * install never paints a chip AND never accepts a frame; main.ts calls
 * `refreshWinprobEnabled` at boot and on every prefs broadcast, and the
 * listener path early-returns while off (no accept, no repaint).
 */
import {
  teamPaper,
  winProbEligible,
  winProbability,
  type TeamPaper,
  type WinprobSide,
} from "@/features/replay/winProb";
import { sameBattle } from "@/stores/liveBuilds";
import { DEFAULT_STATS_PREFS, STATS_PREFS_STORAGE_KEY } from "@/stores/statsPrefs";

export { WINPROB_STATE_EVENT } from "@/features/replay/winprobEvents";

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

/** Read the estimate's opt-in flag off the shared statsPrefs blob with the
 *  same tolerant contract as every other pref reader: absent, a corrupt
 *  blob or a non-boolean answers the shipped default (OFF). */
export function readLiveWinprobEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STATS_PREFS_STORAGE_KEY);
    if (raw == null) return DEFAULT_STATS_PREFS.liveWinprobEnabled;
    const j = JSON.parse(raw) as Record<string, unknown> | null;
    const v = j?.liveWinprobEnabled;
    return typeof v === "boolean" ? v : DEFAULT_STATS_PREFS.liveWinprobEnabled;
  } catch {
    return DEFAULT_STATS_PREFS.liveWinprobEnabled;
  }
}

/** Whether the estimate is on — hydrated from the blob at import; main.ts
 *  re-syncs it at boot and on every prefs broadcast. */
let enabled = readLiveWinprobEnabled();

/** Whether the estimate may paint (the opt-in pref). */
export function winprobEnabled(): boolean {
  return enabled;
}

/** Re-read the opt-in flag off the blob. Turning OFF also drops any frame
 *  already held, so a chip on screen cannot outlive the pref. */
export function refreshWinprobEnabled(): void {
  const next = readLiveWinprobEnabled();
  enabled = next;
  if (!enabled) state = null;
}

/** Force the flag (the overlay page's boot/refresh path and the unit
 *  tests); see refreshWinprobEnabled for the blob reader. */
export function setWinprobEnabled(v: boolean): void {
  enabled = v;
  if (!enabled) state = null;
}

/** Accept a state frame; a null clears it. While the pref is off the frame
 *  is DROPPED — the listener path never even gets here then, but a frame
 *  that slips in through another producer must not paint either. */
export function acceptWinprobState(next: OverlayWinprobState | null): void {
  if (!enabled) {
    state = null;
    return;
  }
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
  // The opt-in gate first: with the pref off there is no estimate at all,
  // whatever frame or roster is on screen.
  if (!enabled) return null;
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
