/** Player/clan/ship statistics domain of the WoWSP API client: WG public
 *  API lookups, the ship encyclopedia, per-ship histories, trends and the
 *  ship-data hot-update pack (composed into `api` by client.ts). */
import { transport } from "@/transport";
import { RPC } from "@/rpc";
import type { PrAlgo } from "@/stores/statsPrefs";

/** Mirrors `wowsp_tauri_shared::DogTag` — player's personalized emblem. */
export interface DogTag {
  textureId: number;
  symbolId: number;
  /** ARGB-packed border color (u32). */
  borderColor: number;
  /** ARGB-packed background color (u32). */
  backgroundColor: number;
  backgroundId: number;
}

/** Player stats from the WG public API (mirrors `wowsp_tauri_shared::PlayerStats`). */
export interface PlayerStats {
  accountId: number;
  name: string;
  realm: string;
  battles?: number | null;
  winrate?: number | null;
  hidden: boolean;
  clanTag?: string | null;
  /** Clan id (jump key from a player card to the clan view). */
  clanId?: number | null;
  // ── Deep stats (PvP) ────────────────────────────────────────────────
  avgDamage?: number | null;
  avgXp?: number | null;
  kdRatio?: number | null;
  survivalRate?: number | null;
  hitRate?: number | null;
  pr?: number | null;
  shipsPlayed?: number | null;
  // ── Service record (player level/badge) ─────────────────────────────
  levelingTier?: number | null;
  levelingPoints?: number | null;
  /** WG karma (业力) — the account's net like/report count off the same
   *  answer (account/info statistics.basic on WG, the vortex basic node on
   *  CN). Absent on older cache blobs and hidden CN profiles; consumed by
   *  the nickname-top-right superscript (KarmaSup). */
  karma?: number | null;
  // ── Dog tag (player emblem from Vortex API) ─────────────────────────
  dogTag?: DogTag | null;
  // ── Per-division winrates ───────────────────────────────────────────
  soloWr?: number | null;
  div2Wr?: number | null;
  div3Wr?: number | null;
  /** Battle counts behind each division winrate (the split tooltips).
   *  Absent on cache files written before these fields existed. */
  soloBattles?: number | null;
  div2Battles?: number | null;
  div3Battles?: number | null;
  /** Kills / deaths over the randoms solo split (frags / (battles −
   *  survived) — the game's own K/D caliber); null when the split or its
   *  frags/survival detail is absent (CN answers null). */
  soloKdRatio?: number | null;
  // ── Ranked (排位) career stats ──────────────────────────────────────
  /** Career ranked battles; null = never played ranked / hidden. Absent
   *  on cache files written before these fields existed. Consumed by the
   *  roster stats-source mode selector (utils/statView). */
  rankedBattles?: number | null;
  rankedWinrate?: number | null;
  rankedAvgDamage?: number | null;
  rankedPr?: number | null;
  /** Kills / deaths over the ranked career (Σfrags / Σdeaths across the
   *  splits); null = never played ranked / hidden. */
  rankedKdRatio?: number | null;
  // ── Global (全局 = randoms + ranked merged) career stats ────────────
  /** Combined career battles (randoms + ranked); equals `battles` for an
   *  account that never played ranked. Absent on cache files written
   *  before these fields existed. */
  globalBattles?: number | null;
  globalWinrate?: number | null;
  globalAvgDamage?: number | null;
  globalPr?: number | null;
  /** Kills / deaths over the merged careers (Σfrags / Σdeaths across both
   *  modes — never a mean of the modes' own ratios). */
  globalKdRatio?: number | null;
  /** Unix time of the account's last finished battle — the backend's
   *  same-name cross-realm arbiter (see `crossRealm` on
   *  `lookupPlayersStatsBatch`). Absent on older cache files. */
  lastBattleTime?: number | null;
}

/** Player-name autocomplete item (WG account/list). Mirrors `wowsp_tauri_shared::PlayerSuggestion`. */
export interface PlayerSuggestion {
  accountId: number;
  nickname: string;
}

