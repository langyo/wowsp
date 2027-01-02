import {
  computed,
  defineComponent,
  markRaw,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  watch,
  type PropType,
  type VNode,
} from "vue";
import { Copy, Eye, EyeOff, FileUp, FolderOpen, FolderSearch, RefreshCw, X } from "@lucide/vue";

import { useReplayParser } from "@/features/replay/useReplayParser";
import { useReplayOutcomeResolver } from "@/features/replay/useReplayOutcomeResolver";
import { outcomeHintKey, outcomeLabelKey, outcomeTone } from "@/features/replay/outcome";
import { useReplayPositions } from "@/features/replay/useReplayPositions";
import { useStaticReport } from "@/features/replay/useStaticReport";
import { analyzeSpawnSymmetry, type EntitySide } from "@/features/replay/spawnSymmetry";
import { sanitizeReplayStream } from "@/features/replay/streamSanitize";
import { resultsPillFace, resultsWindowBody } from "@/features/replay/resultsPill";
import { useGameDetect } from "@/features/gamedetect/useGameDetect";
import HolographicMap, { type HoloMapHandle } from "@/features/holographic/HolographicMap";
import StaticReportModal from "@/features/replay/StaticReportModal";
import { battleEventsOf } from "@/features/replay/battleEvents";
import type { StaticReport } from "@/api";
import { useGameStatusStore } from "@/stores/gameStatus";
import { useUpdaterStore } from "@/stores/updater";
import { api, foldDamageStats, type DamageStatSample } from "@/api";
import { isNative } from "@/transport";
import type {
  AchievementEvent,
  ArenaPlayer,
  BattleTaskEvent,
  CameraSample,
  ChatEvent,
  ConsumableUseEvent,
  EntityTrajectory,
  ExplosionEvent,
  HpSample,
  MinimapSquadronAdd,
  MinimapSquadronMove,
  MinimapSquadronRemove,
  ReplayMetaLite,
  ShotKillEvent,
  WardEvent,
  WardRemoveEvent,
  NetStatsSample,
  ShellLaunchEvent,
  SquadronCreate,
  SquadronPlane,
  TorpedoLaunch,
  DepthChargeLaunch,
  PlaneBombLaunch,
  TorpedoSteer,
  PlayerBuild,
  VehicleEntry,
  WeaponLockEvent,
  WeatherNotification,
  WeatherTransition,
} from "@/api";
import { t } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { isMobileApp } from "@/utils/platform";
import { parsePostBattle, type PostBattleRibbon } from "@/features/replay/postBattle";
import { battleTasksFromResults } from "@/features/holographic/battleTasks";
import { applyDarkDeathInference, replayHpFallbacks, resolveMaxHp } from "@/features/holographic/shipHp";
import PostBattlePanel from "@/features/replay/PostBattlePanel";
import {
  registerEntityShipVariants,
  resetEntityShipVariants,
} from "@/features/replay/entityShipVariant";
import { resolveRuntimeShips } from "@/features/replay/runtimeShipIdentity";
import {
  columnsNeedShipStats,
  overlayColumnDims,
  resolveRosterBattleScope,
  type ResolvedStatsMode,
} from "@/utils/statView";
import { scopedRosterView } from "@/utils/shipStatsScope";
import {
  PostBattleShareBar,
  rosterColumns,
  rosterRowHint,
  rosterShotCells,
  rosterShotDashes,
  rosterStatCols,
  useNickMasking,
  useShareShot,
  type RosterColumnSpec,
} from "@/features/replay/postBattleShare";
import type { ShotAgg, ShotColumn, ShotModel, ShotRow, ShotStat } from "@/features/replay/postBattleShot";
import { battlesColor, damageColor, prTier, winrateColor } from "@/utils/winrate";
import { aggregateTeamStats } from "@/utils/teamAggregate";
import { bundledRibbonUrl } from "@/features/holographic/ribbonIcons";
import ribbonNamesRaw from "@/data/ribbon_names.json";

const ribbonNames = ribbonNamesRaw as Record<string, Partial<Record<string, string>>>;
import {
  HkButton,
  HkMasterDetail,
  HkModal,
  HkScrollContainer,
  HkScrollPin,
  HkSpinner,
  HkTag,
  useBreakpoint,
  useToast,
} from "@celestia-island/hikari";
import BattleIcon from "@/components/base/BattleIcon";
import { AssetImage } from "@/components/base/AssetImage";
// AppTag stays for the LIST-RAIL faces (the replay card's pills and the
// per-server count chips) — the 2026-12-12 direction moves only the
// replay-review HEAD family to the standard HkTag.
import AppTag from "@/components/base/AppTag";
import ErrorCard from "@/components/base/ErrorCard";
import {
  nationNameFromDb,
  shipNameFromOfflineDb,
  shipOfflineEntry,
} from "@/features/holographic/modelLoader";
import {
  gameTabRowCompare,
  shipNameOf,
  shipTierOf,
  // Alias: this module keeps a local `shipTypeOf` (the modal's summary
  // cards read the offline DB directly) — the report sheet's fallback
  // resolver binds the SHARED helper (baked DB + runtime registrations).
  shipTypeOf as shipClassTypeOf,
} from "@/utils/shipClass";
import { branchOfReplay, realmUsesShipNameOrder, type ShipDataBranch } from "@/utils/realms";
import { REPLAY_CONTAINER_ACCEPT } from "@/utils/replayContainerPath";
import { ipcErrorText } from "@/utils/refusalKey";
import { isListedPlayer, splitRosterSides } from "@/utils/rosterSides";
import { hkTagTintStyle } from "@/utils/tagTint";
import { canonicalNation, resolveNationFlag } from "@/utils/nationFlags";
import { shipIconUrl, shipTypeClass } from "@/features/holographic/shipIcons";
import { tierToRoman } from "@wowsp/holo";
import { shipLiveStats, tierRoman } from "@/features/replay/shipLiveStats";
import { useClipboard } from "@/composables/useClipboard";
import { useAccountStore } from "@/stores/account";
import { useEncyclopediaStore } from "@/stores/encyclopedia";
import { useLoadingTasksStore } from "@/stores/loadingTasks";
import { useSettingsUiStore } from "@/stores/settingsUi";
import { useStatsStore } from "@/stores/stats";
import {
  hasSingleTeamRoster,
  isOperationBattle,
  isSingleTeamTabLayout,
  isTutorialPveBattle,
  modeColor,
  modeColorOfKey,
  modeKey,
  singleTeamRosterFromCounts,
} from "@/utils/modeColors";
import { displayMapName } from "@/utils/mapNames";
import { clientMenuOptions, installFolderName, serverTagOf } from "@/utils/installLabel";
import { sameGamePath } from "@/utils/gamePath";
import MapNameTag from "@/features/replay/MapNameTag";
import ReplayListFilter, {
  modeLabelOfKey,
  useReplayListFilter,
  type ReplaySortDir,
} from "@/features/replay/ReplayListFilter";
import { prAlgoForRequest, statsPrefsState, type OverlayColumnScope } from "@/stores/statsPrefs";
import {
  AI_NAME,
  fetchRosterStatsByNames,
  isAiName,
  type RosterStat,
} from "@/composables/useRosterStats";
import { useRoute, useRouter } from "vue-router";
import StatsCard from "@/components/stats/StatsCard";
import { markerTintClass } from "@/features/markers/markerTint";
import { markerColorLabel } from "@/features/markers/playerContextMenu";
import { useMarkersStore } from "@/stores/markers";
import type { DogTag, PlayerStats } from "@/api";
import {
  buildReportRosterFaces,
  type ReportRosterInfo,
  type ReportSheetIdentity,
  type ReportSheetMeta,
  type ReportSheetView,
} from "@/features/holographic/reportSheet";
import "./ReplayView.scss";

/** Localize a battle mode from its layered identity (matchGroup / scenario /
 *  eventType / roster bots / roster shape) with a generic fallback. The
 *  `singleTeamRoster` flag is the count/roster twin of hasSingleTeamRoster:
 *  a pve-family battle with players but no enemy side is a story-operation
 *  shape (行动), not plain co-op (see utils/modeColors.ts). */
function modeLabel(
  group?: string | null,
  scenario?: string | null,
  eventType?: string | null,
  botCount = 0,
  scriptedUnitCount = 0,
  singleTeamRoster: boolean | null = null,
): string {
  return modeLabelOfKey(
    modeKey(group, scenario, eventType, botCount, scriptedUnitCount, singleTeamRoster),
  );
}

/** Player count label: team-vs-team modes show "12v12" (split by the roster
 *  relation), single-sided modes (PvE, ops) show the raw count. Operations
 *  keep the relation split available but render the raw count (their
 *  scripted enemy block is nobody's "v" opponent). Scripted scenario NPCs
 *  sit out the count — the label reads like the game's own team size. */
function formatPlayerCount(
  vehicles: { relation: number; name: string }[],
  operation = false,
): string {
  const { allies, enemies } = splitRosterSides(vehicles, operation);
  if (!operation && allies.length > 0 && enemies.length > 0) {
    return `${allies.length}v${enemies.length}`;
  }
  return t("replay.players", { n: allies.length + enemies.length });
}

/** Format a `YYYYMMDD[_HHMMSS]` timestamp from the replay filename into a
 *  locale-friendly date(+time) string. Returns "—" if unparseable. */
function formatDateTime(dt?: string | null): string {
  if (!dt) return "—";
  const m = dt.match(/^(\d{4})(\d{2})(\d{2})(?:_(\d{2})(\d{2})(\d{2}))?$/);
  if (!m) return dt;
  const [, y, mo, d, hh, mm] = m;
  const hhmm = hh ? ` ${hh}:${mm}` : "";
  return `${y}-${mo}-${d}${hhmm}`;
}

/** The replay descriptor's game version arrives comma-separated
 *  ("14,1,0,1234567" from clientVersionFromExe); normalize to the dotted
 *  "14.1.0" display form with the build hash dropped. Null when the
 *  descriptor carries no parsable version. */
function gameVersionOf(raw: unknown): string | null {
  const v = (raw as { clientVersionFromExe?: unknown } | null)?.clientVersionFromExe;
  if (typeof v !== "string") return null;
  const parts = v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
  return parts.length >= 2 ? parts.slice(0, 3).join(".") : null;
}

/**
 * Fallback post-battle panel for replays whose BattleResults packet is missing
 * (the replay ended before the server settlement was recorded). Shows the last
 * recorded state — which roster ships were already sunk — instead of the final
 * result, with a clear "incomplete" note.
 */
