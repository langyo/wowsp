import { defineComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";

import {
  HkBlockingToast,
  HkCheckbox,
  HkDrawer,
  HkErrorBoundary,
  HkModal,
  HkScrollContainer,
  HkToast,
  useBreakpoint,
  useToast,
} from "@celestia-island/hikari";
import { useCloseRequest } from "@celestia-island/hikari/runtime";

import { useConfigStore } from "@/stores/config";
import { useAccountStore } from "@/stores/account";
import { useGameStatusStore } from "@/stores/gameStatus";
import { useSessionStore } from "@/stores/session";
import { useCrashStore } from "@/stores/crash";
import { useUpdaterStore } from "@/stores/updater";
import { useCacheStore } from "@/stores/cache";
import { useCapabilitiesStore } from "@/stores/capabilities";
import { useNavUiStore } from "@/stores/navUi";
import { usePluginUpdatesStore } from "@/stores/pluginUpdates";
import { useCloseBehaviorStore } from "@/stores/closeBehavior";
import { useIngamePluginStore } from "@/stores/ingamePlugin";
import { usePluginPromptStore } from "@/stores/pluginPrompt";
import { useDuplicateInstallStore } from "@/stores/duplicateInstall";
import { shouldRaiseDelta, useOnboardingItemsStore } from "@/stores/onboardingItems";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import {
  initModelPack,
  wireModelPackFromShell,
} from "@/features/holographic/modelLoader";
import { initDogtagPack } from "@/utils/dogtagAssets";
import { peekLastRunVersion } from "@/utils/lastRunVersion";
import { setRuntimeKit } from "@/utils/shipKit";
import { api } from "@/api";
import { isMobileApp, isNative } from "@/utils/platform";
import OnboardingWizard from "./OnboardingWizard";
import GamePathSetupModal from "@/components/gamedetect/GamePathSetupModal";
import PluginInstallPromptModal from "@/features/replay/PluginInstallPromptModal";
import DuplicateInstallPromptModal from "./DuplicateInstallPromptModal";
import SettingsModal from "./SettingsModal";
import SettingsSheet from "./SettingsSheet";
import Sidebar from "./Sidebar";
import AudioPlayerToast from "./AudioPlayerToast";
import DownloadToast from "./DownloadToast";
import UpdateAppliedToast from "./UpdateAppliedToast";
import UpdateStrandedToast from "./UpdateStrandedToast";
import PiggyReminderToast from "./PiggyReminderToast";
import ModConflictToast from "./ModConflictToast";
import ManualLocateOverlay from "@/features/replay/ManualLocateOverlay";
import ScreenSchemeToast from "@/components/settings/ScreenSchemeToast";
import WallpaperRenderer from "./WallpaperRenderer";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { t } from "@/i18n";
import "./AppShell.scss";

/**
 * Root layout shell: sidebar (left) + main content (right). Loads accounts +
 * starts the game-status poller on mount. Subscribes through hikari-host's
 * close-request hook (the hook acks the Rust watchdog first) to show a
 * quit-vs-minimize confirm dialog (HkModal with a footer action group),
 * unless a choice was already remembered in the closeBehavior
 * store (the same one the settings' closeBehavior section edits) — then that
 * action runs straight away. On first launch (until completed) it also runs
 * the four-step onboarding wizard, whose first step carries the mandatory
 * free & open-source notice. Mounts the shared hikari service
 * containers: the toast host and an error boundary around the routed
 * content.
 *
 * Phone LAYOUT (viewport < 768px, hikari useBreakpoint): the persistent
 * sidebar becomes a left nav DRAWER (hamburger in the title bar toggles
 * it; hikari's back guard pushes a history entry so the Android back
 * gesture closes it; route changes close it too) and the settings window
 * swaps its host for the bottom-sheet frame (SettingsSheet — same store
 * flag, same body; hikari's HkModal backGuard handles the back gesture
 * there too). The phone APP build (isMobileApp) additionally skips the
 * game-path setup prompt, the desktop updater and its toast surfaces.
 */
export default defineComponent({
  name: "AppShell",
  setup() {
    const config = useConfigStore();
    const pluginUpdates = usePluginUpdatesStore();
    const accounts = useAccountStore();
    const gameStatus = useGameStatusStore();
    const session = useSessionStore();
    const crash = useCrashStore();
    const toast = useToast();
    const updater = useUpdaterStore();
    const cacheStore = useCacheStore();
    // Compile-time feature probe is shared by the map's AI layer and the
    // settings' resources page; start it before either surface mounts.
    const capabilities = useCapabilitiesStore();
    void capabilities.load();
    const navUi = useNavUiStore();
    const closeBehavior = useCloseBehaviorStore();
    const ingamePlugin = useIngamePluginStore();
    const pluginPrompt = usePluginPromptStore();
    const dupInstall = useDuplicateInstallStore();
    // The live win-probability ESTIMATE's Rust poller gate: the statsPrefs
    // flag (`liveWinprobEnabled`, opt-in — off by default) is pushed to the
    // backend once here at boot (the store has already loaded the blob by
    // the time the shell sets up) and again on every flip, so an opted-out
    // install never tails the in-progress container. Fire-and-forget: an
    // older shell without the command rejects quietly — the surfaces gate
    // on the pref themselves. The overlay window pushes the same flag from
    // its own prefs snapshot.
    const statsPrefs = useStatsPrefsStore();
    watch(
      () => statsPrefs.prefs.liveWinprobEnabled,
      (v) => void api.liveWinprobSetEnabled(v).catch(() => undefined),
      { immediate: true },
    );
    const route = useRoute();
    // Phone LAYOUT (viewport width — NOT the phone-app platform gate):
    // drawer nav + the settings bottom-sheet host instead of sidebar +
    // modal.
    const { isMobile } = useBreakpoint();
    // Phone APP build gate (see utils/platform): desktop-only features
    // (game-path prompt, updater, its toasts) stay off there.
    const mobileApp = isMobileApp();
    // The previous run's recorded version, read synchronously in setup —
    // BEFORE any child mounts: UpdateAppliedToast's mounted hook writes
    // THIS run's version into the same slot, and the startup pack pass
    // below must still see the pre-update value to know an app update
    // just landed (parent setup always runs ahead of child mounted hooks).
    const prevRunVersion = peekLastRunVersion();

    const showCloseDialog = ref(false);
    const rememberChoice = ref(false);
    const closing = ref<"quit" | "minimize" | null>(null);
    // First-launch setup wizard (notice ack → prefs → theme → wallpaper).
    // Runs until completed — its absence includes pre-wizard installs, who
    // walk it once to adopt the new preference system. The wizard itself
    // also writes the legacy notice ack so older builds stay quiet.
    const showOnboarding = ref(
      localStorage.getItem("wowsp-onboarding-completed") === null,
    );
    // The versioned onboarding items (stores/onboardingItems): an existing
    // user whose registry still holds an unconfigured item gets the DELTA
    // wizard at boot — the same component in mode="delta", asking only the
    // pending items, once (its finish marks them configured). Re-evaluated
    // through the store's reactive map, so an item configured from Settings
    // drops out of `pending` without a re-read. NEVER while the full
    // wizard is up (full wins), and never in a boot whose full wizard
    // already ran: the full flow asks every item itself, so anything still
    // pending after it waits for the next boot rather than popping a
    // second wizard straight after the first.
    const onboardingItems = useOnboardingItemsStore();
    const showDeltaOnboarding = ref(false);
    // Game-path setup: pops on any launch where detection ends without an
    // active install (moved/unplugged library) so the user is asked to
    // locate the game right away instead of discovering it through a
    // failed armor load later — but never while the onboarding wizard is
    // up (it would cover the wizard), and never right after a wizard run:
    // its game step IS the same ask (detection list + browse + redetect),
    // so popping the modal again would double-prompt the question the user
    // just consciously answered or skipped. The phone app build has no
    // local game install to locate — never pops.
    const gamePathMissing = ref(false);
    const showGamePathSetup = ref(false);
    // True from the moment a wizard run completes this boot (starts true
    // whenever the wizard is up) — see syncGamePathSetup below.
    const wizardHandledGameSetup = ref(showOnboarding.value);
    let unlistenClose: (() => void) | null = null;

    /** The completed marker's presence, read defensively: a throwing
     *  storage answers "absent", which keeps the delta down (the full
     *  wizard's own marker read above is the one that would have thrown
     *  first anyway). */
    function onboardingCompleted() {
      try {
        return localStorage.getItem("wowsp-onboarding-completed") !== null;
      } catch {
        return false;
      }
    }
    // The delta wizard's raise rule (see showDeltaOnboarding above): the
    // completed marker present, at least one pending item, no full wizard
    // up and no full run this boot. Immediate, so a pending registry raises
    // it right at boot.
    //
    // RAISED ONCE PER BOOT, and lowered only by the wizard itself (its
    // finish marks the shown items configured): answering an item mid-run
    // drops it out of `pending`, and that must not snap the window shut
    // under the user — flipping the estimate's switch on a one-item delta
    // would otherwise close the wizard before the button under the
    // switch is read. After a delta ran this boot it stays down until the
    // next boot.
    const deltaAskedThisBoot = ref(false);
    watch(
      () => [onboardingItems.pending.length, showOnboarding.value] as const,
      ([pending, full]) => {
        if (
          shouldRaiseDelta({
            fullUp: full,
            deltaAskedThisBoot: deltaAskedThisBoot.value,
            fullRanThisBoot: wizardHandledGameSetup.value,
            completed: onboardingCompleted(),
            pending,
          })
        ) {
          deltaAskedThisBoot.value = true;
          showDeltaOnboarding.value = true;
        }
      },
      { immediate: true },
    );

    /** Which mode the ONE mounted wizard instance runs in — latched when a
     *  mode OPENS and held through its close, so the modal's exit motion
     *  never repaints the title / step list under the other mode's copy
     *  (deriving it live from the two flags would flip it mid-transition). */
    const wizardMode = ref<"full" | "delta">("full");
    // Immediate: both flags are already resolved at this point (the full
    // wizard from the completed marker, the delta from its raise watcher
    // above) — the boot state must latch too.
    watch(
      showOnboarding,
      (v) => {
        if (v) wizardMode.value = "full";
      },
      { immediate: true },
    );
    watch(
      showDeltaOnboarding,
      (v) => {
        if (v) wizardMode.value = "delta";
      },
      { immediate: true },
    );

    /** Either wizard mode being up — both are non-closable windows that
     *  another modal must never cover. The PERMANENT suppressions
     *  (`wizardHandledGameSetup`, the plugin prompt's `wizardRan`) stay
     *  tied to the FULL wizard alone: a delta asks no game question, so it
     *  never counts as having asked one. */
    const anyWizardUp = () => showOnboarding.value || showDeltaOnboarding.value;

    function syncGamePathSetup() {
      showGamePathSetup.value =
        gamePathMissing.value && !anyWizardUp() && !wizardHandledGameSetup.value;
    }

    watch([showOnboarding, showDeltaOnboarding], () => syncGamePathSetup());

    // Boot-time in-game plugin ask — the second chance for existing
    // installs the wizard's plugin offer never covered (their onboarding
    // predates it, or a game path only appeared later). Fires ONCE per
    // boot, gated on the FIRST settled probe's snapshot — a mid-session
    // uninstall or client switch must not pop the window over a user who
    // just made that choice deliberately (the wizard's decline writes the
    // dismissal marker for the same reason). Never while the wizard runs
    // (its game step asks the same question), and never again once 不再提示
    // is checked (the settings' closeBehavior section keeps the manual way
    // back in). The DELTA wizard only holds the prompt while it is up
    // (a modal must not cover it); closing the delta lets this watcher
    // re-run and fire — it never counts as the wizard having asked.
    const pluginPromptFired = ref(false);
    let bootPluginAbsent: boolean | null = null;
    watch(
      () =>
        [
          showOnboarding.value,
          showDeltaOnboarding.value,
          wizardHandledGameSetup.value,
          config.activeInstall?.path ?? "",
          ingamePlugin.probed,
          ingamePlugin.state,
          pluginPrompt.dismissed,
        ] as const,
      ([onboarding, deltaUp, wizardRan, root, probed, state, dismissed]) => {
        if (probed && bootPluginAbsent === null) {
          bootPluginAbsent = state === "absent";
        }
        if (
          pluginPromptFired.value ||
          onboarding ||
          deltaUp ||
          wizardRan ||
          mobileApp ||
          dismissed ||
          !root ||
          !probed ||
          bootPluginAbsent !== true
        ) {
          return;
        }
        pluginPromptFired.value = true;
        pluginPrompt.open();
      },
      { immediate: true },
    );

    // Drawer hygiene: any navigation (nav link, footer button, settings
    // gear) closes the phone-layout drawer.
    watch(
      () => route.fullPath,
      () => navUi.close(),
    );

    // Layout flip while the settings window is open (a desktop window
    // squeezed under 768px or back): the SAME store flag drives both
    // hosts, and the mount below swaps SettingsSheet <-> SettingsModal
    // reactively — nothing to hand over anymore (the old modal->page
    // handover died with the /settings route page).

    async function handleCloseChoice(action: "quit" | "minimize") {
      // "Remember my choice" writes the SAME slot the settings' closeBehavior
      // radio edits, so a remembered close is always reversible there.
      if (rememberChoice.value) {
        closeBehavior.setAction(action);
      }
      closing.value = action;
      showCloseDialog.value = false;
      if (action === "quit") {
        // Use Rust-side process exit for a hard kill (bypasses any JS-side
        // promise queuing issues). The drain controller handles graceful
        // shutdown of background tasks before the process terminates.
        await invoke("quit_app");
      } else {
        const win = getCurrentWindow();
        await win.hide();
      }
      closing.value = null;
    }

    // Plugin freshness (client-version selector badge + one-click batch
    // update): assessed at boot and whenever the active client switches;
    // the mod hub and the batch pass itself poke refreshes after installs.
    watch(
      () => config.activeInstall?.path,
      () => void pluginUpdates.refresh(),
      { immediate: true },
    );

    onMounted(async () => {
      // Wire the model-pack cache from the shell before any surface needs
      // models. Unconditional inside the Tauri shell (dev included): the
      // production ensure/download pass below only FILLS a missing pack, it
      // is NOT what wires the loader — keeping the wiring inside the !DEV
      // gate left the replay view's diagnostic reading `cacheRoot = null
      // (unwired)` under `tauri dev`. Idempotent, no-op in a browser tab.
      void wireModelPackFromShell();
      // Portable-mode probe runs on EVERY surface — desktop (normal and
      // portable), the phone build and browser dev: the ship-detail aircraft
      // hint and the titlebar both read the flag, and the phone / browser
      // boots never reach init() below (mobile early-return, DEV / isNative
      // gates). The updater PASSES themselves stay desktop-only as documented
      // in DownloadToast.tsx; this probe merely resolves the build flavor.
      void updater.probePortable();
      // The WebView's own context menu is suppressed app-wide by
      // utils/nativeMenu (installed in bootstrap, every build — the old
      // production-gated block lived here).
      // Resource pack (production only; dev uses publicDir). APP UPDATES
      // GO FIRST: this pass waits for the updater's delayed probe, so a
      // pending app update (whose installer restarts the app) always
      // precedes a ~1.2 GB pack pull — the pack catches up after the
      // restart, where the first boot of the new build PROMPTS for it
      // (last-run version moved + manifest says outdated → blocking
      // toast, see offerUpdatePrompt). The pack auto-downloads ONLY when
      // entirely missing (lite install / wiped cache); an
      // outdated-but-present pack is surfaced in Settings → resources
      // instead of silently re-pulling. The phone app build skips the
      // updater entirely (update commands are unsupported there —
      // failures stay quiet); its pack ships INSIDE the APK, so it never
      // downloads either — the resources panel is the only mobile download
      // path.
      if (!import.meta.env.DEV) {
        void cacheStore.init();
        if (!mobileApp) {
          // Local-only dogtag wiring right at boot (no network, no download
          // card): ensures a present pack serves updated dogtags immediately
          // even while the app-update check is pending or deferred.
          void api
            .resCacheRoot()
            .then((root) => (root ? initDogtagPack(async () => root) : undefined))
            .catch(() => {});
        }
        // Ship-data hot updates (the `data-latest` release): a few KB,
        // silent, fire-and-forget — the bundled assets serve until this
        // lands and every failure (offline, mirror hiccup, older shell)
        // just means "retry next boot". This window takes the fresh data
        // when the pass updated something; overlay windows read the warmed
        // cache themselves at creation.
        void api
          .refreshDataPack()
          .then(async (updated) => {
            if (!updated) return;
            // Overlay windows read the warmed cache themselves at creation,
            // naming the battle realm they serve — this window just
            // refreshes both branches' copies.
            for (const branch of ["wg", "lesta"] as const) {
              const kit = await api.getShipKit(branch);
              if (kit != null) setRuntimeKit(kit, branch);
            }
          })
          .catch(() => {});
        void (async () => {
          // Phone build: bundled pack + optional downloaded update. Report
          // the bundled baseline first (same-origin /wowsp-res.json → the
          // shell's res commands), then wire the model/dogtag loaders to
          // the cache ONLY when a downloaded update is serving — otherwise
          // the loaders keep their default same-origin bundled URLs. No
          // ensure/download on startup, ever.
          if (mobileApp) {
            try {
              await cacheStore.reportBundledBaseline();
              const root = await api.resCacheRoot();
              if (root) {
                void initDogtagPack(async () => root).catch(() => {});
                void initModelPack(async () => root).catch(() => {});
              }
            } catch {
              // Older shell — bundled same-origin assets serve.
            }
            return;
          }
          try {
            await updater.init().then(() => updater.waitForCheck());
            if (updater.available) {
              // A newer build is pending and its prompt is up — the pack
              // waits for the post-update restart.
              return;
            }
            const status = await api.getResStatus();
            if (status.present) {
              // The resource pack is already on disk: wire BOTH models and
              // dogtags straight from the local cache root (no network, no
              // ensure pass, no top-right download card).
              const root = await api.resCacheRoot().catch(() => null);
              if (root) {
                void initDogtagPack(async () => root).catch(() => {});
                void initModelPack(async () => root).catch(() => {});
              }
              // Refresh the remote manifest silently so the resources panel's
              // banner (and post-app-update prompt below) has fresh info.
              await cacheStore.refreshUpdates();
              // First boot after an app update (the installer's relaunch —
              // the last-run version moved): the pack stood down while the
              // update was pending, so ask for its catch-up now instead of
              // waiting for the user to find the panel. A normal boot (same
              // version) stays silent — the resources-panel banner suffices;
              // a first-ever boot has no previous version to compare.
              const currentVersion = await getVersion().catch(() => null);
              if (
                currentVersion &&
                prevRunVersion &&
                prevRunVersion !== currentVersion &&
                cacheStore.anyUpdateAvailable
              ) {
                void cacheStore.offerUpdatePrompt();
              }
              return;
            }
            // Pack is genuinely absent (lite install / wiped cache): pull it
            // once and share that single ensure pass across both loaders.
            void initDogtagPack(() => cacheStore.ensure()).catch(() => {});
            await initModelPack(() => cacheStore.ensure());
          } catch {
            // Older shell / status command failed — prefer the local-only root
            // first so a present pack still never triggers a download card.
            const root = await api.resCacheRoot().catch(() => null);
            if (root) {
              void initDogtagPack(async () => root).catch(() => {});
              void initModelPack(async () => root).catch(() => {});
            } else {
              void initDogtagPack(() => cacheStore.ensure()).catch(() => {});
              void initModelPack(() => cacheStore.ensure()).catch(() => {});
            }
          }
        })();
      }
      // Restore the previously-selected client path before detecting, so a
      // rescan keeps the user's choice instead of always picking installs[0].
      // When detection completes WITHOUT an active install, ask for a manual
      // location once the onboarding wizard is out of the way (the armor /
      // ballistics loader needs a game root). A transient detection failure
      // does not pop the modal — only a resolved-but-empty scan does.
      void config
        .load()
        .then(async () => {
          let detected = false;
          await config.detect().then(
            () => (detected = true),
            () => (detected = false),
          );
          gamePathMissing.value = detected && !config.activeInstall && !mobileApp;
          syncGamePathSetup();
        })
        .catch(() => {});
      void accounts.load();
      // The process watch only makes sense inside the DESKTOP shell: a
      // browser dev preview has no IPC bridge behind the /api shim, so its
      // 3 s poll would only flood the Vite proxy with ECONNREFUSED
      // (2026-11-07 report). The phone app build has no local game to
      // watch either (isMobileApp gates every other game-process feature
      // in this shell), so its poll was a wasted 3 s IPC round-trip
      // answering "no processes" forever (2026-12-15 mobile audit).
      if (isNative() && !mobileApp) gameStatus.start();
      session.start();
      // Crash watchdog mirror (wowsp://game-crash + the retained list);
      // quiet everywhere the backend has no watchdog (browser dev, phone).
      crash.start();
      // Warm the whole per-ship GameParams cache for the resolved install in
      // the background (desktop): the backend decodes GameParams once and
      // writes every ship's slice, so opening any ship is a cache hit
      // instead of its own multi-second unpack. The command is idempotent —
      // a fill marker matching the live build skips in one readdir — and
      // every failure (older shell, no install) stays silent. Fires when
      // detection lands and on later install switches (a different build
      // re-fills through the same marker contract).
      watch(
        () => config.activeInstall?.path ?? "",
        (root) => {
          if (root && isNative() && !mobileApp) {
            void api.warmShipGameparamsCache(root).catch(() => {});
          }
        },
      );
      // Follow the playing identity: when a battle roster identifies the
      // account actually logged in (the Rust session hub's display, matched
      // against the bound profiles), switch the active selection to it —
      // realm-keyed autoSwitchRealm cannot tell same-realm alts apart, but
      // the roster nickname can. Waits for the account registry to load
      // (a switch before that would persist an empty list), and follows
      // each identity only ONCE (per identity): a manual switch the user
      // makes while that identity is current is never fought over — only
      // the NEXT identity (the next alt's roster) follows.
      let followedAccountId: number | null = null;
      watch(
        () => [session.display, accounts.loading] as const,
        ([d, loading]) => {
          if (loading || !d?.playing || !d.registered || d.accountId == null) return;
          if (d.accountId === followedAccountId) return;
          followedAccountId = d.accountId;
          const cur = accounts.activeAccount;
          if (cur && cur.realm === d.realm && cur.accountId === d.accountId) return;
          void accounts
            .setActive(d.realm, d.accountId)
            .then(() => {
              toast.info(t("account.autoSwitched", { name: d.nickname }));
            })
            .catch(() => undefined);
        },
      );

      // Shun auto-update: probe portable mode, then a delayed version check.
      // The check itself is silent — failures live in the store for
      // AboutModal only; a newer version raises the hikari blocking-toast
      // prompt from the store. Browser dev mode has no updater, and the
      // phone app build has no desktop updater at all (updates ship through
      // the store pipeline there — keep it quiet).
      if (isNative() && !mobileApp) {
        void updater.init().then(() => updater.scheduleAutoCheck());
      }

      // Duplicate-install hygiene: a late check for the leftover a
      // pre-0.6.26 silent update could have left on the default path —
      // delayed past the updater's own prompt so the two never collide,
      // and the ask itself only rises when a leftover is actually live
      // (see stores/duplicateInstall.ts).
      if (isNative() && !mobileApp) {
        dupInstall.scheduleCheck();
      }

      // The close-request listener comes from hikari's runtime hook: it acks
      // `plugin:hikari-host|ack_close` as its FIRST action — standing the Rust
      // force-close watchdog down before the async dialog/action work below —
      // and it is a safe no-op outside a Tauri webview (plain browser tab, SSR),
      // so no isNative guard is needed. The quit-vs-tray decision stays a webui
      // concern; the hook only proves this renderer is alive.
      unlistenClose = useCloseRequest(() => {
        // The remembered action (AppShell's dialog checkbox / the settings'
        // closeBehavior radio — one store, one slot). "ask" is the stored
        // absence of a choice, and the store's loader already swept any
        // junk value on import, so no heal-write is needed here.
        const saved = closeBehavior.action;
        if (saved !== "ask") {
          void handleCloseChoice(saved);
        } else {
          // Fresh ask: the checkbox writes the SAME slot the settings'
          // closeBehavior radio edits, so a tick left over from an earlier
          // close would silently re-arm an action the user just cleared.
          rememberChoice.value = false;
          showCloseDialog.value = true;
        }
      });
    });
    onBeforeUnmount(() => {
      gameStatus.stop();
      session.stop();
      crash.stop();
      unlistenClose?.();
    });

    return () => (
      <div class="app-shell">
        <WallpaperRenderer />
        {/* Update prompting lives entirely in top-right toast surfaces —
            the updater store raises a blocking toast prompt (立即更新 +
            the cancel ✕, whose accessible name stays 稍后), then the
            shared DownloadToast pass card (spinner, progress bar, the
            same icon cancel); nothing renders inline here. */}
        {isMobile.value ? (
          // Phone-layout nav: the sidebar lives in a left drawer behind
          // the title-bar hamburger. hikari's back guard pushes a history
          // entry on open, so the Android back gesture (and the desktop
          // browser's back) closes it before anything else; route changes
          // close it via the watcher above.
          <HkDrawer
            modelValue={navUi.open}
            onUpdate:modelValue={(v: boolean) => (navUi.open = v)}
            side="left"
            title={t("nav.menu")}
            size="min(18.75rem, 84vw)"
            // NO BODY PADDING: the slot is the NAV PANEL, not prose. The
            // drawer's 1rem default inset the panel (`.sidebar--drawer`
            // already declares `width: 100%`), and because the panel's
            // overlay scroll rail rides the PANEL's edge, the rail floated
            // ~20px inside the drawer instead of hugging it (2026-11-27
            // field report; same shape hikari #1590 fixes for the shells).
            padding="none"
          >
            <Sidebar variant="drawer" />
          </HkDrawer>
        ) : (
          <Sidebar />
        )}
        <main class="app-shell__main">
          {/* Shared page scroll region: the hikari scroll container owns the
              scrollbar (auto-hiding overlay track on the window's right edge)
              and every routed page scrolls inside its viewport. */}
          <HkScrollContainer class="app-shell__scroll">
            <HkErrorBoundary name="AppShell" retryLabel={t("common.reload")}>
              <router-view
                v-slots={{
                  default: ({ Component, route }: { Component: unknown; route: { path: string } }) => (
                    <div class="app-shell__page" key={route.path}>
                      {Component as JSX.Element}
                    </div>
                  ),
                }}
              />
            </HkErrorBoundary>
          </HkScrollContainer>
        </main>
        <HkToast />
        {/* Blocking-toast host: mounts right after the transient stack so
            the update prompt card paints above it (hikari's shell
            convention — the two share one top-right column). */}
        <HkBlockingToast />
        {/* After-update success card (已更新到 v…): raises once on the
            first boot following an installer pass — the version moved
            since the last recorded run — and its 查看 action lands in
            the settings' changelog section. Renders nothing outside the
            desktop Tauri shell, so it mounts unconditionally here. */}
        <UpdateAppliedToast />
        {/* Stranded-update recovery card (上次自动更新未能完成): raises
            when the startup reconciliation finds the previous launch
            handed off to an update that never landed — 干净重装 re-runs
            the downloaded installer as a visible wizard, 打开下载页
            falls back to the website. Renders nothing outside the
            desktop Tauri shell, so it mounts unconditionally here. */}
        <UpdateStrandedToast />
        {/* Preview-audio controller card (voice-line playback: play/pause,
            seek, stop) — the update pass card's slot and surface. Renders
            nothing while the audioPlayer store is idle, so it mounts
            unconditionally in the same top-right toast column. */}
        <AudioPlayerToast />
        {/* THE download pass card — the ONE surface every download renders
            on: app installer, resource pack, decision-model pack, the plugin
            update batch, and any future context of the unified download
            context. Nothing renders inline in a settings pane and no kind
            carries a bespoke card any more, so a download looks identical
            wherever it was started from and stays visible with its pane
            closed. Renders nothing while every context is idle, so it mounts
            unconditionally next to the blocking host in the same column. */}
        <DownloadToast />
        {/* The piggy's periodic visitation card (猪猪找你有点事儿): one
            card per period — first use + 7 days, then monthly — whose
            action lands in the settings' About section and arms the
            piggy's greeting there. Renders nothing outside the desktop
            Tauri shell, so it mounts unconditionally in the same column. */}
        <PiggyReminderToast />
        {/* Pre-launch mod-conflict alert card (commands/mod_integrity.rs):
            asks the user to resolve mod problems the backend scanner proved
            would break the game UI — the game-boot push plus a delayed
            one-shot boot scan. Desktop-native only, renders nothing
            otherwise, so it mounts unconditionally in the same column. */}
        <ModConflictToast />

        {/* In-game manual-locate picker (cached-frame drag box for the
            live-battle panel's 手动定位 flow): renders nothing until the
            manualLocate store opens it, then shows as a plain HkModal
            sub-window — same window context as Settings. See
            features/replay/ManualLocateOverlay. */}
        <ManualLocateOverlay />

        {/* Screen-scheme event lane + new-scheme toast (the layout
            poller's wowsp://screen-schemes push): renders nothing; the
            store behind it feeds the calibration section's scheme picker.
            Desktop only — the phone build has no overlay poller. */}
        {!mobileApp ? <ScreenSchemeToast /> : null}

        {/* Close confirm dialog — footer carries the action button group. */}
        <HkModal
          modelValue={showCloseDialog.value}
          onUpdate:modelValue={(v: boolean) => (showCloseDialog.value = v)}
          title={t("tray.closeTitle")}
          width="24rem"
          footerActions={[
            {
              label: t("tray.minimize"),
              variant: "secondary",
              loading: closing.value === "minimize",
              onClick: () => void handleCloseChoice("minimize"),
            },
            {
              label: t("tray.quit"),
              variant: "danger",
              loading: closing.value === "quit",
              onClick: () => void handleCloseChoice("quit"),
            },
          ]}
        >
          {{
            default: () => (
              <div class="close-dialog__body">
                <p class="close-dialog__msg">{t("tray.closeMsg")}</p>
                <HkCheckbox
                  modelValue={rememberChoice.value}
                  onUpdate:modelValue={(v: boolean) => (rememberChoice.value = v)}
                  label={t("tray.remember")}
                />
              </div>
            ),
          }}
        </HkModal>

        {/* First-launch setup wizard — a non-closable window on the shared
            modal shell; the only way forward is finishing it (its first step
            carries the old notice's countdown-gated ack). The same component
            in mode="delta" asks an existing user only the unconfigured
            onboarding items at boot; the two modes never run at once (full
            wins), so one always-mounted instance serves both and keeps the
            shell's open/close motion. */}
        <OnboardingWizard
          modelValue={showOnboarding.value || showDeltaOnboarding.value}
          mode={wizardMode.value}
          onUpdate:modelValue={(v: boolean) => {
            if (v) return;
            // finish() closes whichever mode is up (the full wizard, else
            // the delta).
            if (showOnboarding.value) showOnboarding.value = false;
            else showDeltaOnboarding.value = false;
          }}
        />

        {/* Game-path first-launch prompt — fires whenever the detect pass
            ends without an active install; also reachable from the
            ship-detail armor-error banner. Never on the phone app build
            (no local game install to locate — the flag itself stays
            false there, this is a belt-and-braces render guard). */}
        {!mobileApp ? (
          <GamePathSetupModal
            modelValue={showGamePathSetup.value}
            onUpdate:modelValue={(v: boolean) => (showGamePathSetup.value = v)}
          />
        ) : null}

        {/* In-game plugin install prompt — the boot-time second-chance ask
            for existing installs (auto-raised above) and the settings'
            manual re-check; visibility lives in the pluginPrompt store so
            both entry points share one window. Desktop-app only: the
            phone app has no game install to write the plugin into. */}
        {!mobileApp ? <PluginInstallPromptModal /> : null}

        {/* Duplicate-install ask — the boot-time cleanup prompt over
            the duplicateInstall store (desktop-app only, same lane as
            the updater). */}
        {!mobileApp ? <DuplicateInstallPromptModal /> : null}

        {/* Settings window — the shared settings body's app-singleton
            host, opened from the title-bar gear or the sidebar's client /
            account buttons (optionally landing on a section); state lives
            in the settingsUi store. Both layouts raise the same store
            flag: desktop mounts the modal frame, phone layout the
            bottom-sheet frame (hikari docks HkModal at <=767px; its
            backGuard makes the Android back gesture close it — the
            shittim-chest every-window-pops-from-the-bottom convention). */}
        {isMobile.value ? <SettingsSheet /> : <SettingsModal />}
      </div>
    );
  },
});