/** 空中小人/水下小人 composition verdict for one player (Tab overlay seals).
 *  Mirrors `wowsp_tauri_shared::PlayerComposition`; the thresholds (career
 *  battles > 200, class share > 20%, veteran tier > 50%) are enforced
 *  backend-side. A veteran flag implies its base flag. */
export interface PlayerComposition {
  air: boolean;
  sub: boolean;
  airVeteran: boolean;
  subVeteran: boolean;
}

/** Clan autocomplete item (WG clans/list). Mirrors `wowsp_tauri_shared::ClanSuggestion`. */
export interface ClanSuggestion {
  clanId: number;
  tag: string;
  name: string;
  membersCount?: number | null;
}

/** Per-member PvP summary inside a clan roster. Mirrors `wowsp_tauri_shared::ClanMemberStats`. */
export interface ClanMemberStats {
  battles?: number | null;
  wins?: number | null;
  winrate?: number | null;
  avgDamage?: number | null;
  /** Community PR proxy (same formula as the player card). */
  pr?: number | null;
  avgXp?: number | null;
  kdRatio?: number | null;
  survivalRate?: number | null;
  hidden: boolean;
}

/** One clan member (roster row). Mirrors `wowsp_tauri_shared::ClanMember`. */
export interface ClanMember {
  accountId: number;
  name: string;
  /** WG role key (commander / executive_officer / private / …). */
  role: string;
  joinedAt?: number | null;
  stats: ClanMemberStats;
}

/** Clan overview + roster with per-member stats. Mirrors `wowsp_tauri_shared::ClanInfo`. */
export interface ClanInfo {
  clanId: number;
  tag: string;
  name: string;
  realm: string;
  description?: string | null;
  membersCount: number;
  createdAt?: number | null;
  members: ClanMember[];
  totalBattles: number;
  totalWins: number;
  winrate: number;
  avgDamage: number;
  /** Mean PR proxy across visible members that have one. */
  avgPr?: number | null;
  hiddenCount: number;
}

/** Mirrors `wowsp_tauri_shared::GameVersionInfo`. */
export interface GameVersionInfo {
  gameVersion: string;
  shipsTotal: number;
  timestamp: number;
}

/** Mirrors `wowsp_tauri_shared::ShipInfo`. */
export interface ShipImages {
  small: string;
  medium: string;
  large: string;
  contour: string;
}

export interface ShipInfo {
  shipId: number;
  name: string;
  tier: number;
  type: string;
  nation: string;
  isPremium: boolean;
  isSpecial: boolean;
  description: string;
  gameVersion: string;
  defaultProfile: unknown;
  images: ShipImages;
}

/** One Modernization entity's price record (from GameParams via
 *  get_upgrade_prices). `cost` is credits. */
export interface UpgradePrice {
  name: string;
  cost?: number;
  group?: string;
  index?: string;
}

/** Mirrors `wowsp_tauri_shared::PlayerShipStats`. */
export interface PlayerShipStats {
  shipId: number;
  name: string;
  battles: number;
  wins: number;
  damageCaused: number;
  frags: number;
  survivedBattles: number;
  winrate: number;
  avgDamage: number;
  lastBattleTime: number;
  /** Winrate-only PR proxy for this ship (same anchors as the account PR).
   *  Absent on caches written before the field existed. */
  pr?: number | null;
  /** Average XP per battle (null when the realm API doesn't serve xp). */
  avgXp?: number | null;
  /** Per-mode breakdown (random solo/div2/div3, co-op, ranked). Null when
   *  the realm API doesn't serve battle-type splits. */
  modes?: ShipModeBreakdown | null;
}

/** One battle-type bucket of a per-ship mode breakdown. Mirrors
 *  `wowsp_tauri_shared::ShipModeStats`. */
export interface ShipModeStats {
  battles: number;
  wins: number;
  damageCaused: number;
  frags: number;
  survivedBattles: number;
  winrate: number;
  avgDamage: number;
}

