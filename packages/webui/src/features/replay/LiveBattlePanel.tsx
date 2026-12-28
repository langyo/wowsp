/**
 * Live-battle panel (the /live page body). Shows the current battle's mode,
 * map, roster with per-player WR / PR (fetched via the shared roster batch
 * pipeline — see `composables/useRosterStats.ts`) and the elapsed battle
 * clock.
 *
 * The two densities share the ONE aligned stat-column header but lay the row
 * out differently (a persisted stats pref picks):
 *   - compact (the shipped default): the post-battle matrix's one-line look —
 *     a leading class battle icon (team/sunk variant), the nick/clan +
 *     ship-name stack, the shared WR/PR/battles/avg-damage columns
 *     (`rosterStatCols`, the same cells the post-battle matrix renders) and
 *     the career-seal slot;
 *   - full: the post-battle full card's shape — a three-line identity stack
 *     (clan-tagged nick / every composition seal / tier + ship name) on the
 *     left, a right block stacking the same aligned stat line over the ship's
 *     combat card (`LiveShipMeta` — tier, class, nation, parameter ranges,
 *     and on ally rows the consumable/module/flag summary), and the
 *     career-seal slot still reserved at the end. Hovering the meta strip
 *     floats the condensed ship card.
 * Both densities put their stat cells on the same header tracks (the full
 * card's side grid takes the header's own ch template); a narrow panel stacks
 * the full card — identity first, then the aligned line + ship strip. The
 * compact row's ship name leads with the game's class battle icon, and — per
 * a stats pref, default on — every row washes with its player's PR-tier color
 * (red band red, purple band purple; see prTintVars). The panel's head
 * carries no title — status pills, tags and actions only (the /live page
 * title lives in the view's title bar).
 *
 * Every human row is clickable and jumps to the lookup (水表) view for that
 * player; hidden profiles keep muted "—" cells with the hidden-profile
 * tooltip instead of fake numbers. Each column title additionally carries
 * the team's aggregate per the chip toggles — all over the players whose
 * stats landed, in the roster's resolved stats-source view. The header is
 * ONE aligned render path for BOTH densities (the full card's side grid
 * takes its exact ch template): the title is the two-line mini table header
 * (a per-column label over a per-column mean — winrate / PR / battles / avg
 * damage, exactly the shared rosterColumns() grid) so every average sits on
 * its own column, above the stat cells of compact and full rows alike.
 *
 * The head also carries the share actions: the shared ShareShotButton (the
 * roster painted onto a watermarked PNG, same pipeline as the post-battle
 * panels — a ghost HkButton, not a bespoke pill) and, behind ONE standard
 * ⋯ row-actions trigger (HkRowActions — the post-battle share bar's
 * composition), the head's adjustment controls: manual stats refresh,
 * roster density and hide-all-nicknames, each a checked/disabled menu row.
 * Masking is ephemeral share-time state, not a pref — masked nicks never
 * reach the copied image either.
 *
 * Ships the offline bake predates (new releases / collaboration clones) are
 * backfilled at runtime: every roster refresh resolves unknown shipIds
 * against the player's own client GameParams (resolveRuntimeShips) and the
 * registrations re-sort and re-render the rows through the epoch trigger —
 * real tier/class/name in place of the unknown sentinel. A ship no database
 * ever answers shows the localized placeholder instead of a blank name.
 */
import {
  computed,
  defineComponent,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
  type CSSProperties,
  type VNode,
} from "vue";
import { useRouter } from "vue-router";
import {
  BadgeCheck,
  EyeOff,
  LocateFixed,
  Plug,
  RefreshCw,
  Rows3,
  ScanEye,
  TriangleAlert,
  Unplug,
} from "@lucide/vue";
import { HkRowActions, HkScrollContainer, HkTag, type HkMenuItem } from "@celestia-island/hikari";

import type { ArenaInfo, OverlayDiag, OverlayStatus, VehicleEntry } from "@/api";
import { api } from "@/api";
import BattleIcon from "@/components/base/BattleIcon";
// AppTag stays for the ROSTER-ROW identity voices (the cross-realm and
// bot marks) — they are not status pills and keep the app's overload
// faces per the 2026-12-12 direction, which moves only the status pills.
import AppTag from "@/components/base/AppTag";
import { useAccountStore } from "@/stores/account";
import { useConfigStore } from "@/stores/config";
import { useGameStatusStore } from "@/stores/gameStatus";
import { useIngamePluginStore } from "@/stores/ingamePlugin";
import { useLiveBuildsStore } from "@/stores/liveBuilds";
import { useLiveSelfStore } from "@/stores/liveSelf";
import { useOverlayConfigStore } from "@/stores/overlayConfig";
import { SETTINGS_ANCHOR_CALIBRATION_LIST, useSettingsUiStore } from "@/stores/settingsUi";
import { useLanguage } from "@/i18n/useLanguage";
import { t } from "@/i18n";
import { shipNameFromOfflineDb, shipOfflineEntry } from "@/features/holographic/modelLoader";
import ShareShotButton from "@/features/share/ShareShotButton";
import { divisionLetters } from "@/utils/divisions";
import { displayMapName } from "@/utils/mapNames";
import { branchFromPlayerRealm } from "@/utils/realms";
import { orderForTab, type TabOrderedVehicle } from "./liveTabOrder";
import { telemetryFrameVerdict } from "./telemetryFrameGate";
import LiveShipMeta from "./LiveShipMeta";
import { playerBuildView, type PlayerBuildView } from "./playerBuild";
import LiveStatsModeChip from "./LiveStatsModeChip";
import MapNameTag from "./MapNameTag";
import PhonePairingEntry from "./PhonePairingEntry";
import PluginStatusCard from "./PluginStatusCard";
import { telemetryGradeFor } from "./telemetryGrade";
import { WaitingRadarArt } from "./liveGuideArt";
import {
  rosterColumns,
  rosterShotCells,
  teamHeadLabelOf,
  rosterShotDashes,
  rosterStatCols,
  useNickMasking,
  useShareShot,
  type RosterColumnSpec,
} from "./postBattleShare";
import type { ShotColumn, ShotModel, ShotRow, ShotStat } from "./postBattleShot";
import {
  hasSingleTeamRoster,
  isOperationBattle,
  isSingleTeamTabLayout,
  modeColor,
  modeKey,
} from "@/utils/modeColors";
import { realmUsesShipNameOrder } from "@/utils/realms";
import { sameGamePath } from "@/utils/gamePath";
import { splitLiveRosterSides } from "@/utils/rosterSides";
import { resolveClientShipName, tabOrderExact } from "@/utils/tabOrderExact";
import { hkTagTintStyle } from "@/utils/tagTint";
import {
  battlesColor,
  careerStamp,
  damageColor,
  prTier,
  winrateColor,
  type CareerStamp,
  type StampKind,
} from "@/utils/winrate";
import { shipTierOf } from "@/utils/shipClass";
import { tierRoman } from "./shipLiveStats";
import {
  columnsNeedShipStats,
  overlayColumnDims,
  resolveRosterBattleScope,
  type ResolvedStatsMode,
} from "@/utils/statView";
import { scopedRosterView } from "@/utils/shipStatsScope";
import { aggregateTeamStats } from "@/utils/teamAggregate";
import {
  prAlgoForRequest,
  useStatsPrefsStore,
  type OverlayColumnScope,
} from "@/stores/statsPrefs";
import { useRosterStats, isAiName, type RosterStat } from "@/composables/useRosterStats";
import { useLiveCompositions } from "@/composables/useLiveCompositions";
import { SunkTracker, telemetrySunkSets, type SunkSide } from "@/utils/sunkTracker";
import { useBattleClock } from "./useBattleClock";
import { useLiveWinprob } from "./useLiveWinprob";
import WinprobChip from "./WinprobChip";
import KarmaSup from "@/components/base/KarmaSup";
import RatingStamp from "@/components/base/RatingStamp";
import { useMarkersStore } from "@/stores/markers";
import { markerTintClass } from "@/features/markers/markerTint";
import { markerColorLabel } from "@/features/markers/playerContextMenu";
import StampTag from "@/components/base/StampTag";
import DivisionTag from "@/components/base/DivisionTag";
import { HkSpinner } from "@celestia-island/hikari";
import { resolveRuntimeShips, runtimeShipEpoch } from "./runtimeShipIdentity";
import {
  registerEntityShipVariants,
  resetEntityShipVariants,
} from "./entityShipVariant";
import "./LiveBattlePanel.scss";

/** Localize a battle mode from its layered identity (matchGroup / scenario /
 *  battle script / roster bots / single-team roster shape). */
function modeLabelOf(
  group?: string | null,
  scenario?: string | null,
  eventType?: string | null,
  botCount = 0,
  scriptedUnitCount = 0,
  singleTeamRoster: boolean | null = null,
): string {
  const key = modeKey(group, scenario, eventType, botCount, scriptedUnitCount, singleTeamRoster);
  if (!key) return t("replay.mode._fallback");
  const i18nKey = "replay.mode." + key;
  const lbl = t(i18nKey);
  return lbl === i18nKey ? t("replay.mode._fallback") : lbl;
}

