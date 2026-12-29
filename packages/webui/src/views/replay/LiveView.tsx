/**
 * Live-battle page (/live, desktop app only). Extracted from the old
 * ReplayView live pane: while the game runs it watches the replays folder
 * (a fresh .wowsreplay = battle over → SETTLING) and polls
 * tempArenaInfo.json every 3s so LiveBattlePanel's roster stays fresh; the
 * panel renders the LIVE/settling pill, the battle clock, the mode pill and
 * the map name in its own head — this page only wraps the full-height body
 * around it (no page title of its own: the panel's heading IS the title).
 *
 * While the game is off (and no roster lingers) the body shows the
 * LiveIdleGuide two-step onboarding instead of the panel. The phone app
 * build has no local game install to watch — its body is the GATEWAY live
 * view instead (the pushed, same-account battle: auto-waiting state, the
 * 开始连接 handshake, captcha/password bottom sheets and the pushed frames
 * rendered through the same LiveBattlePanel; see
 * features/replay/gateway/GatewayLiveView). None of the local watchers
 * mount there.
 *
 * The body also hosts the post-battle review dock (LiveBattleKudos): this
 * page owns both of its signals — the roster's arrival arms the player's
 * pre-battle baseline while the battle is on (random/ranked only), and the
 * settling poll's replay hands every finished battle over for evaluation
 * and the local AI review (stores/battleKudos).
 */
import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";

import { api } from "@/api";
import { useGameDetect } from "@/features/gamedetect/useGameDetect";
import GatewayLiveView from "@/features/replay/gateway/GatewayLiveView";
import LiveBattleKudos from "@/features/replay/LiveBattleKudos";
import LiveBattlePanel from "@/features/replay/LiveBattlePanel";
import LiveIdleGuide from "@/features/replay/LiveIdleGuide";
import LiveSelfPanel from "@/features/replay/LiveSelfPanel";
import { useBattleClock } from "@/features/replay/useBattleClock";
import { useLiveKudos } from "@/features/replay/useLiveKudos";
import { useAccountStore } from "@/stores/account";
import { useGameStatusStore } from "@/stores/gameStatus";
import { useIngamePluginStore } from "@/stores/ingamePlugin";
import { useLiveUiStore } from "@/stores/liveUi";
import { useOverlayStore } from "@/stores/overlay";
import { isMobileApp } from "@/utils/platform";
import { hasSingleTeamRoster, modeKey } from "@/utils/modeColors";
import { replaysDir } from "@/utils/mapNames";
import "./LiveView.scss";

/** Hard end-of-battle fallback (see LiveView's battleCap watcher): PvP
 *  modes end at 20 min, everything else (co-op / operations / training
 *  rooms, which legitimately run long) at 30 min — matching the Rust
 *  overlay window's ARENA_FRESHNESS_SECS. */
const PVP_BATTLE_CAP_SECS = 20 * 60;
const PVE_BATTLE_CAP_SECS = 30 * 60;

