/** Desktop boot-time gateway resume: the mobile-service toggle is
 *  persisted, but the publisher task is process-local. Without this the
 *  app restarted with `enabled: true` looks enabled while no socket is
 *  live, so the phone's host presence says "desktop offline" until the
 *  user toggles the service off and on again. This runs once per app
 *  run in the main window: read config + the publisher snapshot, then
 *  start the publisher on the session-hub route when the service is on,
 *  stopped, and a route exists. A Turnstile demand lands on the existing
 *  GatewayCaptchaHint card (the start command surfaces the captcha
 *  phase), so nothing here bypasses the challenge. */
import { onMounted, watch } from "vue";

import { useGatewayStore } from "@/stores/gateway";
import { useShownPlayer } from "@/composables/useShownPlayer";
import { isMobileApp } from "@/utils/platform";
import { gatewayRoute } from "./gatewayBattle";
import { shouldAutoResume } from "./gatewayPresence";

export function useGatewayAutoResume(): void {
  if (isMobileApp()) return;
  const gateway = useGatewayStore();
  const { shownPlayer } = useShownPlayer();

  const route = () => {
    const p = shownPlayer.value;
    return p && p.accountId != null ? gatewayRoute(p.realm, p.accountId) : null;
  };

  onMounted(() => {
    void (async () => {
      await gateway.loadConfig();
      const status = await gateway.refreshPublishStatus();
      if (status == null) return; // no host snapshot — do not guess
      const bootPhase = gateway.pubPhase;
      if (bootPhase !== "stopped") return;
      // The session hub resolves the shown player asynchronously: wait for
      // the first route, then decide ONCE. The watcher stops there — a
      // publisher that later parks on "game exited" keeps its Rust task
      // (it reconnects when the client starts), and the user's own toggle
      // owns every later start, so this gate must never fire again.
      let done = false;
      let stop: (() => void) | null = null;
      stop = watch(
        route,
        (r) => {
          if (!r || done) return;
          done = true;
          stop?.();
          // A user who already toggled the service (or any other phase
          // transition) since the boot snapshot owns the publisher now:
          // never start a second session over it.
          if (gateway.pubPhase !== bootPhase) return;
          if (!shouldAutoResume({ enabled: gateway.config.enabled, phase: bootPhase, route: r }))
            return;
          // A captcha demand is the expected path: the store receives the
          // captcha phase and the sidebar's GatewayCaptchaHint owns the retry.
          void gateway.startPublish(r).catch(() => undefined);
        },
        { immediate: true },
      );
      if (done) stop();
    })();
  });
}
