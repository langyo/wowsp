/**
 * The cross-window event channel the Rust live-state source broadcasts on.
 *
 * One spelling, imported by every TS consumer (`api/modules/replay.ts`'s
 * listener, the overlay page, and the panel's composable), so a rename
 * cannot land on one side only. The Rust half (`commands/live_winprob.rs`'s
 * `WINPROB_STATE_EVENT`) is pinned against the same literal by
 * `overlay/winprobState.test.ts`.
 */
export const WINPROB_STATE_EVENT = "wowsp://winprob-state";