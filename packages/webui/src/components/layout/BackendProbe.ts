/**
 * The shell's real link verdict for the bottom-left status light.
 *
 * WHY THIS EXISTS (the residual #2162 left): that PR mounted hikari's
 * `HkConnectionStatus` — the light, its popover and the freshness lane every
 * page reports to — but had to inject a CONSTANT `connected` probe, because
 * this app has no long-lived socket to read a verdict off. The dot was
 * therefore green no matter what the backend was doing: it could only turn
 * yellow for a page's data lane falling behind, never red for the app's own
 * backend being gone.
 *
 * WHAT THE LINK ACTUALLY IS. The only link this shell has is the Tauri IPC
 * bridge: `transport.invoke` → `window.__TAURI__.core.invoke` → a Rust
 * `#[tauri::command]` (see `src/transport/tauri.ts`; the browser/mock build
 * swaps in a `fetch` against `/api`, same command names). There is no socket,
 * no reconnect ladder and no separately versioned engine behind it, so the
 * honest verdict is exactly "did a command answer".
 *
 * WHY `get_session_state`. The probed command has to satisfy three things at
 * once, and only one existing command does:
 *   1. it must be harmless — the light calls it every 15 s, forever, on
 *      every screen, so it may not read or write anything the user notices;
 *   2. it must reach the backend FOR REAL — a purely in-memory command is
 *      still registered when the Rust side is wedged, which is exactly the
 *      state this light exists to show;
 *   3. it must exist on every build this shell ships (desktop, portable,
 *      browser mock).
 * `get_session_state` is the session hub's read-only snapshot: no arguments,
 * no writes, the command the tray panel already calls on mount, and one the
 * mock backend answers too.
 *
 * WHY A MISS IS AMBER FIRST. One failed command is not a dead backend — the
 * IPC bridge can drop a single call while a command holds its state lock (a
 * long replay scan is the common one). Reporting red off one miss would put a
 * fault verdict on a healthy app several times an hour. So the probe
 * escalates: `disconnected` on the first miss (`connected: false` — the dot
 * is amber), `reconnecting` from the second consecutive miss, and one answer
 * clears both. `retryTotal` is 0 while the link is healthy (nothing to
 * retry); once a streak exists it is `PROBE_RETRY_TOTAL`, the depth this
 * light's own reconnect ladder would climb. Nothing here retries on a timer:
 * hikari's click on a non-green dot calls `retryNow`, which is a fresh check
 * right now — the recovery path the light already documents.
 *
 * WHAT IT REPORTS ON SUCCESS. `transportTier` / `tier` = `"local"`, hikari's
 * canonical name for an in-process command call — the set is
 * {local, ws, sse, poll}, the label is built from it (`statusBar.tier.local`)
 * and only `local` earns the excellent quality row. `latencyMs` is the round
 * trip the probe MEASURED — a real sample, never a placeholder; before the
 * first sample it stays `null` and the bar renders no row.
 *
 * WHY THE COUNTERS ARE CLAMPED. hikari renders `attemptNumber` against its
 * own `maxRetries` (default 3) as "Retrying N / M". A raw attempt counter
 * reaches 4 on the fourth beat of an outage, so the reported pair is clamped
 * to the depth — the popover can never print a retry number larger than the
 * depth it names.
 *
 * WHICH COUNTER. `attemptNumber` is what hikari READS for that row, so it
 * carries the current consecutive-miss streak (1 on the first miss, 0 while
 * healthy) rather than "checks run since boot": a streak is what the
 * operator is looking at, and a lifetime total would climb to 41 on a
 * morning of healthy answers. `retryCount` (its deprecated alias) repeats
 * the same number under its own name, so a host reading either spelling
 * gets this probe's streak. The streak is not 1-based while healthy — a
 * connected light has nothing to retry.
 */
import { computed, onScopeDispose, ref, type ComputedRef } from "vue";

import type { ProbeResult } from "@celestia-island/hikari";

import { RPC } from "@/rpc";
import { transport } from "@/transport";

/** The shell probes at half the family's page-poll period: fast enough to
 *  notice a dead backend, slow enough that it costs nothing (the light is
 *  shell chrome, not a page). */
export const PROBE_INTERVAL_MS = 15_000;

/** The reconnect depth this light reports once a streak exists. It is a
 *  CEILING, and the counter below is clamped to it: hikari renders the pair
 *  as "Retrying N / M", so a streak that outgrew M would print
 *  "Retrying 4 / 3" — a ladder longer than its own top. */
export const PROBE_RETRY_TOTAL = 3;

export interface BackendProbe {
  /** What `HkConnectionStatus` consumes (injected as `HK_CONNECTION_PROBE`).
   *  A computed, so every check re-renders the dot and the popover rows. */
  result: ComputedRef<ProbeResult>;
  /** One check right now — the light's `retryNow`. */
  check: () => Promise<void>;
  /** Stop the timer (the owning scope's teardown does it too). */
  stop: () => void;
}

/** A probe over the running app's transport. The first check starts
 *  immediately: the shell mounts only after its own IPC calls succeeded, so
 *  the light begins honest rather than guessed `connecting`. */
export function useBackendProbe(): BackendProbe {
  const state = ref<ProbeResult["state"]>("connecting");
  const latencyMs = ref<number | null>(null);
  const attempts = ref(0);
  const misses = ref(0);
  let stopped = false;

  async function check(): Promise<void> {
    const startedAt = Date.now();
    try {
      await transport.invoke(RPC.get_session_state);
      latencyMs.value = Date.now() - startedAt;
      misses.value = 0;
      state.value = "connected";
    } catch {
      misses.value += 1;
      latencyMs.value = null;
      state.value = misses.value > 1 ? "reconnecting" : "disconnected";
    } finally {
      attempts.value += 1;
    }
  }

  const timer = setInterval(() => {
    if (!stopped) void check();
  }, PROBE_INTERVAL_MS);
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    // Node/vitest: an idle probe must never hold the process open.
    (timer as unknown as { unref: () => void }).unref();
  }
  void check();

  function stop(): void {
    stopped = true;
    clearInterval(timer);
  }
  onScopeDispose(stop);

  const result = computed<ProbeResult>(() => {
    const verdict = state.value;
    const streak = misses.value;
    return {
      connected: verdict === "connected",
      state: verdict,
      // hikari's canonical tier set is {local, ws, sse, poll} — it builds
      // the label key `statusBar.tier.<tier>` straight from this value, and
      // its quality table reads ONLY "local" as excellent. An in-process
      // command call is "local" to that table; spelling it "ipc" rendered
      // "Protocol ipc" and dropped quality to fair.
      transportTier: "local",
      tier: "local",
      latencyMs: latencyMs.value,
      // The 1-based attempt counter, clamped to the ladder's own depth.
      attemptNumber: Math.min(PROBE_RETRY_TOTAL, Math.max(1, attempts.value)),
      // …and the streak the pair is rendered from, on the SAME scale: the
      // first miss already reads as retry 1 of the depth (a light that says
      // "1 / 3" only from the SECOND miss would under-count the one it just
      // reported as disconnected).
      retryCount: Math.min(PROBE_RETRY_TOTAL, streak),
      retryTotal: streak > 0 ? PROBE_RETRY_TOTAL : 0,
      countdown: 0,
    };
  });

  return { result, check, stop };
}