/** Per-mode breakdown of a ship's stats. Mirrors
 *  `wowsp_tauri_shared::ShipModeBreakdown`. */
export interface ShipModeBreakdown {
  solo: ShipModeStats | null;
  div2: ShipModeStats | null;
  div3: ShipModeStats | null;
  coop: ShipModeStats | null;
  ranked: ShipModeStats | null;
}

/** One ship's career counters in a single battle type — the answer of
 *  `lookupPlayerShipModeStats`. Mirrors
 *  `wowsp_tauri_shared::ShipModeCareerRow`. */
export interface ShipModeCareerRow {
  shipId: number;
  battles: number;
  damageCaused: number;
  frags: number;
  /** Wins in the same bucket (lets the caller derive the historical PR on
   *  the scale the roster uses — reference only, never a tone input). */
  wins: number;
}

/** Server-wide per-ship averages from the wows-numbers expected-values
 *  dataset. Mirrors `wowsp_tauri_shared::ShipServerStats`. */
export interface ShipServerStats {
  shipId: number;
  /** Mean damage per battle across the server sample. */
  avgDamage: number;
  /** Mean frags per battle. */
  avgFrags: number;
  /** Mean win rate, in percent. */
  winrate: number;
  /** Unix seconds the source dataset was generated. */
  generatedAt: number;
  /** True when served from the on-disk cache without a network fetch. */
  fromCache: boolean;
}

/** Mirrors `wowsp_tauri_shared::ShipCareerTotals` — the monotonic subset of
 *  PlayerShipStats stored in the per-ship history. */
export interface ShipCareerTotals {
  shipId: number;
  battles: number;
  wins: number;
  damageCaused: number;
  frags: number;
  survivedBattles: number;
  lastBattleTime: number;
}

/** Mirrors `wowsp_tauri_shared::ShipStatsHistoryPoint`. */
export interface ShipStatsHistoryPoint {
  timestamp: number;
  ships: ShipCareerTotals[];
}

/** One ship's row of the wows-numbers expected-values table — the server
 *  averages the PR trend derivation weighs the cached per-ship history's
 *  interval deltas against. Mirrors `wowsp_tauri_shared::ExpectedPrEntry`. */
export interface ExpectedPrEntry {
  shipId: number;
  /** Mean damage per battle across the server sample. */
  avgDamage: number;
  /** Mean frags per battle. */
  avgFrags: number;
  /** Mean win rate, in percent. */
  winrate: number;
}

/** Streaming progress for one per-ship fetch source — mirrors
 *  `commands::ship_stats::ShipStatsProgress` (event
 *  `wowsp://ship-stats-progress`). `source` names the transport
 *  (`"vortex:pvp"`, `"official"`, …); `rows` rides `phase: "partial"`
 *  only. */
export interface ShipStatsProgress {
  realm: string;
  accountId: number;
  phase: "partial" | "slow" | "done" | "aborted";
  source: string;
  rows?: PlayerShipStats[] | null;
}

/** One settled slot of a CN roster batch on the progress stream — mirrors
 *  commands::wg_api::RosterStatsProgress (event
 *  `wowsp://roster-stats-progress`). `stats` is EXACTLY the row the batch
 *  answer array carries for `name` (already PR-algo shaped; null = settled
 *  not-found), so a listener-applied row and the resolve-applied row are
 *  interchangeable; `algo` is the PR algorithm the batch ran under, so a
 *  mid-flight pref flip can refuse the stale caliber. Only the CN arm
 *  resolves per-name — events arrive for CN batches only. */
export interface RosterStatsProgress {
  realm: string;
  name: string;
  algo: string;
  stats: PlayerStats | null;
}

/** Mirrors `wowsp_tauri_shared::StatsSnapshot`. */
export interface StatsSnapshot {
  timestamp: number;
  gameVersion: string;
  battles: number;
  wins: number;
  winrate: number;
  avgDamage: number;
  pr?: number | null;
}

/** One catalogue row of the disclosed upstream host table — mirrors
 *  `commands::upstream_health::CatalogueEntry`. `purpose` is an i18n key
 *  suffix under `upstream.purpose.*`; `kind: "stats"` rows are the ones
 *  whose transport outcomes get recorded. */