const PostBattleFallbackPanel = defineComponent({
  name: "PostBattleFallbackPanel",
  props: {
    vehicles: { type: Array as () => VehicleEntry[], required: true },
    trajectories: { type: Array as () => EntityTrajectory[], required: true },
    explosions: { type: Array as () => ExplosionEvent[], default: () => [] },
    shotKills: { type: Array as () => ShotKillEvent[], default: () => [] },
    /** Server-authoritative damage stats (receiveDamageStat) — preferred
     *  over the shot-kill HP-delta heuristic when present. */
    damageStats: { type: Array as () => DamageStatSample[], default: () => [] },
    /** Query realm (shared with the parent view) — the replay belongs to
     *  the client install, not to the bound account. */
    realm: { type: String, default: "asia" },
    /** Operation scenario (行动): the matrix renders a single allies
     *  column — the scripted enemy block is a list nobody reads (the
     *  ally rows themselves still split by relation). */
    operation: { type: Boolean, default: false },
    /** The CN pinyin ship-name row order, resolved by the parent from
     *  the replay's realm AND table shape (the single-team layouts only
     *  — issue #1360: a two-team CN battle renders the WG-family nation
     *  rank). Gated upstream so the panel never re-derives it. */
    shipNameOrder: { type: Boolean, default: false },
    /** The arena's initial player state — the authoritative entity→roster
     *  join for the per-row HP/death columns (mirror picks share one
     *  shipId, so shipId-keyed maps overwrite each other). */
    arenaPlayers: { type: Array as () => ArenaPlayer[], default: () => [] },
    /** Entity ids whose deathTime was inferred from the post-battle payload
     *  (dark kills) — the self-frag heuristic must not credit them. */
    inferredDeaths: { type: Object as () => Set<number>, default: () => new Set() },
    /** Resolved stats-source battle scope (the parent resolves the pref
     *  against the replayed battle's identity — the fallback sees no
     *  head). The ship/solo dimensions ride the shared prefs directly. */
    statsMode: { type: String as () => ResolvedStatsMode, default: "random" },
  },
  emits: { close: () => true },
  setup(props, { emit }) {
    const { dataLanguage } = useLanguage();
    const router = useRouter();
    const loadingTasks = useLoadingTasksStore();
    const stats = useStatsStore();
    const realm = computed(() => props.realm || "asia");
    const root = ref<HTMLElement | null>(null);

    // Share-time privacy + share shot (same controls as the results panel —
    // the fallback matrix leaks nicknames just the same).
    const masking = useNickMasking();
    // Local player markers (玩家标记) for the fallback roster rows.
    const markers = useMarkersStore();
    void markers.ensureLoaded();
    const shot = useShareShot(buildShotModel, () => root.value);
    /** One row's numbers for ONE column scope — the account careers for
     *  "global" and "solo" (the career carries the solo split), the
     *  aggregated per-ship view otherwise, against the replay's
     *  already-resolved battle scope. */
    const colViewOf = (
      scope: OverlayColumnScope,
      st: RosterStat,
      shipId: number | null,
    ) =>
      scopedRosterView(
        st,
        shipId,
        overlayColumnDims(scope, statsPrefsState.value.overlayBattleScope),
        props.statsMode,
        prAlgoForRequest() ?? "winrate",
      );
    function buildShotModel(): ShotModel {
      const mkCol = (list: typeof rows.value, enemy: boolean): ShotColumn => {
        // The shot's column-title aggregates mirror the DOM header the
        // matrix renders: one labeled team mean PER CONFIGURED COLUMN (each
        // in its own scope's view), right-aligned onto its stat column —
        // the same wording the live panel's and the results panel's shots
        // caption their columns with. The fallback carries no XP column, so
        // unlike the results panel's shot there is no trailing label-only
        // caption.
        const agg: ShotAgg[] = rosterColumns().map((col, idx) => {
          const a = teamAggFor(col.scope, list);
          const label =
            col.scope !== "global"
              ? col.head
              : col.metric === "winrate"
                ? t(
                    statsPrefsState.value.weightedTeamWr
                      ? "replay.roster.teamWrWeighted"
                      : "replay.roster.teamWrPlain",
                  )
                : col.metric === "pr"
                  ? t("replay.roster.teamAvgPr")
                  : col.metric === "battles"
                    ? t("replay.roster.battles")
                    : col.metric === "kd"
                      ? t("replay.roster.metricKd")
                      : t("replay.postbattle.avgDamage");
          if (col.metric === "winrate") {
            return {
              col: idx,
              label,
              value: a.winrate != null ? `${a.winrate.toFixed(1)}%` : "—",
              valueColor: a.winrate != null ? winrateColor(a.winrate) : undefined,
            };
          }
          if (col.metric === "pr") {
            return {
              col: idx,
              label,
              value: a.avgPr != null ? `${Math.round(a.avgPr)}` : "—",
              valueColor: a.avgPr != null ? prTier(a.avgPr).color : undefined,
            };
          }
          if (col.metric === "battles") {
            return {
              col: idx,
              label,
              value:
                a.avgBattles != null ? Math.round(a.avgBattles).toLocaleString() : "—",
              // Thin-sample red rides the ACCOUNT column only — a scoped
              // count under 200 is the norm, not a warning (same gate the
              // cells and the sibling shots keep).
              valueColor:
                col.scope === "global" && a.avgBattles != null
                  ? battlesColor(a.avgBattles)
                  : undefined,
            };
          }
          if (col.metric === "kd") {
            return {
              col: idx,
              label,
              value: a.avgKd != null ? a.avgKd.toFixed(2) : "—",
            };
          }
          return {
            col: idx,
            label,
            value:
              a.avgDamage != null ? Math.round(a.avgDamage).toLocaleString() : "—",
            valueColor: a.avgDamage != null ? damageColor(a.avgDamage) : undefined,
          };
        });
        return {
          title: enemy ? t("replay.roster.enemies") : t("replay.roster.allies"),
          agg: agg.length > 0 ? agg : undefined,
          rows: list.map((r): ShotRow => {
            const ai = AI_NAME.test(r.vehicle.name);
            const st = ai ? undefined : nameStats.value.get(r.vehicle.name);
            // The configured columns of the per-scope views the DOM matrix
            // below renders — dashes for bots / misses.
            const stats: ShotStat[] = !st
              ? rosterShotDashes()
              : rosterShotCells((scope) => colViewOf(scope, st, r.vehicle.shipId));
            return {
              nick: masking.maskOf(r.vehicle.name),
              clanTag: st?.clanTag ?? null,
              shipName: r.shipName,
              // Same tier track the DOM's second line prints (the fallback
              // matrix has no seal tags — it carries no career/comp data).
              tier: tierRoman(r.vehicle.shipId != null ? shipTierOf(r.vehicle.shipId) : null) ?? "",
              bot: ai,
              dim: !r.alive,
              shipType: r.vehicle.shipId != null ? shipOfflineEntry(r.vehicle.shipId)?.type ?? null : null,
              iconVariant: !r.alive
                ? "sunk"
                : r.vehicle.relation === 0
                  ? "white"
                  : r.vehicle.relation <= 1
                    ? "ally"
                    : "enemy",
              stats,
            };
          }),
        };
      };
      return {
        title: t("replay.results"),
        botLabel: t("replay.bot"),
        // Mirror the DOM's single-column rule (operations hide the enemy
        // column, as does any single-sided roster edge).
        columns:
          enemies.value.length === 0
            ? [mkCol(allies.value, false)]
            : [mkCol(allies.value, false), mkCol(enemies.value, true)],
      };
    }

    /** Roster WR / avg-damage columns — same batched lookup as the main
     *  panel; the whole fallback roster lives on the query realm. */
    const nameStats = ref<Map<string, RosterStat>>(new Map());
    const nameStatsLoading = ref(false);
    async function loadNameStats() {
      const names = [...new Set(props.vehicles.map((v) => v.name))].filter(
        (n) => !AI_NAME.test(n),
      );
      if (names.length === 0 || !realm.value) return;
      nameStatsLoading.value = true;
      try {
        // The roster rides the batch: its per-row account ids resolve each
        // chunk with ONE account/info request instead of a per-name
        // account/list sweep (the live pipeline's cheap path).
        nameStats.value = await fetchRosterStatsByNames(
          names,
          realm.value,
          undefined,
          props.vehicles,
        );
      } finally {
        nameStatsLoading.value = false;
      }
    }
    // Flipping any column past the account careers (or the PR algorithm)
    // after the one-shot load re-runs it — the fetch only attaches the
    // per-ship lists the columns in force at load time requested.
    watch(
      () =>
        [
          columnsNeedShipStats(
            statsPrefsState.value.overlayColumns,
            statsPrefsState.value.prEnabled,
          ),
          prAlgoForRequest(),
        ] as const,
      ([need]) => {
        if (need) void loadNameStats();
      },
    );
    onMounted(() => {
      void loadNameStats();
    });

    /** Ship entity → roster player id, from the arena's initial state.
     *  Lets the per-row joins key on the roster entry — mirror picks share
     *  one shipId, so shipId-keyed maps overwrite each other. */
    const entityByPlayerId = computed(() => {
      const m = new Map<number, number>();
      for (const p of props.arenaPlayers) {
        if (p.playerId != null) m.set(p.playerId, p.entityId);
      }
      return m;
    });
    /** Death time per roster id when the arena join is available, else per
     *  shipId (the pre-arena fallback, ambiguous on mirror picks). */
    const deathByRosterId = computed(() => {
      const m = new Map<number, number | null>();
      if (entityByPlayerId.value.size === 0) return m;
      for (const tr of props.trajectories) {
        const playerId = [...entityByPlayerId.value].find(
          ([, eid]) => eid === tr.entityId,
        )?.[0];
        if (playerId != null) m.set(playerId, tr.deathTime ?? null);
      }
      return m;
    });
    const deathByShipId = computed(() => {
      const m = new Map<number, number | null>();
      for (const tr of props.trajectories) {
        if (tr.kind?.shipId != null) m.set(tr.kind.shipId, tr.deathTime ?? null);
      }
      return m;
    });
    /** HP timeline per roster id when the arena join is available, else per
     *  shipId (the pre-arena fallback, ambiguous on mirror picks). */
    const hpByRosterId = computed(() => {
      const m = new Map<number, HpSample[]>();
      if (entityByPlayerId.value.size === 0) return m;
      for (const tr of props.trajectories) {
        if (!tr.hpSamples?.length) continue;
        const playerId = [...entityByPlayerId.value].find(
          ([, eid]) => eid === tr.entityId,
        )?.[0];
        if (playerId != null) m.set(playerId, tr.hpSamples);
      }
      return m;
    });
    const hpByShipId = computed(() => {
      const m = new Map<number, HpSample[]>();
      for (const tr of props.trajectories) {
        if (tr.kind?.shipId != null && tr.hpSamples?.length) {
          m.set(tr.kind.shipId, tr.hpSamples);
        }
      }
      return m;
    });
    /** Total HP per roster id from the arena's build health — the base-info
     *  source the HP-percent column divides by (a stream-peak total
     *  under-reports late-spotted ships and reads non-round in scaled
     *  modes). */
    const maxHpByRosterId = computed(() => {
      const m = new Map<number, number>();
      for (const p of props.arenaPlayers) {
        if (p.playerId != null && p.maxHealth && p.maxHealth > 0) {
          m.set(p.playerId, p.maxHealth);
        }
      }
      return m;
    });
    /** Recorder's own inferred damage dealt / frags / hits. The self
     *  trajectory is resolved through the arena join (by entity id) — the
     *  shipId fallback can grab the enemy's mirror ship. */
    const selfStats = computed(() => {
      const self = props.vehicles.find((v) => v.relation === 0);
      const selfEntityId = self
        ? entityByPlayerId.value.get(self.id)
        : undefined;
      return computeSelfStats(
        props.trajectories,
        props.shotKills ?? [],
        self?.shipId,
        props.damageStats,
        selfEntityId,
        props.inferredDeaths,
      );
    });
    const rows = computed(() =>
      // Scripted scenario NPCs (story-mode ally flagships, `IDS_*`/`#Name`)
      // are not players — the fallback matrix lists players only, matching
      // the Tab scoreboard.
      props.vehicles.filter(isListedPlayer).map((v) => {
        const hp =
          (v.shipId != null ? hpByRosterId.value.get(v.id) : undefined) ??
          (v.shipId != null ? hpByShipId.value.get(v.shipId) : undefined);
        const isSelf = v.relation === 0;
        const st = selfStats.value;
        const frags = isSelf ? st.frags : 0;
        const hits = isSelf ? st.hits : 0;
        const ribbons: PostBattleRibbon[] = [];
        if (isSelf) {
          if (hits > 0) ribbons.push({ key: "main_caliber", value: hits });
          if (frags > 0) ribbons.push({ key: "frag", value: frags });
        }
        const deathAt = deathByRosterId.value.has(v.id)
          ? deathByRosterId.value.get(v.id)
          : v.shipId != null
            ? deathByShipId.value.get(v.shipId)
            : undefined;
        return {
          vehicle: v,
          alive: !(deathAt != null),
          shipName:
            (v.shipId != null
              ? shipNameFromOfflineDb(v.shipId, dataLanguage.value)
              : null) ?? v.shipName ?? "",
          damage: isSelf ? st.damage : 0,
          frags,
          // A sunk ship reads 0 HP whatever its last observed sample said
          // (dark kills freeze the stream at a stale value).
          hpRatio: deathAt != null ? 0 : hpRatioOf(hp, maxHpByRosterId.value.get(v.id)),
          damageTaken: damageTaken(hp),
          ribbons,
          killerName: null as string | null,
          isSelf,
        };
      }),
    );
    // Sort order: the client's Tab key (alive, class, tier desc, nation,
    // ship name, '[tag]nick') — the verified WG-family base, with the
    // replay's realm AND table shape picking the flavor: the CN
    // single-team layouts (co-op / operations — the 2026-10-07
    // calibration's table) order the within-(class, tier) group by the
    // localized ship name, while a two-team CN battle renders the
    // decompiled nation rank like every other realm (issue #1360);
    // everything else keeps the decompiled nation rank (Lesta included —
    // the approximation, nation rank and name segment alike, is
    // documented in utils/shipClass). The permutation is unstable
    // per-client knowledge (utils/shipClass's module docs) — recalibrate
    // against rendered captures.
    const compareRows = (
      a: (typeof rows.value)[number],
      b: (typeof rows.value)[number],
    ) =>
      gameTabRowCompare(
        { shipId: a.vehicle.shipId, name: a.vehicle.name },
        { shipId: b.vehicle.shipId, name: b.vehicle.name },
        {
          locale: dataLanguage.value,
          clanTagOf: (v) => nameStats.value.get(v.name)?.clanTag ?? null,
          shipNameOrder: props.shipNameOrder,
        },
      );
    // The comparator skips the alive prefix on purpose (each sort orders
    // one layout), so the game's [alive] ++ [sunk] split happens here.
    const tabOrdered = (list: (typeof rows.value)[number][]) => {
      const alive = list.filter((r) => r.alive).sort(compareRows);
      const sunk = list.filter((r) => !r.alive).sort(compareRows);
      return [...alive, ...sunk];
    };
    const allies = computed(() =>
      tabOrdered(rows.value.filter((r) => r.vehicle.relation <= 1)),
    );
    const enemies = computed(() =>
      props.operation
        ? []
        : tabOrdered(rows.value.filter((r) => r.vehicle.relation > 1)),
    );

    /** One side's header aggregate FOR ONE COLUMN SCOPE — the same
     *  tier-weighted (per the stats prefs) mean winrate plus plain mean PR /
     *  battles / avg damage / K/D the live panel and the results panel
     *  caption their columns with, each in that scope's resolved view. AI
     *  names, hidden profiles and stat misses sit out. */
    const teamAggFor = (scope: OverlayColumnScope, list: typeof rows.value) =>
      aggregateTeamStats(
        list.map((r) => {
          const st = !AI_NAME.test(r.vehicle.name)
            ? nameStats.value.get(r.vehicle.name)
            : undefined;
          if (
            !st ||
            st.hidden ||
            // Only the per-ship scopes wait on the per-ship lists — the
            // plain solo scope reads the career split (utils/shipStatsScope).
            (scope !== "global" && scope !== "solo" && st.shipsLoading)
          ) {
            return {
              winrate: null,
              pr: null,
              battles: null,
              damage: null,
              kd: null,
              tier: r.vehicle.shipId != null ? shipTierOf(r.vehicle.shipId) : null,
            };
          }
          const view = colViewOf(scope, st, r.vehicle.shipId);
          return {
            winrate: view.winrate,
            pr: view.pr,
            battles: view.battles,
            damage: view.avgDamage,
            kd: view.kd,
            tier: r.vehicle.shipId != null ? shipTierOf(r.vehicle.shipId) : null,
          };
        }),
        statsPrefsState.value.weightedTeamWr,
      );

    const selected = ref<null | (typeof rows.value)[number]>(null);
    const detailOpen = ref(false);
    const globalStats = ref<PlayerStats | null>(null);
    const globalLoading = ref(false);
    const globalError = ref(false);

    async function loadGlobal(name: string) {
      globalStats.value = null;
      globalLoading.value = false;
      globalError.value = false;
      globalLoading.value = true;
      const tid = loadingTasks.begin(t("replay.postbattle.loadingGlobal", { name }));
      try {
        globalStats.value = await stats.lookup(name, realm.value);
        loadingTasks.end(tid);
      } catch {
        loadingTasks.end(tid);
        globalError.value = true;
      } finally {
        globalLoading.value = false;
      }
    }

    function openPlayer(r: (typeof rows.value)[number]) {
      selected.value = r;
      detailOpen.value = true;
      if (!AI_NAME.test(r.vehicle.name)) {
        void loadGlobal(r.vehicle.name);
      }
    }

    function jumpToLookup() {
      const p = selected.value;
      detailOpen.value = false;
      emit("close");
      if (p) {
        void router.push({
          path: "/lookup",
          query: { name: p.vehicle.name, realm: realm.value },
        });
      }
    }

    return () => {
      const isBot = (r: (typeof rows.value)[number]) => AI_NAME.test(r.vehicle.name);
      /** The column caption over one side's rows — the two-line mini table
       *  header the live panel and the results panel share (a tiny label
       *  over the team mean, both right-aligned onto a grid mirroring the
       *  row cells), so the fallback matrix reads the same header its
       *  siblings do. The fallback rows carry no XP cell, so the grid has
       *  no XP track; with every configured column removed the caption
       *  falls back to the bare title (nothing left to align). The header
       *  keeps the compact rows' --pad-eye right-edge compensation — the
       *  fallback rows are those same compact rows (mask eye at the end,
       *  no seal slot). */
      const colTitle = (label: string, list: typeof rows.value) => {
        const title = <span class="replay-view__postbattle-col-name">{label}</span>;
        const cols = rosterColumns();
        if (cols.length === 0) {
          return <div class="replay-view__postbattle-col-title">{title}</div>;
        }
        // Aggregate labels: the aggregate flavor wording on the global
        // columns (weighted/plain team WR etc.), the column's own head
        // (scope tag + metric) on scoped ones — the same wording the
        // sibling panels caption their columns with.
        const labelOf = (col: RosterColumnSpec): string => {
          if (col.scope !== "global") return col.head;
          if (col.metric === "winrate") {
            return t(
              statsPrefsState.value.weightedTeamWr
                ? "replay.roster.teamWrWeighted"
                : "replay.roster.teamWrPlain",
            );
          }
          if (col.metric === "pr") return t("replay.roster.teamAvgPr");
          if (col.metric === "battles") return t("replay.roster.battles");
          if (col.metric === "kd") return t("replay.roster.metricKd");
          return t("replay.postbattle.avgDamage");
        };
        const valueOf = (col: RosterColumnSpec): VNode => {
          const agg = teamAggFor(col.scope, list);
          if (col.metric === "winrate") {
            return (
              <b
                class="replay-view__postbattle-col-hval"
                style={agg.winrate != null ? { color: winrateColor(agg.winrate) } : undefined}
              >
                {agg.winrate != null ? `${agg.winrate.toFixed(1)}%` : "—"}
              </b>
            );
          }
          if (col.metric === "pr") {
            // The unicum band keeps its rainbow (彩表) face like every
            // other PR rendering.
            const band = prTier(agg.avgPr);
            return (
              <b
                class={[
                  "replay-view__postbattle-col-hval",
                  band.rainbow ? "rainbow-text" : undefined,
                ]}
                style={band.rainbow ? undefined : { color: band.color }}
              >
                {agg.avgPr != null ? Math.round(agg.avgPr) : "—"}
              </b>
            );
          }
          if (col.metric === "battles") {
            return (
              <b
                class="replay-view__postbattle-col-hval"
                style={
                  col.scope === "global" && agg.avgBattles != null
                    ? { color: battlesColor(agg.avgBattles) }
                    : undefined
                }
              >
                {agg.avgBattles != null ? Math.round(agg.avgBattles).toLocaleString() : "—"}
              </b>
            );
          }
          if (col.metric === "kd") {
            return (
              <b class="replay-view__postbattle-col-hval">
                {agg.avgKd != null ? agg.avgKd.toFixed(2) : "—"}
              </b>
            );
          }
          return (
            <b
              class="replay-view__postbattle-col-hval"
              style={agg.avgDamage != null ? { color: damageColor(agg.avgDamage) } : undefined}
            >
              {agg.avgDamage != null ? Math.round(agg.avgDamage).toLocaleString() : "—"}
            </b>
          );
        };
        return (
          <div
            class={[
              "replay-view__postbattle-col-title",
              "replay-view__postbattle-col-title--agg",
              "replay-view__postbattle-col-title--pad-eye",
            ]}
            style={{
              gridTemplateColumns: `minmax(0, 1fr) ${cols.map((c) => c.width).join(" ")}`,
            }}
          >
            {title}
            {cols.map((c) => (
              <span class="replay-view__postbattle-col-hlbl">{labelOf(c)}</span>
            ))}
            {cols.map((c) => valueOf(c))}
          </div>
        );
      };
      const cell = (r: (typeof rows.value)[number]) => {
        const name = r.vehicle.name;
        const bot = isBot(r);
        const stat = nameStats.value.get(name);
        const color = bot ? null : markers.colorOf(name, stat?.accountId ?? null);
        const tier =
          tierRoman(r.vehicle.shipId != null ? shipTierOf(r.vehicle.shipId) : null) ?? "";
        // The row's complete hover hint (same three lines as the results
        // panel's rows): clan-tagged nick / every tag / tier + ship. The
        // one-line identity below can only ellipsize; this is where the
        // whole name, the marker label and the ship survive.
        const tags: string[] = [];
        if (color != null) tags.push(markerColorLabel(color));
        if (bot) tags.push(t("replay.bot"));
        return (
          <div
            class={[
              "replay-view__postbattle-cell",
              !r.alive ? "replay-view__postbattle-cell--dead" : "",
            ]}
          >
            <button
              class="replay-view__postbattle-cell-btn"
              type="button"
              data-hint={rosterRowHint({
                name: masking.maskOf(name),
                clanTag: stat?.clanTag ?? null,
                tags,
                tier,
                shipName: r.shipName,
              })}
              data-player-name={bot ? undefined : name}
              data-player-account={
                stat?.accountId != null ? String(stat.accountId) : undefined
              }
              data-player-realm={realm.value}
              onClick={() => openPlayer(r)}
            >
              <span class="replay-view__postbattle-cell-ico">
                <BattleIcon
                  type={shipTypeOf(r.vehicle.shipId)}
                  variant={
                    !r.alive
                      ? "sunk"
                      : r.vehicle.relation === 0
                        ? "white"
                        : r.vehicle.relation <= 1
                          ? "ally"
                          : "enemy"
                  }
                  size={20}
                />
              </span>
              <span class="replay-view__postbattle-cell-main">
                <span class="replay-view__postbattle-cell-name">
                  {/* Local player marker (玩家标记): the name itself carries the
                      animated tint (nickname-first; account id sharpens when
                      the row has stats for it); its wording rides the row hint
                      above so the whole name keeps the hover. */}
                  <span
                    class={["replay-view__postbattle-cell-nick", markerTintClass(color)]}
                  >
                    {masking.maskOf(name)}
                  </span>
                  {stat?.clanTag ? (
                    <span class="replay-view__postbattle-cell-clan">[{stat.clanTag}]</span>
                  ) : null}
                  {bot ? (
                    <em class="replay-view__postbattle-bot">{t("replay.bot")}</em>
                  ) : null}
                </span>
                {/* Second line: the ship tier's Roman marker on the same
                    fixed-width track as the results matrix (the tier spans
                    reserve the track even when absent so every ship name
                    starts at the same x), then the ship name itself. */}
                <span class="replay-view__postbattle-cell-sub">
                  <span class="replay-view__postbattle-cell-tier">{tier}</span>
                  <span class="replay-view__postbattle-cell-ship">{r.shipName}</span>
                </span>
              </span>
              {rosterStatCols(
                r.vehicle.name,
                nameStats.value,
                nameStatsLoading.value,
                (st, scope) => colViewOf(scope, st, r.vehicle.shipId),
              )}
              {/* No dead-state text cell after the stat columns: a sunk row
                  already reads as sunk through its icon variant + the row's
                  dead dimming, and a text slot there would act as one more
                  column — pushing the row's numbers off the header's aligned
                  tracks (user feedback: the standalone 已击毁 marker is gone
                  from every post-battle roster). */}
            </button>
            {isBot(r) ? null : (
              <button
                class={[
                  "replay-view__postbattle-cell-eye",
                  { "replay-view__postbattle-cell-eye--on": masking.isHidden(r.vehicle.name) },
                ]}
                type="button"
                data-hint={
                  masking.isHidden(r.vehicle.name)
                    ? t("replay.postbattle.showName")
                    : t("replay.postbattle.hideName")
                }
                aria-label={
                  masking.isHidden(r.vehicle.name)
                    ? t("replay.postbattle.showName")
                    : t("replay.postbattle.hideName")
                }
                onClick={() => masking.toggleOne(r.vehicle.name)}
              >
                {masking.isHidden(r.vehicle.name) ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            )}
          </div>
        );
      };
      const sel = selected.value;
      return (
        <div class="replay-view__postbattle" ref={root}>
          <PostBattleShareBar
            hideAll={masking.hideAll.value}
            shotBusy={shot.busy.value}
            onToggleAll={() => masking.toggleAll()}
            onShot={() => void shot.copyShot()}
          />
          <div
            class={[
              "replay-view__postbattle-matrix",
              // Single-sided battle (operations): one full-width allies
              // column, no enemy column at all.
              { "replay-view__postbattle-matrix--single": enemies.value.length === 0 },
            ]}
          >
            {/* Column scroller: the hikari container owns the scrollbar
                (auto-hiding overlay track); the rows stack inside the
                inner wrapper so the column-title scrolls with them. */}
            <HkScrollContainer class="replay-view__postbattle-col">
              {/* hk-selectable: the roster IS the battle report — names,
                  clans, ship names and the stat numbers are exactly what
                  users copy out of it (hikari 0.55.224 selection policy:
                  content opts back in via this hook). */}
              <div class="hk-selectable replay-view__postbattle-col__inner">
                {colTitle(t("replay.roster.allies"), allies.value)}
                {allies.value.map(cell)}
              </div>
            </HkScrollContainer>
            {enemies.value.length > 0 ? (
              <HkScrollContainer class="replay-view__postbattle-col">
                <div class="hk-selectable replay-view__postbattle-col__inner">
                  {colTitle(t("replay.roster.enemies"), enemies.value)}
                  {enemies.value.map(cell)}
                </div>
              </HkScrollContainer>
            ) : null}
          </div>

          {/* Level-2 modal: player detail — a first-class hikari window
              (issue #1736 P2 wave item 4, the same migration as the results
              panel's and the chat list's detail windows): HkModal owns the
              chrome (unified window-close, Esc, focus trap, back guard,
              overlay-root teleport, phone sheet) — previously a hand-rolled
              fixed overlay. The window stays mounted through the leave
              transition (the slots gate on `sel`) and the markup keeps the
              shared post-battle detail classes; `hk-selectable` rides the
              content class so the report stays copyable. */}
          <HkModal
            modelValue={detailOpen.value}
            onUpdate:modelValue={(v: boolean) => (detailOpen.value = v)}
            surfaceTitle={sel ? masking.maskOf(sel.vehicle.name) : undefined}
            width="min(560px, 90vw)"
            contentClass="replay-view__postbattle-detail hk-selectable"
            footerActions={
              sel && !isBot(sel)
                ? [
                    {
                      label: t("replay.postbattle.fullStats"),
                      variant: "outline" as const,
                      onClick: jumpToLookup,
                    },
                  ]
                : undefined
            }
          >
            {{
              headerLead: sel
                ? () => (
                    <span class="replay-view__postbattle-detail-head">
                      <span
                        class={[
                          "replay-view__postbattle-detail-ico",
                          !sel.alive && "replay-view__postbattle-detail-ico--dead",
                        ]}
                      >
                        <BattleIcon
                          type={shipTypeOf(sel.vehicle.shipId)}
                          variant={
                            !sel.alive
                              ? "sunk"
                              : sel.vehicle.relation <= 1
                                ? "ally"
                                : "enemy"
                          }
                          size={24}
                        />
                      </span>
                      <span class="replay-view__postbattle-detail-name">
                        {masking.maskOf(sel.vehicle.name)}
                        {isBot(sel) ? (
                          <em class="replay-view__postbattle-bot">{t("replay.bot")}</em>
                        ) : null}
                        <em class="replay-view__postbattle-detail-ship">{sel.shipName}</em>
                      </span>
                    </span>
                  )
                : undefined,
              // HkModal's built-in .hk-modal-body-scroll owns scrolling —
              // the inner HkScrollContainer retired with the bespoke chrome.
              default: () =>
                sel ? (
                  <>
                    <div class="replay-view__postbattle-detail-body">
                      <div class="replay-view__postbattle-detail-damage">
                        <span class="replay-view__postbattle-detail-damage-num">
                          {sel.damage.toLocaleString()}
                        </span>
                        <span class="replay-view__postbattle-detail-damage-label">
                          {t("replay.damageTaken")} {sel.damageTaken.toLocaleString()}
                          {sel.hpRatio != null
                            ? " · " + t("replay.hpRemaining") + " " + Math.round(sel.hpRatio) + "%"
                            : ""}
                        </span>
                      </div>
                      <div class="replay-view__postbattle-detail-ribbons">
                        {sel.ribbons.map((x) => {
                          const name = ribbonNames[x.key]?.[dataLanguage.value] ?? x.key;
                          return (
                            <span
                              key={x.key}
                              class="replay-view__postbattle-detail-ribbon"
                              data-hint={`${name} ×${x.value}`}
                            >
                              <AssetImage
                                src={bundledRibbonUrl(x.key)}
                                width={40}
                                height={15}
                                alt=""
                              />
                              <em>{x.value}</em>
                            </span>
                          );
                        })}
                      </div>
                    </div>
                    <div class="replay-view__postbattle-global">
                      <span class="replay-view__postbattle-global-note">
                        {t("replay.noDamageData")}
                      </span>
                    </div>
                    {isBot(sel) ? (
                      <div class="replay-view__postbattle-global">
                        <span class="replay-view__postbattle-global-note">
                          {t("replay.botNote")}
                        </span>
                      </div>
                    ) : (
                      <div class="replay-view__postbattle-global">
                        {globalLoading.value ? (
                          <span class="replay-view__postbattle-global-note replay-view__postbattle-global-note--loading">
                            <HkSpinner size="md" tone="current" />
                          </span>
                        ) : globalStats.value ? (
                          <StatsCard stats={globalStats.value} />
                        ) : globalError.value ? (
                          <span class="replay-view__postbattle-global-note">
                            {t("replay.postbattle.globalFailed")}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </>
                ) : null,
            }}
          </HkModal>
        </div>
      );
    };
  },
});

/** Best-effort ship class for the icon (offline DB only — the modal lives
 *  outside the encyclopedia store). Shared with the live-battle panel —
 *  see `utils/shipClass.ts`. */
function shipTypeOf(shipId: number): string {
  return shipOfflineEntry(shipId)?.type ?? "";
}

/** The `data-hint-card` JSON for a replay card's own-ship tag — identity +
 *  basic parameters off the offline ship DB, pre-localized per the global
 *  tooltip's string-only contract (the popup renders via DOM APIs). The
 *  HEAD GLYPH is the "white" face (light plate + black ink), not "plain":
 *  the popup draws the URL as an <img>, and the plain face is a white-only
 *  silhouette that disappears on the light scheme — the white face carries
 *  its own plate, and it is the exact art the class hint cards beside it
 *  already show (the tooltip's icon slot is theirs).
 *
 *  `hp` is the caller's realm-aware total (the RECORDED client's card
 *  bake, `shipLiveStats(ownShipId, branch)`): the offline name DB's own
 *  `hp` is a WG-client figure on every shared id the realms rebalanced
 *  apart, so the card must not quote it for a Lesta recording. */
function ownShipHintCard(
  entry: NonNullable<ReturnType<typeof shipOfflineEntry>>,
  name: string,
  lang: string,
  hp: number | null,
): string {
  // The offline DB spells nations GameParams-style (united_kingdom/russia/
  // events); canonicalize first or the label/flag lookups miss entirely.
  const nation = entry.nation ? canonicalNation(entry.nation) : "";
  const nationLabel = nation
    ? (nationNameFromDb(nation, lang) ?? (t(`ships.nation.${nation}`, {}) || nation))
    : null;
  const subtitle: string[] = [];
  if (nationLabel) subtitle.push(nationLabel);
  if (entry.type) subtitle.push(t(`ships.type.${entry.type}`, {}) || entry.type);
  return JSON.stringify({
    title: name,
    badge: entry.tier != null ? tierToRoman(entry.tier) : undefined,
    iconUrl: entry.type ? (shipIconUrl(entry.type, "white") ?? undefined) : undefined,
    subtitleFlagUrl: nation ? (resolveNationFlag(nation, "flag") ?? undefined) : undefined,
    subtitle: subtitle.length > 0 ? subtitle.join(" · ") : undefined,
    rows:
      hp != null
        ? [{ label: t("ships.spec.hp", {}), value: hp.toLocaleString() }]
        : [],
  });
}

/** Total HP lost across a ship's HP timeline (damage taken). */
function damageTaken(hp: HpSample[] | undefined | null): number {
  if (!hp || hp.length < 2) return 0;
  let dmg = 0;
  for (let i = 1; i < hp.length; i++) {
    const d = hp[i - 1].value - hp[i].value;
    if (d > 0) dmg += d;
  }
  return dmg;
}

/** Remaining-HP percent (0..100) from the last HP sample. `maxHp` is the
 *  ship's base-info total (arena build health) when known — the stream's
 *  own peak is only the fallback (it under-reports late-spotted ships). */
function hpRatioOf(
  hp: HpSample[] | undefined | null,
  maxHp?: number,
): number | null {
  if (!hp || hp.length === 0) return null;
  let max = maxHp && maxHp > 0 ? maxHp : 0;
  if (max <= 0) {
    for (const s of hp) if (s.value > max) max = s.value;
  }
  if (max <= 0) return null;
  return (hp[hp.length - 1].value / max) * 100;
}

function angleDiff(a: number, b: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/** Position sample at time t (linear interpolation, mirrors HolographicMap). */
function sampleAtTraj(
  traj: EntityTrajectory,
  t: number,
): { x: number; z: number; yaw: number } | null {
  const ss = traj.samples;
  if (!ss || ss.length === 0) return null;
  if (t <= ss[0].time) return ss[0];
  if (t >= ss[ss.length - 1].time) return ss[ss.length - 1];
  let lo = 0;
  let hi = ss.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ss[mid].time < t) lo = mid;
    else hi = mid;
  }
  const a = ss[lo];
  const b = ss[hi];
  const f = (t - a.time) / (b.time - a.time || 1);
  return {
    x: a.x + (b.x - a.x) * f,
    z: a.z + (b.z - a.z) * f,
    yaw: a.yaw + angleDiff(a.yaw, b.yaw) * f,
  };
}

/** HP at time t (last sample at or before t). */
function hpAtTime(hp: HpSample[] | undefined, t: number): number | null {
  if (!hp || hp.length === 0) return null;
  let last = hp[0].value;
  for (const s of hp) {
    if (s.time > t) break;
    last = s.value;
  }
  return last;
}

/** Recorder's own damage dealt / frags / hits. Damage PREFERS the
 *  server-authoritative receiveDamageStat stream (exact, per-weapon, incl.
 *  aircraft weapons — the HP-delta heuristic below over-counts multi-hit
 *  salvos and misses out-of-view DoT); the heuristic from the projectile-kill
 *  stream (receiveShotKills — server-confirmed hits carrying the firing
 *  vehicle id) remains the fallback for versions without damage stats.
 *  `inferredDeaths` lists sinks whose deathTime was inferred from the
 *  post-battle payload (never observed sinking) — the ±1.2 s death-proximity
 *  frag credit must not fire for them, or the recorder gains frags for kills
 *  someone else landed while the ship sailed dark. */
function computeSelfStats(
  trajectories: EntityTrajectory[],
  shotKills: ShotKillEvent[],
  selfShipId: number | undefined,
  damageStats?: DamageStatSample[] | null,
  selfEntityId?: number,
  inferredDeaths?: Set<number>,
): { damage: number; planeDamage: number; frags: number; hits: number } {
  const authoritative = damageStats?.length ? foldDamageStats(damageStats, Infinity) : null;
  const out = { damage: 0, planeDamage: 0, frags: 0, hits: 0 };
  if (selfShipId == null) return authoritative ? { ...out, ...authoritative } : out;
  // The arena join (entity id) wins: mirror picks share the selfShipId, so
  // the shipId find() can land on the enemy's ship and attribute its hits.
  const selfTraj = selfEntityId != null
    ? trajectories.find((tr) => tr.entityId === selfEntityId)
    : trajectories.find(
        (tr) => tr.kind?.entityType === 2 && tr.kind?.shipId === selfShipId,
      );
  if (!selfTraj || selfTraj.samples.length === 0) {
    return authoritative ? { ...out, ...authoritative } : out;
  }
  for (const e of shotKills) {
    if (e.ownerId !== selfTraj.entityId) continue;
    out.hits++;
    for (const tr of trajectories) {
      if (tr.kind?.entityType !== 2 || tr.entityId === selfTraj.entityId) continue;
      const at = sampleAtTraj(tr, e.time);
      if (!at) continue;
      if (Math.hypot(at.x - e.x, at.z - e.z) > 500) continue;
      const hpBefore = hpAtTime(tr.hpSamples, e.time - 0.4);
      const hpAfter = hpAtTime(tr.hpSamples, e.time + 0.6);
      if (hpBefore != null && hpAfter != null && hpBefore - hpAfter > 50) {
        out.damage += hpBefore - hpAfter;
      }
      if (tr.deathTime != null && !inferredDeaths?.has(tr.entityId) && Math.abs(tr.deathTime - e.time) < 1.2) {
        out.frags++;
      }
    }
  }
  if (authoritative) {
    out.damage = authoritative.damage;
    out.planeDamage = authoritative.planeDamage;
    out.hits = authoritative.hits;
  }
  return out;
}

/** Match-time stamp (M:SS) for chat rows and timeline dot hints. */
function formatClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Chat channels as the UI colours them: team (家里) green, all white,
 *  division yellow, private purple. The wire side only ever carries real
 *  namespace strings — `battle_common` (all chat), `battle_team` (team chat)
 *  and `battle_prebattle` (division chat) are the audiences the game client's
 *  BattleController understands; anything else (server-specific whisper-ish
 *  namespaces) is presented as private. */
type ChatChannelKey = "team" | "all" | "division" | "private";

const CHANNEL_BY_NAMESPACE: Record<string, ChatChannelKey> = {
  battle_common: "all",
  battle_team: "team",
  battle_prebattle: "division",
};

function chatChannelOf(namespace: string): ChatChannelKey {
  return CHANNEL_BY_NAMESPACE[namespace] ?? "private";
}

const CHANNEL_KEYS: ChatChannelKey[] = ["team", "all", "division", "private"];

/** Vehicle-id → ship-trajectory join for the chat tooltips. shipId is NOT
 *  unique per match (mirror picks, bot lines), so a naive shipId lookup can
 *  read another player's HP. Mirrors HolographicMap's
 *  `resolveRosterAssignments`: unique shipIds join directly; each ambiguous
 *  trajectory takes the same-side (nearest ally/enemy spawn centroid)
 *  unclaimed roster entry, never stealing a claimed one. The relation side
 *  split holds in operations (行动) too — their rosters carry real enemy
 *  semantics. */
function assignTrajectoriesByVehicle(
  vehicles: VehicleEntry[],
  trajectories: EntityTrajectory[],
  arenaPlayers?: ArenaPlayer[],
): Map<number, EntityTrajectory> {
  const shipTrajs = trajectories.filter((tr) => tr.kind?.entityType === 2);
  // Authoritative path: the arena's initial state maps each ship entity to
  // its roster player id directly — mirror picks cannot cross.
  if (arenaPlayers && arenaPlayers.length > 0) {
    const out = new Map<number, EntityTrajectory>();
    const byEntity = new Map(arenaPlayers.map((p) => [p.entityId, p]));
    for (const traj of shipTrajs) {
      const playerId = byEntity.get(traj.entityId)?.playerId;
      if (playerId != null) out.set(playerId, traj);
    }
    if (out.size > 0) return out;
  }
  const byShipId = new Map<number, VehicleEntry[]>();
  for (const v of vehicles) {
    const arr = byShipId.get(v.shipId) ?? [];
    arr.push(v);
    byShipId.set(v.shipId, arr);
  }
  const spawnOf = (t: EntityTrajectory) => ({
    x: t.kind?.initialX ?? t.samples[0]?.x ?? 0,
    z: t.kind?.initialZ ?? t.samples[0]?.z ?? 0,
  });
  const out = new Map<number, EntityTrajectory>();
  const ambiguous: { traj: EntityTrajectory; entries: VehicleEntry[] }[] = [];
  for (const traj of shipTrajs) {
    const sid = traj.kind?.shipId;
    const entries = sid != null ? byShipId.get(sid) : undefined;
    if (entries && entries.length === 1) {
      out.set(entries[0].id, traj);
    } else if (entries && entries.length > 1) {
      ambiguous.push({ traj, entries });
    }
  }
  if (ambiguous.length > 0) {
    // Ally/enemy spawn centroids from the already-unambiguous joins.
    let ax = 0, az = 0, an = 0, ex = 0, ez = 0, en = 0;
    const claimed = new Set<number>();
    for (const [vid, traj] of out) {
      claimed.add(vid);
      const v = vehicles.find((x) => x.id === vid);
      if (!v) continue;
      const s = spawnOf(traj);
      if (v.relation <= 1) { ax += s.x; az += s.z; an++; }
      else { ex += s.x; ez += s.z; en++; }
    }
    for (const { traj, entries } of ambiguous) {
      const unclaimed = entries.filter((e) => !claimed.has(e.id));
      let pick: VehicleEntry | undefined;
      if (an > 0 && en > 0) {
        const s = spawnOf(traj);
        const dAlly = (s.x - ax / an) ** 2 + (s.z - az / an) ** 2;
        const dEnemy = (s.x - ex / en) ** 2 + (s.z - ez / en) ** 2;
        const wantAlly = dAlly < dEnemy;
        pick =
          unclaimed.find((e) => (wantAlly ? e.relation <= 1 : e.relation > 1)) ??
          unclaimed[0];
      } else {
        pick = unclaimed[0];
      }
      if (pick) {
        out.set(pick.id, traj);
        claimed.add(pick.id);
      }
    }
  }
  return out;
}

/** Entity-id → battle-side resolver for the decode-time spawn-symmetry probe
 *  (features/replay/spawnSymmetry.ts). The arena's initial state is
 *  authoritative when it decoded: `teamId` against the recorder's side (the
 *  `isSelf` entry, or the entry matching `recorderVehicleId`). Replays whose
 *  arena state is missing/version-drifted fall back to the roster's
 *  unique-shipId join — only when BOTH the roster and the decoded entity
 *  stream carry that shipId exactly once, because mirror picks and bot lines
 *  share shipIds and a crossed join would assign the wrong side. Entities
 *  neither path can place return null, so the probe reports "not enough
 *  data" instead of guessing. */
function spawnSideResolver(
  vehicles: VehicleEntry[],
  arenaPlayers: ArenaPlayer[],
  recorderVehicleId: number | null,
  trajectories: EntityTrajectory[],
): (entityId: number) => EntitySide | null {
  let selfTeam: number | null = arenaPlayers.find((p) => p.isSelf)?.teamId ?? null;
  if (selfTeam == null && recorderVehicleId != null) {
    selfTeam = arenaPlayers.find((p) => p.entityId === recorderVehicleId)?.teamId ?? null;
  }
  const arenaTeam = new Map<number, number>();
  if (selfTeam != null) {
    for (const p of arenaPlayers) arenaTeam.set(p.entityId, p.teamId);
  }
  const rosterShipIds = new Map<number, VehicleEntry>();
  const rosterShipIdCounts = new Map<number, number>();
  for (const v of vehicles) {
    rosterShipIds.set(v.shipId, v);
    rosterShipIdCounts.set(v.shipId, (rosterShipIdCounts.get(v.shipId) ?? 0) + 1);
  }
  const trajByEntity = new Map<number, EntityTrajectory>();
  const trajShipIdCounts = new Map<number, number>();
  for (const traj of trajectories) {
    trajByEntity.set(traj.entityId, traj);
    const sid = traj.kind?.shipId;
    if (sid != null) trajShipIdCounts.set(sid, (trajShipIdCounts.get(sid) ?? 0) + 1);
  }
  return (entityId) => {
    const team = arenaTeam.get(entityId);
    if (team != null) return team === selfTeam ? "ally" : "enemy";
    const sid = trajByEntity.get(entityId)?.kind?.shipId;
    if (sid == null) return null;
    if (rosterShipIdCounts.get(sid) !== 1 || trajShipIdCounts.get(sid) !== 1) {
      return null;
    }
    const entry = rosterShipIds.get(sid);
    return entry ? (entry.relation < 2 ? "ally" : "enemy") : null;
  };
}

/** One chat row joined to the roster + the sender's trajectory: everything
 *  the timeline, the copy button and the sender tooltip need. */
interface ChatRow {
  time: number;
  /** Display name — falls back to `#<playerId>` when the roster can't join. */
  sender: string;
  /** Raw roster name; empty when unjoinable (no stats lookup possible). */
  name: string;
  message: string;
  channel: ChatChannelKey;
  enemy: boolean;
  shipId: number;
  shipType: string;
  shipName: string;
  tier: number;
  /** HP at the message time (null when the HP timeline is missing). */
  hp: number | null;
  maxHp: number | null;
  /** Already sunk when the message was sent. */
  sunk: boolean;
  bot: boolean;
}

/** The chat-log modal body: a mini timeline up top (one channel-tinted dot
 *  per message; a playhead tracks the map's battle clock; click dot/track =
 *  seek), then the message grid — time | right-aligned sender | left-aligned
 *  message | hover copy button. Hovering the sender shows ship + HP at that
 *  moment; clicking opens the player-stats modal. */
const ChatLogPanel = defineComponent({
  name: "ChatLogPanel",
  props: {
    events: { type: Array as () => ChatEvent[], required: true },
    vehicles: { type: Array as () => VehicleEntry[], required: true },
    trajectories: { type: Array as () => EntityTrajectory[], required: true },
    /** The arena's initial player state — the authoritative entity→roster
     *  join for the sender tooltips (mirror picks share one shipId). */
    arenaPlayers: { type: Array as () => ArenaPlayer[], default: () => [] },
    /** Match duration (s) from the decoded stream — the timeline scale
     *  before the map's own clock reports in. */
    duration: { type: Number, default: 0 },
    realm: { type: String, default: "asia" },
    /** The client that recorded the open replay — the sender tooltips'
     *  total-HP fallback quotes that client, never the other realm's. */
    branch: { type: String, default: "wg" },
    mapApi: { type: Object as () => HoloMapHandle | null, default: null },
  },
  setup(props) {
    const { dataLanguage } = useLanguage();
    const loadingTasks = useLoadingTasksStore();
    const stats = useStatsStore();
    const router = useRouter();
    const { copy } = useClipboard();
    /** The recorded client whose card answers the total-HP fallback. */
    const chatBranch = computed<ShipDataBranch>(() =>
      props.branch === "lesta" ? "lesta" : "wg",
    );
    const rows = computed<ChatRow[]>(() => {
      // Resolve once per recompute — the shipId join is ambiguous for mirror
      // picks, so the vehicle→trajectory mapping must go through the
      // spawn-side assignment, not a naive shipId find().
      const trajByVehicle = assignTrajectoriesByVehicle(
        props.vehicles,
        props.trajectories,
        props.arenaPlayers,
      );
      return props.events
        .filter((c) => c.playerId > 0)
        .map((c) => {
          const v = props.vehicles.find((x) => x.id === c.playerId);
          const traj = v ? trajByVehicle.get(v.id) : undefined;
          const sunk = traj?.deathTime != null && c.time >= traj.deathTime;
          // Total HP from the ship's base info: the arena's build health
          // first, stream peak / offline hull only as fallbacks (a
          // stream-peak "total" showed damaged-in non-round values).
          const arenaMax = traj
            ? props.arenaPlayers.find((p) => p.entityId === traj.entityId)?.maxHealth
            : undefined;
          // Both baked rungs follow the recorded client (shipHp.ts's
          // replayHpFallbacks): the WG name DB's hull figure is the other
          // realm's number for exactly the shared ids the realms split.
          const hpFallbacks = replayHpFallbacks({
            branch: chatBranch.value,
            encHealth: null,
            bakeHp:
              v?.shipId != null
                ? shipLiveStats(v.shipId, chatBranch.value)?.hp ?? null
                : null,
            offlineHp: v?.shipId != null ? shipOfflineEntry(v.shipId)?.hp ?? null : null,
          });
          const maxHp = resolveMaxHp(
            arenaMax,
            traj?.hpSamples,
            hpFallbacks.encHealth,
            hpFallbacks.offlineHp,
          );
          return {
            time: c.time,
            sender: v?.name ?? `#${c.playerId}`,
            name: v?.name ?? "",
            message: c.message,
            channel: chatChannelOf(c.namespace),
            enemy: (v?.relation ?? 0) >= 2,
            shipId: v?.shipId ?? 0,
            shipType: v ? shipOfflineEntry(v.shipId)?.type ?? "" : "",
            shipName:
              (v ? shipNameFromOfflineDb(v.shipId, dataLanguage.value) : null) ??
              v?.shipName ??
              "",
            tier: v ? shipOfflineEntry(v.shipId)?.tier ?? 0 : 0,
            hp: sunk ? 0 : hpAtTime(traj?.hpSamples, c.time),
            maxHp,
            sunk,
            bot: v ? AI_NAME.test(v.name) : false,
          };
        });
    });

    /** Sender hover hint: ship + tier/class + HP at the message time. Single
     *  line (the global tooltip popup doesn't preserve newlines). */
    function senderHint(r: ChatRow): string {
      const bits: string[] = [r.shipName || "—"];
      // The label keys off shipTypeClass's atlas class — an unknown type has
      // none, and a missing label beats interpolating the bare i18n key path.
      const clsKind = r.shipType ? shipTypeClass(r.shipType) : "";
      const cls = clsKind ? t(`replay.classes.${clsKind}`) : "";
      const label = [r.tier ? tierToRoman(r.tier) : "", cls].filter(Boolean).join(" ");
      if (label) bits.push(label);
      if (r.hp != null) {
        const hp = `${t("replay.hpRemaining")} ${Math.round(r.hp).toLocaleString()}${
          r.maxHp ? ` / ${Math.round(r.maxHp).toLocaleString()}` : ""
        }`;
        bits.push(hp);
      }
      if (r.sunk) bits.push(t("replay.legend.dead"));
      return bits.join(" · ");
    }

    // ── Player stats drill-down (same shape as the post-battle level-2
    //    modal: head with ship icon, on-demand global stats, jump link). ──
    const selected = ref<ChatRow | null>(null);
    const globalStats = ref<PlayerStats | null>(null);
    const globalLoading = ref(false);
    const globalError = ref(false);

    async function loadGlobal(name: string) {
      globalStats.value = null;
      globalLoading.value = false;
      globalError.value = false;
      globalLoading.value = true;
      const tid = loadingTasks.begin(t("replay.postbattle.loadingGlobal", { name }));
      try {
        const row = await stats.lookup(name, props.realm || "asia");
        loadingTasks.end(tid);
        // Drop late responses for a player that is no longer selected.
        if (selected.value?.name !== name) return;
        globalStats.value = row;
      } catch {
        loadingTasks.end(tid);
        if (selected.value?.name !== name) return;
        globalError.value = true;
      } finally {
        globalLoading.value = false;
      }
    }

    function openDetail(r: ChatRow) {
      selected.value = r;
      globalStats.value = null;
      globalError.value = false;
      if (!r.bot) void loadGlobal(r.name);
    }

    /** Jump into the lookup screen for this player (the chat modal stays
     *  open behind — the route change tears the whole view down). */
    function jumpToLookup() {
      const r = selected.value;
      if (r) {
        void router.push({
          path: "/lookup",
          query: { name: r.name, realm: props.realm || "asia" },
        });
      }
    }

    return () => {
      const sel = selected.value;
      return (
        <>
          {/* Above the scroll: the timeline (and its legend) rides an
              HkScrollPin header, a static first child of the body (the
              message list scrolls ITSELF — see __chat-scroll in the SCSS —
              so the body never scrolls and the pin never actually pins).
              strategy="none", not the default bleed contract: bleed pulls
              the pin's flow position above the host's content box with a
              negative margin, and Chromium clamps sticky against that box,
              shifting the glass panel down by exactly the pad — its painted
              box then swallowed the first row's top slice (2026-10-22
              report, measured: pin bottom sat 9.6px into the scroller).
              With none, the pin's box rests flush on the scroller's top
              edge in flow: the body's own padding is the gutter above it,
              the timeline keeps its gap as padding so the glass runs into
              that edge, and rows clip at the scroller's crisp top edge,
              never behind the translucent pin. */}
          <HkScrollPin side="top" strategy="none">
            <ChatTimeline rows={rows.value} duration={props.duration} mapApi={props.mapApi} />
          </HkScrollPin>
          {/* Message-list scroller: the hikari container owns the scrollbar
              (auto-hiding overlay track on the list's right edge); the grid
              stays on the <ul> so the rows keep their shared subgrid axes. */}
          <HkScrollContainer class="replay-view__chat-scroll">
            <ul class="replay-view__chat-list">
              {rows.value.map((r, i) => (
                <li key={i} class={["replay-view__chat-row", `replay-view__chat-row--${r.channel}`]}>
                  <span class="replay-view__chat-time">{formatClock(r.time)}</span>
                  {r.name ? (
                    <button
                      class="replay-view__chat-sender"
                      data-hint={senderHint(r)}
                      onClick={() => openDetail(r)}
                    >
                      {r.sender}
                    </button>
                  ) : (
                    <span class="replay-view__chat-sender replay-view__chat-sender--static">
                      {r.sender}
                    </span>
                  )}
                  <span class="replay-view__chat-text">{r.message}</span>
                  <button
                    class="replay-view__chat-copy"
                    data-hint={t("replay.chat.copy")}
                    aria-label={t("replay.chat.copy")}
                    onClick={() => void copy(r.message)}
                  >
                    <Copy size={12} />
                  </button>
                </li>
              ))}
            </ul>
          </HkScrollContainer>
          {/* Level-2 modal: the sender's stats — a first-class hikari window
              (issue #1736 P2 wave item 4, the same chrome migration as the
              two roster detail windows; keeps their shared post-battle
              detail classes above the chat panel). `selected` drives the
              open state: the window stays mounted through the leave
              transition and the slots gate on `sel` (contentHold serves
              the last frame mid-fold); `hk-selectable` rides the content
              class so the report stays copyable. */}
          <HkModal
            modelValue={sel != null}
            onUpdate:modelValue={(v: boolean) => {
              if (!v) selected.value = null;
            }}
            surfaceTitle={sel ? sel.sender : undefined}
            width="min(560px, 90vw)"
            contentClass="replay-view__postbattle-detail hk-selectable"
            footerActions={
              sel && !sel.bot
                ? [
                    {
                      label: t("replay.postbattle.fullStats"),
                      variant: "outline" as const,
                      onClick: jumpToLookup,
                    },
                  ]
                : undefined
            }
          >
            {{
              headerLead: sel
                ? () => (
                    <span class="replay-view__postbattle-detail-head">
                      <span class="replay-view__postbattle-detail-ico">
                        {sel.shipId ? (
                          <BattleIcon
                            type={sel.shipType}
                            variant={sel.enemy ? "enemy" : "ally"}
                            size={24}
                          />
                        ) : null}
                      </span>
                      <span class="replay-view__postbattle-detail-name">
                        {sel.sender}
                        {sel.bot ? (
                          <em class="replay-view__postbattle-bot">{t("replay.bot")}</em>
                        ) : null}
                        <em class="replay-view__postbattle-detail-ship">{sel.shipName}</em>
                      </span>
                    </span>
                  )
                : undefined,
              // HkModal's built-in .hk-modal-body-scroll owns scrolling —
              // the inner HkScrollContainer retired with the bespoke chrome.
              default: () =>
                sel ? (
                  sel.bot ? (
                    <div class="replay-view__postbattle-global">
                      <span class="replay-view__postbattle-global-note">
                        {t("replay.botNote")}
                      </span>
                    </div>
                  ) : (
                    <div class="replay-view__postbattle-global">
                      {globalLoading.value ? (
                        <span class="replay-view__postbattle-global-note replay-view__postbattle-global-note--loading">
                          <HkSpinner size="md" tone="current" />
                        </span>
                      ) : globalStats.value ? (
                        <StatsCard stats={globalStats.value} />
                      ) : globalError.value ? (
                        <span class="replay-view__postbattle-global-note">
                          {t("replay.postbattle.globalFailedAi")}
                        </span>
                      ) : (
                        <span class="replay-view__postbattle-global-note">
                          {t("replay.postbattle.globalUnavailable")}
                        </span>
                      )}
                    </div>
                  )
                ) : null,
            }}
          </HkModal>
        </>
      );
    };
  },
});

/** The chat panel's mini timeline. Isolated in its own component so the
 *  per-frame playhead updates re-render only this subtree, never the message
 *  list. Clicking the track seeks proportionally; clicking a dot jumps to
 *  that message's moment (both via the map's pausing seek). */
const ChatTimeline = defineComponent({
  name: "ChatTimeline",
  props: {
    rows: { type: Array as () => ChatRow[], required: true },
    duration: { type: Number, default: 0 },
    mapApi: { type: Object as () => HoloMapHandle | null, default: null },
  },
  setup(props) {
    // The travel rail inset past the pill's rounded end caps — dots and the
    // playhead map 0–100% onto THIS box, so the seek math must measure the
    // same rectangle (clicks on the caps themselves clamp to 0 / 100%).
    const rail = ref<HTMLSpanElement | null>(null);
    // Prefer the map's own clock span (max−first sample) once it reports in —
    // the playhead and the pausing seek both speak that clock; the stream-side
    // duration prop (absolute last-sample time) is the pre-mount fallback.
    const total = computed(() => props.mapApi?.duration || props.duration || 0);
    const pctOf = (t: number) =>
      total.value > 0 ? Math.min(100, Math.max(0, (t / total.value) * 100)) : 0;

    function seekFromTrack(e: MouseEvent) {
      const el = rail.value;
      const api = props.mapApi;
      if (!el || !api || total.value <= 0) return;
      const rect = el.getBoundingClientRect();
      const f = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      api.seek(f * total.value);
    }

    return () => {
      const api = props.mapApi;
      return (
        <div class="replay-view__chat-timeline">
          <div
            class={["replay-view__chat-track", api ? "" : "replay-view__chat-track--static"]}
            onClick={seekFromTrack}
          >
            <span ref={rail} class="replay-view__chat-rail">
              {props.rows.map((r, i) => (
                <button
                  key={i}
                  class={["replay-view__chat-dot", `replay-view__chat-ch--${r.channel}`]}
                  style={{ left: `${pctOf(r.time)}%` }}
                  data-hint={`${formatClock(r.time)} ${r.sender}: ${r.message}`}
                  aria-label={`${formatClock(r.time)} ${r.sender}: ${r.message}`}
                  disabled={!api}
                  onClick={(e: MouseEvent) => {
                    e.stopPropagation();
                    api?.seek(r.time);
                  }}
                />
              ))}
              {api ? (
                <span
                  class="replay-view__chat-playhead"
                  style={{ left: `${pctOf(api.current)}%` }}
                />
              ) : null}
            </span>
          </div>
          <div class="replay-view__chat-legend">
            {CHANNEL_KEYS.map((k) => (
              <span key={k} class="replay-view__chat-legend-item">
                <i class={["replay-view__chat-dot", `replay-view__chat-ch--${k}`]} />
                {t(`replay.chat.${k}`)}
              </span>
            ))}
          </div>
        </div>
      );
    };
  },
});

/** The server tag of an entry — realm first ("ASIA"/"CN"/"RU"), else the
 *  client kind's label, else empty for a file under no detected install.
 *  One vocabulary for the cards, the count row and the client filter. */
function serverTagOfMeta(r: ReplayMetaLite): string {
  return serverTagOf(r.installKind, r.installRealm);
}

// ─────────────────────────────────────────────────────────────────────────
// Rail cards — incremental rendering
// ─────────────────────────────────────────────────────────────────────────

/** How many rail cards one page holds. A long-lived player's replay folder
 *  runs to hundreds of files and a heavy player's to thousands; a card is
 *  not free to build (offline-DB ship resolution, the layered mode-label
 *  pipeline, date/map formatting), so rendering the whole list up front put
 *  every file on the first paint. 200 cards already overfill any rail
 *  viewport several times over, which makes the page boundary invisible
 *  while bounding the initial work; the rest appends one page per
 *  scroll-to-the-end (see the rail's tail sentinel in the render below). */
export const REPLAY_CARD_PAGE = 200;

/** One more page, clamped to the total. Pure and exported so the paging
 *  boundary is unit-testable without mounting this view. */
export function nextCardPageCount(
  current: number,
  total: number,
  page = REPLAY_CARD_PAGE,
): number {
  return Math.min(total, current + page);
}

/** The rail's visible head for a page count — order preserved, only a TAIL
 *  is ever withheld (so the sort the filter produced still reads top-down). */
export function cardPageSlice<T>(cards: readonly T[], count: number): T[] {
  return cards.slice(0, Math.max(0, count));
}

/** The rail's row SEQUENCE — external flag + path, in display order. Paging
 *  rewinds when this changes (see the view's watch): a filter or a sort
 *  produces another sequence, while an outcome merge replaces row objects
 *  inside the SAME sequence and must not rewind a rail the player has
 *  scrolled deep into. Appending a page never touches it (the page is the
 *  thing being rewound), and neither does a reload that lands the identical
 *  sequence — `reload()` rewinds explicitly for that case. Pure and exported
 *  so the distinction is unit-testable without mounting the view. */
export function railSequence(
  cards: readonly { r: Pick<ReplayMetaLite, "path" | "outcome">; external: boolean }[],
): string {
  return cards.map(({ r, external }) => (external ? "+" : "") + r.path).join("\n");
}

/**
* One replay info card. `external` cards are session-temporary picks from
 * outside the game folder — they carry an "external" pill and a corner X
 * icon (a sibling of the card button, so no nested buttons). Their key is
 * namespaced by the caller so a pick that also exists in the scanned folder
 * can't collide with the regular card's key.
 *
 * A COMPONENT (not a render helper returning bare nodes) on PURPOSE: Vue
 * re-renders a child only when its props change, so opening a replay — where
 * `active` flips for exactly two cards — no longer re-runs the offline-DB
 * ship lookup and the mode-label pipeline for the WHOLE rail, which is what
 * a plain `renderReplayCard(r)` call inside the view's render function did
 * on every interaction. This is the memo boundary; keep it intact:
 *
 * - `active` is a PROP, never a `parser.selectedPath` read inside the card —
 *   reading the selection here would subscribe every card to it and re-render
 *   them all on each click (the cost this split exists to remove).
 * - The open/close handlers arrive as emit listeners; the host passes its
 *   stable setup-scope functions, never a per-card closure (a fresh closure
 *   per card would re-render that card on every parent render).
 */
export const ReplayCard = defineComponent({
  name: "ReplayCard",
  props: {
    /** The scanned entry (or session-temporary pick) this card shows. */
    replay: { type: Object as PropType<ReplayMetaLite>, required: true },
    /** Session-temporary pick from outside the game folder: renders the
     *  "external" pill and the corner close action. */
    external: { type: Boolean, default: false },
    /** Is this the OPEN replay? Drives the active outline only — see the
     *  prop-not-read note above. */
    active: { type: Boolean, default: false },
  },
  emits: {
    /** Activate this card: the host parses the replay (and raises the phone
     *  detail sheet). */
    open: (_path: string) => true,
    /** Drop a session-temporary external entry. */
    close: (_path: string) => true,
  },
  setup(props, { emit }) {
    const { dataLanguage } = useLanguage();
    const mapLang = computed(() => dataLanguage.value);
    // Player markers (玩家标记) tint the recording player's name; the store is
    // shared with the roster below, so the read is cheap and re-renders only
    // when a marker actually changes.
    const markers = useMarkersStore();
    return () => {
      const r = props.replay;
      const external = props.external;
      // The lite scanner only carries the own ship's id — resolve the
      // localized name + class off the offline DB (same pattern as the
      // roster panels); cards without a resolvable ship keep the old foot.
      const ownEntry = r.ownShipId != null ? shipOfflineEntry(r.ownShipId) : null;
      const shipName =
        r.ownShipId != null ? shipNameFromOfflineDb(r.ownShipId, dataLanguage.value) : null;
      const ownShipType = ownEntry?.type ?? null;
      // The card's title is the RECORDING PLAYER, not the hull: a client
      // shared by several accounts (the same install played by different
      // nicknames in turn) is told apart by exactly this line, and the
      // player filter above the rail groups by it. The hull rides the foot.
      const serverTag = serverTagOfMeta(r);
      return (
        <li class="replay-view__item">
          <button
            type="button"
            class={[
              "replay-card",
              external ? "replay-card--external" : "",
              props.active ? "replay-card--active" : "",
            ]}
            onClick={() => emit("open", r.path)}
          >
            <div class="replay-card__top">
              {/* The recording player's nickname is a player surface too —
                  right-click opens the shared marker/context menu (the
                  app-global binding resolves the attrs; unknown stays inert). */}
              {(() => {
                const color = r.playerName ? markers.colorOf(r.playerName) : null;
                return (
                  <span
                    class={["replay-card__ship", markerTintClass(color)]}
                    data-player-name={r.playerName ?? undefined}
                    data-player-realm={r.installRealm ?? undefined}
                    data-hint={color ? markerColorLabel(color) : undefined}
                  >
                    {r.playerName ?? t("replay.list.unknownPlayer")}
                  </span>
                );
              })()}
              <span class="replay-card__pills">
                {/* How the battle ended — the FIRST pill, so the verdict
                    leads the row. Only once the outcome is known: the lite
                    scan carries it when the cache does, otherwise the rail's
                    resolver fills it in (useReplayOutcomeResolver). The
                    how-it-ended sentence rides the delegated tooltip. */}
                {r.outcome ? (
                  <AppTag
                    tone={outcomeTone(r.outcome)}
                    data-hint={t(outcomeHintKey(r.outcome))}
                  >
                    {t(outcomeLabelKey(r.outcome))}
                  </AppTag>
                ) : null}
                {external ? (
                  <AppTag tone="primary">{t("replay.external.tag")}</AppTag>
                ) : null}
                {/* The replay's server — which client's folder it came from.
                    The rail mixes every detected client now, so each card
                    says where it belongs; entries under no known install
                    (a picked file, the phone's managed dir) carry none. */}
                {serverTag ? <AppTag tone="default">{serverTag}</AppTag> : null}
                {r.matchGroup ? (
                  <AppTag
                    color={
                      modeColor(
                        r.matchGroup,
                        r.scenario,
                        r.eventType,
                        r.botCount ?? 0,
                        r.scriptedUnitCount ?? 0,
                        // The lite row carries only the scan's summary
                        // counts: a pve-family operation with players but no
                        // enemy side is a story operation (行动) even when
                        // its descriptor has no scenario/script fingerprint.
                        singleTeamRosterFromCounts(r.playerCount, r.enemyCount),
                      ).color
                    }
                  >
                    {modeLabel(
                      r.matchGroup,
                      r.scenario,
                      r.eventType,
                      r.botCount ?? 0,
                      r.scriptedUnitCount ?? 0,
                      singleTeamRosterFromCounts(r.playerCount, r.enemyCount),
                    )}
                  </AppTag>
                ) : null}
              </span>
            </div>
            <div class="replay-card__row">
              <span class="replay-card__label">{t("replay.matchTime")}</span>
              <span class="replay-card__val">{formatDateTime(r.dateTime)}</span>
            </div>
            <div class="replay-card__row">
              <span class="replay-card__label">{t("replay.mapLabel")}</span>
              <span class="replay-card__val">{displayMapName(r.mapName, mapLang.value)}</span>
            </div>
            <div class="replay-card__foot">
              {shipName && ownEntry ? (
                <span
                  class="replay-card__vessel"
                  data-hint-card={ownShipHintCard(
                    ownEntry,
                    shipName,
                    dataLanguage.value,
                    // The RECORDED client's total (shipLiveStats), not the
                    // name DB's WG figure — the same branch rule the rail's
                    // server tag already applies per card.
                    shipLiveStats(r.ownShipId, branchOfReplay(r.path, r.installKind, r.installRealm))?.hp ?? null,
                  )}
                >
                  {ownShipType ? (
                    <BattleIcon type={ownShipType} variant="plain" size={17} />
                  ) : null}
                  <span class="replay-card__vessel-name">{shipName}</span>
                </span>
              ) : null}
              <span class="replay-card__players">
                {t("replay.players", { n: r.playerCount })}
              </span>
            </div>
          </button>
          {external ? (
            <button
              type="button"
              class="replay-card__close"
              onClick={() => emit("close", r.path)}
              aria-label={t("replay.external.close")}
            >
              <X size={12} />
            </button>
          ) : null}
        </li>
      );
    };
  },
});

/**
 * The post-battle window's "this replay was cut short" badge — the title-bar
 * caveat for the FALLBACK panel (a recording that ended before the results
 * settled). Its tooltip is the full sentence the window used to print as a
 * subheader band; the label reuses the replay list's truncation word so both
 * surfaces share one vocabulary. (The two verdicts are independent: the
 * list badge is the decoder's outcome, this one the webui's own fallback
 * read of the loaded stream — nothing reconciles them.)
 * Exported for a real-mount unit test, like ReplayCard. */
export const ReplayTruncatedBadge = defineComponent({
  name: "ReplayTruncatedBadge",
  setup() {
    return () => (
      <AppTag tone="warning" data-hint={t("replay.resultsIncomplete")}>
        {t("replay.outcome.truncated")}
      </AppTag>
    );
  },
});

/**
 * Standalone review view (Mode 1). The left rail lists replays as info cards
 * indexed by match time / mode / own ship / map; picking one opens the detail
 * view: a holographic battle map, the recorder's ship as a holographic model,
 * and an enriched roster (this-match ship + ship type + on-demand avg stats).
 *
 * The two columns are hikari's standard console (HkMasterDetail) — the
 * component this page's geometry was generalized from — so this file ships
 * only the two slots' content: the rail's head + scroll container and the
 * detail's map/meta/windows. Narrow viewports raise the detail as the
 * component's own window form.
 */
export default defineComponent({
  name: "ReplayView",
  setup() {
    const parser = useReplayParser();
    const gd = useGameDetect();
    const accounts = useAccountStore();
    // Player markers (玩家标记) for the rail cards' recording-player tint;
    // the list panel keeps its own instance for the roster rows.
    const markers = useMarkersStore();
    void markers.ensureLoaded();
    const encyclopedia = useEncyclopediaStore();
    const toast = useToast();
    const loadingTasks = useLoadingTasksStore();
    const updater = useUpdaterStore();
    const { dataLanguage } = useLanguage();
    const mapLang = computed(() => dataLanguage.value);
    const gameStatus = useGameStatusStore();
    // Rail filter — mode multi-select + match-time order (persisted) + a
    // session-only date window; see ReplayListFilter for the interaction
    // model.
    // The rail lists what the user can act on: an install removed from the
    // settings list takes its replays with it (the Rust all-clients scan
    // keeps finding the folder — the ignore is presentation-level, webui
    // only — and a card whose client no dropdown can pick is a dead end).
    const scannedReplays = computed(() =>
      parser.list.value.filter((r) => !gd.config.isIgnoredPath(r.installPath)),
    );
    const listFilter = useReplayListFilter(scannedReplays, parser.external);

    // ── rail paging ─────────────────────────────────────────────────────
    // Only the first REPLAY_CARD_PAGE cards are built; scrolling to the
    // rail's end appends one more page (see the tail sentinel in the render).
    // The first page is what the player sees on entry and 200 cards overfill
    // any rail, so the boundary is invisible while the initial render stays
    // bounded however many files the folder holds.
    const cardPage = ref(REPLAY_CARD_PAGE);
    /** The rail's cards as ONE ordered sequence: session-temporary externals
     *  first (they stay pinned above the scanned list), then the filtered
     *  scan. Paging across the join keeps the two blocks contiguous — a page
     *  boundary may fall inside either block but never reorders them. */
    const railCards = computed(() => {
      const externals = listFilter.visibleExternal.value.map((r) => ({ r, external: true }));
      const scan = listFilter.visibleList.value.map((r) => ({ r, external: false }));
      return [...externals, ...scan];
    });
    /** Paging is driven by an IntersectionObserver on the rail's tail. A
     *  runtime WITHOUT one (nothing WoWSP ships on) must never be left
     *  truncated at one page, so it falls back to the old render-everything
     *  behaviour — the sentinel then never exists either. */
    const canPage = typeof IntersectionObserver !== "undefined";
    const shownCards = computed(() =>
      canPage ? cardPageSlice(railCards.value, cardPage.value) : railCards.value,
    );
    const hasMoreCards = computed(() => shownCards.value.length < railCards.value.length);
    // Every filter/sort/reload hands back a fresh row sequence — rewind to one
    // page. The trigger is the SEQUENCE (external flag + path), not array
    // identity: outcome resolution merges fresh row objects into the same
    // sequence (see useReplayOutcomeResolver below), and that must not
    // rewind a rail the player has scrolled deep into.
    watch(computed(() => railSequence(railCards.value)), () => resetCardPage());
    // Fill the shown rows' battle outcomes in progressively: the lite scan
    // only knows them once cached, and the decode behind the rest is budgeted
    // per call. Fed the rows actually RENDERED (externals + the current page)
    // so a long folder is resolved as it is scrolled into view, not up front.
    useReplayOutcomeResolver(computed(() => shownCards.value.map(({ r }) => r)));
    /** The tail sentinel element. It exists only while a page is withheld. */
    const railEnd = ref<HTMLElement | null>(null);
    let railEndObserver: IntersectionObserver | null = null;
    function appendCardPage() {
      if (!hasMoreCards.value) return;
      cardPage.value = nextCardPageCount(cardPage.value, railCards.value.length);
    }
    /** Append while the sentinel is still inside the viewport. Intersection
     *  events fire on STATE CHANGES only, so a page appended on a tall
     *  viewport can leave the sentinel visible where no second event would
     *  ever arrive — this re-checks after the DOM flush and keeps going
     *  until the sentinel is pushed below the fold or the cards run out
     *  (bounded by the list length, one page per step). */
    function fillCardsBelow(viewportBottom: number) {
      if (!hasMoreCards.value) return;
      const el = railEnd.value;
      if (!el || el.getBoundingClientRect().top > viewportBottom) return;
      appendCardPage();
      void nextTick(() => fillCardsBelow(viewportBottom));
    }
    // Arm/disarm the observer with the sentinel: `v-if` mounts it only while
    // more cards exist, so the callback can never append past the end.
    watch(
      railEnd,
      (el) => {
        railEndObserver?.disconnect();
        railEndObserver = null;
        if (!el || typeof IntersectionObserver === "undefined") return;
        railEndObserver = new IntersectionObserver((entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            fillCardsBelow(window.innerHeight || 0);
          }
        });
        railEndObserver.observe(el);
      },
      { flush: "post" },
    );
    onUnmounted(() => {
      railEndObserver?.disconnect();
      railEndObserver = null;
    });

    // The live battle has its own page (/live) now; this view only refreshes
    // the replay list when the game EXITS so the finished match appears
    // without a manual refresh (the game writes the .wowsreplay at battle
    // end — the final pass also catches late post-battle flushes).
    watch(
      () => gameStatus.process.running,
      (running) => {
        if (!running) void reload();
      },
    );

    // Persistent progress for replay operations rides the title-bar chip.
    let loadingTaskId = 0;
    watch(() => parser.loading.value, (v) => {
      if (v) {
        loadingTaskId = loadingTasks.begin(t("replay.loading"));
      } else if (loadingTaskId) {
        loadingTasks.end(loadingTaskId);
        loadingTaskId = 0;
      }
    });
    // A mid-load unmount stops the watcher before the false transition —
    // release the chip here or it would stick until the next load.
    onUnmounted(() => {
      if (loadingTaskId) {
        loadingTasks.end(loadingTaskId);
        loadingTaskId = 0;
      }
    });

    const hasClient = computed(() => gd.config.installs.length > 0);

    /** The realm the OPEN replay's own client carries, when the scan tagged
     *  it. The rail now mixes clients, so roster lookups must follow the
     *  replay being reviewed rather than whatever install is active
     *  app-wide (a CN replay opened while Steam is active would otherwise
     *  query the ASIA stats API). */
    const openReplayRealm = computed(() => {
      const path = parser.selectedPath.value;
      if (!path) return null;
      const entry = [...scannedReplays.value, ...parser.external.value].find(
        (r) => r.path === path,
      );
      return entry?.installRealm ?? null;
    });

    /** The OPEN replay's client branch, for the viewer's stock range rings:
     *  the rail entry's install identity when the scan tagged it, the
     *  container extension for an untagged external pick, WG otherwise. */
    const openReplayBranch = computed<ShipDataBranch>(() => {
      const path = parser.current.value?.path ?? null;
      const entry = [...scannedReplays.value, ...parser.external.value].find(
        (r) => r.path === path,
      );
      return branchOfReplay(path, entry?.installKind, entry?.installRealm);
    });

    /** The install that OWNS the open replay — the GameParams slice fetches
     *  must read the RECORDING client's own install, never whichever client
     *  happens to be active app-wide (a Lesta replay whose ally hulls were
     *  unpacked from a WG install would quote WG hull HP/speed — the same
     *  wrong-realm read the baked cards no longer make). Untagged external
     *  picks fall back to the active / launched install. */
    const openReplayInstallPath = computed(() => {
      const path = parser.current.value?.path ?? null;
      const entry = [...scannedReplays.value, ...parser.external.value].find(
        (r) => r.path === path,
      );
      return (
        entry?.installPath ??
        gd.config.activeInstall?.path ??
        gameStatus.process.matchedInstall?.path ??
        ""
      );
    });

    /** The realm to query player stats against: the open replay's client,
     *  then the active install, then the bound account, else the UI
     *  default. */
    const realm = computed(
      () =>
        openReplayRealm.value ??
        gd.config.activeInstall?.realm ??
        accounts.activeAccount?.realm ??
        accounts.activeRealm ??
        "asia",
    );

    /** The client (owning install) options of the rail's client dimension:
     *  every detected install, labelled the way the sidebar/settings name it
     *  (same-labelled installs disambiguated by folder — see
     *  clientMenuOptions). A persisted pick whose install has since
     *  disappeared is appended by its folder name so the stale selection
     *  stays visible and clearable instead of silently filtering everything
     *  out. */
    const clientOptions = computed(() => {
      const opts = clientMenuOptions(gd.config.installs);
      const picked = listFilter.selectedClient.value;
      if (picked && !opts.some((o) => sameGamePath(o.value, picked))) {
        opts.push({ value: picked, label: installFolderName(picked) });
      }
      return opts;
    });

    /** Server tags present in the VISIBLE rail, with their entry counts, in
     *  first-appearance order — under the default newest-first sort the
     *  freshest client leads, and a sort flip just reorders the chips. This
     *  is the count row's answer to "whose replays am I looking at": the
     *  per-card tag says it for one entry, this says it for the whole list. */
    const serverBreakdown = computed(() => {
      const counts = new Map<string, number>();
      for (const r of listFilter.visibleList.value) {
        const tag = serverTagOfMeta(r);
        if (!tag) continue;
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
      return [...counts.entries()].map(([tag, count]) => ({ tag, count }));
    });

    /** Reload the rail: EVERY detected client's replays in one list, each
     *  entry stamped with its owning install (see the Rust command's `all`
     *  mode). The app-wide active install no longer decides what the rail
     *  shows — it only decides which client the OTHER data reads (mods,
     *  stats, live) follow — so a client that is not active is still
     *  browsable here, filtered by the rail's client dimension. */
    async function reload() {
      // A reload is a fresh list even when its visible sequence happens to
      // be identical: rewind to the first page like every list swap did
      // before the paging watcher stopped keying on array identity (an
      // outcome merge must not rewind, a reload must).
      resetCardPage();
      try {
        await parser.refreshAll();
      } catch {
        // surfaced via store.error; list stays empty
      }
    }


    const route = useRoute();
    /** One-shot deep-link seek (?t=seconds) forwarded to the map. */
    const initialSeek = Math.max(0, Number(route.query.t) || 0);

    onMounted(async () => {
      await gd.detect();
      await reload();
      void encyclopedia.load(realm.value).catch(() => {});
      // Deep link: ?open=<index|substr> auto-opens a replay from the list —
      // handy for sharing a match link and for headless render checks.
      const want = route.query.open;
      if (want != null && want !== "") {
        const list = scannedReplays.value;
        const idx = /^\d+$/.test(String(want))
          ? Number(want)
          : list.findIndex((r) => r.path.includes(String(want)));
        const hit = idx >= 0 ? list[idx] : undefined;
        if (hit) {
          void parser.open(hit.path);
        }
      }
    });

    /** Pick replays from anywhere on disk (shared files outside the game's
     *  replays folder). Each picked file header-parses into a temporary card
     *  queued above the scanned list; the first pick opens immediately. */
    const openingExternal = ref(false);
    async function onOpenExternal() {
      if (openingExternal.value) return;
      openingExternal.value = true;
      try {
        const picked = await api.pickReplayFiles();
        const { added, failed } = await parser.addExternal(picked);
        for (const f of failed) {
          toast.error(`${f.path}\n${f.error}`);
        }
        const first = added[0];
        if (first) {
          void parser.open(first);
        }
      } catch (e) {
        toast.error(ipcErrorText(e));
      } finally {
        openingExternal.value = false;
      }
    }

    /** Drop an external entry; the store also clears its pending selection. */
    function onCloseExternal(path: string) {
      parser.removeExternal(path);
    }

    // ── mobile replay acquisition (phone app build) ─────────────────────
    // pick_replay_files (the native dialog behind onOpenExternal) errors on
    // mobile, so the phone surfaces its own acquisition action: an HTML
    // file picker writing through importReplayFile. (The PIN-pairing
    // wizard that pulled from the desktop was retired on 2026-11-13 —
    // the phone's live-stats link is the account-routed gateway.)
    // Phone LAYOUT (viewport): the replay page shows ONLY the level-2 list;
    // opening a replay raises the level-3 detail as a window (HkMasterDetail's
    // narrow form — the family bottom sheet at <=767px, backGuard closes it on
    // the Android back gesture), the shittim-chest every-window-pops-from-the-
    // bottom convention. Desktop keeps the inline detail pane, so this flag
    // only says WHICH of the component's two forms applies: `detailSheetOpen`
    // is the sheet's own raise/dismiss state (dismissing the sheet keeps the
    // decoded replay — the list's active card stays selected).
    const { isMobile: phoneLayout } = useBreakpoint();
    const detailSheetOpen = ref(false);
    const fileInput = ref<HTMLInputElement | null>(null);
    const importing = ref(false);

    /** Open the (hidden) HTML file input — on Android WebView this may open
     *  the system file picker / SAF; in a browser it opens the normal
     *  chooser. Multiple .wowsreplay selection allowed. */
    function onPickFiles() {
      fileInput.value?.click();
    }

    /** Read the picked Files and import each into the managed replays dir
     *  (list refresh afterwards shows them; the backend dedupes names). */
    async function onFilesChosen(e: Event) {
      const input = e.target as HTMLInputElement;
      const files = [...(input.files ?? [])];
      // Reset so picking the same file again re-fires change.
      input.value = "";
      if (files.length === 0) return;
      importing.value = true;
      try {
        const imported: string[] = [];
        for (const f of files) {
          try {
            const { path } = await api.importReplayFile(
              f.name,
              new Uint8Array(await f.arrayBuffer()),
            );
            imported.push(path);
          } catch (e) {
            toast.error(`${f.name}\n${ipcErrorText(e)}`);
          }
        }
        if (imported.length > 0) {
          toast.success(t("replay.acquire.importedToast", { n: imported.length }));
          await reload();
        }
      } finally {
        importing.value = false;
      }
    }

    // Decoded trajectories for the currently-open replay (M3). Loaded lazily on
    // open so the header parse stays fast; the decode is the expensive step.
    const trajectories = ref<EntityTrajectory[]>([]);
    const shellLaunches = ref<ShellLaunchEvent[]>([]);
    const explosions = ref<ExplosionEvent[]>([]);
    const torpedoes = ref<TorpedoLaunch[]>([]);
  const depthCharges = ref<DepthChargeLaunch[]>([]);
  const planeBombs = ref<PlaneBombLaunch[]>([]);
    const torpedoSteers = ref<TorpedoSteer[]>([]);
    const weaponLocks = ref<WeaponLockEvent[]>([]);
    const battleResults = ref<string | null>(null);
    const replayVersion = ref<string | null>(null);
    const mapNamePkt = ref<string | null>(null);
    const cameraFrames = ref<CameraSample[]>([]);
    const netStats = ref<NetStatsSample[]>([]);
    const leavesMap = ref<Record<string, number>>({});
    const cameraModes = ref<HpSample[]>([]);
    const squadronCreates = ref<SquadronCreate[]>([]);
    const squadronPlanes = ref<SquadronPlane[]>([]);
    const minimapSquadronAdds = ref<MinimapSquadronAdd[]>([]);
    const minimapSquadronMoves = ref<MinimapSquadronMove[]>([]);
    const minimapSquadronRemoves = ref<MinimapSquadronRemove[]>([]);
    const wards = ref<WardEvent[]>([]);
    const wardRemoves = ref<WardRemoveEvent[]>([]);
    const shotKills = ref<ShotKillEvent[]>([]);
    const damageStats = ref<DamageStatSample[]>([]);
    const chatMessages = ref<ChatEvent[]>([]);
    const achievements = ref<AchievementEvent[]>([]);
    const arenaPlayers = ref<ArenaPlayer[]>([]);

    /** The recorder's own vehicle entity id — the results modal's self view
     *  (我的战绩) anchors its identity join on it (see buildSelfStats). */
    const recorderVehicleId = ref<number | null>(null);
    /** Notable battle events (zone captures, carrier / super-battleship
     *  sinkings) derived from the decoded stream — shared with the AI
     *  report's timeline so both mark the same nodes. The self side
     *  resolves through the plots' own fallback chain (battleEventsOf's
     *  recorderVehicleId hop covers version-drifted arena broadcasts). */
    const battleEvents = computed(() =>
      battleEventsOf({
        trajectories: trajectories.value,
        arenaPlayers: arenaPlayers.value,
        selfTeam: arenaPlayers.value.find((p) => p.isSelf)?.teamId ?? null,
        recorderVehicleId: recorderVehicleId.value,
      }),
    );
    /** Entity ids whose deathTime was inferred from the post-battle payload
     *  (ships that sank while un-spotted) — heuristics crediting kills from
     *  death-time proximity must stand down for them (shipHp.ts). */
    const inferredDeaths = ref<Set<number>>(new Set());
    /** Global-weather timeline (cyclone) — badge + minimap darkening. */
    const weatherTransitions = ref<WeatherTransition[]>([]);
    const weatherNotifications = ref<WeatherNotification[]>([]);
    /** Operation/scenario battle-task snapshots (BattleLogic state.tasks). */
    const battleTasks = ref<BattleTaskEvent[]>([]);
    /** Vehicle consumable activations (onConsumableUsed, E11) — the Repair
     *  Party id-8 windows behind the HP bars' grey recoverable segment.
     *  Empty on replays whose exposed method id is not pinned. */
    const consumableUses = ref<ConsumableUseEvent[]>([]);
    /** Ally ship builds decoded off the replay's create states (self + team
     *  only — the Rust IPC exit filters enemy and mirror-ambiguous builds). */
    const allyBuilds = ref<PlayerBuild[]>([]);
    const showResults = ref(false);
    const showChat = ref(false);
    /** E25 static report host: open flag + the focused perspective's report
     *  (`null` entity = the recorder, the Rust-side default and the always-
     *  fully-observable perspective). One bounded fetch per open/pick — the
     *  stale-seq guard and the read watchdog live in the composable so they
     *  stay unit-testable. The Rust side caches the scoring pass, so
     *  switching perspectives is one IPC round-trip. */
    const {
      showReport,
      report: staticReport,
      loading: staticReportLoading,
      error: staticReportError,
      modelMissing: staticReportModelMissing,
      open: openReportFor,
      retry: retryStaticReport,
      close: closeStaticReport,
    } = useStaticReport();
    /** Path binding: the composable is store-free (unit-tested standalone);
     *  the opened replay supplies the fetch key. */
    const openStaticReport = (entityId?: number | null) =>
      openReportFor(parser.current.value?.path, entityId);
    /** The missing-model prompt's escape hatch: the AI model pack is a
     *  SETTINGS resource, so the report window hands the user there instead
     *  of explaining where to click. The report closes first — the settings
     *  modal and this window would otherwise stack two back-guarded
     *  overlays. */
    const settingsUi = useSettingsUiStore();
    const openModelResources = () => {
      closeStaticReport();
      settingsUi.show("resources");
    };

    // ── report sheet faces: identity, provenance, roster icons ──
    /** The opened battle's per-player stats (clan tags for the picker rows). */
    const reportRosterStats = ref<Map<string, RosterStat>>(new Map());
    /** The opened replay's SHA-256 (the sheet prints its six-char tail). */
    const replayHash = ref<string | null>(null);
    let sheetFacesSeq = 0;
    /** The selected perspective's in-game emblem. The roster batch does NOT
     *  carry dog tags today (Rust fills them on the single-player lookup
     *  only), so the sheet resolves the emblem from the shared stats store:
     *  its disk/memory cache first (the sidebar emblem's own source), then
     *  one queued lookup per perspective. */
    const reportEmblem = ref<DogTag | null>(null);
    /** Resolved emblems by realm|nickname (null = looked up, none available). */
    const emblemMemo = new Map<string, DogTag | null>();
    const emblemInflight = new Set<string>();
    let emblemSeq = 0;
    const sheetStats = useStatsStore();

    /** One open = one hash fetch + one roster batch. The seq guard keeps a
     *  slow answer for a previously opened replay from patching the sheet. */
    watch(
      () => parser.current.value?.path ?? null,
      (path) => {
        const seq = ++sheetFacesSeq;
        replayHash.value = null;
        reportRosterStats.value = new Map();
        if (!path) return;
        // The hash and the roster faces are independent: hashing a multi-MB
        // replay must not hold the picker's clan tags hostage.
        void (async () => {
          try {
            const hash = await api.replayContentHash(path);
            if (seq === sheetFacesSeq) replayHash.value = hash;
          } catch {
            /* optional provenance — the sheet simply omits the fingerprint */
          }
        })();
        // Captured beside `names` so a newer replay's parse cannot leak a
        // different roster into this sheet's batch mid-flight.
        const vehicles = parser.current.value?.vehicles ?? [];
        const names = vehicles
          .map((vehicle) => vehicle.name)
          .filter((name) => !isAiName(name));
        if (names.length === 0) return;
        void (async () => {
          try {
            // The roster rides the batch: its per-row account ids resolve
            // each chunk with ONE account/info request instead of a
            // per-name account/list sweep (the live pipeline's cheap path).
            const stats = await fetchRosterStatsByNames(
              names,
              realm.value,
              undefined,
              vehicles,
            );
            if (seq === sheetFacesSeq) {
              reportRosterStats.value = stats;
              if (staticReport.value && !reportEmblem.value) {
                void resolveReportEmblem(staticReport.value);
              }
            }
          } catch {
            /* clan tags are decorative — the rows fall back to the bare name */
          }
        })();
      },
      { immediate: true },
    );

    /** entityId → picker faces: ship class icon + ship name/tier + clan.
     *
     *  The join is keyed by the STATIC REPORT's own roster entity ids — the
     *  panel/picker look rows up by `report.roster[].entityId` (BigWorld
     *  stream ids), while the old map was keyed by the descriptor roster's
     *  `vehicles[].id` (arena/account ids in a ~5.3e8 space). A real
     *  replay's two id sets never intersect, so every row missed and the
     *  picker drew its blue/red fallback dot (2026-11-07 report). The pure
     *  join lives in reportSheet.ts; only the store bindings belong here:
     *  the encyclopedia (async, realm-scoped) first, the baked/runtime ship
     *  DB as the still-loading fallback, and the battle's stats batch for
     *  the clan tag / emblem. */
    const reportRosterFaces = computed<Map<number, ReportRosterInfo>>(() =>
      buildReportRosterFaces(staticReport.value, {
        shipOf: (shipId) => encyclopedia.byId.get(shipId) ?? null,
        shipDisplayName: (ship) => encyclopedia.shipDisplayName(ship),
        shipTypeOf: (shipId) => shipClassTypeOf(shipId),
        shipTierOf: (shipId) => shipTierOf(shipId),
        shipNameOf: (shipId, language) => shipNameOf(shipId, language),
        language: dataLanguage.value,
        statOf: (playerName) => reportRosterStats.value.get(playerName) ?? null,
      }),
    );

    /** The head's battle provenance (the replay meta row's information). */
    const reportSheetMeta = computed<ReportSheetMeta>(() => {
      const cur = parser.current.value;
      const operation = spawnSymmetryOperation.value;
      return {
        mapLang: mapLang.value,
        modeLabel: !cur?.matchGroup
          ? null
          : operation
            ? modeLabelOfKey("operation")
            : modeLabel(
                cur.matchGroup,
                cur.scenario,
                cur.eventType,
                cur.botCount ?? 0,
                cur.scriptedUnitCount ?? 0,
                hasSingleTeamRoster(cur.vehicles),
              ),
        modeColor: !cur?.matchGroup
          ? null
          : operation
            ? modeColorOfKey("operation").color
            : modeColor(
                cur.matchGroup,
                cur.scenario,
                cur.eventType,
                cur.botCount ?? 0,
                cur.scriptedUnitCount ?? 0,
                hasSingleTeamRoster(cur.vehicles),
              ).color,
        battleStart: cur?.dateTime ? formatDateTime(cur.dateTime) : null,
        replayHash: replayHash.value,
      };
    });

    /** Identity faces straight off the sheet's roster faces — the emblem
     *  rides the same roster batch as the clan tags, so the head shows the
     *  player's REAL in-game badge with no second lookup. */
    /** Resolve the selected perspective's emblem through the SHARED stats
     *  context (`ensureEmblem`): the view never queries the network itself —
     *  the store owns the lookup queue, the cache and the emblem refresh. */
    async function resolveReportEmblem(
      report: StaticReport | null,
    ): Promise<void> {
      const row = report?.roster.find(
        (entry) => entry.entityId === report.entityId,
      );
      const name = (row?.playerName ?? row?.name ?? "").trim();
      if (!name) {
        reportEmblem.value = null;
        return;
      }
      const key = realm.value + "|" + name.toLowerCase();
      if (emblemMemo.has(key)) {
        reportEmblem.value = emblemMemo.get(key) ?? null;
        return;
      }
      reportEmblem.value = null;
      if (isAiName(name) || !realm.value) return;
      if (emblemInflight.has(key)) return;
      const seq = ++emblemSeq;
      emblemInflight.add(key);
      try {
        const tag = await sheetStats.ensureEmblem(realm.value, name);
        if (seq !== emblemSeq) return;
        emblemMemo.set(key, tag);
        reportEmblem.value = tag;
      } finally {
        emblemInflight.delete(key);
      }
    }

    /** A landed report (or a perspective switch) resolves its emblem; a
     *  roster batch landing later retries while the plate is still shown. */
    watch(
      () => staticReport.value?.entityId ?? null,
      () => void resolveReportEmblem(staticReport.value),
    );

    function reportIdentityFor(report: StaticReport): ReportSheetIdentity {
      const row = report.roster.find((entry) => entry.entityId === report.entityId);
      const face = reportRosterFaces.value.get(report.entityId);
      return {
        name: row?.playerName ?? row?.name ?? String(report.entityId),
        clanTag: face?.clanTag ?? null,
        dogTag: reportEmblem.value ?? face?.dogTag ?? null,
        shipType: face?.shipType ?? null,
        shipName: face?.shipName ?? null,
        tier: face?.tier ?? null,
      };
    }

    /** Identity faces straight off the sheet's roster faces — the emblem
     *  rides the same roster batch as the clan tags, so the head shows the
     *  player's REAL in-game badge with no second lookup. */
    const reportSheet = computed<ReportSheetView | null>(() => {
      const report = staticReport.value;
      if (!report) return null;
      return {
        identity: reportIdentityFor(report),
        meta: reportSheetMeta.value,
        roster: reportRosterFaces.value,
      };
    });
    /** An OUT-OF-BAND replay open (OS double-click on a .wowsreplay) swaps
     *  the view under an open modal — the report describes ONE battle, so
     *  retire the modal instead of silently showing the previous replay's
     *  report. In-app switching cannot reach this: while the modal is up its
     *  full-pane backdrop owns the view, so every ordinary switch happens
     *  closed. */
    watch(
      () => parser.current.value?.path ?? null,
      (path, prev) => {
        if (prev !== undefined && path !== prev) closeStaticReport();
      },
    );
    /* (the long-image capture/copy moved into StaticReportModal's own head —
     *  the host no longer drills the panel ref / busy flag through.) */
    /** Reveal the opened replay in the OS file manager (desktop): the
     *  backend re-validates the path (a replay-extension file that exists)
     *  and hands it to the opener plugin's reveal — the file's folder opens
     *  with the file pre-selected (support uploads / manual archiving). */
    const onRevealReplay = () => {
      const cur = parser.current.value;
      if (!cur) return;
      void api.revealReplay(cur.path).catch((e) =>
        toast.error(`${t("replay.reveal.failed")}\n${ipcErrorText(e)}`),
      );
    };
    /** The opened replay's path relative to its owning install root — the
     *  reveal tooltip's second line ("replays\xxx.wowsreplay", archive
     *  subfolders included). Falls back to the bare file name for rows the
     *  scan cannot attribute to an install (external picks under unowned
     *  roots, or a roster still decoding). */
    const revealRelPath = computed(() => {
      const cur = parser.current.value;
      if (!cur) return "";
      const lite = [...parser.external.value, ...scannedReplays.value].find(
        (r) => r.path === cur.path,
      );
      const root = lite?.installPath;
      if (root && cur.path.toLowerCase().startsWith(root.toLowerCase())) {
        const rel = cur.path.slice(root.length).replace(/^[\\/]+/, "");
        if (rel) return rel;
      }
      return cur.path.replace(/^.*[\\/]/, "");
    });
    /** HolographicMap's exposed playback surface (see HoloMapHandle) — the
     *  chat panel reads its clock for the playhead and calls its pausing
     *  seek when a timeline dot/track is clicked. Null while no map mounts
     *  (decode error) — the panel then renders without the playhead. */
    const mapRef = ref<HoloMapHandle | null>(null);
    /** The AI report's keyframe jump: leave the report window, land the
     *  replay on the clicked battle second, and lock the 3D chase camera to
     *  the analyzed perspective — one click from the report back into the
     *  battle, replacing the in-card Jump button that unmounted while the
     *  pointer travelled to it (2026-11-07 report). The report's entityId is
     *  the perspective the timeline describes; carrier perspectives hand the
     *  camera to the squadron that is airborne at that battle second, and
     *  every jump starts from the wider AI framing instead of a hull
     *  close-up (both resolved inside HolographicMap.focusEntity). */
    const jumpToReportMoment = (t0: number) => {
      const entityId = staticReport.value?.entityId ?? null;
      closeStaticReport();
      mapRef.value?.seek(t0);
      if (entityId != null) {
        mapRef.value?.focusEntity(entityId, { time: t0, preferAircraft: true });
      }
    };
    /** Match duration (seconds) — the max sample time across all trajectories.
     *  Only knowable after the packet stream is decoded; shown in the detail. */
    const duration = ref(0);
    /** Stats-source mode for the fallback matrix (the pref resolved
     *  against the replayed battle's identity). */
    const fallbackStatsMode = computed<ResolvedStatsMode>(() => {
      const cur = parser.current.value;
      return resolveRosterBattleScope(statsPrefsState.value.overlayBattleScope, {
        matchGroup: cur?.matchGroup ?? null,
        scenario: cur?.scenario ?? null,
        eventType: cur?.eventType ?? null,
      });
    });
    /** Decode-time spawn-symmetry probe for the OPENED replay — the weak,
     *  supplemental 行动 signal from the user's criterion: fleet battles
     *  (co-op / PvP) spawn both sides in roughly mirrored clusters, while a
     *  scripted operation spawns its enemies progressively in waves, so the
     *  enemy spawn cloud is not a mirror of the ally cloud. Only available
     *  after the packet decode (the list scan cannot see packets); null until
     *  then or when the sides cannot be resolved. See spawnSymmetry.ts for
     *  the model, heuristic thresholds and limitations. */
    const spawnSymmetry = computed(() => {
      const cur = parser.current.value;
      if (!cur || trajectories.value.length === 0) return null;
      return analyzeSpawnSymmetry(
        trajectories.value,
        spawnSideResolver(
          cur.vehicles,
          arenaPlayers.value,
          recorderVehicleId.value,
          trajectories.value,
        ),
      );
    });
    /** Decode-time operation refinement: ONLY a plain-co-op descriptor label
     *  plus CLEARLY one-sided enemy spawns may promote the battle to 行动.
     *  Never a non-cooperative descriptor key, never operation -> co-op, and
     *  never on a null/true probe — a weak heuristic must only add the label
     *  the user's operation replay was missing, not overrule the descriptor. */
    const spawnSymmetryOperation = computed(() => {
      const cur = parser.current.value;
      if (!cur) return false;
      const key = modeKey(
        cur.matchGroup,
        cur.scenario,
        cur.eventType,
        cur.botCount ?? 0,
        cur.scriptedUnitCount ?? 0,
        hasSingleTeamRoster(cur.vehicles),
      );
      return key === "cooperative" && spawnSymmetry.value?.symmetric === false;
    });
    /** Operation scenario (行动): single-team battle — drives the single
     *  allies column, the "N players" count and the icon variants. The
     *  descriptor/roster classifier is authoritative; the decode-time probe
     *  only promotes its residual plain-co-op label (see above). */
    const isOperation = computed(() => {
      const cur = parser.current.value;
      if (!cur) return false;
      const descriptorOperation = isOperationBattle(
        cur.matchGroup,
        cur.scenario,
        cur.eventType,
        cur.vehicles.map((v) => v.name),
        hasSingleTeamRoster(cur.vehicles),
      );
      return descriptorOperation || spawnSymmetryOperation.value;
    });
    /** Tutorial/sandbox scripted PvE (LOW_LVL_OPERATION / FIRST_BATTLE):
     *  its roster keeps the ordinary two-team layout (isOperationBattle
     *  excludes it), but its enemy waves are scripted AI like an operation's
     *  — the kill feed gates scripted/bot victims with the operation rule so
     *  tutorial dummy kills do not flood it, while human sink records stay. */
    const isTutorialPve = computed(() => {
      const cur = parser.current.value;
      if (!cur) return false;
      return isTutorialPveBattle(cur.matchGroup, cur.scenario, cur.eventType);
    });
    // Resolve roster shipIds the baked name DB cannot explain against the
    // recording client's own GameParams as soon as the header lands. Late
    // registrations bump runtimeShipEpoch, which rebuilds the map labels and
    // the kill-feed entries (HolographicMap watches it).
    watch(
      () => parser.current.value,
      (meta) => {
        if (!meta) return;
        resolveRuntimeShips(
          meta.vehicles.map((v) => v.shipId),
          openReplayInstallPath.value,
          openReplayBranch.value,
        );
      },
      { immediate: true },
    );
    /** The CN pinyin ship-name row order for THIS replay — realm AND
     *  table shape (issue #1360: the 2026-10-07 pinyin calibration was
     *  taken on the single-team layouts; a two-team CN replay renders
     *  the WG-family nation rank). Drives the fallback matrix's row
     *  order and the holographic map's roster strip. A battle promoted to
     *  operation by the decode-time spawn probe counts as the single-team
     *  layout too — the promotion is exactly what makes it single-team, so
     *  without the OR the CN row order would disagree with the promoted
     *  layout and mix the two calibrations on screen. */
    const shipNameOrder = computed(() => {
      const cur = parser.current.value;
      if (!cur) return false;
      return (
        realmUsesShipNameOrder(realm.value) &&
        (isSingleTeamTabLayout(
          cur.matchGroup,
          cur.scenario,
          cur.eventType,
          cur.vehicles.map((v) => v.name),
          hasSingleTeamRoster(cur.vehicles),
        ) ||
          spawnSymmetryOperation.value)
      );
    });
    const { loading: resultsLoading, error: trajectoryError } = useReplayPositions(parser.current, {
      reset() {
        trajectories.value = [];
        shellLaunches.value = [];
        explosions.value = [];
        torpedoes.value = [];
        depthCharges.value = [];
        planeBombs.value = [];
        torpedoSteers.value = [];
        weaponLocks.value = [];
        battleResults.value = null;
        replayVersion.value = null;
        mapNamePkt.value = null;
        cameraFrames.value = [];
        netStats.value = [];
        leavesMap.value = {};
        cameraModes.value = [];
        squadronCreates.value = [];
        squadronPlanes.value = [];
        minimapSquadronAdds.value = [];
        minimapSquadronMoves.value = [];
        minimapSquadronRemoves.value = [];
        wards.value = [];
        wardRemoves.value = [];
        shotKills.value = [];
        damageStats.value = [];
        chatMessages.value = [];
        achievements.value = [];
        arenaPlayers.value = [];
        weatherTransitions.value = [];
        weatherNotifications.value = [];
        battleTasks.value = [];
        consumableUses.value = [];
        allyBuilds.value = [];
        // A new replay reuses BigWorld entity ids and player names — the
        // previous battle's per-player hull overrides must not bleed into
        // it (a late/failed decode would otherwise keep showing them).
        resetEntityShipVariants();
        inferredDeaths.value = new Set();
        showChat.value = false;
        duration.value = 0;
      },
      apply(stream, replay) {
        // Boundary normalization FIRST: a live in-progress recording (the
        // temp container opened while the battle runs) decodes entity
        // timelines that never received a position packet, and any nullish
        // or non-finite sample slipping through would crash the map render
        // with the "reading 'time'" class (#956). One pass here lets every
        // downstream consumer trust dense, finite timelines.
        sanitizeReplayStream(stream);
        // Ships the stream never caught sinking — killed while un-spotted;
        // modern clients emit no EntityDestroy and the HP stream only
        // updates while observed, so they would keep sailing at their
        // last (often full) HP reading. Patch the post-battle payload's
        // authoritative sink list (killerId) into the trajectories once
        // here, so the map, roster strip, tooltip and chat panel all
        // read one uniform deathTime (see shipHp.ts for the caveats).
        const pb = parsePostBattle(stream.battleResults ?? null);
        inferredDeaths.value = applyDarkDeathInference(
          stream.trajectories,
          pb,
          replay.vehicles,
          stream.arenaPlayers,
        );
        // Post-battle killers can carry a hull the roster never listed (an
        // event/premium ship added after the baked name DB): resolve every
        // roster + results shipId against the recording client's GameParams
        // so kill-feed and label lookups find it. The header watcher already
        // kicked off the roster ids; the resolver dedupes and is
        // fire-and-forget.
        resolveRuntimeShips(
          [
            ...replay.vehicles.map((v) => v.shipId),
            ...(pb?.players.map((pl) => pl.shipId) ?? []),
          ],
          openReplayInstallPath.value,
          openReplayBranch.value,
        );
        // markRaw: the decoded timelines are immutable bulk data (~46k
        //  position samples per 20-min match) — every hot-path reader
        //  (sampleAt, hpAtTime, the painters) was paying a reactive-proxy
        //  toll per property read. Consumers only ever react to the ARRAY
        //  being replaced, which the ref still tracks.
        trajectories.value = markRaw(stream.trajectories);
        recorderVehicleId.value = stream.recorderVehicleId ?? null;
        shellLaunches.value = stream.shellLaunches ?? [];
        explosions.value = stream.explosions ?? [];
        torpedoes.value = stream.torpedoes ?? [];
        depthCharges.value = stream.depthCharges ?? [];
        planeBombs.value = stream.planeBombs ?? [];
        torpedoSteers.value = stream.torpedoSteers ?? [];
        weaponLocks.value = stream.weaponLocks ?? [];
        battleResults.value = stream.battleResults ?? null;
        replayVersion.value = stream.version ?? null;
        mapNamePkt.value = stream.mapName ?? null;
        cameraFrames.value = stream.camera ?? [];
        netStats.value = stream.netStats ?? [];
        leavesMap.value = stream.leaves ?? {};
        cameraModes.value = stream.cameraModes ?? [];
        squadronCreates.value = stream.squadronCreates ?? [];
        squadronPlanes.value = stream.squadronPlanes ?? [];
        minimapSquadronAdds.value = stream.minimapSquadronAdds ?? [];
        minimapSquadronMoves.value = stream.minimapSquadronMoves ?? [];
        minimapSquadronRemoves.value = stream.minimapSquadronRemoves ?? [];
        wards.value = stream.wards ?? [];
        wardRemoves.value = stream.wardRemoves ?? [];
        shotKills.value = stream.shotKills ?? [];
        damageStats.value = stream.damageStats ?? [];
        chatMessages.value = stream.chatMessages ?? [];
        achievements.value = stream.achievements ?? [];
        arenaPlayers.value = stream.arenaPlayers ?? [];
        weatherTransitions.value = stream.weatherTransitions ?? [];
        weatherNotifications.value = stream.weatherNotifications ?? [];
        // The nested BattleLogic task decoder is pinned per client version;
        // older operations fall back to the settled BattleResults task list
        // (approximate timeline, see battleTasksFromResults).
        battleTasks.value =
          stream.battleTasks && stream.battleTasks.length > 0
            ? stream.battleTasks
            : battleTasksFromResults(stream.battleResults ?? null);
        consumableUses.value = stream.consumableUses ?? [];
        allyBuilds.value = stream.allyBuilds ?? [];
        // Per-player hull variants (event ships, entityShipVariant.ts):
        // resolve every ally's actual hull off the ship's GameParams slice
        // (fire-and-forget, one fetch per shipId) — the tooltip, the
        // post-battle card and the self detection ring read the registry.
        registerEntityShipVariants(
          allyBuilds.value,
          openReplayInstallPath.value,
          openReplayBranch.value,
        );
        let maxT = 0;
        for (const tr of stream.trajectories) {
          for (const s of tr.samples) if (s.time > maxT) maxT = s.time;
        }
        duration.value = maxT;
      },
    });

    /** Format a match duration (seconds) as M:SS or H:MM:SS. */
    function formatDuration(sec: number): string {
      if (!sec || sec <= 0) return "—";
      const s = Math.round(sec);
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const ss = s % 60;
      const pad = (n: number) => String(n).padStart(2, "0");
      return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
    }

    /** Human-sent chat count — gates the header pill. System rows
     *  (playerId ≤ 0 — the client itself ignores those) don't count; the
     *  row join itself lives in ChatLogPanel. */
    const chatCount = computed(
      () => chatMessages.value.filter((c) => c.playerId > 0).length,
    );

    /** Does ANY viewable results data exist for the current selection? The
     *  pill's danger face reads it (and the window body derives its data
     *  states from the same two sources), and the pill NEVER waits on the
     *  decode — see features/replay/resultsPill's module docs. A pending or
     *  stalled packet-stream read (the ipc wedge class useReplayPositions'
     *  watchdog bounds) may only steer the pill to the danger face while
     *  nothing landed, never to a spinner: the WINDOW owns the pending
     *  state (2026-11-12 user report: "还在转圈"). */
    const resultsPillHasData = computed(
      // Truthiness ON PURPOSE: the battle-results payload and the trajectory
      // stream are the window body's own content gate, so a malformed
      // replay's empty-string battleResults must count as absent here
      // exactly as it does there.
      () => battleResults.value || trajectories.value.length > 0,
    );

    /** The 战后统计 pill's face — 'open' from the moment a replay is open
     *  (the pill is the window's ONLY entry point and never spins),
     *  'failed' only while the decode failed AND nothing landed. */
    const resultsFace = computed(() =>
      resultsPillFace({
        failed: trajectoryError.value !== null,
        hasData: Boolean(resultsPillHasData.value),
      }),
    );

    /** The results window's body: the decoded full/fallback panel, the
     *  window's OWN pending wait, the decode failure, or the empty note —
     *  swapped reactively as the decode lands (resultsWindowBody pins the
     *  order: data first). */
    const resultsBody = computed(() =>
      resultsWindowBody({
        hasBattleResults: Boolean(battleResults.value),
        hasTrajectories: trajectories.value.length > 0,
        loading: resultsLoading.value,
        failed: trajectoryError.value !== null,
      }),
    );

    /** The packet-stream read's coarse state, published on the meta header as
     *  `data-replay-decode` — the e2e/visual harnesses' settle hook. The old
     *  `.replay-view__results--loading` class used to serve that role, but
     *  the pill never spins now (the window owns the pending state), so the
     *  scripts wait on this attribute instead of a pill face that no longer
     *  exists. 'failed' is exposed too: a harness asserting 'settled' after a
     *  broken fixture should time out on the decoder's own error instead of
     *  blaming the page. */
    const decodeState = computed<"pending" | "failed" | "settled">(() =>
      resultsLoading.value
        ? "pending"
        : trajectoryError.value !== null
          ? "failed"
          : "settled",
    );

    const refreshing = ref(false);
    async function onRefresh() {
      refreshing.value = true;
      try {
        await reload();
      } finally {
        refreshing.value = false;
      }
    }

    /** Restart the rail's card paging. The page count only ever grows by
     *  scrolling, so a filter/sort/reload (which swaps the whole visible
     *  array) rewinds it — a narrowing filter must not leave the rail
     *  holding the cards an earlier, wider page had already materialized. */
    function resetCardPage() {
      cardPage.value = REPLAY_CARD_PAGE;
    }

    /** Open a card's replay — the phone layout also raises the detail sheet
     *  (desktop keeps the inline pane). ONE handler shared by every card:
     *  a per-card closure would break the card component's prop comparison
     *  and re-render the card on every parent render, which is exactly the
     *  cost the component split removed. */
    function openCard(path: string) {
      void parser.open(path);
      if (phoneLayout.value) detailSheetOpen.value = true;
    }

    return () => {
      // ── the master column: the roster ─────────────────────────────
      // HkMasterDetail owns the column shell (the 320px track, the
      // hairline, the surface tint, the clip and the internal scroller),
      // and its shell is a flex column — exactly the head-over-rail
      // chain this slot renders, so the slot ships those two children
      // alone (no wrapper element of its own).
      const listColumn = (
        <>
          <div class="replay-view__list-head">
            <div class="replay-view__list-head-row">
              <h2 class="replay-view__list-title">{t("replay.list.title")}</h2>
              <span class="replay-view__list-head-actions">
                {/* The filter trigger leads the action row (the funnel, left
                    of the open-external picker); it renders whenever ANYTHING
                    can be filtered — external picks included — so a
                    persisted selection is always inspectable and clearable;
                    gated on the scanned list alone it would dead-end the
                    no-match state below. */}
                {scannedReplays.value.length + parser.external.value.length > 0 ? (
                  <ReplayListFilter
                    modeOptions={listFilter.modeOptions.value}
                    selectedModes={listFilter.selectedModes.value}
                    sortDir={listFilter.sortDir.value}
                    onUpdate:selectedModes={(s: Set<string>) => (listFilter.selectedModes.value = s)}
                    onUpdate:sortDir={(d: ReplaySortDir) => (listFilter.sortDir.value = d)}
                    dateFrom={listFilter.dateFrom.value}
                    dateTo={listFilter.dateTo.value}
                    onUpdate:dateFrom={(v: string | null) => (listFilter.dateFrom.value = v)}
                    onUpdate:dateTo={(v: string | null) => (listFilter.dateTo.value = v)}
                    selectedClient={listFilter.selectedClient.value}
                    clientOptions={clientOptions.value}
                    onUpdate:selectedClient={(v: string) => (listFilter.selectedClient.value = v)}
                    selectedPlayer={listFilter.selectedPlayer.value}
                    onUpdate:selectedPlayer={(v: string) => (listFilter.selectedPlayer.value = v)}
                  />
                ) : null}
                {isMobileApp() ? (
                  <>
                    {/* Phone build: the native pick dialog is unavailable
                        (pick_replay_files errors on mobile) — the HTML file
                        input takes over. */}
                    <HkButton
                      size="sm"
                      variant="ghost"
                      loading={importing.value}
                      onClick={onPickFiles}
                      ariaLabel={t("replay.acquire.pickFiles")}
                    >
                      <FileUp size={14} />
                    </HkButton>
                  </>
                ) : (
                  <HkButton
                    size="sm"
                    variant="ghost"
                    loading={openingExternal.value}
                    onClick={() => void onOpenExternal()}
                    ariaLabel={t("replay.list.openExternal")}
                  >
                    <FolderOpen size={14} />
                  </HkButton>
                )}
                <HkButton
                  size="sm"
                  variant="ghost"
                  disabled={(!hasClient.value && !isMobileApp()) || refreshing.value}
                  loading={refreshing.value}
                  onClick={() => void onRefresh()}
                  ariaLabel={t("replay.refresh")}
                >
                  <RefreshCw size={14} />
                </HkButton>
              </span>
            </div>

            {/* The rail scans EVERY detected client (no active-install
                scoping — the sidebar footer's picker decides what the other
                data reads follow, not what is listed here). No detected
                install means nothing to scan on desktop; the phone build
                reads its managed import dir instead. */}
            {!hasClient.value && !isMobileApp() ? (
              <p class="replay-view__no-client">{t("replay.list.noClient")}</p>
            ) : null}

            {/* The count stays scoped to the scanned list (externals are
                session-temporary picks), even though the filter above also
                applies to them. */}
            {scannedReplays.value.length > 0 ? (
              <span class="replay-view__count">
                {listFilter.filterActive.value
                  ? t("replay.list.countFiltered", {
                      n: listFilter.visibleList.value.length,
                      total: scannedReplays.value.length,
                    })
                  : t("replay.list.count", { n: scannedReplays.value.length })}
                {/* Which servers the visible replays come from, with counts
                    — the at-a-glance "is every client's history in here"
                    answer the per-card tags give one entry at a time. */}
                {serverBreakdown.value.length > 0 ? (
                  <span class="replay-view__count-servers">
                    {serverBreakdown.value.map((s) => (
                      <span key={s.tag} class="replay-view__count-server">
                        <AppTag tone="default">{s.tag}</AppTag>
                        {s.count}
                      </span>
                    ))}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>

          {/* Rail scroller: the hikari container owns the scrollbar
              (auto-hiding overlay track over the rail's right edge); the
              cards and empty states scroll inside its viewport. */}
          <HkScrollContainer class="replay-view__list-scroll">
            <div class="replay-view__list-scroll__inner">
              {parser.external.value.length === 0 && scannedReplays.value.length === 0 ? (
                isMobileApp() ? (
                  /* Phone build's prominent acquisition empty state: pick
                      local .wowsreplay files. */
                  <div class="replay-view__acquire">
                    <p class="replay-view__acquire-title">{t("replay.acquire.emptyTitle")}</p>
                    <p class="replay-view__acquire-hint">{t("replay.acquire.emptyHint")}</p>
                    <div class="replay-view__acquire-actions">
                      <HkButton
                        variant="primary"
                        loading={importing.value}
                        onClick={onPickFiles}
                      >
                        <FileUp size={15} />
                        {t("replay.acquire.pickFiles")}
                      </HkButton>
                    </div>
                  </div>
                ) : !hasClient.value ? (
                  <p class="replay-view__empty">{t("replay.list.noClient")}</p>
                ) : (
                  <p class="replay-view__empty">{t("replay.list.empty")}</p>
                )
              ) : listFilter.visibleExternal.value.length === 0 &&
                  listFilter.visibleList.value.length === 0 ? (
                /* Everything is filtered out — the strip above stays reachable
                   so the state is self-explanatory (and clearable). */
                <p class="replay-view__empty">{t("replay.filter.noMatch")}</p>
              ) : (
                <>
                  <ul class="replay-view__items">
                    {/* Manually picked files (session-temporary) stay pinned
                        above the scanned list; the filter and the sort apply to
                        both blocks independently. Only the cards the current
                        page covers are built (see railCards), and each card is
                        its OWN component — the `active` flag changes for two
                        cards on a click, so only those two re-render. */}
                    {shownCards.value.map(({ r, external }) => (
                      <ReplayCard
                        key={external ? `ext_${r.path}` : r.path}
                        replay={r}
                        external={external}
                        active={parser.selectedPath.value === r.path}
                        onOpen={openCard}
                        onClose={onCloseExternal}
                      />
                    ))}
                  </ul>
                  {/* Rail tail sentinel: the next page appends when this
                      reaches the viewport (one 1px, non-scrolling line — the
                      observer needs a laid-out box, and the height keeps it
                      measurable on every engine). */}
                  {hasMoreCards.value ? (
                    <div
                      ref={railEnd}
                      class="replay-view__list-end"
                      style={{ height: "1px" }}
                      aria-hidden="true"
                    />
                  ) : null}
                </>
              )}
            </div>
          </HkScrollContainer>
        </>
      );

      // ── the detail column: the selected battle ─────────────────────
      // The component's detail region is chrome-less and scrolls
      // internally, so the slot ships the content itself: the map, the
      // meta row and the two reading windows. `detailOpen` false is the
      // component's own empty state (same sentence this view's
      // placeholder used to say).
      const detailColumn = parser.current.value ? (
        <div class="replay-view__content">
          {parser.error.value ? (
            <ErrorCard error={parser.error.value} />
          ) : null}
          {/* data-replay-decode is the e2e/visual harnesses' settle
              hook (pending/settled/failed): the results pill has no
              spinner face left to poll, see decodeState. */}
          <header class="replay-view__meta" data-replay-decode={decodeState.value}>
            {/* The map as a jump tag (shared with the live head): hover
                previews the map's bundled minimap, click opens the map's
                tactical board — see MapNameTag. */}
            <MapNameTag class="replay-view__map" spaceId={parser.current.value.mapName} lang={mapLang.value} />
            <span class="replay-view__meta-item">
              {formatDateTime(parser.current.value.dateTime)}
            </span>
            {parser.current.value.matchGroup ? (
              <HkTag
                size="sm"
                // Raw mode hex → the standard soft recipe over the color
                // (the single helper every raw-color tag site calls).
                style={hkTagTintStyle(
                  (spawnSymmetryOperation.value
                    ? // Decode-time refinement: the spawn probe
                      // promoted a plain-co-op descriptor label to
                      // 行动 (see spawnSymmetryOperation above).
                      modeColorOfKey("operation")
                    : modeColor(
                        parser.current.value.matchGroup,
                        parser.current.value.scenario,
                        parser.current.value.eventType,
                        parser.current.value.botCount ?? 0,
                        parser.current.value.scriptedUnitCount ?? 0,
                        hasSingleTeamRoster(parser.current.value.vehicles),
                      )).color,
                )}
              >
                {spawnSymmetryOperation.value
                  ? modeLabelOfKey("operation")
                  : modeLabel(
                      parser.current.value.matchGroup,
                      parser.current.value.scenario,
                      parser.current.value.eventType,
                      parser.current.value.botCount ?? 0,
                      parser.current.value.scriptedUnitCount ?? 0,
                      hasSingleTeamRoster(parser.current.value.vehicles),
                    )}
              </HkTag>
            ) : null}
            <HkTag variant="primary" size="sm">
              {formatPlayerCount(parser.current.value.vehicles, isOperation.value)}
            </HkTag>
            {duration.value > 0 ? (
              <span class="replay-view__meta-item">
                {t("replay.duration")}: <strong>{formatDuration(duration.value)}</strong>
              </span>
            ) : null}
            {/* 战后统计 — the post-battle window's ONLY entry
                point, so it is interactive from the moment a
                replay is open: NO loading face (its spinner used
                to block the very window the wait belongs to —
                2026-11-12 report; features/replay/resultsPill
                carries the contract). The window itself owns the
                pending body (see the HkModal below). The danger
                face survives a failed decode with nothing to
                open: stay mounted non-interactive, hint = the
                watchdog/decode error (the map-area ErrorCard
                alone is easy to miss, and a vanished pill read
                as "still spinning" — 2026-11-13 report). */}
            {resultsFace.value === "failed" ? (
              /* The danger face stays a NON-interactive tag: class and
                  data-hint ride Vue's attr fallthrough onto the HkTag span
                  (single root, fallthrough intact). */
              <HkTag
                class="replay-view__results replay-view__results--failed"
                variant="danger"
                size="sm"
                data-hint={trajectoryError.value || undefined}
              >
                {t("replay.results")}
              </HkTag>
            ) : (
              /* The open face is the standard ghost xs HkButton (2026-12-13
                  user direction: these three are JUMP actions, so they are
                  normal-volume buttons — the accent-tinted tag in a bare
                  wrapper from the previous wave retired here, and the
                  tint moves to hikari's ghost voice). The host class hook
                  stays on the button root via fallthrough. */
              <HkButton
                variant="ghost"
                size="xs"
                class="replay-view__results"
                onClick={() => (showResults.value = !showResults.value)}
              >
                {t("replay.results")}
              </HkButton>
            )}
            {chatCount.value > 0 ? (
              <HkButton
                variant="ghost"
                size="xs"
                class="replay-view__chat-btn"
                onClick={() => (showChat.value = !showChat.value)}
              >
                {t("replay.chatLog")}
              </HkButton>
            ) : null}
            <HkButton
              variant="ghost"
              size="xs"
              class="replay-view__report-btn"
              onClick={() => (showReport.value ? closeStaticReport() : void openStaticReport())}
            >
              {t("replay.report.title")}
            </HkButton>
            {/* The reveal shortcut — the meta row's LAST inline
                item (it used to float over the content corner):
                transparent ghost icon button that shows the replay
                file pre-selected in the OS file manager. The hover
                hint rides the delegated data-hint channel as a
                card — the label as the head, the replay's
                install-relative path as the identity line (see
                revealRelPath); a native title attribute would trip
                nativeTitlePolicy fence. Desktop app only — phones
                have no file manager and a plain browser tab has no
                such command. */}
            {isNative() && !isMobileApp() && parser.current.value.path ? (
              <button
                type="button"
                class="replay-view__reveal"
                data-hint-card={JSON.stringify({
                  title: t("replay.reveal.tip"),
                  subtitle: revealRelPath.value,
                })}
                aria-label={t("replay.reveal.tip")}
                onClick={onRevealReplay}
              >
                <FolderSearch size={14} />
              </button>
            ) : null}
          </header>
          {/* The 战后统计 as a first-class hikari window (2026-11-03): HkModal
              owns the chrome/motion — previously the hand-rolled
              .replay-view__modal overlay that popped in unanimated. The
              WINDOW OWNS THE PENDING STATE (2026-11-12): the meta-row pill
              never spins, so it opens this window the moment a replay is
              open and the body carries the wait — spinner + replay.loading
              while the packet decode runs, swapped reactively (same render
              flush) to the decoded full/fallback panel the moment the
              stream lands. A failed/stalled decode (useReplayPositions'
              watchdog) explains itself in the body instead of leaving an
              empty window; resultsPill's resultsWindowBody pins that order
              (data first) and resultsPillFace pins the pill's faces. The
              panel REMAINS mounted through HkModal's leave transition. The
              slot closure re-widens parser.current — re-narrow it locally.
              The body mounts DIRECTLY in HkModal's default slot: HkModal's
              own scroll body owns the scrolling, like the post-battle detail
              windows above (the old nested HkScrollContainer stacked a
              second scroller and its own inner padding on top of HkModal's
              1.5rem gutter, leaving a dead band above the panel's first
              content — 2026-11-07 report; the old mode/map head row retired
              2026-11-07). */}
          <HkModal
            modelValue={showResults.value}
            onUpdate:modelValue={(v: boolean) => (showResults.value = v)}
            title={t("replay.results")}
            width="min(1100px, 94vw)"
            contentClass="replay-view__results-frame"
          >
            {{
              /* Title-bar caveat: only the FALLBACK panel (a replay
                 that ended before the results were recorded) needs
                 it — the full panel IS the final result. While the
                 decode is still pending the body owns the whole
                 pending surface (spinner + replay.loading), so no
                 badge mounts here: one surface per message, no
                 duplicate "parsing" line under the title. The badge
                 rides HkModal's headerActions slot (inline-end of the
                 title bar) with the full sentence as its tooltip — the
                 old subheader band no longer costs the body a row. */
              headerActions:
                !battleResults.value && trajectories.value.length > 0
                  ? () => <ReplayTruncatedBadge />
                  : undefined,
              default: () => {
                // Re-narrow the widened slot closure (see above).
                const cur = parser.current.value;
                if (!cur) return null;
                const body = resultsBody.value;
                const raw = battleResults.value;
                if (body === "panel" && raw) {
                  return (
                    <PostBattlePanel
                      raw={raw}
                      head={{
                        matchGroup: cur.matchGroup,
                        scenario: cur.scenario,
                        eventType: cur.eventType,
                        botCount: cur.botCount ?? null,
                        scriptedUnitCount: cur.scriptedUnitCount ?? null,
                        mapName: cur.mapName,
                        realm: realm.value,
                        gameVersion: gameVersionOf(cur.raw),
                        battleTime: cur.dateTime ? formatDateTime(cur.dateTime) : null,
                        durationSec: duration.value > 0 ? duration.value : null,
                      }}
                      operation={isOperation.value}
                      stream={{
                        trajectories: trajectories.value,
                        recorderVehicleId: recorderVehicleId.value,
                        shotKills: shotKills.value,
                        damageStats: damageStats.value,
                        achievements: achievements.value,
                        arenaPlayers: arenaPlayers.value,
                        shellLaunches: shellLaunches.value,
                        torpedoes: torpedoes.value,
                      }}
                      roster={cur.vehicles}
                      builds={allyBuilds.value}
                      replayPath={cur.path}
                      branch={openReplayBranch.value}
                      onClose={() => (showResults.value = false)}
                    />
                  );
                }
                if (body === "fallback") {
                  return (
                    <PostBattleFallbackPanel
                      vehicles={cur.vehicles}
                      trajectories={trajectories.value}
                      explosions={explosions.value}
                      shotKills={shotKills.value}
                      damageStats={damageStats.value}
                      realm={realm.value}
                      operation={isOperation.value}
                      shipNameOrder={shipNameOrder.value}
                      arenaPlayers={arenaPlayers.value}
                      inferredDeaths={inferredDeaths.value}
                      statsMode={fallbackStatsMode.value}
                      onClose={() => (showResults.value = false)}
                    />
                  );
                }
                if (body === "pending") {
                  return (
                    <div class="replay-view__results-pending">
                      <HkSpinner size="md" tone="current" />
                      <span>{t("replay.loading")}</span>
                    </div>
                  );
                }
                if (body === "error") {
                  /* The standard in-page error card (raw text
                     structured, copyable) — the same surface the
                     replay header's parse error uses. */
                  return (
                    <div class="replay-view__results-error">
                      <ErrorCard error={trajectoryError.value} />
                    </div>
                  );
                }
                /* Settled with nothing to show (an empty/degenerate
                   packet stream): the incomplete-data note. */
                return (
                  <div class="replay-view__results-pending">
                    <span>{t("replay.resultsIncomplete")}</span>
                  </div>
                );
              },
            }}
          </HkModal>

          {/* The 聊天记录 as a first-class hikari window — same migration as
              the 战后统计 (2026-11-03). */}
          <HkModal
            modelValue={showChat.value}
            onUpdate:modelValue={(v: boolean) => (showChat.value = v)}
            title={t("replay.chatLog")}
            width="min(560px, 92vw)"
            contentClass="replay-view__chat-panel"
          >
            {{
              default: () => {
                const cur = parser.current.value;
                if (!cur) return null;
                return chatCount.value > 0 ? (
                  <div class="replay-view__modal-body hk-scroll-pin-host" data-scroll-axis="vertical">
                    <ChatLogPanel
                      events={chatMessages.value}
                      vehicles={cur.vehicles}
                      trajectories={trajectories.value}
                      arenaPlayers={arenaPlayers.value}
                      duration={duration.value}
                      realm={realm.value}
                      branch={openReplayBranch.value}
                      mapApi={mapRef.value}
                    />
                  </div>
                ) : null;
              },
            }}
          </HkModal>

          {/* The AI 战报 as a first-class window (2026-11-03 extraction):
              HkModal owns the chrome/motion (open animation, back guard,
              phone sheet) — previously a hand-rolled .replay-view__modal
              overlay that popped in unanimated. The host keeps ONLY the data
              layer (fetch + stale guard + out-of-band swap watch); the modal
              always mounts so HkModal's leave transition can play. A keyframe
              click is a full jump: the host closes this window, seeks the
              replay and focuses the camera on the analyzed player. */}
          <StaticReportModal
            open={showReport.value}
            report={staticReport.value}
            loading={staticReportLoading.value}
            error={staticReportError.value}
            modelMissing={staticReportModelMissing.value}
            sheet={reportSheet.value}
            events={battleEvents.value}
            onClose={closeStaticReport}
            onSeek={jumpToReportMoment}
            onPick={(entityId) => void openStaticReport(entityId)}
            onRetry={() => void retryStaticReport()}
            onOpenResources={() => void openModelResources()}
          />

          <div class="replay-view__detail">
            <div class="replay-view__map-wrap">
              {trajectoryError.value ? (
                // Hardcoded English on purpose — the trajectory
                // decoder is a power-user diagnostic path without a
                // translation budget (kept verbatim from the old
                // placeholder).
                <div class="replay-view__placeholder">
                  <ErrorCard title="Trajectory decode failed" error={trajectoryError.value} />
                </div>
              ) : updater.portable ? (
                // The portable edition ships no 3D — the
                // holographic map gives way to the install hint.
                <div class="replay-view__placeholder">{t("common.portable3dBlocked")}</div>
              ) : (
                <HolographicMap
                  ref={mapRef}
                  replayPath={parser.current.value.path}
                  trajectories={trajectories.value}
                  shellLaunches={shellLaunches.value}
                  explosions={explosions.value}
                  torpedoes={torpedoes.value}
                  depthCharges={depthCharges.value}
                  planeBombs={planeBombs.value}
                  torpedoSteers={torpedoSteers.value}
                  weaponLocks={weaponLocks.value}
                  battleResults={battleResults.value ?? undefined}
                  replayVersion={replayVersion.value ?? undefined}
                  mapNamePkt={mapNamePkt.value ?? undefined}
                  cameraFrames={cameraFrames.value}
                  netStats={netStats.value}
                  leavesMap={leavesMap.value}
                  cameraModes={cameraModes.value}
                  squadronCreates={squadronCreates.value}
                  squadronPlanes={squadronPlanes.value}
                  minimapSquadronAdds={minimapSquadronAdds.value}
                  minimapSquadronMoves={minimapSquadronMoves.value}
                  minimapSquadronRemoves={minimapSquadronRemoves.value}
                  wards={wards.value}
                  wardRemoves={wardRemoves.value}
                  shotKills={shotKills.value}
                  damageStats={damageStats.value}
                  chatMessages={chatMessages.value}
                  achievements={achievements.value}
                  arenaPlayers={arenaPlayers.value}
                  inferredDeaths={inferredDeaths.value}
                  weatherTransitions={weatherTransitions.value}
                  weatherNotifications={weatherNotifications.value}
                  battleTasks={battleTasks.value}
                  scenario={parser.current.value.scenario ?? ""}
                  consumableUses={consumableUses.value}
                  vehicles={parser.current.value.vehicles}
                  operation={isOperation.value}
                  tutorialPve={isTutorialPve.value}
                  encyclopedia={encyclopedia.byId}
                  mapId={parser.current.value.mapName ?? ""}
                  matchGroup={parser.current.value.matchGroup ?? ""}
                  mapName={parser.current.value.mapName ?? ""}
                  initialTime={initialSeek}
                  initialMinimapZoom={route.query.mm === "1"}
                  realm={realm.value}
                  shipNameOrder={shipNameOrder.value}
                  statsMode={fallbackStatsMode.value}
                  branch={openReplayBranch.value}
                />
              )}
            </div>
          </div>
        </div>
      ) : parser.error.value ? (
        <div class="replay-view__placeholder">
          <ErrorCard error={parser.error.value} />
        </div>
      ) : (
        <div class="replay-view__placeholder">{t("replay.select")}</div>
      );

      // Narrow viewports raise the detail in the component's own window
      // form; that form is chosen by DISMISSAL, so the close channel is
      // bound only where the sheet applies (the component renders its close
      // affordance only for a host that can deselect). Desktop keeps the
      // inline pane with no close chrome.
      return (
        <main class="replay-view">
          <HkMasterDetail
            detailOpen={
              phoneLayout.value ? detailSheetOpen.value : parser.selectedPath.value != null
            }
            detailTitle={t("replay.detail.title")}
            emptyTitle={t("replay.select")}
            listWidth="320px"
            onClose={phoneLayout.value ? () => (detailSheetOpen.value = false) : undefined}
          >
            {{ list: () => [listColumn], detail: () => [detailColumn] }}
          </HkMasterDetail>

          {/* Hidden HTML file picker backing the mobile import action (the
              styled button clicks it). Multi-select replay containers —
              both clients' extensions, from the one shared list.
              Rendered only on the phone build — desktop uses the native
              picker. */}
          {isMobileApp() ? (
            <input
              ref={fileInput}
              type="file"
              multiple
              accept={REPLAY_CONTAINER_ACCEPT}
              class="replay-view__file-input"
              onChange={(e: Event) => void onFilesChosen(e)}
            />
          ) : null}
        </main>
      );
    };
  },
});
