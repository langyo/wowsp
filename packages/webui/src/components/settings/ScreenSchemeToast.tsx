/** App-wide screen-scheme event mount + the new-scheme toast.
 *
 *  Renders nothing, ever: this component exists so the backend's
 *  `wowsp://screen-schemes` push has ONE app-lifetime subscriber no
 *  matter which view is up (AppShell mounts it next to ManualLocateOverlay
 *  — same "always-on backend event lane" convention). The store
 *  (stores/screenSchemes) holds the subscription; this surface adds the
 *  only UI reflex: an event carrying `added` (the layout poller just
 *  recorded a monitor arrangement it had never seen — the anchor store
 *  remembered a calibration cache for it) raises an info toast. The toast
 *  stack is hikari's fixed top-right column already; no placement work.
 *
 *  Desktop-only: the phone app build has no overlay poller (AppShell
 *  gates the mount), so the list RPC the store fetches never runs there.
 */
import { defineComponent, onBeforeUnmount, watch } from "vue";
import { useToast } from "@celestia-island/hikari";

import { t } from "@/i18n";
import { useScreenSchemesStore } from "@/stores/screenSchemes";

export default defineComponent({
  name: "ScreenSchemeToast",
  setup() {
    const store = useScreenSchemesStore();
    const toast = useToast();
    void store.mount();
    const stop = watch(
      () => store.lastEvent,
      (event) => {
        if (event?.added != null) {
          toast.info(t("settings.screenSchemeAddedToast"));
        }
      },
    );
    onBeforeUnmount(() => {
      stop();
      store.unmount();
    });
    return () => null;
  },
});
