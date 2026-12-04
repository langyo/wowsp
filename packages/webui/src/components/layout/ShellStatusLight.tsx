/**
 * The shell's bottom-left status light — the ONE consumer of the page data
 * freshness store, and the reason the per-page refresh buttons could be
 * retired (the 2026-12-03 ruling).
 *
 * hikari's `HkConnectionStatus` already composes the whole traffic light:
 * the transport probe (host-injected), the version rows and — the part that
 * matters here — `useDataFreshness()`, the module store every page's
 * `useAutoRefresh` lane reports to. When a lane goes stale the dot turns
 * YELLOW while the transport itself is still green, the popover names the
 * lane, and clicking the light re-runs every stale lane. None of that is
 * re-derived here; this component only supplies the host facts.
 *
 * PROBE: this app has no long-lived socket (the desktop transport is Tauri
 * `invoke`, the browser one a same-origin fetch), so there is no transport
 * tier to surface. It injects an explicit, honest probe rather than letting
 * hikari's default stand in, because "never touches the network without an
 * injection" is the shell's pinned contract and an unknown grey light next
 * to a live app would read as a fault.
 *
 * IDENTITY: the version row renders the same build-time stamp the About
 * modal shows (`__APP_VERSION__`, resolved by the webui's vite define).
 *
 * ENGINE HEALTH: provided as an explicit NULL ref. The demo/engine pair
 * chest tracks has no analogue here — this app's "backend" is its own Tauri
 * process, not a separately versioned engine — so there is no envelope to
 * surface. Injecting the empty ref is deliberate: it keeps the popover's
 * engine row honestly empty instead of letting hikari fall back to a
 * default that would imply a second component exists.
 *
 * KNOWN BOUNDARY (elevation): this light lives in the shell's page column,
 * strictly below every floating layer on hikari's scale, so an open modal
 * (the settings window is the common one) covers it. That is the intended
 * trade — the alternative is hoisting the light above modals, which would
 * put a "your data is behind" signal on top of the very window the operator
 * is working in. The yellow verdict is still there when the window closes,
 * and hikari's lane click-through recovers without a page reload.
 */
import { defineComponent, provide, ref } from "vue";

import {
  HkConnectionStatus,
  HK_CONNECTION_PROBE,
  HK_ENGINE_HEALTH,
} from "@celestia-island/hikari";

/** The panel's build-time version, guarded for contexts without the vite
 *  define (vitest / a bare browser). Mirrors the helper the AI badge uses. */
function panelVersion(): string {
  const injected = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "";
  return injected.trim() || "dev";
}

export default defineComponent({
  name: "ShellStatusLight",
  setup() {
    /** The host's own transport verdict. This app talks to its backend
     *  through Tauri IPC in-process (desktop) or a same-origin fetch
     *  (browser), with no reconnect ladder and no transport tier to
     *  report — so the mounted page IS the proof that the shell is
     *  alive. A failed page load surfaces through the error boundary and
     *  the page's own lanes going stale, not through this dot; claiming
     *  anything else here would be inventing a fault channel. */
    // No separate engine identity in this app (see the header note): the
    // empty ref keeps the popover's engine row honestly blank.
    provide(HK_ENGINE_HEALTH, ref(null));

    provide(HK_CONNECTION_PROBE, {
      result: ref({
        connected: true,
        state: "connected" as const,
        transportTier: "ipc",
        tier: "ipc",
        latencyMs: null,
        attemptNumber: 0,
        retryCount: 0,
        retryTotal: 0,
        countdown: 0,
      }),
      retryNow: () => {},
    });

    return () => (
      <HkConnectionStatus version={panelVersion()} compact />
    );
  },
});