export interface UpstreamHostEntry {
  id: string;
  host: string;
  purpose: string;
  realms: string[];
  kind: string;
}

/** Per-host rolling transport outcome — mirrors
 *  `commands::upstream_health::HostHealth`. */
export interface UpstreamHostHealth {
  consecutiveFailures: number;
  lastSuccessTs?: number | null;
  lastFailureTs?: number | null;
  lastError?: string | null;
  /** Wall time of the most recent recorded success (the slow-proxy
   *  disclosure renders it; null until the first success). */
  lastElapsedMs?: number | null;
}

/** Mirrors `commands::upstream_health::UpstreamHostReport` (catalogue +
 *  health joined). */
export interface UpstreamHostReport extends UpstreamHostEntry, UpstreamHostHealth {
  recorded: boolean;
}

/** Mirrors `wowsp_tauri_shared::TrendBucket`. */
export interface TrendBucket {
  version: string;
  startTime: number;
  endTime: number;
  snapshotCount: number;
  battleDelta: number;
  winrateAvg: number;
  winrateMin: number;
  winrateMax: number;
  avgDamage: number;
  prAvg?: number | null;
}

/** Mirrors `wowsp_tauri_shared::PatchNote`. */
export interface PatchNote {
  version: string;
  date: string;
  shipIds: number[];
  summary: string;
  changes: string[];
}

/** Mirrors `wowsp_tauri_shared::TrendResult`. */
export interface TrendResult {
  accountId: number;
  realm: string;
  buckets: TrendBucket[];
  patches: PatchNote[];
}

/** Mirrors `wowsp_tauri_shared::CommunityTrend`. */
export interface CommunityTrend {
  available: boolean;
  shipId: number;
  buckets: TrendBucket[];
}

/** Mirrors `commands::ranked::RankedLeagueTiers` — one league's ship-tier
 *  window inside a season (Gold X+, Silver VIII–IX, Bronze VI–VII …). The
 *  season modal's league filter maps a pick onto this range. */
export interface RankedLeagueTiers {
  /** 1 = Gold, 2 = Silver, 3 = Bronze. */
  league: number;
  minTier: number;
  maxTier: number;
}

/** Mirrors `commands::ranked::RankedSeasonStats` (packages/app/tauri/src/
 *  commands/ranked.rs) — a player's ranked stats for a single season. The
 *  metadata fields (dates, league windows) are absent on responses served
 *  before they existed and stay null/empty when the upstream metadata was
 *  unavailable (the CN arm's best-effort fetch). */
export interface RankedSeasonStats {
  seasonId: number;
  seasonName: string;
  battles: number;
  wins: number;
  losses: number;
  damageDealt: number;
  frags: number;
  maxDamage: number;
  maxXp: number;
  survivedBattles: number;
  planesKilled: number;
  currentRank: number | null;
  bestRank: number | null;
  /** League number of the best rank (1 = Gold, 2 = Silver, 3 = Bronze) —
   *  the localization key the rank display renders from. */
  bestLeague?: number | null;
  bestRankDisplay: string | null;
  /** Season run window (unix seconds) from the seasons/info metadata. */
  startAt?: number | null;
  finishAt?: number | null;
  /** League→tier windows of this season (empty when metadata is missing). */
  leagues?: RankedLeagueTiers[];
}

/** One battle-mode slice of a ship's season (mirrors
 *  `commands::ranked::RankedShipModeSplit`). */
export interface RankedShipModeSplit {
  battles: number;
  wins: number;
}

/** Mirrors `commands::ranked::RankedShipSeasonStats` — one ship's ranked
 *  stats in one season (the season modal's ship-table row). The
 *  rank_solo/div2/div3 mode nodes arrive merged into the totals, with the
 *  per-mode splits alongside (`div2`/`div3` are null unless actually
 *  played). */
