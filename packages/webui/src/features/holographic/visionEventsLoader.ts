/**
 * Minimap-vision loader for the holographic map's 点亮 badge: the single IPC
 * fetch of read_replay_vision_events (experiment E11 — see VisionEvent),
 * cached per replay path.
 *
 * WHY a loader at all: the badge re-derives on the 10 Hz label-content
 * cadence, while the fetch rides the shared decode prologue (seconds-scale
 * CPU work) — so it must happen exactly once per replay, not per label
 * refresh. The cached-promise map follows squadronStatesLoader / the
 * insightsLoader pattern: the first call for a path wins and every later
 * caller shares that promise; a REJECTED load is evicted so a transient
 * transport error retries on the next call instead of poisoning the cache
 * for the session.
 *
 * Failures resolve to an empty vector rather than rejecting: the vision
 * stream only REFINES the enemy half of the badge (spotting.ts then falls
 * back to the position-sample gap every replay already carries), so a failed
 * side-load degrades the badge slightly and never surfaces an error mid-
 * playback. Retention is capped (FIFO) so replay switching A→B→A stays
 * cached while a long browsing session does not accumulate every replay's
 * events forever.
 */
import { api, type VisionEvent } from "@/api";

/** The do-nothing answer — no vision events at all. Loads that failed (and
 *  replays without the stream) share this single frozen instance; spotting.ts
 *  reads a missing vector as "no opinion" and uses the sample gap instead. */
export const EMPTY_VISION_EVENTS: readonly VisionEvent[] = Object.freeze([]);

/** How many replay paths keep their decoded vision events. */
const MAX_RETAINED = 3;

/** In-flight/finished loads keyed by replay path. */
const loads = new Map<string, Promise<readonly VisionEvent[]>>();

/** One replay's vision events, fetched once per path. Always resolves — a
 *  failure yields EMPTY_VISION_EVENTS (see the header WHY) and is evicted so
 *  the next call retries. */
export function loadVisionEvents(path: string): Promise<readonly VisionEvent[]> {
  const cached = loads.get(path);
  if (cached) return cached;
  const attempt = api.readReplayVisionEvents(path);
  const settled = attempt.catch(() => EMPTY_VISION_EVENTS);
  // Evict only OUR settled entry: by rejection time the map may already hold
  // a newer retry for the same path, which must survive.
  attempt.catch(() => {
    if (loads.get(path) === settled) loads.delete(path);
  });
  loads.set(path, settled);
  while (loads.size > MAX_RETAINED) {
    // Map iterates in insertion order — the oldest path rotates out first.
    const oldest = loads.keys().next();
    if (oldest.done) break;
    loads.delete(oldest.value);
  }
  return settled;
}

/** Test-only: drop every cached load so one suite's paths cannot leak into
 *  the next (the module-level cache outlives a test file's imports). */
export function resetVisionEventLoads(): void {
  loads.clear();
}