export default defineComponent({
  name: "LiveView",
  setup() {
    if (isMobileApp()) {
      // Phone app build: the gateway receive side (account chip + route
      // entry + waiting hint; the connect button owns the socket).
      return () => (
        <main class="live-view">
          <GatewayLiveView />
        </main>
      );
    }

    const gd = useGameDetect();
    const accounts = useAccountStore();
    const gameStatus = useGameStatusStore();
    const overlay = useOverlayStore();
    const plugin = useIngamePluginStore();
    const liveUi = useLiveUiStore();

    /** The replays dir every live read polls (arena roster + settling
     *  replay snapshot): the WATCHED instance's folder (the sidebar's
     *  instance cards pick it — see the gameStatus store). While a client
     *  runs, ITS replays folder is the one receiving tempArenaInfo.json
     *  and the settling .wowsreplay. Undefined = let the backend resolve —
     *  its PreferRunning chain finds the validated running root, which
     *  beats guessing from the active install when the watched entry has
     *  no matched install. */
    const arenaDir = computed(() => {
      const root = gameStatus.process.matchedInstall?.path;
      return root ? replaysDir(root) : undefined;
    });

    /** The selection-tier fallback: the battle's own LATCHED realm first
     *  (frozen when this arena file first appeared — running client
     *  first, selection tiers as the fallback — so the battle belongs to
     *  the server it played on and the bottom-left client-version /
     *  account switchers cannot retarget an ended battle's roster; see
     *  the overlay store's battleRealm), then the current selection
     *  tiers, else the default. */
    const selectionRealm = computed(() => {
      if (overlay.battleRealm) return overlay.battleRealm;
      return (
        gd.config.activeInstall?.realm ??
        accounts.activeAccount?.realm ??
        accounts.activeRealm ??
        "asia"
      );
    });

    /** The realm to query live-roster stats against. An ENDED battle's
     *  roster is pinned to its latched battle realm first: the retained
     *  review survives preferred-instance handovers (the session guard's
     *  ended carve-out), and without this pin the next client's realm —
     *  probe or process tier — would re-route the whole roster there and
     *  overwrite correct rows with foreign-cluster answers (#926's bug
     *  class, via the retention this guard carve-out enables). Otherwise:
     *  the probe's ground truth while fresh, then the running client, then
     *  the selection fallback above. */
    const realm = computed(() => {
      if (overlay.battleEnded && overlay.battleRealm) return overlay.battleRealm;
      return (
        plugin.liveSelfRealm ||
        gameStatus.process.matchedInstall?.realm ||
        selectionRealm.value
      );
    });

    /** Live battle clock (from tempArenaInfo's dateTime) — feeds the
     *  battle-duration cap below; the visible clock rides the panel. */
    const liveClock = useBattleClock(() => overlay.arenaInfo?.dateTime ?? null);

    /** Battle lifecycle: while the game runs, watch the replays folder —
     *  the game writes the .wowsreplay file when the battle ENDS, so a new
     *  file is the direct "match over" signal. On detection: flip to
     *  SETTLING (结算中 — stats screen, replay not yet final). When the
     *  game process exits, return to idle. A NEXT battle's roster (fresh
     *  tempArenaInfo dateTime) re-arms the battle phase — without this the
     *  settling pill would stick for every battle after the first in one
     *  game session. */
    const livePhase = ref<"idle" | "battle" | "settling">("idle");
    /** The just-finished battle's replay file (a full path — listReplays
     *  walks absolute), latched by the settling poller: the self-stats
     *  panel's authoritative full parse reads it. Kept until the next
     *  battle re-arms the phase. */
    const settledReplay = ref<string | null>(null);
    let baselineFiles: Set<string> | null = null;
    async function snapshotReplayDir(): Promise<Set<string> | null> {
      try {
        const files = await api.listReplays(arenaDir.value);
        return new Set(files);
      } catch {
        return null;
      }
    }
    /** Arm the battle phase for a running game: flip to "battle" and
     *  snapshot the replay-dir baseline. Shared by the running-transition
     *  watcher and onMounted — opening /live after the battle already
     *  started must land in the same state a mid-page game start would. */
    async function armBattlePhase() {
      livePhase.value = "battle";
      settledReplay.value = null;
      baselineFiles = await snapshotReplayDir();
    }
    watch(
      () => gameStatus.process.running,
      async (running) => {
        if (running) {
          await armBattlePhase();
        } else {
          livePhase.value = "idle";
          baselineFiles = null;
        }
      },
    );
    watch(
      () => overlay.arenaInfo?.dateTime ?? null,
      (stamp, prev) => {
        if (stamp != null && stamp !== prev && gameStatus.process.running) {
          void armBattlePhase();
        }
      },
    );

    /** Session-identity clears (client switched / relaunched with another
     *  account — the App-level useLiveSessionGuard) empty the roster store;
     *  re-arm the battle phase here so the latched settled replay can't
     *  resurrect the previous battle's parse on a later settle/remount, and
     *  the settling poller restarts against a fresh replay-dir baseline for
     *  the new session's first battle. */
    watch(
      () => overlay.arenaInfo == null,
      (empty) => {
        if (empty && gameStatus.process.running) void armBattlePhase();
      },
    );

    /** Hard end-of-battle fallback. A mid-battle quit writes no .wowsreplay
     *  (the settling watcher never fires) and the game deletes
     *  tempArenaInfo.json — the poll then flags the battle ended and the
     *  roster is retained on purpose, so the cap only guards a battle that
     *  is still LIVE (roster present, not ended, page in the battle phase):
     *  past the cap the roster is force-cleared until the next arena-info
     *  event repopulates it. Declared after the lifecycle block above —
     *  its getter reads `livePhase`, and `watch` evaluates the getter
     *  synchronously. */
    const battleCapHit = computed(() => {
      if (livePhase.value !== "battle" || overlay.battleEnded) return false;
      const a = overlay.arenaInfo;
      const elapsed = liveClock.elapsed.value;
      if (!a || elapsed == null) return false;
      const key = modeKey(
        a.matchGroup,
        a.scenario,
        null,
        a.botCount ?? 0,
        a.scriptedUnitCount ?? 0,
        // The live arena carries the full roster: a pve-family battle with
        // players but no enemy side is a story operation (行动) even when
        // its descriptor has no operation fingerprint — it must take the
        // PvE battle-duration cap, not the PvP one.
        hasSingleTeamRoster(a.vehicles),
      );
      const pvp =
        key === "pvp" ||
        key === "ranked" ||
        key === "clan" ||
        key === "brawl" ||
        key === "squad" ||
        key === "armsrace";
      return elapsed >= (pvp ? PVP_BATTLE_CAP_SECS : PVE_BATTLE_CAP_SECS);
    });
    watch(battleCapHit, (hit) => {
      if (hit) overlay.clearArenaInfo();
    });
    let endPoll: number | null = null;
    watch(
      livePhase,
      (ph) => {
        if (ph === "battle") {
          if (endPoll === null) {
            endPoll = window.setInterval(async () => {
              if (baselineFiles == null) {
                baselineFiles = await snapshotReplayDir();
                return;
              }
              const now = await snapshotReplayDir();
              if (!now) return;
              const fresh = [...now]
                .filter((f) => !baselineFiles!.has(f))
                .sort()
                .at(-1);
              if (fresh != null) {
                settledReplay.value = fresh;
                livePhase.value = "settling";
              } else {
                baselineFiles = now;
              }
            }, 3000);
          }
        } else if (endPoll !== null) {
          clearInterval(endPoll);
          endPoll = null;
        }
      },
      { immediate: true },
    );

    /** Post-battle review (赛后评价): the roster arms the player's
     *  pre-battle baseline (the store resolves the local player and freezes
     *  their career on the ship — only while the battle is still running),
     *  the settling replay hands the battle over for judgment. The wiring
     *  lives in useLiveKudos; its first arm waits for the arena read below,
     *  which settles the ended flag for a battle that ended while this page
     *  was unmounted. */
    const armKudos = useLiveKudos({
      arena: () => overlay.arenaInfo,
      realm: () => realm.value,
      ended: () => overlay.battleEnded,
      settledReplay: () => settledReplay.value,
    });

    // While the page is open, poll the game's tempArenaInfo.json so the
    // roster refreshes as players load in / the battle ends (the game
    // DELETES the file at battle end — an absent read flags the battle
    // ended and keeps the last roster on screen). The dir is EXPLICIT —
    // the WATCHED instance's replays folder (the sidebar's instance cards
    // pick it; without a matched install the dir is undefined and the
    // backend's PreferRunning chain resolves instead — see arenaDir) — so
    // on multi-client machines the poll reads the instance the user
    // selected, not the backend's preferred one.
    let arenaTimer: number | null = null;
    onMounted(async () => {
      await gd.detect();
      // The watcher above only sees running→true transitions while this page
      // is mounted — a game that started BEFORE /live opened never fires it.
      // Seed the phase directly so the SETTLING pill can show mid-battle.
      if (gameStatus.process.running) {
        await armBattlePhase();
      }
      void overlay.refreshArenaInfo(arenaDir.value).then(armKudos);
      arenaTimer = window.setInterval(
        () => void overlay.refreshArenaInfo(arenaDir.value),
        3000,
      );
    });
    onBeforeUnmount(() => {
      if (endPoll !== null) clearInterval(endPoll);
      if (arenaTimer !== null) clearInterval(arenaTimer);
    });

    /** Panel body: mount it while the game runs or a roster exists. With
     *  neither there is nothing live to watch — show the placeholder. A
     *  finished battle keeps its roster in the store (battleEnded), so the
     *  panel stays up with the "ended" badge instead of blanking.
     *  The Lesta arena is metadata-only (zero vehicles), so its lingering
     *  empty shape after the game exits must not count as a roster: an
     *  offline panel pinned by it would hide the idle guide's install
     *  actions forever (the 2026-12-26 RU field report). */
    const battleLive = computed(
      () =>
        gameStatus.process.running ||
        (overlay.arenaInfo != null && overlay.arenaInfo.vehicles.length > 0),
    );

    /** The two /live bodies share one mount point: the roster panel (全员
     * 战绩) or the personal one (我的战绩), switched by the title-bar
     *  segmented group (AppTitleBar) through the liveUi store. */
    const panel = () =>
      battleLive.value ? (
        liveUi.viewMode === "mine" ? (
          <LiveSelfPanel
            arena={overlay.arenaInfo}
            settling={livePhase.value === "settling"}
            ended={overlay.battleEnded}
            settledReplay={settledReplay.value ?? undefined}
          />
        ) : (
          <LiveBattlePanel
            arena={overlay.arenaInfo}
            settling={livePhase.value === "settling"}
            ended={overlay.battleEnded}
            realm={realm.value}
          />
        )
      ) : (
        <LiveIdleGuide />
      );

    return () => (
      <main class="live-view">
        {/* No page-level header, and the panel head carries no heading
            either ("实时对局" used to appear twice, then once — the slim
            eyebrow here plus the panel's title; both are gone and the
            name now rides the copy-shot watermark only). The idle guide
            carries its own. */}
        <div class="live-view__body">
          {panel()}
          {/* The kudos dock is the panel's SIBLING, not a child: it overlays
              the body's bottom from outside the panel's overflow clipping
              and stacking context, under either tab, and stays out of the
              share shots (those render the panel root). */}
          <LiveBattleKudos />
        </div>
      </main>
    );
  },
});