export interface RankedShipSeasonStats {
  shipId: number;
  seasonId: number;
  battles: number;
  wins: number;
  losses: number;
  damageDealt: number;
  frags: number;
  survivedBattles: number;
  planesKilled: number;
  xp: number;
  maxDamage: number;
  maxXp: number;
  solo: RankedShipModeSplit;
  div2: RankedShipModeSplit | null;
  div3: RankedShipModeSplit | null;
}

export const statsApi = {
  /** Player stats lookup. `prAlgo` picks the PR formula ("winrate" =
   *  ApeRadar weighted winrate, "expected" = wows-numbers expected values);
   *  omitted → the backend's zero-cost default. Forward it only while the
   *  PR rating is enabled (see stores/statsPrefs prAlgoForRequest). */
  lookupPlayerStats: (name: string, realm: string, prAlgo?: PrAlgo) =>
    transport.invoke<PlayerStats>(RPC.lookup_player_stats, {
      name,
      realm,
      prAlgo: prAlgo ?? null,
    }),
  /** Batch roster lookup: one entry per input name, in order; null = not
   *  found / lookup failed (the panel renders that as "no data"). Skips the
   *  per-player Vortex dog-tag call — roster cards show WR/PR only.
   *  `prAlgo` as in lookupPlayerStats. `crossRealm` enables the backend's
   *  cross-server Clan-Battles pass (names the home realm cannot explain
   *  are probed on the other WG clusters; adopted entries carry their true
   *  realm in `PlayerStats.realm`). */
  lookupPlayersStatsBatch: (
    names: string[],
    /** Each name's KNOWN account id, index-aligned with `names` (null =
     *  unknown). The live roster's records already carry every player's
     *  account id, so supplying it lets the backend answer a whole chunk
     *  with ONE account/info sweep instead of one account/list per
     *  nickname — the only shape that fits Lesta's 10 requests/second
     *  per-IP budget (a nickname-only roster bursts past it and the
     *  rejections blank entire chunks). Null (or a null slot) asks for
     *  the nickname path. */
    ids: (number | null)[] | null,
    realm: string,
    prAlgo?: PrAlgo,
    crossRealm?: boolean,
  ) =>
    transport.invoke<(PlayerStats | null)[]>(RPC.lookup_players_stats_batch, {
      names,
      // Always present: the frozen wire contract carries the key either as
      // the index-aligned array or as an explicit null (the name-only path).
      ids: ids ?? null,
      realm,
      prAlgo: prAlgo ?? null,
      crossRealm: crossRealm ?? null,
    }),
  /** Wipe the process-lifetime roster stats cache (the live panel's
   *  manual "refresh stats" button): the next batch is a true
   *  from-scratch request. */
  clearRosterStatsCache: () => transport.invoke<null>(RPC.clear_roster_stats_cache),
  /** Composition-seal verdicts (Tab overlay seals): one entry per input
   *  name, in order; null = not found / hidden profile / insufficient data
   *  / that player's lookup failed (the backend degrades per-name failures
   *  instead of failing the whole batch). */
  lookupPlayersComposition: (names: string[], realm: string) =>
    transport.invoke<(PlayerComposition | null)[]>(RPC.lookup_players_composition, {
      names,
      realm,
    }),
  /** Live player autocomplete (nickname substring or numeric UID). */
  suggestPlayers: (search: string, realm: string) =>
    transport.invoke<PlayerSuggestion[]>(RPC.suggest_players, { search, realm }),
  /** Live clan autocomplete (tag/name substring or numeric clan id). */
  suggestClans: (search: string, realm: string) =>
    transport.invoke<ClanSuggestion[]>(RPC.suggest_clans, { search, realm }),
  /** Clan overview + roster (members' names/stats resolved server-side).
   *  `prAlgo` as in lookupPlayerStats — under "expected" the roster answers
   *  member PR=null (per-member aggregation is too costly server-side; the
   *  roster renders "—" for it). */
  lookupClanInfo: (clanId: number, realm: string, prAlgo?: PrAlgo) =>
    transport.invoke<ClanInfo>(RPC.lookup_clan_info, { clanId, realm, prAlgo: prAlgo ?? null }),
  getGameVersion: () => transport.invoke<GameVersionInfo>(RPC.get_game_version),
  getShipEncyclopedia: (realm: string, forceRefresh: boolean, language?: string) =>
    transport.invoke<ShipInfo[]>(RPC.get_ship_encyclopedia, { realm, forceRefresh, language }),
  /** Per-ship stats list. `prAlgo` as in lookupPlayerStats. `sessionCache`
   *  opts into the backend's shared per-ship source (process-lifetime
   *  read-through cache; the single-flight applies to every caller) — the
   *  roster surfaces in BOTH windows pass it so they share one WG request
   *  per player; the per-ship detail panel keeps the default always-fresh
   *  contract. */
  lookupPlayerShipStats: (
    accountId: number,
    realm: string,
    prAlgo?: PrAlgo,
    sessionCache?: boolean,
  ) =>
    transport.invoke<PlayerShipStats[]>(RPC.lookup_player_ship_stats, {
      accountId,
      realm,
      prAlgo: prAlgo ?? null,
      sessionCache: sessionCache ?? null,
    }),
  /** One battle type's per-ship career counters (`mode` = the kudos modes
   *  "pvp" / "ranked" / "cooperative") — the lean read the post-battle
   *  kudos baseline uses: one upstream document for random battles (`pvp`),
   *  three for ranked, one for co-op (`pve`), with no racer, cache or
   *  history write. Fresh on every call by design. */
  lookupPlayerShipModeStats: (
    accountId: number,
    realm: string,
    mode: "pvp" | "ranked" | "cooperative",
  ) =>
    transport.invoke<ShipModeCareerRow[]>(RPC.lookup_player_ship_mode_stats, {
      accountId,
      realm,
      mode,
    }),
  /** Per-ship history points — baselines for "recent N days" deltas. */
  readShipStatsHistory: (accountId: number, realm: string) =>
    transport.invoke<ShipStatsHistoryPoint[]>(RPC.read_ship_stats_history, { accountId, realm }),
  /** Streaming progress for per-ship fetches (commands/ship_stats.rs's
   *  `wowsp://ship-stats-progress`): "slow" marks a source streaming past
   *  15s still flowing — the degraded-loading chip; "partial" carries
   *  enriched rows for the table to fill with mid-flight; "done"/"aborted"
   *  stand a source down. */
  listenShipStatsProgress: (handler: (progress: ShipStatsProgress) => void) =>
    transport.listen?.<ShipStatsProgress>("wowsp://ship-stats-progress", handler),
  /** Streaming settle events for the CN roster batch (commands/wg_api/
   *  roster.rs's `wowsp://roster-stats-progress`): one tick per settled
   *  slot with its final row, so roster surfaces paint names the moment
   *  they resolve instead of waiting for the whole chunk. The transport's
   *  listen is optional — browser/webMock contexts (no Tauri event API)
   *  simply never hear anything. */
  listenRosterStatsProgress: (handler: (progress: RosterStatsProgress) => void) =>
    transport.listen?.<RosterStatsProgress>("wowsp://roster-stats-progress", handler),
  /** Catalogue + rolling health of the upstream hosts — the data behind
   *  the title bar's fault chip. Stateless; the frontend renders the
   *  verdict (streak threshold, staleness). */
  upstreamHealth: () => transport.invoke<UpstreamHostReport[]>(RPC.upstream_health),
  snapshotPlayerStats: (
    accountId: number,
    realm: string,
    battles: number | null,
    wins: number | null,
    winrate: number | null,
    avgDamage: number | null,
    pr: number | null,
  ) =>
    transport.invoke<StatsSnapshot>(RPC.snapshot_player_stats, {
      accountId,
      realm,
      battles,
      wins,
      winrate,
      avgDamage,
      pr,
    }),
  /** One ship's GameParams subtree. `branch` names the client the lookup
   *  renders ("wg" | "lesta", utils/realms' ShipDataBranch): the hot
   *  ship-data bundle partitions its slices per realm because the two
   *  clients share most ship ids while their data has diverged — without
   *  the discriminator a shared id (U-2501, …) resolved to whichever
   *  realm's slice the pack merge happened to keep. Absent = the backend's
   *  WG default (legacy callers). */
  getShipGameparams: (shipId: number, gameRoot: string, branch?: "wg" | "lesta") =>
    transport.invoke<unknown>(
      RPC.get_ship_gameparams,
      branch === undefined ? { shipId, gameRoot } : { shipId, gameRoot, realm: branch },
    ),
  /** Background warm of the whole per-ship GameParams cache for an install
   *  (desktop): one decode bulk-fills every ship's slice, so opening any
   *  ship later is a cache hit. False when skipped — already filled for the
   *  live build, no resolvable install, or mobile. Fire-and-forget: callers
   *  swallow failures (older shells lack the command). */
  warmShipGameparamsCache: (gameRoot: string) =>
    transport.invoke<boolean>(RPC.warm_ship_gameparams_cache, { gameRoot }),
  /** Modernization price data walked from the install's GameParams.data:
   *  keyed by index (PCM027) AND full entity name; `cost` is credits. */
  getUpgradePrices: (gameRoot: string) =>
    transport.invoke<Record<string, UpgradePrice>>(RPC.get_upgrade_prices, { gameRoot }),
  getPlayerTrend: (accountId: number, realm: string) =>
    transport.invoke<TrendResult>(RPC.get_player_trend, { accountId, realm }),
  getPatches: () => transport.invoke<PatchNote[]>(RPC.get_patches),
  getCommunityShipTrend: (shipId: number) =>
    transport.invoke<CommunityTrend>(RPC.get_community_ship_trend, { shipId }),
  /** Server-wide per-ship averages (wows-numbers expected values). Null =
   *  the ship has no server sample; throws when no data can be fetched. */
  getShipServerStats: (shipId: number) =>
    transport.invoke<ShipServerStats | null>(RPC.get_ship_server_stats, { shipId }),
  /** The whole expected-values table as a flat list — the PR trend chart's
   *  baseline. Empty when no data is available at all (offline and never
   *  fetched); the chart then shows its unavailable note. */
  getExpectedPrTable: () => transport.invoke<ExpectedPrEntry[]>(RPC.get_expected_pr_table),
  getRankedStats: (accountId: number, realm: string, seasonCount?: number) =>
    transport.invoke<RankedSeasonStats[]>(RPC.get_ranked_stats, { accountId, realm, seasonCount }),
  /** Per-ship per-season ranked stats (the season modal's ship table).
   *  Empty on CN — that realm has no per-season ship source, the modal
   *  falls back to the career ranked split for it. */
  getRankedShipStats: (accountId: number, realm: string) =>
    transport.invoke<RankedShipSeasonStats[]>(RPC.get_ranked_ship_stats, { accountId, realm }),
  /** The data pack's installed version (Settings → resources data
   *  sources row), or null while only the bundled asset serves. */
  dataPackInfo: () => transport.invoke<string | null>(RPC.data_pack_info),
  /** The runtime-downloaded consumable-kit JSON (the `data-latest`
   *  cache, hash-verified shell-side), or null when no download ever
   *  landed — the baked asset serves in that case. */
  /** The runtime consumable-kit copy for ONE branch (the hot
   *  `ship-consumable-kit[-lesta]` dataset the boot refresh warms). The
   *  two realms' kits differ — shared ship ids, diverged loadouts and
   *  radii — so the reader names the branch; absent = the backend's WG
   *  default. */
  getShipKit: (branch?: "wg" | "lesta") =>
    transport.invoke<string | null>(
      RPC.get_ship_kit,
      branch === undefined ? {} : { realm: branch },
    ),
  /** One pass of the ship-data hot-update channel: fetch the manifest,
   *  re-download only what changed. True when anything was updated. */
  refreshDataPack: () => transport.invoke<boolean>(RPC.refresh_data_pack),
};
