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
 * PROBE: a REAL verdict, not a constant. `BackendProbe` asks the backend
 * `get_session_state` every 15 s over the same IPC bridge every page's data
 * comes through, so a dead Rust side turns the dot amber on the first miss
 * and amber-with-a-streak from the second, while one answer clears it. (The
 * previous cut injected a constant `connected` — see that module's header for
 * why that was the wrong fix and what was traded.)
 *
 * The messages the light's popover lists are the other half of the same
 * ruling: pages post them through hikari's status-message channel
 * (`useStatusMessage`), and `HkConnectionStatus` reads that module store
 * itself — this component adds nothing to that path. They are WORDS only; a
 * message never paints this dot.
 *
 * IDENTITY: the version row renders the same build-time stamp the About
 * modal shows (`__APP_VERSION__`, resolved by the webui's vite define).
 *
 * ENGINE HEALTH: provided as an explicit NULL ref. The demo/engine pair
 * chest tracks has no analogue here — this app's backend is its own Tauri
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

import { useBackendProbe } from "./BackendProbe";

/** The panel's build-time version, guarded for contexts without the vite
 *  define (vitest / a bare browser). Mirrors the helper the AI badge uses. */
function panelVersion(): string {
  const injected = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "";
  return injected.trim() || "dev";
}

export default defineComponent({
  name: "ShellStatusLight",
  setup() {
    // The link's verdict, measured (see BackendProbe): the light turns amber
    // when the backend stops answering, and clicking it probes once now.
    const probe = useBackendProbe();
    provide(HK_CONNECTION_PROBE, {
      result: probe.result,
      retryNow: () => {
        void probe.check();
      },
    });
    // No separate engine identity in this app (see the header note): the
    // empty ref keeps the popover's engine row honestly blank.
    provide(HK_ENGINE_HEALTH, ref(null));

    return () => (
      // standalone={false}: hikari's standalone face wraps the bar in its
      // own fixed, full-width <footer class="s-status-bar"> band that
      // paints OVER the docked sidebar's footer — the Account button under
      // it became unclickable and the settings-layout E2E suite died on
      // the occlusion (2026-12-10 triage). Composed into .app-shell__foot
      // instead, it stays the in-column strip that footer was built for.
      <HkConnectionStatus version={panelVersion()} compact standalone={false} />
    );
  },
});