export default defineComponent({
  name: "LiveBattlePanel",
  props: {
    arena: { type: Object as () => ArenaInfo | null, default: null },
    /** Battle-end signal: a fresh .wowsreplay appeared in the replays dir
     *  (the game writes the file when the battle ends) — the battle is on
     *  the results screen, stats final but replay still settling. */
    settling: { type: Boolean, default: false },
    /** The battle is over for good (the game deleted tempArenaInfo.json —
     *  returned to port or quit): the roster on screen is the LAST battle's,
     *  kept until the next one starts. Renders the "battle ended" badge in
     *  place of LIVE/settling and retires the elapsed clock. */
    ended: { type: Boolean, default: false },
    /** Realm the battle is played on (from the active client install);
     *  used for both the stats lookup and the lookup-view jump. */
    realm: { type: String, default: "" },
  },
  setup(props) {
    const accounts = useAccountStore();
    const router = useRouter();
    const prefs = useStatsPrefsStore();
    /** Roster density: the compact one-line row (the post-battle matrix's
     *  look, the shipped default) or the post-battle full card's shape —
     *  a persisted stats pref flipped from the head's density toggle. */
    const compact = computed(() => prefs.prefs.liveRosterCompact);
    /** The career-seal slot's visibility — the header's right-edge
     *  compensation and the row's reserved slot read this ONE predicate (PR
     *  master + seals master; RatingStamp applies its own zh-locale wording
     *  gate INSIDE, so the slot must not key off the locale). With seals off
     *  both sides drop the 60px reserve together and the stat columns keep
     *  their shared x in both densities. */
    const sealSlotShown = computed(
      () => prefs.prefs.prEnabled && prefs.prefs.sealsEnabled,
    );
    const { uiLocale, dataLanguage } = useLanguage();
    // Declared BEFORE useRosterStats below: the composable's watches run
    // their getters synchronously at registration, and the `realms` option
    // closes over this store — a later declaration would be a TDZ throw
    // that unmounts the whole panel.
    const plugin = useIngamePluginStore();
    const gameStatus = useGameStatusStore();
    const config = useConfigStore();
    // Armor/GameParams root for the runtime ship-identity backfill — the
    // configured install, falling back to the running process's matched
    // install (same unification as useShipDetail).
    const gameRoot = computed(
      () => config.activeInstall?.path ?? gameStatus.process.matchedInstall?.path ?? "",
    );

    // ── Decoded ally builds (the hover card's loadout grid) ──────────────
    // Two sources live behind one store: the live temp-replay snapshot this
    // panel asks for itself (the self panel's poll only runs on the 我的 tab)
    // and — in a later wave — the in-game probe's event. Enemy builds do not
    // exist on the IPC surface, and buildViewFor() below never hands a view
    // to an enemy row.
    const liveSelfFeed = useLiveSelfStore();
    const liveBuilds = useLiveBuildsStore();
    const battleStamp = computed(() => props.arena?.dateTime ?? null);
    let buildsRetry: number | null = null;

    /** Stop the (bounded) replay-decode retry loop — called when the set
     *  lands, when the retry budget is spent, or as soon as a probe frame
     *  proves this battle's loadout is already live other than replay stream. */
    function stopBuildsRetry(): void {
      if (buildsRetry !== null) {
        clearInterval(buildsRetry);
        buildsRetry = null;
      }
    }

    /** Pull the probe's cross-root latest frame (mount + every battle change):
     *  the event is transition-only, so a panel mounting after the bridge
     *  published its frame would otherwise wait for the next change. The
     *  probe is an OPTIONAL source — an older shell has no command and the
     *  rejection is swallowed (the replay/self pipeline still runs). */
    async function pullProbeBuilds(): Promise<void> {
      try {
        const frame = await api.ingameBuildsSnapshot();
        if (!frame) return;
        liveBuilds.applyProbeBuilds(frame);
        if (liveBuilds.probeLive()) stopBuildsRetry();
      } catch {
        // Optional source: no bridge / older shell — replay or nothing.
      }
    }
    watch(
      battleStamp,
      (stamp) => {
        liveBuilds.beginBattle(stamp);
        liveSelfFeed.setArena(props.arena ?? null);
        stopBuildsRetry();
        if (!stamp) return;
        void pullProbeBuilds();
        // One decode per battle is enough (loadouts are static): retry slowly
        // only until the set lands, then stop — the game has first claim on
        // the CPU (same rule as the self panel's poll). The retry is BOUNDED:
        // a client whose version the decoder does not cover (or one that never
        // writes a temp replay) yields nothing all battle, and a
        // seconds-scale decode every 10 s for the whole match would tax the
        // game; the loadout lands within seconds on supported versions, so
        // ~90 s of attempts is ample.
        let attempts = 0;
        const attempt = () => {
          if (
            liveBuilds.probeLive() ||
            liveSelfFeed.allyBuilds.length > 0 ||
            ++attempts > 9
          ) {
            stopBuildsRetry();
            return;
          }
          void liveSelfFeed.refreshBuilds();
        };
        attempt();
        if (attempts <= 9) buildsRetry = window.setInterval(attempt, 10_000);
      },
      { immediate: true },
    );
    watch(
      () => liveSelfFeed.allyBuilds,
      (builds) => {
        const stamp = liveSelfFeed.allyBuildsBattle;
        if (stamp && builds.length > 0) liveBuilds.applyReplayBuilds(stamp, builds);
      },
      { immediate: true },
    );

    /** Hover-card loadout for one roster row: ally human rows only (enemy and
     *  AI rows never receive a build), null when no build joined the row. */
    const buildViewFor = (v: VehicleEntry): PlayerBuildView | null => {
      if (v.relation > 1 || isAiName(v.name)) return null;
      const hit = liveBuilds.lookup(v.name, v.shipId);
      if (!hit) return null;
      const shipType = v.shipId != null ? shipOfflineEntry(v.shipId)?.type ?? null : null;
      return playerBuildView(hit.build, {
        dataLanguage: dataLanguage.value,
        shipType,
        source: hit.source,
      });
    };
    // Backfill ships the offline bake predates: on every roster (or game
    // root) change, probe the unknown shipIds against the client's own
    // GameParams. Fire-and-forget — the resolver dedupes, attempts once per
    // (root, shipId, branch) and registers whatever resolves; the epoch
    // bump below then re-sorts and re-renders the affected rows.
    // The probe names the client the battle belongs to: the install kind
    // is the ground truth (a Lesta client's replay is Lesta data), the
    // player realm the fallback proxy (ru IS the Lesta cluster), wg else —
    // the two clients share ship ids but their data has diverged.
    const dataBranch = computed<"wg" | "lesta">(() => {
      const kind =
        config.activeInstall?.kind ?? gameStatus.process.matchedInstall?.kind ?? null;
      if (kind === "lesta") return "lesta";
      if (kind != null) return "wg";
      return branchFromPlayerRealm(props.realm || accounts.activeRealm);
    });
    watch(
      [() => props.arena, gameRoot],
      ([arena, root]) => {
        if (!arena) return;
        resolveRuntimeShips(
          arena.vehicles.map((v) => v.shipId),
          root,
          dataBranch.value,
        );
      },
      { immediate: true },
    );
    // Per-player hull variants (event ships, entityShipVariant.ts): resolve
    // every ally's actual hull off the ship's GameParams slice once the
    // decoded builds land — replay snapshot and probe frames alike
    // (fire-and-forget, deduped per shipId; failures keep the bake).
    watch(
      [() => liveBuilds.replayBuilds, () => liveBuilds.probeBuilds],
      ([replay, probe]) => {
        registerEntityShipVariants(
          [...replay, ...(liveBuilds.probeLive() ? [...probe.values()] : [])],
          gameRoot.value,
          dataBranch.value,
        );
      },
      { immediate: true },
    );
    // A new battle reuses entity ids and names — drop the previous
    // battle's per-player hull overrides so a late/failed decode can
    // never keep showing them (then re-register whatever is in hand).
    watch(() => liveBuilds.battle, (stamp, prev) => {
      if (stamp === prev) return;
      resetEntityShipVariants();
      registerEntityShipVariants(
        [
          ...liveBuilds.replayBuilds,
          ...(liveBuilds.probeLive() ? [...liveBuilds.probeBuilds.values()] : []),
        ],
        gameRoot.value,
        dataBranch.value,
      );
    });
    // The battle clock: `label` is the head's mm:ss pill, `elapsed` is the
    // very same reading in seconds — the axis the win-probability estimate
    // samples on, so the two can never disagree about how far in we are.
    const { label: clockLabel, elapsed: battleElapsed } = useBattleClock(
      () => props.arena?.dateTime ?? null,
    );

    const realm = computed(
      () => props.realm || accounts.activeRealm || "asia",
    );

    /** Clan Battles can be cross-server (军团战跨服): the live arena file
     *  carries no realm per player, so the batch probes the other WG
     *  clusters for names the home one cannot explain. Same semantics as
     *  modeKey's clan bucket (utils/modeColors: matchGroup containing
     *  "clan"). */
    const crossRealm = () =>
      (props.arena?.matchGroup ?? "").toLowerCase().includes("clan");

    const { stats, forceRefresh } = useRosterStats({
      realm: () => realm.value,
      arena: () => props.arena,
      crossRealm,
      // The probe's ground-truth per-name realms (straight off the game's
      // roster records): names found here resolve on THEIR cluster — the
      // cross-realm pass only remains for rows the probe could not report
      // (older build / roster mode without the plugin).
      realms: () => (plugin.installed ? plugin.playerRealms : null),
    });

    // ── Live win-probability estimate ────────────────────────────────────
    // The head's center chip: one number for the recorder's side, read off
    // the battle state the live temp container carries plus the two teams'
    // career numbers (this panel's own roster stats — the same rows the
    // columns below print). The composable owns the shared container poll
    // and refuses PvE shapes outright.
    const winprob = useLiveWinprob({
      arena: () => props.arena ?? null,
      stats: () => stats,
      elapsed: () => battleElapsed.value,
    });
    // The estimate is OPT-IN (`liveWinprobEnabled`, off by default — see
    // StatsPrefsControls): the state subscription below and the chip in the
    // matrix header exist only while the pref is on. Off, no frame is ever
    // accepted, so `current` stays null and nothing paints; flipping the
    // pref mid-battle subscribes / unsubscribes in place — the next frame
    // (one per container growth step) starts the curve over.
    const winprobOn = computed(() => prefs.prefs.liveWinprobEnabled);
    // The battle state arrives from the Rust live-state source (which tails
    // the container once per growth step, independent of which tabs are
    // open). A listener at the panel level is fine here: the overlay window
    // has its own.
    let winprobUnlisten: (() => void) | null = null;
    // A tab flip can unmount the panel while the listener is still being
    // registered: without this latch the late handle would stay attached to a
    // dead component for the rest of the session.
    let winprobMounted = false;
    // Subscription generation: a pref flip while a registration is in
    // flight must win over the late handle (off → detach it; on again →
    // the older of two in-flight registrations detaches itself).
    let winprobSubSeq = 0;
    async function subscribeWinprob() {
      const seq = ++winprobSubSeq;
      const off = await api.listenWinprobState((f) => winprob.accept(f));
      if (seq !== winprobSubSeq || !winprobMounted || !winprobOn.value) {
        off?.();
        return;
      }
      winprobUnlisten = off ?? null;
    }
    function unsubscribeWinprob() {
      winprobSubSeq += 1;
      winprobUnlisten?.();
      winprobUnlisten = null;
      // Drop any frame already held: the chip must not linger on a pref
      // the user just turned off.
      winprob.accept(null);
    }
    onMounted(() => {
      winprobMounted = true;
      if (winprobOn.value) void subscribeWinprob();
    });
    onBeforeUnmount(() => {
      winprobMounted = false;
      unsubscribeWinprob();
    });
    watch(winprobOn, (on) => {
      if (!winprobMounted) return;
      if (on) void subscribeWinprob();
      else unsubscribeWinprob();
    });

    // ── Secondary seals (成分章 → the horizontal StampTag face) ──────────
    // The composition verdicts' secondary face, fetched behind the roster
    // through the same backend command the Tab overlay rides (its
    // process-lifetime cache makes the second consumer free), gated exactly
    // like every seal surface — zh UI, PR master, seals master — so the
    // pipeline idles when no seal could ever render.
    const sealsShown = computed(
      () =>
        uiLocale.value.startsWith("zh") &&
        prefs.prefs.prEnabled &&
        prefs.prefs.sealsEnabled,
    );
    const compNames = computed(() => {
      if (!sealsShown.value || !props.arena) return [];
      return [
        ...new Set(
          props.arena.vehicles
            .filter((v) => !isAiName(v.name))
            .map((v) => v.name),
        ),
      ];
    });
    const compositions = useLiveCompositions(compNames, () => realm.value);

    /** Localized realm label (replay.realm.*) with an uppercase-code
     *  fallback for unknown codes. */
    const realmLabelOf = (code: string): string => {
      const r = code.toLowerCase();
      const key = `replay.realm.${r}`;
      return t(key) === key ? code.toUpperCase() : t(key);
    };

    /** Realm chip for a row whose stats resolved on ANOTHER cluster
     *  (cross-server CW) — same vocabulary as the post-battle panels
     *  (replay.realm.*). Null on same-realm / unresolved rows. */
    const crossRealmTagOf = (
      st: { realm: string | null } | null | undefined,
    ): string | null => {
      const r = st?.realm;
      if (!r || r.toLowerCase() === realm.value.toLowerCase()) return null;
      return realmLabelOf(r);
    };

    // ── Share-time privacy + copy-shot (head actions) ───────────────────
    // The hide-nicknames toggle masks every roster nick on screen AND in
    // the copied share shot (the shot model reads already-masked names,
    // so a hidden nick cannot leak into the image). Like the post-battle
    // panels, the state is ephemeral — a share-time privacy choice.
    const masking = useNickMasking();
    const markers = useMarkersStore();
    void markers.ensureLoaded();
    const root = ref<HTMLElement | null>(null);
    const shot = useShareShot(buildShotModel, () => root.value);

    // Overlay detection state, streamed by the Rust Tab watcher as
    // transition-only `wowsp://overlay-status` events. Rendered by the
    // locate pill in the panel's head (right corner): a status display
    // that doubles as the manual-locate entry point — clicking it opens
    // Settings → 游戏内显示校准 glided onto the anchor list. `null` =
    // nothing received yet → the pill reads plain "manual locate" in its
    // subdued idle voice (it is permanent — idle stretches between
    // battles must not look broken).
    const overlayStatus = ref<OverlayStatus | null>(null);
    // Presentation-verdict push from the watcher's self-diagnostics — the
    // failed voice renders the red pill below (null before any verdict).
    const overlayDiag = ref<OverlayDiag | null>(null);
    const settingsUi = useSettingsUiStore();
    let unlistenStatus: (() => void) | null = null;
    let unlistenDiag: (() => void) | null = null;
    let unlistenBuilds: (() => void) | null = null;
    // Set by the first push — guards the catch-up pull below from
    // clobbering a fresher event that landed mid-round-trip.
    let diagPushed = false;
    // Per-battle trusted sunk sets (sink-attrib events name WHO sank by
    // strip-fingerprint matching) — feed the predicted order below so the
    // columns mirror the game's [alive] ++ [sunk] layout live.
    const sunk = new SunkTracker();
    // Per-battle game-true TAB sort keys (telemetry `sortKeys`, read off
    // the avatars' ship components) — when they cover the live split, the
    // predicted order below switches to the client's own comparison and
    // the pill grades exact. Dropped on battle change (with the sunk set)
    // and on a stale stream (the same 30 s freshness gate as the alive
    // sets — a dead plugin must not keep pinning rows game-true).
    let telemetrySortKeys: Record<string, string> | null = null;
    // The probe's roster-order bridge (the records' own sequence) and the
    // records' localized ship names — same lifecycle as the sort-key map:
    // dropped on battle change and on a stale stream, and they re-derive
    // the orders through the same sortKeyEpoch bumps.
    let telemetryRosterOrder: string[] | null = null;
    let telemetryShipNames: Record<string, string> | null = null;
    // The roster's queued-division map (telemetry `divisions`, nickname →
    // prebattle id) — the live roster's ONLY division source (nothing rides
    // the arena file). Same lifecycle as the maps above: dropped on battle
    // change and on a stale stream, and the letter maps re-derive through
    // the divisionsEpoch bumps below.
    let telemetryDivisions: Record<string, number> | null = null;
    watch(
      () => props.arena?.dateTime ?? null,
      (stamp) => {
        sunk.reset(stamp);
        if (
          telemetrySortKeys ||
          telemetryRosterOrder ||
          telemetryShipNames ||
          telemetryDivisions != null
        ) {
          telemetrySortKeys = null;
          telemetryRosterOrder = null;
          telemetryShipNames = null;
          telemetryDivisions = null;
          sortKeyEpoch.value += 1;
          divisionsEpoch.value += 1;
        }
      },
      { immediate: true },
    );
    // The tracker is plain state, so `sinkEpoch` is its reactive trigger:
    // every sink event bumps it and the computed orders below re-derive.
    const sinkEpoch = ref(0);
    // Same trick for the sort-key map: plain state + a bump on every
    // fresh telemetry event.
    const sortKeyEpoch = ref(0);
    // The division map's twin trigger: the per-side letter maps below
    // consume it, so a fresh (or dropped) divisions payload re-letters
    // the roster.
    const divisionsEpoch = ref(0);
    /** Predicted-order key inputs for one side: locale + per-vehicle clan
     *  tag + that side's trusted sunk set (+ the game-true sort keys when
     *  this battle's telemetry delivered them). */
    const predictedOptionsFor = (side: "ally" | "enemy") => {
      void sinkEpoch.value;
      void sortKeyEpoch.value;
      // Runtime GameParams registrations land after the first render — the
      // bump re-derives the order once an unknown ship gains a real
      // class/tier/name (until then it sits on the unknown sentinel).
      void runtimeShipEpoch.value;
      // The CN client follows the localized-ship-name row order
      // (utils/shipClass's module docs) instead of the decompiled WG rule
      // and never re-sorts the table mid-battle — on its SINGLE-team
      // table only (issue #1360: a two-team CN battle renders the
      // WG-family key order like every other realm, so both quirks stand
      // down there and the blockwise machinery runs; singleTeamTable
      // below is the shared descriptor+roster classifier both the panel
      // and the overlay gates read). The
      // Lesta client renders its own sort-key order (live 2026-10-10)
      // with equal keys keeping the roster order. The offline permutation
      // is superseded per battle when the telemetry's sort-key map covers
      // the roster (sortKeyOf) — except on the CN name-order layout,
      // whose HUD re-sorts by name and never renders the key order.
      const cn = realm.value === "cn" && singleTeamTable.value;
      // The probe-bridged roster order (telemetry `rosterOrder`): the
      // records' own sequence, pre-ordered so equal client keys (and
      // equal offline segments) tie by the roster's own order.
      const rankMap = telemetryRosterOrder
        ? new Map(telemetryRosterOrder.map((n, i) => [n, i] as const))
        : null;
      // The client's own localized ship names, gated to FULL side
      // coverage (a side mixing client names with DB names would
      // misorder — the two sources collate differently): telemetry
      // first, then the synthesized row's ship_name (the probe's record
      // lift, present on the Lesta synthesis). Only the CN permutation
      // consumes the segment.
      const sideList =
        side === "enemy" ? liveSides.value.enemies : liveSides.value.allies;
      const clientShipName = (v: VehicleEntry): string | null =>
        resolveClientShipName(telemetryShipNames, v);
      const clientShipNameOf = sideList.every((v) => (clientShipName(v) ?? "") !== "")
        ? clientShipName
        : undefined;
      return {
        locale: dataLanguage.value,
        clanTagOf: (v: VehicleEntry) => stats.get(v.id)?.clanTag ?? null,
        sunk: sunk.sunkNames(side),
        shipNameOrder: realmUsesShipNameOrder(realm.value) && singleTeamTable.value,
        tieByRosterOrder: realm.value === "ru",
        staticOrder: cn,
        sortKeyOf: telemetrySortKeys ? (v: VehicleEntry) => telemetrySortKeys![v.name] : undefined,
        rosterRankOf: rankMap ? (name: string) => rankMap.get(name) : undefined,
        clientShipNameOf,
      };
    };
    // True once plugin telemetry has replaced the inferred sets this
    // battle: later luma attributions must not re-add names the plugin
    // reports alive (the plugin outranks the solver).
    let telemetryAuthoritative = false;
    let unlistenSinkAttrib: (() => void) | null = null;
    let unlistenTelemetry: (() => void) | null = null;
    /** Manual stats-refresh state (approximate: the composable settles
     *  row spinners itself, the ⋯ row only needs a cooldown). */
    const rosterRefreshing = ref(false);
    /** The ⋯ menu's manual full stats refresh: wipes the backend session
     *  cache and re-requests the WHOLE roster. Already-loaded rows keep
     *  their values (a failed re-request must not blank the panel). */
    function refreshRosterStats() {
      rosterRefreshing.value = true;
      void forceRefresh();
      // Release the cooldown on the next render tick after the request
      // pipeline drains (the composable flips loading flags per row).
      setTimeout(() => (rosterRefreshing.value = false), 4000);
    }
    /** The roster's single-team shape (players listed, NO enemy-side entry).
     *  Inside the pve family that is the story-operation shape (行动) — real
     *  co-op always fields the enemy bot team. The Rust sink solver keys its
     *  ally block on the SAME rule (arena_info's note_arena_seen applies
     *  is_operation_battle with the roster), so every classifier call below
     *  must forward it or the frontend and the server-side solver would
     *  disagree on this battle's row layout. */
    const singleTeamRoster = computed(() => hasSingleTeamRoster(props.arena?.vehicles ?? []));
    // Whether THIS battle is a real operation (行动) — PCVO*/_op_/_hl_
    // fingerprints and the single-team roster rule, minus the tutorial
    // family (low_lvl_operation / first_battle / IDS_OP_15_*) that fields
    // its scripted units as real team rows. Decides the live side split
    // below.
    const operation = computed(() =>
      isOperationBattle(
        props.arena?.matchGroup,
        props.arena?.scenario,
        props.arena?.eventType,
        props.arena?.vehicles.map((v) => v.name),
        singleTeamRoster.value,
      ),
    );
    /** Whether THIS battle's Tab table is the SINGLE-team layout (the
     *  co-op/operation shape the 2026-10-07 CN calibration was taken on).
     *  The shared descriptor+roster classifier (`isSingleTeamTabLayout`) —
     *  the same layout truth the overlay's verdict, CN sort and static
     *  gates read. A two-team CN battle renders the WG-family key order
     *  and re-sorts blockwise like every other realm (issue #1360), so
     *  the pinyin permutation and the static never-re-sorts layout stand
     *  down there and sink-attrib indices resolve against the same
     *  believed order the overlay uses. */
    const singleTeamTable = computed(() => {
      const a = props.arena;
      if (!a) return false;
      return isSingleTeamTabLayout(
        a.matchGroup,
        a.scenario,
        a.eventType,
        a.vehicles.map((v) => v.name),
        singleTeamRoster.value,
      );
    });
    /** The battle's LIVE side split — scripted scenario NPCs (`IDS_*` /
     *  `#Name`) drop out of the ally block iff this is a real operation:
     *  the game's own Tab table renders the human team only there (the
     *  PCVO011_OP_10 story capture shows 7 human rows while the roster
     *  carries the 2 scripted allies `IDS_OP_10_09_GAMBLE` /
     *  `IDS_OP_10_10_BREEZE` — they used to leak as untranslated-key rows
     *  at the end of this panel's teammates column and mis-sliced the
     *  overlay's Tab row blocks). Every other battle keeps the raw
     *  relation split — the tutorial-family scripted fills really do render
     *  as team rows in-game. The Rust sink solver keys its ally-row count
     *  on the same rule (arena_info's note_arena_seen — the single-team
     *  roster rule included), so sink attributions stay index-aligned with
     *  the orders below.
     *  operations (行动) also empty the enemy side — all scripted spawns,
     *  a list nobody reads. */
    const liveSides = computed(() =>
      splitLiveRosterSides(props.arena?.vehicles ?? [], operation.value),
    );
    /** True when the believed row order is the game's OWN — the
     *  exact-order gate for the pill (orderForTab's key override keys on
     *  the sort-key map separately, below). Partial coverage must not
     *  interleave game-true rows with inferred ones, so anything less
     *  grades partial. An empty roster (no battle) is never exact. Two
     *  roads to exact: the WG family's full sort-key coverage, and —
     *  released 2026-10-18 on the calibration evidence (see the design
     *  doc) — the CN name-order arrangement with client-truth ship
     *  names for EVERY row of BOTH sides (telemetry shipNames or the
     *  synthesized record lift): the comparator's inputs are then the
     *  strings the client renders, and its tie rule (player-name pinyin)
     *  is the calibrated one. The CN road rides the SINGLE-team layout
     *  only (issue #1360) — a two-team CN battle renders the WG-family
     *  key order, so there only the sort keys can grade exact. The
     *  overlay's chip name column rides this SAME battle-level verdict
     *  (overlay/main.ts battleOrderExact): both surfaces call the shared
     *  `tabOrderExact` predicate (utils/tabOrderExact) with this same
     *  layout classifier, realm rule, live split, sort keys and ship
     *  names, so a chip drops its nickname only when the whole battle is
     *  exact and the pill and the chips cannot disagree. */
    const telemetryExactOrder = (): boolean => {
      void sortKeyEpoch.value;
      const sides = liveSides.value;
      return tabOrderExact({
        realmUsesShipNameOrder: realmUsesShipNameOrder(realm.value),
        singleTeamLayout: singleTeamTable.value,
        rows: [...sides.allies, ...sides.enemies],
        sortKeys: telemetrySortKeys,
        shipNames: telemetryShipNames,
      });
    };
    /** The side's believed alive order for resolving sink-attrib rows:
     *  the predicted key order minus the trusted sunk set. */
    const sideAliveOrder = (side: SunkSide): string[] => {
      const list = side === "enemy" ? liveSides.value.enemies : liveSides.value.allies;
      const order = orderForTab(list, predictedOptionsFor(side)).map(
        (e) => e.vehicle.name,
      );
      const names = sunk.sunkNames(side);
      return names ? order.filter((n) => !names.has(n)) : order;
    };
    onMounted(async () => {
      // The telemetry pill reads the persisted roster mode; the store is
      // lazy elsewhere on this surface.
      void overlayCfg.load();
      unlistenStatus = (await api.listenOverlayStatus((s) => {
        overlayStatus.value = s;
      })) as (() => void) | null;
      unlistenDiag = (await api.listenOverlayDiag((d) => {
        diagPushed = true;
        overlayDiag.value = d;
      })) as (() => void) | null;
      // Catch-up: the diag events are transition-only — a panel mounting
      // after a standing Failed verdict pulls it instead of waiting for a
      // transition that may never re-fire. A push landing inside the
      // pull's round trip is FRESHER — keep it (a stale pull would
      // otherwise stick: stable states never re-emit).
      const pulled = await api.getOverlayDiag().catch(() => null);
      if (!diagPushed) {
        overlayDiag.value = pulled ?? null;
      }
      unlistenSinkAttrib = (await api.listenSinkAttribution((a) => {
        if (telemetryAuthoritative) return;
        sunk.applyAttribution(
          { ally: a.allyRows ?? [], enemy: a.enemyRows ?? [] },
          sideAliveOrder,
        );
        sinkEpoch.value += 1;
      })) as (() => void) | null;
      // In-game plugin telemetry — the priority-chain top when the roster
      // mode is "plugin": isAlive observed inside the client beats the
      // luma solver, and its sets REPLACE the inferred ones. Events while
      // the mode is off are ignored so the inference chain stays the sole
      // owner there.
      //
      // The WATCHED stream carries EVERY running install's frames, each
      // tagged with its `root` — on multi-client machines only the frames
      // from the install this app serves (the client-version selection's
      // running match) may steer this roster; the other clients' battles
      // would poison identities and alive-sets. Frames without a root
      // (older shell) describe the preferred install and pass unfiltered,
      // matching the old single-stream behavior.
      unlistenTelemetry = (await api.listenIngameTelemetryWatched((payload) => {
        const servingRoot = gameStatus.process.matchedInstall?.path ?? null;
        if (
          payload.root &&
          servingRoot &&
          !sameGamePath(payload.root, servingRoot)
        ) {
          return;
        }
        // Ground truth first, in every roster mode: the probe's identity
        // block (per-name realms + the local player's cluster) steers
        // stats routing even when alive-sets come from another source.
        plugin.applyTelemetryIdentity(payload);
        // The division map is ground truth in EVERY roster mode — exactly
        // like the identity block above it applies BEFORE the plugin-mode
        // gate below (a roster whose stats come from another source still
        // queued its players as divisions). Stale frames drop the map;
        // fresh ones store it (empty → null), and the epoch bumps on
        // CHANGE only — the Rust poller dedupes events on content, so
        // consecutive frames usually agree. The frame's gate is decided
        // ONCE here (one clock sample) and reused by the alive-set block
        // below: a frame must not read fresh to one consumer and stale to
        // another.
        const gate = telemetryFrameVerdict(payload);
        if (gate.verdict === "stale") {
          if (telemetryDivisions != null) {
            telemetryDivisions = null;
            divisionsEpoch.value += 1;
          }
        } else {
          const next =
            payload.divisions && Object.keys(payload.divisions).length > 0
              ? payload.divisions
              : null;
          let changed: boolean;
          const prev = telemetryDivisions;
          if (next == null || prev == null) {
            changed = (next == null) !== (prev == null);
          } else {
            // Narrowing cannot follow a mutable closure variable into the
            // callback — carry the current map in a const for the diff.
            changed =
              Object.keys(next).length !== Object.keys(prev).length ||
              Object.entries(next).some(([n, d]) => prev[n] !== d);
          }
          if (changed) {
            telemetryDivisions = next;
            divisionsEpoch.value += 1;
          }
        }
        if (overlayCfg.roster !== "plugin" || !plugin.installed) return;
        if (!props.arena) return;
        // Stale file from a previous battle (game closed without a quit
        // event): the plugin clears players on quit, so an empty map IS a
        // reset; a fresh timestamp is required either way.
        if (gate.verdict === "stale") {
          // Stale stream (plugin died mid-battle): release the lock so the
          // luma solver resumes instead of staying frozen forever. The
          // sort-key map goes with it — a dead plugin must not keep
          // pinning rows game-true.
          telemetryAuthoritative = false;
          if (
            telemetrySortKeys ||
            telemetryRosterOrder ||
            telemetryShipNames ||
            telemetryDivisions != null
          ) {
            telemetrySortKeys = null;
            telemetryRosterOrder = null;
            telemetryShipNames = null;
            telemetryDivisions = null;
            sortKeyEpoch.value += 1;
            divisionsEpoch.value += 1;
          }
          return;
        }
        // A fresh frame without a `players` map is the probe's fail-safe
        // body (a mid-tick failure omits the alive map rather than
        // publishing a partial one) — an outage, not a verdict: hold the
        // last state. The gate decides this AFTER its stale verdict (its
        // precedence is pinned by telemetryFrameGate.test.ts), so a stale
        // players-less frame still released the lock above, and only an
        // "apply" gate carries the map the loop below reads — the wiring
        // holds no hand-ordered bare check.
        if (gate.verdict !== "apply") return;
        // The live split's membership — the same convention as
        // sideAliveOrder and the Rust sink solver: a scripted unit a real
        // operation dropped never enters a side set here. The shared
        // helper keeps bots (`:Name:`) in the roster like humans, the
        // overlay's own path uses the same builder.
        const { ally, enemy, rosterNames } = telemetrySunkSets(
          gate.players,
          liveSides.value,
        );
        telemetryAuthoritative = true;
        sunk.applyNamedSunk({ ally, enemy }, rosterNames);
        // The game-true sort keys ride the same freshness gate: store the
        // map and let the orders + the pill re-derive (the Rust poller
        // dedupes events on content, so this fires on change only; a probe
        // build that cannot read the ship components omits the field — the
        // map then stays null → the offline inference).
        telemetrySortKeys = payload.sortKeys ?? null;
        // The ordering raw material rides the same freshness gate: the
        // roster's own record sequence (the Lesta equal-key tie base) and
        // the records' localized ship names (the CN name-order segment).
        // Empty values read as "probe build predates the field".
        telemetryRosterOrder = payload.rosterOrder?.length ? payload.rosterOrder : null;
        telemetryShipNames =
          payload.shipNames && Object.keys(payload.shipNames).length > 0
            ? payload.shipNames
            : null;
        sortKeyEpoch.value += 1;
        sinkEpoch.value += 1;
      })) as (() => void) | null;
      // Probe-sourced builds (optional source, PR-2): the event carries every
      // content change; the mount-time snapshot covers a frame that landed
      // before this listener did. Enemy builds never reach either payload.
      unlistenBuilds = (await api.listenIngameBuilds((frame) => {
        liveBuilds.applyProbeBuilds(frame);
        if (liveBuilds.probeLive()) stopBuildsRetry();
      })) as (() => void) | null;
      await pullProbeBuilds();
    });
    onBeforeUnmount(() => {
      stopBuildsRetry();
      unlistenStatus?.();
      unlistenStatus = null;
      unlistenDiag?.();
      unlistenDiag = null;
      unlistenSinkAttrib?.();
      unlistenSinkAttrib = null;
      unlistenTelemetry?.();
      unlistenTelemetry = null;
      unlistenBuilds?.();
      unlistenBuilds = null;
    });

    const locateState = computed(() => {
      const s = overlayStatus.value;
      // A manual anchor stays ARMED across Idle/Searching (Rust marks every
      // automatic report manual:true while it is stored) — the pill keeps
      // its green voice through those transitions, since the anchor
      // re-anchors on the same battle's next Tab hold.
      if (s?.manual) {
        return { cls: "manual", spin: false, text: t("replay.live.manualRows", { n: s.rows ?? 0 }) };
      }
      if (s?.state === "detected") {
        return {
          cls: "detected",
          spin: false,
          text: t("replay.live.detectedRows", { n: s.rows ?? 0 }),
        };
      }
      // Searching/fallback are settling states — carry the inline ring
      // spinner (HkSpinner, currentcolor tone); the roster rows' own
      // loading face is the chasing dots (ChasingDots).
      if (s && (s.state === "searching" || s.state === "fallback")) {
        return { cls: "searching", spin: true, text: t("replay.live.searching") };
      }
      // Nothing received yet, or idle between battles: the subdued resting
      // voice (the pill is permanent — idle stretches between battles must
      // not look broken, and the entry point stays reachable there).
      return { cls: "idle", spin: false, text: t("replay.live.manualLocate") };
    });

    // The pill's one action: raise the settings surface on the 游戏内显示
    // 校准 section, glided onto the anchor list (the 手动定位 readouts the
    // pill reports about). Same store call the pack-update toast uses for
    // its glide, so the modal/page host split comes for free.
    function openLocateSettings() {
      settingsUi.show("overlayCalibration", SETTINGS_ANCHOR_CALIBRATION_LIST);
    }

    // ── Telemetry-source grade (the head's state pill) ───────────────────
    // Staged per the roster mode, the plugin's presence and the battle's
    // sort-key coverage: a connected plugin whose telemetry carried the
    // game's OWN TAB sort keys for the whole live split grades "exact"
    // (the row order above IS the client's); without that map it grades
    // "partial" — alive/sunk states authoritative, the TAB row ORDER
    // still the offline per-realm inference (utils/shipClass — unstable
    // per-client knowledge). The pill must never present the inferred
    // order as game-truth — see telemetryGrade.ts.
    const overlayCfg = useOverlayConfigStore();
    const telemetryGrade = computed(() =>
      telemetryGradeFor(overlayCfg.roster, plugin, telemetryExactOrder()),
    );

    // Column ordering mirrors the in-game Tab table: telemetry's
    // game-true client keys win whenever they cover that side's rows
    // (the exact concatenated string the client's own sort compares),
    // and without them the predicted per-realm key approximates the
    // game's layout — sunk players regrouped to their side's tail and
    // dimmed — far better than tempArenaInfo.json's join order.
    // The panel RENDERS one allies column for every operation-labeled
    // battle (the mode pill says 行动) — wider than `operation` above: the
    // new-account escort op keeps two-team relation semantics for the sink
    // solver and the overlay's Tab anchor, but its enemy block is all
    // scripted spawns (IDS_* dummies, escort waves) — an enemy list nobody
    // reads. Those battles hide the enemy column and center the allies one
    // (see the matrix SCSS); the share shot mirrors the same rule.
    const operationLabeled = computed(
      () =>
        operation.value ||
        modeKey(
          props.arena?.matchGroup,
          props.arena?.scenario,
          props.arena?.eventType,
          props.arena?.botCount ?? 0,
          props.arena?.scriptedUnitCount ?? 0,
          singleTeamRoster.value,
        ) === "operation",
    );
    // The ally side: the live split's allies (scripted NPCs filtered iff
    // a real operation — see liveSides), ordered by the game's own Tab
    // key. Inputs for the predicted order's full Tab key come from
    // `predictedOptionsFor` above (locale + clan tag + that side's trusted
    // sunk set) — the orders re-derive reactively when the WG batch lands a
    // tag or a sink event bumps `sinkEpoch`.
    const allies = computed(() =>
      orderForTab(liveSides.value.allies, predictedOptionsFor("ally")),
    );
    // The enemy list: every operation-LABELED battle hides it (wider than
    // `operation` — the pill says 行动 there too, and the enemy block is
    // all scripted spawns nobody reads), while real two-team modes keep
    // the live split's enemy side.
    const enemies = computed(() =>
      orderForTab(
        operationLabeled.value ? [] : liveSides.value.enemies,
        predictedOptionsFor("enemy"),
      ),
    );

    // ── Division (组队) lettering over the DISPLAYED orders: each side
    // letters independently from A (the tags read top-down like the rows
    // they ride), first-appearance over the exact rows on screen. The ids
    // come from the telemetry divisions map only (nothing rides the arena
    // file); the epoch consumption re-letters when a fresh payload lands
    // or a battle reset drops the map.
    const divisionLetterRows = (side: "ally" | "enemy") =>
      (side === "enemy" ? enemies.value : allies.value).map((e) => ({
        name: e.vehicle.name,
        div: telemetryDivisions?.[e.vehicle.name] ?? null,
      }));
    const allyDivisionLetters = computed(() => {
      void divisionsEpoch.value;
      return divisionLetters(divisionLetterRows("ally"));
    });
    const enemyDivisionLetters = computed(() => {
      void divisionsEpoch.value;
      return divisionLetters(divisionLetterRows("enemy"));
    });

    /** Lookup jump for one roster player. The row's OWN resolved realm
     *  wins when present (cross-server CW rows resolve on another
     *  cluster — account ids are unique per realm, so the panel realm
     *  would name a different player there); the panel realm (the
     *  battle's own chain, latch included) is the fallback. */
    function openLookup(name: string, rowRealm?: string | null) {
      void router.push({
        path: "/lookup",
        query: { name, realm: rowRealm || realm.value },
      });
    }

    /** The stats-source battle scope — the one PANEL-WIDE dimension left
     *  (each configured column carries its own scope, see rosterColumns)
     *  — resolved for THIS battle: "follow" reads the battle's own mode
     *  (ranked battles read the ranked careers, everything else
     *  randoms). Every row number, the stat text lines, the team
     *  aggregates and the share shot resolve per column scope through
     *  the view resolver below. */
    const battleScope = computed<ResolvedStatsMode>(() =>
      resolveRosterBattleScope(prefs.prefs.overlayBattleScope, props.arena ?? {}),
    );
    /** Any configured column resolves past the account careers (a ship,
     *  ship-solo or class scope — the plain solo scope reads the career
     *  split): rows then read the per-ship lists (attached by the roster
     *  pipeline) and their spinners additionally ride `shipsLoading`. */
    const shipScopeOn = computed(() =>
      columnsNeedShipStats(prefs.prefs.overlayColumns, prefs.prefs.prEnabled),
    );
    /** One row's display numbers for ONE column scope — the account-career
     *  path for "global" and "solo", the aggregated per-ship view
     *  otherwise (see utils/shipStatsScope). */
    const colViewOf = (
      scope: OverlayColumnScope,
      st: RosterStat | null | undefined,
      shipId: number | null,
    ) =>
      scopedRosterView(
        st,
        shipId,
        overlayColumnDims(scope, prefs.prefs.overlayBattleScope),
        battleScope.value,
        prAlgoForRequest() ?? "winrate",
      );

    /** One team's header aggregate FOR ONE COLUMN SCOPE — tier-weighted
     *  (per the stats prefs) mean winrate plus plain mean PR / battles /
     *  avg damage over the players whose stats landed, each in that
     *  scope's resolved view. AI names, hidden profiles and still-loading
     *  rows sit out (per-ship lists only gate the scopes that read
     *  them). */
    const teamAggFor = (
      scope: OverlayColumnScope,
      entries: TabOrderedVehicle[],
    ) =>
      aggregateTeamStats(
        entries.map((entry) => {
          const v = entry.vehicle;
          const st = stats.get(v.id);
          if (
            !st ||
            st.loading ||
            // Only the per-ship scopes (ship / ship-solo / class) wait on
            // the lists — the plain solo scope reads the career split
            // (utils/shipStatsScope).
            (scope !== "global" && scope !== "solo" && st.shipsLoading) ||
            st.hidden ||
            isAiName(v.name)
          ) {
            return {
              winrate: null,
              pr: null,
              battles: null,
              damage: null,
              kd: null,
              tier: shipTierOf(v.shipId),
            };
          }
          const view = colViewOf(scope, st, v.shipId);
          return {
            winrate: view.winrate,
            pr: view.pr,
            battles: view.battles,
            damage: view.avgDamage,
            kd: view.kd,
            tier: shipTierOf(v.shipId),
          };
        }),
        prefs.prefs.weightedTeamWr,
      );

    /** The copy-shot model: the two-column roster as the share renderer
     *  sees it — same stats voice as the panel (WR, plus PR while the
     *  rating is on), nicks arriving already masked, ship parameters
     *  never included. */
    function buildShotModel(): ShotModel {
      const arena = props.arena;
      let mode: ShotModel["mode"] = null;
      if (arena?.matchGroup) {
        const c = modeColor(
          arena.matchGroup,
          arena.scenario,
          arena.eventType,
          arena.botCount ?? 0,
          arena.scriptedUnitCount ?? 0,
          singleTeamRoster.value,
        );
        mode = {
          label: modeLabelOf(
            arena.matchGroup,
            arena.scenario,
            arena.eventType,
            arena.botCount ?? 0,
            arena.scriptedUnitCount ?? 0,
            singleTeamRoster.value,
          ),
          color: c.color,
          background: c.background,
        };
      }
      /** One row's shot cells: the configured columns of the row's
       *  per-scope views — the exact columns the panel shows, dashes for
       *  bots / misses / still-loading rows. Both rosters read the
       *  configured order left→right (the enemy side no longer mirrors,
       *  same as the DOM below). */
      const shotCellsOf = (v: VehicleEntry): ShotStat[] => {
        if (isAiName(v.name)) return rosterShotDashes();
        const st = stats.get(v.id);
        if (
          !st ||
          st.loading ||
          (shipScopeOn.value && st.shipsLoading) ||
          st.hidden
        ) {
          return rosterShotDashes();
        }
        return rosterShotCells((scope) => colViewOf(scope, st, v.shipId));
      };
      const mkCol = (entries: TabOrderedVehicle[], enemy: boolean): ShotColumn => {
        // Aggregate values carry their stat-column index so the shot's
        // header numbers right-align onto the cells below them. The
        // aggregate mirrors the panel's column title: one labeled team
        // mean PER CONFIGURED COLUMN (each in its own scope's view), the
        // same index on both rosters (neither side mirrors).
        let agg: ShotColumn["agg"];
        {
          const cols = rosterColumns();
          const parts: NonNullable<ShotColumn["agg"]> = [];
          cols.forEach((col, idx) => {
            const a = teamAggFor(col.scope, entries);
            // The winrate mean's label keeps the weighted/plain wording;
            // scoped columns prefix their tag so same-metric columns of
            // different scopes stay readable side by side.
            const wrLabel = t(
              prefs.prefs.weightedTeamWr
                ? "replay.roster.teamWrWeighted"
                : "replay.roster.teamWrPlain",
            );
            if (col.metric === "winrate") {
              parts.push({
                col: idx,
                label: col.scope === "global" ? wrLabel : col.head,
                value: a.winrate != null ? `${a.winrate.toFixed(1)}%` : "—",
                valueColor: a.winrate != null ? winrateColor(a.winrate) : undefined,
              });
            } else if (col.metric === "pr") {
              parts.push({
                col: idx,
                label: col.scope === "global" ? t("replay.roster.teamAvgPr") : col.head,
                value: a.avgPr != null ? `${Math.round(a.avgPr)}` : "—",
                valueColor: a.avgPr != null ? prTier(a.avgPr).color : undefined,
              });
            } else if (col.metric === "battles") {
              parts.push({
                col: idx,
                label: col.scope === "global" ? t("replay.roster.battles") : col.head,
                value: a.avgBattles != null
                  ? Math.round(a.avgBattles).toLocaleString()
                  : "—",
                valueColor:
                  col.scope === "global" && a.avgBattles != null
                    ? battlesColor(a.avgBattles)
                    : undefined,
              });
            } else if (col.metric === "kd") {
              parts.push({
                col: idx,
                label: col.scope === "global" ? t("replay.roster.metricKd") : col.head,
                value: a.avgKd != null ? a.avgKd.toFixed(2) : "—",
              });
            } else {
              parts.push({
                col: idx,
                label:
                  col.scope === "global"
                    ? t("replay.postbattle.avgDamage")
                    : col.head,
                value: a.avgDamage != null
                  ? Math.round(a.avgDamage).toLocaleString()
                  : "—",
                valueColor: a.avgDamage != null ? damageColor(a.avgDamage) : undefined,
              });
            }
          });
          agg = parts.length > 0 ? parts : undefined;
        }
        return {
          title: enemy ? t("replay.roster.enemies") : t("replay.roster.allies"),
          agg,
          rows: entries.map((entry): ShotRow => {
            const v = entry.vehicle;
            // The division tag rides the SAME per-side lettering the DOM
            // rows press; the shot carries the ALREADY-LOCALIZED label so
            // the canvas renderer paints strings only.
            const divLetter = (
              enemy ? enemyDivisionLetters : allyDivisionLetters
            ).value.get(v.name);
            return {
              nick: masking.maskOf(v.name),
              divisionTag: divLetter
                ? t("replay.postbattle.divisionTag", { letter: divLetter })
                : undefined,
              clanTag: stats.get(v.id)?.clanTag ?? null,
              shipName:
                shipNameFromOfflineDb(v.shipId, dataLanguage.value) ??
                  v.shipName ??
                  t("replay.live.unknownShip"),
              bot: isAiName(v.name),
              dim: entry.sunk,
              shipType:
                v.shipId != null ? (shipOfflineEntry(v.shipId)?.type ?? null) : null,
              iconVariant: entry.sunk
                ? "sunk"
                : v.relation === 0
                  ? "white"
                  : v.relation <= 1
                    ? "ally"
                    : "enemy",
              stats: shotCellsOf(v),
            };
          }),
        };
      };
      return {
        title: t("replay.live.title"),
        mode,
        mapLabel: arena?.mapName ? displayMapName(arena.mapName, dataLanguage.value) : null,
        botLabel: t("replay.bot"),
        // Match the DOM's single-column rule (operations hide the enemy
        // column, as does any single-sided roster edge).
        columns:
          enemies.value.length === 0
            ? [mkCol(allies.value, false)]
            : [mkCol(allies.value, false), mkCol(enemies.value, true)],
      };
    }

    /** A column title (我方/敌方) with the team aggregate — ONE render path
     *  for BOTH roster densities. The full card lays its rows out differently
     *  (identity stack + side block) but its side grid takes the same column
     *  specs, so both densities' stat cells land on the same aligned columns:
     *  the title is the two-line mini
     *  table header in both modes (a per-column label over a per-column team
     *  mean on a grid mirroring the row's stat columns — rosterColumns()),
     *  every average landing exactly on its own column. The header reserves
     *  the row's career-seal slot too (--pad-seal) whenever seals show, in
     *  both modes — rows without a seal keep the stat columns at the same x.
     *  Both rosters' titles read the configured column order left→right
     *  (neither side mirrors). Values carry their tier colors (winrateColor /
     *  prTier / damageColor; battlesColor's thin-sample red rides the ACCOUNT
     *  column only — a scoped count under 200 is the norm, not a warning).
     *  With every column removed the caption falls back to the bare title. */
    const colTitle = (label: string, entries: TabOrderedVehicle[]) => {
      const title = <span class="live-battle__col-name">{label}</span>;
      const cols = rosterColumns();
      // The aligned header needs stat columns to sit on — with every column
      // removed the caption falls back to the bare title below.
      if (cols.length === 0) {
        return <div class="live-battle__col-title">{title}</div>;
      }
      // The shared wording (the clip feed uses the very same helper).
      const labelOf = (col: RosterColumnSpec): string =>
        teamHeadLabelOf(col, prefs.prefs.weightedTeamWr);
      const valueOf = (col: RosterColumnSpec): VNode => {
        const agg = teamAggFor(col.scope, entries);
        if (col.metric === "winrate") {
          return (
            <b
              class="live-battle__col-hval"
              style={
                agg.winrate != null ? { color: winrateColor(agg.winrate) } : undefined
              }
            >
              {agg.winrate != null ? `${agg.winrate.toFixed(1)}%` : "—"}
            </b>
          );
        }
        if (col.metric === "pr") {
          return (
            <b
              class="live-battle__col-hval"
              style={{ color: prTier(agg.avgPr).color }}
            >
              {agg.avgPr != null ? Math.round(agg.avgPr) : "—"}
            </b>
          );
        }
        if (col.metric === "battles") {
          return (
            <b
              class="live-battle__col-hval"
              style={
                col.scope === "global" && agg.avgBattles != null
                  ? { color: battlesColor(agg.avgBattles) }
                  : undefined
              }
            >
              {agg.avgBattles != null
                ? Math.round(agg.avgBattles).toLocaleString()
                : "—"}
            </b>
          );
        }
        if (col.metric === "kd") {
          return (
            <b class="live-battle__col-hval">
              {agg.avgKd != null ? agg.avgKd.toFixed(2) : "—"}
            </b>
          );
        }
        return (
          <b
            class="live-battle__col-hval"
            style={
              agg.avgDamage != null ? { color: damageColor(agg.avgDamage) } : undefined
            }
          >
            {agg.avgDamage != null
              ? Math.round(agg.avgDamage).toLocaleString()
              : "—"}
          </b>
        );
      };
      return (
        <div
          class={[
            "live-battle__col-title",
            "live-battle__col-title--agg",
            // Right-edge compensation: EVERY roster row spends width on the
            // seal slot (44px + one flex gap) beyond the stat columns
            // whenever seals show — the header reserves the same run in both
            // modes so its columns land on the cells below.
            { "live-battle__col-title--pad-seal": sealSlotShown.value },
          ]}
          style={{
            gridTemplateColumns: `minmax(0, 1fr) ${cols
              .map((c) => c.width)
              .join(" ")}`,
          }}
        >
          {title}
          {cols.map((c) => (
            <span class="live-battle__col-hlbl">{labelOf(c)}</span>
          ))}
          {cols.map((c) => valueOf(c))}
        </div>
      );
    };

    return () => {
      // Game running but no roster yet (or the roster just cleared): a
      // radar-scope waiting state — the roster loads itself the moment the
      // player enters a battle.
      if (!props.arena || props.arena.vehicles.length === 0) {
        return (
          <HkScrollContainer class="live-battle live-battle--empty">
            {/* Waiting-state scroller: no head row, so the panel itself is
                the hikari scroll region (auto-hiding overlay track); the
                copy centers inside the inner wrapper. */}
            <div class="live-battle__empty-inner">
              <WaitingRadarArt class="live-battle__empty-art" />
              <p class="live-battle__empty-title">{t("replay.live.waitingTitle")}</p>
              <p class="live-battle__empty-hint">{t("replay.live.waitingHint")}</p>
              {/* Phone-pairing entry (user-requested): the labeled pill
                  under the waiting hint opens the pairing flow — the
                  desktop's compact handshake surface for the gateway
                  push (the phone build renders nothing; the PIN-pairing
                  wizard is retired). */}
              <PhonePairingEntry labeled />
              {/* Status-only plugin card: res_mods mutations are refused
                  while the game runs, so no lifecycle buttons here — but the
                  state (incl. the outdated warning) stays visible. */}
              <PluginStatusCard actions={false} />
            </div>
          </HkScrollContainer>
        );
      }

      const modePill = props.arena.matchGroup ? (
        <HkTag
          size="sm"
          // Raw mode hex → the standard soft recipe over the color (the
          // single helper every raw-color tag site calls).
          style={hkTagTintStyle(
            modeColor(
              props.arena.matchGroup,
              props.arena.scenario,
              props.arena.eventType,
              props.arena.botCount ?? 0,
              props.arena.scriptedUnitCount ?? 0,
              singleTeamRoster.value,
            ).color,
          )}
        >
          {modeLabelOf(
            props.arena.matchGroup,
            props.arena.scenario,
            props.arena.eventType,
            props.arena.botCount ?? 0,
            props.arena.scriptedUnitCount ?? 0,
            singleTeamRoster.value,
          )}
        </HkTag>
      ) : null;

      /** PR-tier row wash (a persisted stats pref, default on): rows whose
       *  resolved stats-source PR landed paint the whole entry with a
       *  translucent wash of the tier's color — red band red, purple band
       *  purple — in the SAME view the row's numbers read. The color rides
       *  CSS custom properties (not an inline background) so the row's own
       *  hover rule still brightens it; bots / loading / hidden / no-PR
       *  rows stay neutral. */
      const prTintVars = (
        st: RosterStat | null | undefined,
        shipId: number | null,
      ): CSSProperties | undefined => {
        if (!prefs.prefs.prEnabled || !prefs.prefs.liveRosterPrTint) return undefined;
        if (!st || st.loading || st.hidden || (shipScopeOn.value && st.shipsLoading)) {
          return undefined;
        }
        // The tint follows the FIRST configured PR column's scope (the
        // rating the user actually put on screen); the account career PR
        // when no PR column is configured.
        const prScope =
          rosterColumns().find((c) => c.metric === "pr")?.scope ?? "global";
        const pr = colViewOf(prScope, st, shipId).pr;
        if (pr == null) return undefined;
        // prTier colors are "rgb(R G B)" strings — hand the row SCSS the raw
        // triplet plus the wash alpha it composes into rgb(… / a).
        return {
          "--row-tint": prTier(pr).color.slice(4, -1),
          "--row-tint-a": "0.14",
        } as CSSProperties;
      };

      /** The row's secondary seal (成分章) kinds — the composition verdicts
       *  the player carries, air before sub (resolveStamps' canonical order).
       *  A 蛆 / 过街老鼠 career verdict suppresses them: a hidden profile's
       *  stats cannot grade a composition (the same floor every seal surface
       *  applies). The compact row presses only the highest one beside the
       *  nickname; the full card lists them ALL on its own identity line (the
       *  post-battle full card's three-line identity, 2026-11-07). StampTag
       *  applies the zh-locale + per-kind kill-switch gates itself. */
      const compSealKindsOf = (
        name: string,
        career: CareerStamp | null,
      ): StampKind[] => {
        if (!sealsShown.value || career === "maggot" || career === "rat") return [];
        const comp = compositions.value.get(name);
        if (!comp) return [];
        const kinds: StampKind[] = [];
        if (comp.air) kinds.push(comp.airVeteran ? "airVeteran" : "air");
        if (comp.sub) kinds.push(comp.subVeteran ? "subVeteran" : "sub");
        return kinds;
      };
      /** The single highest composition kind — the compact row's inline tag:
       *  a 奶龙 / 奶蛙 (veteran) tag outranks a minor one, and when both
       *  classes tie the sub-veteran face survives while air wins otherwise. */
      const topCompSealKind = (kinds: StampKind[]): StampKind | null => {
        if (kinds.length === 0) return null;
        if (kinds.length === 1) return kinds[0];
        const [air, sub] = kinds;
        return sub === "subVeteran" && air !== "airVeteran" ? sub : air;
      };
      /** The compact row's single inline composition tag. */
      const highestStampTag = (
        name: string,
        career: CareerStamp | null,
      ): VNode | null => {
        const kind = topCompSealKind(compSealKindsOf(name, career));
        return kind != null ? <StampTag kind={kind} /> : null;
      };

      // Both densities render the same shared stat cells (rosterStatCols), so
      // they share a name-keyed view of this panel's id-keyed stats. Rows
      // still loading drop out of the view (their columns then carry the
      // chasing-dots loading face like every surface).
      const nameStats = new Map<string, RosterStat>();
      for (const v of props.arena.vehicles) {
        const st = stats.get(v.id);
        if (st && !st.loading) nameStats.set(v.name, st);
      }

      /** One roster row in BOTH densities (compact is the shipped default).
       *  Compact keeps the post-battle matrix's one-line look: battle icon,
       *  nick/clan + ship stack, the shared per-scope stat columns and the
       *  career seal. The full card mirrors the post-battle full card
       *  (2026-11-07 review): its left stack carries the SAME three identity
       *  lines (clan-tagged nick / EVERY composition seal / tier + ship) and
       *  its right block stacks the compact row's aligned stat line over the
       *  LiveShipMeta strip's two ship lines, with the career-seal slot still
       *  reserved at the end so the shared header keeps every column's x. The
       *  whole row is the lookup jump (hover and clicks cover the seal), sunk
       *  rows dim, and the PR-tier wash rides the same custom properties.
       *  Both rosters read the configured columns in the same order (the
       *  enemy side no longer mirrors — user feedback); operations render the
       *  allies column only (left side).
       *
       *  The row is a player surface for the app-global right-click menu
       *  (data-player-name / -account / -realm — the delegation contract
       *  in features/markers/playerContextMenu). The local player's OWN
       *  entry (the arena's relation 0; 1 = ally / division, 2+ = enemy)
       *  also carries `data-player-self`, so that menu opens WITHOUT the
       *  marker tag strip: nobody marks themselves for the black list
       *  (2026-12-14 user report). */
      const rosterRow = (entry: TabOrderedVehicle, full: boolean) => {
        const v = entry.vehicle;
        const ai = isAiName(v.name);
        const st = ai ? null : stats.get(v.id);
        const shipName =
          shipNameFromOfflineDb(v.shipId, dataLanguage.value) ??
            v.shipName ??
            t("replay.live.unknownShip");
        // Career seal — the shared guard chain (verdict-pending hidden
        // profiles hold their stamp).
        const stamp =
          st &&
          !st.loading &&
          !(st.hidden && st.clanId != null && st.clanWinrate === undefined)
            ? careerStamp(st.pr, st.battles, st.winrate, st.hidden, st.clanWinrate)
            : null;
        // The row-end slot carries ONLY the primary square stamp — the
        // secondary tier presses beside the nickname instead (see the name
        // line below), so a row can carry both faces at once.
        const seal =
          stamp && sealSlotShown.value ? (
            <RatingStamp
              kind={stamp}
              size={34}
              variant="mini"
              class="live-battle__crow-stamp"
            />
          ) : null;
        /** The composition seals this row carries — the compact row presses
         *  only the highest one inline; the full card lists them ALL on its
         *  own identity line (so the compact render does no work for it). */
        const compKinds = full ? compSealKindsOf(v.name, stamp) : [];
        /** Tier numeral for the full card's ship line (the compact row leaves
         *  the tier to the ship-meta strip). */
        const tier = full
          ? tierRoman(v.shipId != null ? shipTierOf(v.shipId) : null) ?? ""
          : "";
        // The identity line: nick / cross-realm chip / clan tag / marker dot
        // / bot tag — the shared voice both densities render. The compact row
        // presses its single highest 成分章 BESIDE the nickname (the four-char
        // wording reads as part of the identity line); the full card moves
        // every composition seal onto its own line (see fullIdentity below).
        const nameLine = (
          <span class="live-battle__crow-name">
            {/* Division tag (组队标签): the queued-division letter leads the
                line, before every identity decoration — a battle fact, not
                a stats artifact, so it renders under every locale with no
                prefs gate. Solo rows (and a null telemetry map) render
                nothing. */}
            {(() => {
              const letter = (
                v.relation <= 1 ? allyDivisionLetters : enemyDivisionLetters
              ).value.get(v.name);
              return letter != null ? <DivisionTag letter={letter} /> : null;
            })()}
            {/* Local player marker (玩家标记): the name ITSELF carries the
                mark — an animated tint (see markerTint), nickname-first,
                account id sharpens. */}
            {(() => {
              const color = ai ? null : markers.colorOf(v.name, st?.accountId);
              return (
                <span
                  class={["live-battle__crow-nick", markerTintClass(color)]}
                  data-hint={color ? markerColorLabel(color) : undefined}
                >
                  {masking.maskOf(v.name)}
                </span>
              );
            })()}
            {/* Karma (业力) superscript — pressed to the nickname's
                TOP-RIGHT corner, straight after the nick and before every
                identity tag, in BOTH densities (the rows share this one
                line). The stats prefs' own switch gates it; a player whose
                answer carries no figure (hidden CN profile, older cache,
                bot) renders nothing. */}
            {prefs.prefs.rosterKarmaEnabled ? (
              <KarmaSup value={st?.karma ?? null} class="live-battle__crow-karma" />
            ) : null}
            {crossRealmTagOf(st) ? (
              <AppTag tone="accent" pill={false}>{crossRealmTagOf(st)}</AppTag>
            ) : null}
            {st?.clanTag ? (
              <span class="live-battle__crow-clan">[{st.clanTag}]</span>
            ) : null}
            {ai ? <AppTag tone="default" pill={false}>{t("replay.bot")}</AppTag> : null}
            {full ? null : highestStampTag(v.name, stamp)}
          </span>
        );
        const identity = (
          <>
            {nameLine}
            <span class="live-battle__crow-ship">{shipName}</span>
          </>
        );
        /** The configured stat columns — the full card's side grid takes
         *  their ch track widths inline (the header grid's own specs). */
        const cols = rosterColumns();
        /** The shared per-scope stat cells — the aligned columns both
         *  densities put on the header's tracks (compact: the row's own flex
         *  line; full: the right block's data row). */
        const statCells = rosterStatCols(
          v.name,
          nameStats,
          Boolean(st?.loading || (shipScopeOn.value && st?.shipsLoading)),
          (stat, scope) => colViewOf(scope, stat, v.shipId),
        );
        /** Full-card identity stack — the three lines the compact hint cannot
         *  show: clan-tagged nick, every composition seal, tier + ship. */
        const fullIdentity = !full ? null : (
          <span class="live-battle__crow-main">
            {nameLine}
            {compKinds.length > 0 ? (
              <span class="live-battle__crow-tags">
                {compKinds.map((kind) => (
                  <StampTag kind={kind} />
                ))}
              </span>
            ) : null}
            <span class="live-battle__crow-shipline">
              <span class="live-battle__crow-tier">{tier}</span>
              <span class="live-battle__crow-ship">{shipName}</span>
            </span>
          </span>
        );
        const content = full ? (
          <>
            {/* Full card (the post-battle full card's shape): the three
                identity lines on the left, then a right block stacking the
                compact row's aligned stat line over the LiveShipMeta strip's
                two ship lines, then the reserved career-seal slot. */}
            {fullIdentity}
            <span
              class={[
                "live-battle__crow-side",
                // No configured columns: the header falls back to the bare
                // team title, so the side is just the ship strip and takes
                // the free width instead of a fixed stat band.
                { "live-battle__crow-side--plain": cols.length === 0 },
              ]}
              style={
                cols.length > 0
                  ? { gridTemplateColumns: cols.map((c) => c.width).join(" ") }
                  : undefined
              }
            >
              {statCells}
              {v.shipId != null ? (
                <LiveShipMeta
                  shipId={v.shipId}
                  ally={v.relation <= 1}
                  build={buildViewFor(v)}
                  playerName={v.name}
                  branch={dataBranch.value}
                />
              ) : null}
            </span>
            {sealSlotShown.value ? (
              <span class="live-battle__crow-stampslot">{seal}</span>
            ) : null}
          </>
        ) : (
          <>
            <span class="live-battle__crow-ico">
              {v.shipId != null ? (
                <BattleIcon
                  type={shipOfflineEntry(v.shipId)?.type ?? ""}
                  variant={
                    entry.sunk
                      ? "sunk"
                      : v.relation === 0
                        ? "white"
                        : v.relation <= 1
                          ? "ally"
                          : "enemy"
                  }
                  size={20}
                />
              ) : null}
            </span>
            <span class="live-battle__crow-main">{identity}</span>
            {statCells}
            {/* Seal slot reserved whenever seals show at all (PR + settings
                master) — the matrix's own alignment rule: rows without a
                seal (bots, misses, verdict holds) keep the stat columns at
                the same x as sealed rows instead of zigzagging. The slot
                carries ONLY the primary square stamp now — the secondary
                StampTag presses beside the nickname instead. */}
            {sealSlotShown.value ? (
              <span class="live-battle__crow-stampslot">{seal}</span>
            ) : null}
          </>
        );
        const classes = [
          "live-battle__crow",
          { "live-battle__crow--full": full },
          { "live-battle__crow--link": !ai },
          { "live-battle__crow--sunk": entry.sunk },
        ];
        const tint = prTintVars(st, v.shipId);
        return !ai ? (
          <button
            class={classes}
            style={tint}
            key={v.id}
            type="button"
            data-hint={t("replay.live.viewProfile")}
            data-player-name={v.name}
            data-player-account={st?.accountId != null ? String(st.accountId) : undefined}
            data-player-realm={st?.realm ?? undefined}
            data-player-self={v.relation === 0 ? "" : undefined}
            onClick={() => openLookup(v.name, st?.realm)}
          >
            {content}
          </button>
        ) : (
          <div class={classes} style={tint} key={v.id}>
            {content}
          </div>
        );
      };

      // The ⋯ menu's rows, computed fresh per render (postBattleShare's
      // kebab grammar — a locale switch mid-session re-labels everything,
      // and the checked flags track their live state). Each row keeps ONE
      // stable feature-name label and ONE static icon; state speaks
      // through the checked flag, never the old action-performing label
      // swap. fullMode reads inverted on purpose: the row is checked while
      // the FULL card mode is on (compact is the pref flag, not the face).
      const headMenuItems: HkMenuItem[] = [
        {
          key: "refreshStats",
          label: t("replay.live.refreshStats"),
          icon: RefreshCw,
          disabled: rosterRefreshing.value,
        },
        {
          key: "fullMode",
          label: t("replay.roster.fullMode"),
          icon: Rows3,
          checked: !compact.value,
        },
        {
          key: "hideAll",
          label: t("replay.postbattle.hideAll"),
          icon: EyeOff,
          checked: masking.hideAll.value,
        },
      ];

      return (
        <div class="live-battle" ref={root}>
          <div class="live-battle__head live-battle__head--status">
            {/* No heading — the head is all status pills, tags and actions
                (the "实时对局" name still rides the copy-shot watermark's
                title). */}
            {props.ended ? (
              <HkTag variant="default" size="sm">{t("replay.live.ended")}</HkTag>
            ) : props.settling ? (
              <HkTag variant="warning" size="sm">{t("replay.live.settling")}</HkTag>
            ) : (
              <HkTag variant="danger" size="sm">LIVE</HkTag>
            )}
            {/* The battle's own server (来源服务器): the roster's stats
                resolve on THIS cluster for the roster's whole retention,
                ended battles included. The value rides LiveView's chain —
                the probe's and the running client's ground truth may still
                refine it while fresh — but the bottom-left client-version
                switcher cannot move it once latched (overlay.battleRealm). */}
            {/* data-hint rides Vue's attr fallthrough onto the HkTag span
                (single root, fallthrough intact). */}
            {realm.value ? (
              <HkTag variant="primary" size="sm" data-hint={t("replay.live.battleRealmHint")}>
                {realmLabelOf(realm.value)}
              </HkTag>
            ) : null}
            {/* The serving game window used to repeat here as its own pill
                (kind · realm · PID) — dropped 2026-10-10: the realm pill
                above already names the battle's server and the bottom-left
                running-clients card already carries the window identity
                (kind, realm, PID) for the multi-client question the pill
                answered. */}
            {modePill}
            {!props.ended && clockLabel.value ? (
              <HkTag variant="default" size="sm" style={{ fontFamily: "var(--font-mono)" }}>
                {clockLabel.value}
              </HkTag>
            ) : null}
            {/* The map as a jump tag (shared with the replay-review head):
                hover previews the map's bundled minimap, click opens the
                map's tactical board — see MapNameTag. */}
            <MapNameTag class="live-battle__map" spaceId={props.arena.mapName} lang={dataLanguage.value} />
            {/* Stats-source mode tag: opens the very column editor the
                settings page hosts (drag cards + the add connector) with
                the panel-wide battle scope beneath — one shared store,
                every surface stays in sync live. */}
            <LiveStatsModeChip />
            {/* Copy-share-shot: the roster as a watermarked PNG straight
                onto the clipboard — the share path itself, no separate
                post-battle window in between. Copy feedback rides the
                app's toast surface. The shared ShareShotButton ghost
                HkButton now (2026-12-13 wave — no bespoke pill face); the
                live-battle__shot-btn class rides Vue's single-root
                fallthrough onto the HkButton root and stays the head's
                info/action split hook — the sheet's auto margin on it
                opens the gap between the info pills and this action
                cluster. */}
            <ShareShotButton
              class="live-battle__shot-btn"
              busy={shot.busy.value}
              onShot={() => void shot.copyShot()}
            />
            {/* Phone-pairing entry (user-requested): the icon pill beside
                the share action opens the pairing flow — the desktop's
                compact handshake surface for the gateway push (the
                phone build renders nothing; the PIN-pairing wizard is
                retired). */}
            <PhonePairingEntry />
            {/* The head's adjustment controls — manual stats refresh,
                roster density, nickname mask — fold behind the standard ⋯
                trigger at the cluster's end (HkRowActions, 2026-12-13
                wave; the post-battle share bar's composition verbatim).
                The menu closes itself on selection; dispatch by row key. */}
            <HkRowActions
              size={24}
              placement="bottom-end"
              label={t("replay.roster.moreActions")}
              items={headMenuItems}
              onSelect={(item: HkMenuItem) => {
                if (item.key === "refreshStats") refreshRosterStats();
                else if (item.key === "fullMode") prefs.setLiveRosterCompact(!compact.value);
                else if (item.key === "hideAll") masking.toggleAll();
              }}
            />
            {/* Telemetry-source grade: staged per the roster mode, the
                plugin's presence and this battle's sort-key coverage —
                exact (connected AND the telemetry's game-true sort keys
                cover the roster: the row order above IS the client's) >
                partial (connected: alive/sunk states authoritative, but
                the TAB row order is still the offline per-realm
                inference) > incomplete (mode picked, plugin missing: the
                capture inference still runs) > inference (default
                pipeline). The pill is the honesty marker: the inferred
                order is never presented as game-truth. */}
            <HkTag
              variant={
                telemetryGrade.value === "exact"
                  ? "success"
                  : telemetryGrade.value === "partial" || telemetryGrade.value === "incomplete"
                    ? "warning"
                    : "default"
              }
              size="sm"
              data-hint={
                t(`replay.live.telemetry${telemetryGrade.value[0].toUpperCase()}${telemetryGrade.value.slice(1)}Hint`)
              }
            >
              {telemetryGrade.value === "exact" ? (
                <BadgeCheck size={12} />
              ) : telemetryGrade.value === "partial" ? (
                <Plug size={12} />
              ) : telemetryGrade.value === "incomplete" ? (
                <Unplug size={12} />
              ) : (
                <ScanEye size={12} />
              )}
              {t(`replay.live.telemetry${telemetryGrade.value[0].toUpperCase()}${telemetryGrade.value.slice(1)}`)}
            </HkTag>
            {/* Locate pill — one widget, four voices, and the manual-locate
                entry point: idle reads subdued ("manual locate" resting),
                searching carries the automatic Tab pass's settling spinner,
                detected the located row count, and a live manual/calibrated
                anchor reads green. It spent a while as a read-only status
                pill (#1204 moved calibrating into Settings → 游戏内显示校
                准); the click is back as a deep link into exactly that
                surface — it opens the section glided onto the anchor list,
                so the 手动定位 entries are in view without hunting for
                them. The pill is permanent — idle stretches between battles
                (and battles where Tab was never held) leave no overlay
                status at all, and dropping the widget there would look
                flaky. */}
            {/* Bare button wrapper (HkTag is a span): the click and the
                data-hint ride the button, the standard HkTag face inside.
                The face runs the md rung (2026-12-13 user direction:
                state-tinted clickables upgrade sm → md — normal volume
                ~23px, so the pill stops reading short beside the 24px
                buttons — while its tinted state voice stays; the head's
                LABEL pills keep sm). */}
            <button
              type="button"
              class="live-battle__locate-btn"
              data-hint={t("replay.live.locateHint")}
              onClick={openLocateSettings}
            >
              <HkTag
                variant={
                  locateState.value.cls === "manual" || locateState.value.cls === "detected"
                    ? "success"
                    : locateState.value.cls === "searching"
                      ? "warning"
                      : locateState.value.cls === "failed"
                        ? "danger"
                        : "default"
                }
                size="md"
              >
                {locateState.value.spin ? (
                  <HkSpinner size="xs" tone="current" />
                ) : (
                  <LocateFixed size={13} />
                )}
                {locateState.value.text}
              </HkTag>
            </button>
            {/* Presentation alarm — rendered ONLY on a failed verify
                verdict (the watcher showed the overlay window, asked the
                page to paint a corner marker, and repeatedly photographed
                nothing on screen): the transparent-window composition path
                is broken on this machine. Deep-links into the same
                calibration surface whose diagnostics card lists the risk
                flags (MPO / transparency / WebView2 runtime). Hidden while
                unverified/certified — no alarm without a verdict. */}
            {overlayDiag.value?.presentation === "failed" && (
              <button
                type="button"
                class="live-battle__present-btn"
                data-hint={t("replay.live.presentFailedHint")}
                onClick={openLocateSettings}
              >
                {/* md rung too (2026-12-13 user direction: state-tinted
                    clickables carry normal volume; the danger voice
                    stays). */}
                <HkTag variant="danger" size="md">
                  <TriangleAlert size={13} />
                  {t("replay.live.presentFailed")}
                </HkTag>
              </button>
            )}
          </div>
          {/* Operations (行动) have no enemy list — the enemy side is all
              scripted spawns — so the roster renders as one centered
              allies column (single-sided roster edges included). */}
          {/* Roster scroller: the hikari container owns the scrollbar
              (auto-hiding overlay track over the panel's right edge); the
              columns grid scrolls inside its viewport. */}
          <HkScrollContainer
            class={[
              "live-battle__matrix",
              { "live-battle__matrix--single": enemies.value.length === 0 },
            ]}
          >
            <div class="live-battle__matrix__inner">
              {/* The live estimate, in ONE band straddling both columns —
                  the list header's center. It sits above the two column
                  titles (not inside either) because the number speaks for
                  the recorder's whole battle, not for one roster. Hidden
                  until the model has a reading: a placeholder would eat
                  the header's first line for the few seconds a container
                  takes to yield a state, and mid-write reads are routine.
                  PvE is refused outright — an operation's opposition is
                  scripted, so an odds figure over it would be about
                  nothing. */}
              {winprobOn.value && winprob.current.value != null ? (
                <div class="live-battle__winprob">
                  <WinprobChip
                    value={winprob.current.value}
                    history={winprob.history.value}
                  />
                </div>
              ) : null}
              {/* hk-selectable: live mirror of the post-battle report —
                  roster names and stat numbers are content users copy
                  (hikari 0.55.224 selection policy opt-in). */}
              <div class="hk-selectable live-battle__col">
                {colTitle(t("replay.roster.allies"), allies.value)}
                {allies.value.map((e) => rosterRow(e, !compact.value))}
              </div>
              {enemies.value.length > 0 ? (
                <div class="hk-selectable live-battle__col">
                  {colTitle(t("replay.roster.enemies"), enemies.value)}
                  {enemies.value.map((e) => rosterRow(e, !compact.value))}
                </div>
              ) : null}
            </div>
          </HkScrollContainer>
        </div>
      );
    };
  },
});
