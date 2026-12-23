/**
 * The gate for one in-game probe telemetry frame, shared by the two webui
 * consumers (LiveBattlePanel's watched-telemetry listener and the overlay
 * page's `wowsp://ingame-telemetry` listener) and decided before the
 * alive-set consumer branches on the payload.
 *
 * The order of the two checks is the contract, and the discriminated
 * result makes each consumer use BOTH verdicts — no hand-ordered bare
 * check remains in either wiring: a STALE frame releases the consumer's
 * telemetry lock even when it carries no `players` map — a players-less
 * frame is an outage (the probe's fail-safe body omits the alive map
 * rather than publishing a partial one), never a verdict, and a dead
 * plugin's last state must not stay pinned. A FRESH players-less frame
 * just holds the previous state. Only "apply" carries the map.
 */
/** Age past which a frame is a dead session's leftover — the Rust poller
 *  emits nothing older (its TELEMETRY_STALE_MS), so this is the defensive
 *  belt behind it. */
export const TELEMETRY_STALE_MS = 30_000;

export type TelemetryFrameGate =
  | { verdict: "stale" }
  | { verdict: "no-map" }
  | { verdict: "apply"; players: Record<string, boolean> };

/** The shape the gate reads — structural on purpose: the shared
 *  TelemetryPayload and the overlay page's local type both satisfy it. */
export interface TelemetryFrameLike {
  t?: number;
  players?: Record<string, boolean>;
}

export function telemetryFrameVerdict(
  payload: TelemetryFrameLike,
  nowMs = Date.now(),
): TelemetryFrameGate {
  // A missing or non-number `t` reads STALE (the Rust poller's own rule:
  // no stamp, no emit); a non-finite stamp or clock reads STALE as this
  // belt's own conservative choice (the poller never sees one) — a belt
  // fails in the direction of the gate it backs, so the comparison stays in
  // its fail-closed `!(age <= cap)` form (NaN compares false).
  const t = payload.t;
  if (typeof t !== "number" || !Number.isFinite(t)) {
    return { verdict: "stale" };
  }
  if (!(nowMs - t <= TELEMETRY_STALE_MS)) {
    return { verdict: "stale" };
  }
  if (!payload.players) return { verdict: "no-map" };
  return { verdict: "apply", players: payload.players };
}
