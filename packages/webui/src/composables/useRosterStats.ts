/**
 * Roster batch-stats pipeline for the main window's LiveBattlePanel. (The
 * in-game overlay window is a static page that runs its own tiny version of
 * this pipeline — see src/overlay/main.ts — because it does not load Vue.)
 *
 * Names missing from the module-scope cache are collected and sent as a few
 * debounced roster SUB-BATCHES (`lookup_players_stats_batch` RPCs of
 * ROSTER_QUERY_CHUNK names) through the shared query pipeline's three lanes
 * — each landed sub-batch applies (and unlocks its players' ship lookups)
 * the moment it arrives, so the roster fills in first-arrived-first-shown
 * instead of one block at the end. Battle-generation guards keep stale
 * responses from writing into a new battle's stats (vehicle ids repeat
 * across battles), and a bounded retry with backoff rides out transient
 * WG-API failures.
 *
 * The module-scope `statCache` is per-window (main and overlay windows are
 * separate JS contexts) — players queue together for many games, so
 * re-encountered names render instantly without another WG hit.
 */
import { onBeforeUnmount, reactive, watch } from "vue";

import {
  api,
  type ArenaInfo,
  type DogTag,
  type PlayerShipStats,
  type PlayerStats,
  type VehicleEntry,
} from "@/api";
import { lookupClanWinrate } from "@/utils/clanWinrate";
import { prAlgoForRequest, statsPrefsState } from "@/stores/statsPrefs";
import { useStatsQueryStore } from "@/stores/statsQuery";
import { columnsNeedShipStats, soloSplitReliable, type RosterModeNumbers } from "@/utils/statView";
import { AI_NAME, isAiName } from "@/utils/aiNames";

// Re-exports keep the historical import paths (`AI_NAME` was defined here
// before the overlay page needed it too — see utils/aiNames.ts).
export { AI_NAME, isAiName };

export interface RosterStat {
  winrate: number | null;
  pr: number | null;
  avgDamage: number | null;
  battles: number | null;
  /** Kills / deaths over the randoms career (the game's K/D caliber);
   *  null = miss / hidden / older shell. */
  kd: number | null;
  /** Ranked (排位) career numbers off the same batch answer; null = never
   *  played ranked. Consumed by the stats-source mode selector
   *  (utils/statView) on every roster surface. */
  ranked: RosterModeNumbers | null;
  /** Global career (randoms + ranked merged server-side); null = the
   *  payload carried no stats at all (older shell). */
  global: RosterModeNumbers | null;
  /** Solo (单排) split of the randoms career off the same batch answer
   *  (`pvp_solo`); null = the career carried no split (never played solo /
   *  hidden / older shell). Data-only — the solo-scope columns derive its
   *  PR per algorithm (utils/shipStatsScope). */
  solo: RosterModeNumbers | null;
  /** WG account id off the same batch answer — the key the ship-scoped
   *  pipeline fetches the player's per-ship list with. */
  accountId: number | null;
  /** The player's FULL per-ship list, attached only while a ship-scoped
   *  stats source is active (see utils/shipStatsScope): undefined = not
   *  requested; null = requested but unavailable (lookup failed /
   *  hidden). The reactive slots carry it as a shared reference. */
  ships?: readonly PlayerShipStats[] | null;
  /** True while `ships` is being fetched — the row spinners ride it. */
  shipsLoading?: boolean;
  /** Clan id from the batch answer (null = clanless / not found) — joins
   *  the hidden-profile 过街老鼠 clan gate. */
  clanId: number | null;
  /** Clan tag from the same batch answer (`HOOD` — rendered as [HOOD]
   *  beside the nickname; null = clanless / not found / still loading). */
  clanTag: string | null;
  /** The cluster the stats actually resolved on. Cross-server Clan
   *  Battles can adopt a foreign-realm account for a roster name (the
   *  backend probes the other WG clusters when the home one cannot
   *  explain a name); every follow-up lookup for that player — per-ship
   *  lists, the hidden-profile clan gate — must ride THIS realm, not the
   *  panel's. Null = not resolved (a landed answer always carries its
   *  realm string, same-realm ones included). */
  realm: string | null;
  /** Player karma (业力 — the WG net like/report count) off the same
   *  batch answer; null = hidden profile / older answer / bot. Consumed
   *  by the nickname-top-right superscript (KarmaSup) on the roster
   *  surfaces, gated by the `rosterKarmaEnabled` pref. */
  karma: number | null;
  /** The player's in-game emblem off the same batch answer — the AI
   *  report sheet's avatar; null for bots / hidden profiles / realms
   *  that don't serve emblems. */
  dogTag?: DogTag | null;
  /** Resolved clan winrate for the rat gate: undefined = not judged yet
   *  (a hidden + clanful entry holds its stamp until this lands) or no
   *  judgment needed; a number passes to careerStamp's gate; null = the
   *  lookup failed → fail-open stamp. */
  clanWinrate?: number | null;
  hidden: boolean;
  loading: boolean;
}

const statCache = new Map<string, RosterStat>();
const STAT_CACHE_MAX = 2000;

/** Send one roster sub-batch RPC through the shared water-table query
 *  pipeline (stores/statsQuery.ts), so the live/replay bulk loads queue
 *  behind — and never race — the dashboard and lookup-page queries. A
 *  roster splits into several of these (ROSTER_QUERY_CHUNK names each,
 *  see runBatch); the backend's bounded fan-out stays Rust-side. `ids`
 *  rides the executor (the queue message stays the batch's pacing
 *  record): it is the request's account-id array, derived at dispatch
 *  from the live roster. */
function enqueueRosterBatch(
  names: string[],
  ids: (number | null)[] | null,
  realm: string,
  crossRealm: boolean,
): Promise<(PlayerStats | null)[]> {
  const prAlgo = prAlgoForRequest();
  return useStatsQueryStore().enqueue(
    { kind: "roster-batch", names, realm, crossRealm, prAlgo },
    () => api.lookupPlayersStatsBatch(names, ids, realm, prAlgo, crossRealm),
  );
}

/** Index-aligned account ids for one roster sub-batch chunk, lifted off
 *  the arena roster by EXACT nickname. The in-game probe's records (and
 *  the WG-family arena file) already carry every player's real account id
 *  in `vehicles[].id`, and ONE account/info request can resolve a whole
 *  chunk of ids — versus one account/list request per nickname, which
 *  bursts past Lesta's 10 requests/second per-IP budget and leaves the
 *  rejected chunks blank for the rest of the battle. A slot stays null
 *  when the roster carries no usable id (a walk-sourced frame writes 0,
 *  bots carry negative placeholders) or when the name matches MORE than
 *  one roster row: the first-match pick used to hand BOTH same-named rows
 *  one id, and while the name path live-verifies its answer, a shipped id
 *  pins a stranger's row — ambiguity resolves to null instead (unique
 *  names keep theirs); a chunk with NO known id answers null, so the RPC
 *  keeps its name-only shape instead of shipping an array of nulls. */
function chunkAccountIds(
  names: string[],
  vehicles: ReadonlyArray<{ name: string; id: number }>,
): (number | null)[] | null {
  const ids = names.map((name) => {
    const matches = vehicles.filter((v) => v.name === name);
    if (matches.length !== 1) return null;
    const id = matches[0]?.id ?? 0;
    return id > 0 ? id : null;
  });
  return ids.some((id) => id != null) ? ids : null;
}

/** Roster sub-batch width. Small enough that a landed chunk surfaces its
 *  rows within a few seconds' stagger (the first-arrived-first-shown
 *  cadence), large enough that the backend's merged account/info +
 *  clans/accountinfo sweeps stay merged for most of the roster. */
const ROSTER_QUERY_CHUNK = 6;

/** Marker the CN backend prefixes on a roster-batch rejection when the
 *  region edge REFUSED this client (401/403) rather than merely failing —
 *  mirrors `REFUSAL_MARKER` in commands/wg_api_cn.rs. Kept in sync by the
 *  backend test that asserts the literal, so a rename fails loudly. */
const REFUSAL_MARKER = "[cn-api-refused] ";

/** Whether an IPC rejection carries the CN refusal marker. The rejection is
 *  a plain string here (the batch keeps its message contract), so this is a
 *  prefix test — a network blip or a 5xx never matches. */
function isApiRefusal(rejection: unknown): boolean {
  return (
    typeof rejection === "string" && rejection.includes(REFUSAL_MARKER.trim())
  );
}

/** Cache key embeds the request algorithm: the batch answers PR=null under
 *  "expected" (see the backend's `apply_batch_pr_algo`), so an entry cached
 *  under one algorithm must never serve a view switched to the other —
 *  without the tag, toggling the pref would keep the old caliber (numbers
 *  or dashes) until restart. `undefined` (rating off) maps to "default" =
 *  the backend's winrate default. */
function rosterCacheKey(realm: string, name: string): string {
  return `${prAlgoForRequest() ?? "default"}:${realm}:${name}`;
}

const emptyStat = (loading: boolean): RosterStat => ({
  winrate: null,
  pr: null,
  avgDamage: null,
  battles: null,
  kd: null,
  ranked: null,
  global: null,
  solo: null,
  accountId: null,
  ships: undefined,
  shipsLoading: false,
  clanId: null,
  clanTag: null,
  realm: null,
  karma: null,
  dogTag: null,
  hidden: false,
  loading,
});

/** The per-mode payloads a batch answer carries, or null when the mode's
 *  numbers are entirely absent (never played / older shell without the
 *  global fields). */
function modeStatsOf(
  has: boolean,
  pick: () => RosterModeNumbers,
): RosterModeNumbers | null {
  return has ? pick() : null;
}

/** Map one batch-answer row onto a `RosterStat` (shared by the live
 *  pipeline and the one-shot name lookup). */
function rosterStatOf(r: {
  winrate?: number | null;
  pr?: number | null;
  avgDamage?: number | null;
  battles?: number | null;
  kdRatio?: number | null;
  rankedWinrate?: number | null;
  rankedPr?: number | null;
  rankedAvgDamage?: number | null;
  rankedBattles?: number | null;
  rankedKdRatio?: number | null;
  globalWinrate?: number | null;
  globalPr?: number | null;
  globalAvgDamage?: number | null;
  globalBattles?: number | null;
  globalKdRatio?: number | null;
  soloWr?: number | null;
  soloBattles?: number | null;
  soloKdRatio?: number | null;
  accountId?: number | null;
  clanId?: number | null;
  clanTag?: string | null;
  realm?: string | null;
  karma?: number | null;
  dogTag?: DogTag | null;
  hidden: boolean;
}): RosterStat {
  return {
    winrate: r.winrate ?? null,
    pr: r.pr ?? null,
    avgDamage: r.avgDamage ?? null,
    battles: r.battles ?? null,
    kd: r.kdRatio ?? null,
    ranked: modeStatsOf(
      r.rankedBattles != null || r.rankedWinrate != null,
      () => ({
        winrate: r.rankedWinrate ?? null,
        pr: r.rankedPr ?? null,
        battles: r.rankedBattles ?? null,
        avgDamage: r.rankedAvgDamage ?? null,
        kd: r.rankedKdRatio ?? null,
      }),
    ),
    global: modeStatsOf(
      r.globalBattles != null || r.globalWinrate != null,
      () => ({
        winrate: r.globalWinrate ?? null,
        pr: r.globalPr ?? null,
        battles: r.globalBattles ?? null,
        avgDamage: r.globalAvgDamage ?? null,
        kd: r.globalKdRatio ?? null,
      }),
    ),
    // The career solo split, mapped data-only (PR/avgDamage stay null —
    // the view derives the PR per algorithm; see utils/shipStatsScope). A
    // split the reliability guard rejects (soloSplitReliable — transports
    // that mirror the unsplit pvp node into pvp_solo) never enters the
    // cache at all: the solo columns then show the honest dash face
    // instead of the career numbers wearing a 单排 tag.
    solo: soloSplitReliable(r.soloBattles, r.battles)
      ? modeStatsOf(
          r.soloBattles != null || r.soloWr != null,
          () => ({
            winrate: r.soloWr ?? null,
            pr: null,
            battles: r.soloBattles ?? null,
            avgDamage: null,
            // The split's own K/D when the wire carried it; a battles/wins-
            // only split (CN) keeps the dash face.
            kd: r.soloKdRatio ?? null,
          }),
        )
      : null,
    accountId: r.accountId ?? null,
    clanId: r.clanId ?? null,
    clanTag: r.clanTag ?? null,
    realm: r.realm ?? null,
    karma: r.karma ?? null,
    dogTag: r.dogTag ?? null,
    hidden: r.hidden,
    loading: false,
  };
}

/** Kick the hidden-profile clan gate for one landed stat: hidden + clanful +
 *  not-yet-judged entries resolve the clan's winrate (cached and deduped in
 *  utils/clanWinrate — one clans/info call per clan per window) and write
 *  the verdict back into THIS cache's entry in place, so a later lookup
 *  seeding the name from cache carries the verdict instantly. `onResolved`
 *  mirrors the verdict onto a caller-owned copy (the live pipeline's
 *  reactive slots, or the one-shot's returned entries — they are copies,
 *  not the cache objects, so the in-place writeback does not reach them). */
function resolveClanGate(
  st: RosterStat,
  key: string,
  realm: string,
  onResolved?: (wr: number | null) => void,
): void {
  if (!st.hidden || st.clanId == null || st.clanWinrate !== undefined) return;
  void lookupClanWinrate(realm, st.clanId).then((wr) => {
    const cached = statCache.get(key);
    if (cached && cached.clanWinrate === undefined) cached.clanWinrate = wr;
    onResolved?.(wr);
  });
}

export interface UseRosterStatsOptions {
  /** Reactive realm getter (account store / game process / overlay URL). */
  realm: () => string;
  /** Reactive arena getter — a new `dateTime` means a new battle. */
  arena: () => ArenaInfo | null;
  /** Whether the battle is a cross-server candidate (Clan Battles): the
   *  batch rides the backend's cross-realm pass for names the home realm
   *  cannot explain. Omitted = same-realm only (today's behavior). */
  crossRealm?: () => boolean;
  /** Ground-truth per-name realms (the in-game probe reports each
   *  player's cluster straight off the game's roster records). Names
   *  found here resolve on THEIR realm — no cross-realm guessing for
   *  them; the rest ride the panel realm + the cross pass as before.
   *  Omitted / null / empty = single-realm behavior. */
  realms?: () => Record<string, string> | null;
}

// ── Ship-scoped pipeline (per-player full ship lists) ─────────────────
// While any configured column goes past the account careers (a ship/class
// scope — the solo scope reads the career solo split and needs no lists),
// each roster player additionally needs their FULL per-ship list — one
// `lookup_player_ship_stats` RPC per account, session-cached here and
// shared by the live pipeline and the post-battle one-shot. The backend
// re-fetches on demand and keeps its own disk cache, so this module cache
// is what keeps the cost at one fetch per player per session (mirroring
// `statCache` above).
const shipListCache = new Map<string, readonly PlayerShipStats[] | null>();
const SHIP_LIST_CACHE_MAX = 400;
const shipListInFlight = new Map<string, Promise<readonly PlayerShipStats[] | null>>();
// Bumped by every forget (the manual full-refresh): a fetch that was in
// flight when its entries were forgotten must not write its now-stale
// answer back into the cache (nor into the slots — the composable's
// writeback compares the same epoch).
let shipListEpoch = 0;

/** Cache key embeds the PR algorithm like `rosterCacheKey`: per-ship PR
 *  values differ per algorithm, so an entry cached under one must never
 *  serve a view switched to the other. */
function shipListCacheKey(realm: string, accountId: number): string {
  return `${prAlgoForRequest() ?? "default"}:${realm}:${accountId}`;
}

async function fetchShipList(
  realm: string,
  accountId: number,
): Promise<readonly PlayerShipStats[] | null> {
  const key = shipListCacheKey(realm, accountId);
  const cached = shipListCache.get(key);
  if (cached !== undefined) return cached;
  const running = shipListInFlight.get(key);
  if (running) return running;
  const epoch = shipListEpoch;
  const p = api
    // sessionCache: the roster surface rides the backend's shared per-ship
    // source — the Tab overlay window asks through the SAME single-flight
    // + process cache, so both windows together cost one WG request per
    // player per process (the manual refresh wipes it Rust-side too).
    .lookupPlayerShipStats(accountId, realm, prAlgoForRequest(), true)
    .then((ships) => {
      // Superseded mid-flight (the entries were forgotten under this key):
      // answer the caller but keep the cache clean for the true re-fetch.
      if (shipListEpoch === epoch) {
        if (shipListCache.size >= SHIP_LIST_CACHE_MAX) shipListCache.clear();
        shipListCache.set(key, ships);
      }
      return ships as readonly PlayerShipStats[];
    })
    // Failures stay uncached — the next battle retries them (a transient
    // WG error must not pin a player to "no data" for the session).
    .catch(() => null)
    .finally(() => {
      shipListInFlight.delete(key);
    });
  shipListInFlight.set(key, p);
  return p;
}

/** Send one per-ship list lookup through the shared query pipeline as its
 *  own message, so the roster's ship wave rides the same three-lane pacing
 *  as every other WG query and each player's list lands (and its rows stop
 *  spinning) the moment it resolves — a slow player no longer delays the
 *  rest of a chunk or realm group. */
function enqueueShipListQuery(
  realm: string,
  accountId: number,
): Promise<readonly PlayerShipStats[] | null> {
  return useStatsQueryStore().enqueue(
    { kind: "ship-stats", accountId, realm, ttlMs: 0 },
    () => fetchShipList(realm, accountId),
  );
}

/** Drop the session ship-list cache entries for the given accounts (the
 * manual full-refresh path — the next view re-fetches them for real). Each
 * entry carries its own realm: a cross-server CW row's list lives under
 * ITS cluster's key. The epoch bump keeps a fetch that was already in
 * flight from re-inserting its stale answer afterwards. */
function forgetShipLists(entries: ReadonlyArray<{ accountId: number; realm: string }>): void {
  shipListEpoch += 1;
  for (const e of entries) shipListCache.delete(shipListCacheKey(e.realm, e.accountId));
}

// ── Roster-stats progress stream (the CN batch's per-slot settlements) ──
// The backend's CN batch arm streams each settled slot on the
// `wowsp://roster-stats-progress` event: one tick per slot carrying EXACTLY
// the row the batch answer array carries for it (PR-algo shaped, null =
// settled not-found), so surfaces paint names the moment they resolve
// instead of waiting for the chunk's slowest lookup. One transport listener
// per window fans out to a small registry of per-instance appliers; the
// chunk resolution (runBatch) stays the authoritative barrier — the event
// rows are identical data, so application is idempotent.
//
// Null-tick contract: a streamed null is exactly as indistinguishable a
// transient as a chunk null (degraded vs genuinely absent), so it gets the
// chunk path's OWN paint — the pending face, never the cache. Caching it
// here would memoize one degraded CN answer as a permanent dash, the S1
// bug class #2284 closed for the chunk path; painting pending keeps the
// chasing dots until the authoritative chunk lands and its soft ladder
// takes over the re-ask.

type RosterProgressApplier = (name: string, st: RosterStat) => void;

const rosterProgressAppliers = new Set<RosterProgressApplier>();
let rosterProgressWired = false;

/** Register the window's ONE transport listener for the progress stream
 *  (idempotent). Writes the settled row into the module statCache under the
 *  CURRENT pref key — the same `rosterCacheKey` tagging `applyStat` runs,
 *  so the PR-algo cache-key discipline is never bypassed — then mirrors the
 *  row into every registered pipeline. `?.`: contexts without a Tauri
 *  event API (browser/webMock windows, unit tests) register nothing and
 *  simply never hear ticks (the same guard the ship-stats progress
 *  subscription keeps). */
function wireRosterStatsProgress(): void {
  if (rosterProgressWired) return;
  rosterProgressWired = true;
  void api.listenRosterStatsProgress?.((p) => {
    if (!p.stats) {
      // Null tick: paint the pending face into the slots and touch
      // nothing else — see the null-tick contract above.
      const pending = emptyStat(true);
      for (const apply of rosterProgressAppliers) {
        try {
          apply(p.name, pending);
        } catch {
          // One broken applier never starves the others.
        }
      }
      return;
    }
    const st = rosterStatOf(p.stats);
    if (statCache.size >= STAT_CACHE_MAX) statCache.clear();
    statCache.set(rosterCacheKey(p.realm, p.name), st);
    for (const apply of rosterProgressAppliers) {
      try {
        apply(p.name, st);
      } catch {
        // One broken applier never starves the others.
      }
    }
  });
}

export function useRosterStats(options: UseRosterStatsOptions) {
  const stats = reactive(new Map<number, RosterStat>());

  let battleGen = 0;
  const pendingNames = new Set<string>();
  /** The HARD ladder's staging set: names waiting for its backoff retry
   *  (kept apart from `pendingNames` so the post-batch reschedule only
   *  ever picks up fresh names). The soft ladder has its own set below. */
  const retryNames = new Set<string>();
  let batchTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  /** Batch retries left for the current battle (reset on battle change) —
   *  keeps a hard-down WG API from being probed all battle long. */
  let retriesLeft = 2;
  /** Names whose last batch attempt FAILED (a rejected chunk) — they ride
   *  the slow re-probe below until the network heals. Kept apart from the
   *  retry burst so a hard-down API is still not probed at burst rate. A
   *  SOFT miss (a null row, which may be a backend-degraded lookup) also
   *  parks here for the wave bookkeeping — a landed answer clears it, and
   *  it keeps the re-probe timer's keep-alive honest — but its re-asks
   *  ride the separate soft budget below. */
  const failedNames = new Set<string>();
  let reprobeTimer: ReturnType<typeof setTimeout> | null = null;
  let reprobesLeft = 0;
  /** The SOFT-miss ladder: its own, smaller budget (2 burst rounds at the
   *  3 s cadence, then 3 re-probes at 30 s — max 5 re-asks per absent name
   *  per battle). Fully independent counters, timers and staging set: a
   *  merely-absent name must never spend the retries a genuine transport
   *  failure needs later in the SAME battle, and vice versa. */
  const softRetryNames = new Set<string>();
  let softRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let softReprobeTimer: ReturnType<typeof setTimeout> | null = null;
  let softRetriesLeft = 2;
  let softReprobesLeft = 0;
  // Ship-scoped attachment queue (see the module-level pipeline above).
  // Keyed `${realm}:${accountId}` → the realm that player's stats resolved
  // on: account ids are unique per realm, not globally, so a cross-server
  // roster can field two same-numbered accounts — keying by the id alone
  // would drop one of them.
  const shipPending = new Map<string, { accountId: number; realm: string }>();
  let shipTimer: ReturnType<typeof setTimeout> | null = null;
  // Accounts whose ship-list lookup FAILED this battle, keyed
  // `${realm}:${accountId}` (ids are unique per realm, not globally; value
  // = the gen it failed under). The arena poll re-runs ensureShipLists
  // every few seconds, and a failed fetch answers nothing cacheable —
  // without this budget every failure would become a once-per-poll WG
  // probe for the rest of the battle, the exact storm the roster batch's
  // own retry budget exists to prevent. Cleared on battle switch / manual
  // refresh; the next battle retries clean.
  const shipFailedGen = new Map<string, number>();

  function cacheKey(name: string): string {
    return rosterCacheKey(options.realm(), name);
  }

  /** Seed per-vehicle stats from cache; queue the rest for a batch call. */
  function ensureStats(vehicles: VehicleEntry[]) {
    for (const v of vehicles) {
      if (AI_NAME.test(v.name)) continue;
      const cached = statCache.get(cacheKey(v.name));
      if (cached) {
        stats.set(v.id, { ...cached });
        // A cached entry whose clan verdict is still out (its gate fired in
        // an earlier battle and the lookup is in flight or was superseded
        // by a battle switch) re-fires here under the CURRENT generation,
        // so the verdict reaches this battle's reactive slots too; already
        // judged entries are a no-op.
        gateClanWinrate(v.name, cached, battleGen);
        continue;
      }
      if (stats.has(v.id)) continue;
      stats.set(v.id, emptyStat(true));
      pendingNames.add(v.name);
    }
    // An empty realm (overlay window still resolving it) means the cache key
    // would be wrong — hold the batch until the realm resolves.
    if (!options.realm()) return;
    if (pendingNames.size > 0 && !batchTimer && !inFlight) {
      batchTimer = setTimeout(runBatch, 250);
    }
    // The batch answers carry the account ids the ship-scoped pipeline
    // keys on — seed what the session cache already holds and queue the
    // rest the moment they are needed.
    ensureShipLists();
  }

  function applyStat(name: string, st: RosterStat) {
    if (statCache.size >= STAT_CACHE_MAX) statCache.clear();
    statCache.set(cacheKey(name), st);
    // Write into every roster slot carrying this name (one per battle).
    for (const v of options.arena()?.vehicles ?? []) {
      if (v.name === name && !AI_NAME.test(name)) stats.set(v.id, { ...st });
    }
  }

  /** Paint a soft miss as STILL PENDING into the reactive slots WITHOUT
   *  seeding `statCache`. A null batch row means EITHER "this name
   *  does not exist on the realm" OR "the backend had to degrade this name"
   *  (the Lesta per-name rate limiting) — indistinguishable on the wire, and
   *  the backend deliberately does not memoize the degraded case. Caching
   *  the null here would turn one throttled answer into permanent "no data"
   *  for the whole process (the module cache outlives battles; only the
   *  manual refresh wipes it), so the soft miss is painted only and rides
   *  the batch retry ladder in runBatch. While the ladder lives the row
   *  keeps the chasing-dots LOADING face (the overlay Tab table's own
   *  loader — a null row is "not known YET", not a verdict, and an
   *  immediate dash read exactly like one); the honest dash settles only
   *  when the ladder exhausts for the battle (settleSoftMissed) — dots
   *  that can never resolve would lie. */
  function paintPending(name: string) {
    for (const v of options.arena()?.vehicles ?? []) {
      if (v.name === name && !AI_NAME.test(name)) stats.set(v.id, { ...emptyStat(true) });
    }
  }

  /** Settle soft-missed names' slots to the honest dash ("no data THIS
   *  battle") once their soft ladder has run dry — WITHOUT seeding
   *  `statCache` (the S1 rule stands: never memoize a transient failure,
   *  so the next battle re-asks them from scratch). Only still-loading
   *  slots flip: an answer that landed meanwhile (a later wave or the
   *  progress stream) must not be wiped. */
  function settleSoftMissed(names: Iterable<string>) {
    for (const name of names) {
      for (const v of options.arena()?.vehicles ?? []) {
        if (v.name !== name || AI_NAME.test(name)) continue;
        const prev = stats.get(v.id);
        if (prev?.loading) stats.set(v.id, emptyStat(false));
      }
    }
  }

  /** Resolve the rat-stamp clan gate for a landed roster entry and mirror
   *  the verdict into every same-name reactive slot. `gen` pins the verdict
   *  to the battle it was fired under: if the battle switched while the
   *  lookup was out, the verdict still lands in the module cache
   *  (resolveClanGate) but the reactive map is left alone — vehicle ids
   *  repeat across battles, and a new battle's slots must only carry its
   *  own lookups. */
  function gateClanWinrate(name: string, st: RosterStat, gen: number) {
    const key = cacheKey(name);
    // A cross-server CW row's clan lives on ITS cluster — the gate must
    // query there, not the panel realm.
    resolveClanGate(st, key, st.realm ?? options.realm(), (wr) => {
      if (gen !== battleGen) return;
      const clanId = st.clanId;
      if (clanId == null) return;
      for (const v of options.arena()?.vehicles ?? []) {
        if (v.name !== name || AI_NAME.test(name)) continue;
        const slot = stats.get(v.id);
        if (slot && slot.hidden && slot.clanId === clanId && slot.clanWinrate === undefined) {
          slot.clanWinrate = wr;
        }
      }
    });
  }

  // ── Progress-stream half ─────────────────────────────────────────────
  // Mirror one event-settled row into THIS pipeline's reactive slots — the
  // same writes the chunk-apply path runs (slot copy, clan gate, ship-list
  // unlock), minus the module cache write the stream listener already did.
  // The arena's name match is the battle guard (a row for a name this
  // battle does not field touches nothing); registered on setup, removed
  // on unmount so a dead panel never writes.
  wireRosterStatsProgress();
  const applyProgressRow: RosterProgressApplier = (name, st) => {
    for (const v of options.arena()?.vehicles ?? []) {
      if (v.name !== name || AI_NAME.test(name)) continue;
      // A PENDING tick may only land on a slot that is missing or still
      // loading. The stream carries every CN roster batch this WINDOW
      // fires — the markers modal's preview, the one-shot views — so a
      // foreign null tick would otherwise resurrect the chasing dots on
      // a row this pipeline already settled (an exhausted soft-missed or
      // hard-failed dash), and nothing would ever re-ask it. Settled
      // rows keep their face; real rows always overwrite (a verdict).
      const prev = stats.get(v.id);
      if (st.loading && prev && !prev.loading) continue;
      stats.set(v.id, { ...st });
    }
    gateClanWinrate(name, st, battleGen);
    ensureShipLists();
  };
  rosterProgressAppliers.add(applyProgressRow);

  // ── Ship-scoped attachment (the live pipeline's share) ────────────────
  // While any configured column needs per-ship data (a ship / ship-solo /
  // class scope — the plain solo scope reads the career solo split
  // instead), every loaded human slot carries that player's full ship list:
  // session-cache hits land synchronously, misses queue one debounced
  // bounded batch. Editing the columns re-runs this — the already-attached
  // lists are scope-independent, so only the misses move.

  function shipScopeActive(): boolean {
    return columnsNeedShipStats(
      statsPrefsState.value.overlayColumns,
      statsPrefsState.value.prEnabled,
    );
  }

  function ensureShipLists() {
    if (!shipScopeActive()) return;
    const realm = options.realm();
    if (!realm) return;
    for (const v of options.arena()?.vehicles ?? []) {
      if (isAiName(v.name)) continue;
      const st = stats.get(v.id);
      if (!st || st.loading || st.hidden) continue;
      if (st.accountId == null || st.ships !== undefined) continue;
      // Cross-server CW rows resolved on a foreign cluster key (and fetch)
      // under THAT realm.
      const entryRealm = st.realm ?? realm;
      const failedKey = `${entryRealm}:${st.accountId}`;
      if (shipFailedGen.get(failedKey) === battleGen) continue;
      const cached = shipListCache.get(shipListCacheKey(entryRealm, st.accountId));
      if (cached !== undefined) {
        st.ships = cached;
      } else if (!st.shipsLoading) {
        st.shipsLoading = true;
        shipPending.set(failedKey, { accountId: st.accountId, realm: entryRealm });
      }
    }
    if (shipPending.size > 0 && !shipTimer) {
      shipTimer = setTimeout(runShipBatch, 300);
    }
  }

  /** Drop one account's ship attachment from the live slots (back to
   *  "not requested", so a later pass can re-queue it). Owned by the algo
   *  watch — the batch writeback path never releases (see runShipBatch). */
  function releaseShipRows(accountId: number) {
    for (const v of options.arena()?.vehicles ?? []) {
      const st = stats.get(v.id);
      if (
        st &&
        st.accountId === accountId &&
        (st.ships !== undefined || st.shipsLoading)
      ) {
        st.ships = undefined;
        st.shipsLoading = false;
      }
    }
  }

  /** The watch path only knows slot ids; map onto the shared releaser. */
  function releaseShipRowsBySlot(slotId: number) {
    const st = stats.get(slotId);
    if (st && st.accountId != null && (st.ships !== undefined || st.shipsLoading)) {
      releaseShipRows(st.accountId);
    }
  }

  async function runShipBatch() {
    shipTimer = null;
    if (shipPending.size === 0) return;
    const entries = [...shipPending.values()];
    shipPending.clear();
    const gen = battleGen;
    const epoch = shipListEpoch;
    // The PR algorithm rides the request (per-ship PR values differ per
    // algo). If the pref flipped mid-flight, the algo watch below has
    // ALREADY released those rows and re-queued them under the new
    // caliber — this batch must then simply not write (releasing here as
    // well would race the newer batch and could wipe its fresh lists).
    const algo = prAlgoForRequest();
    const panelRealm = options.realm();
    // One pipeline message per account — the shared lanes pace the wave,
    // and each list writes its rows back the moment it lands.
    await Promise.all(
      entries.map(async ({ accountId, realm: entryRealm }) => {
        const ships = await enqueueShipListQuery(entryRealm, accountId);
        if (gen !== battleGen || epoch !== shipListEpoch) return;
        if (prAlgoForRequest() !== algo) return;
        if (ships == null) shipFailedGen.set(`${entryRealm}:${accountId}`, gen);
        for (const v of options.arena()?.vehicles ?? []) {
          const st = stats.get(v.id);
          // The realm check keeps a same-numbered account on another
          // cluster (ids are unique per realm, not globally) from
          // receiving this list.
          if (
            st &&
            st.accountId === accountId &&
            (st.realm ?? panelRealm) === entryRealm
          ) {
            st.ships = ships;
            st.shipsLoading = false;
          }
        }
      }),
    );
  }

  async function runBatch() {
    batchTimer = null;
    if (pendingNames.size === 0) return;
    if (inFlight) {
      // A call is still out; retry shortly with the (possibly grown) set.
      batchTimer = setTimeout(runBatch, 400);
      return;
    }
    const names = [...pendingNames];
    pendingNames.clear();
    const gen = battleGen;
    inFlight = true;
    // Ground-truth per-name realms (the in-game probe reports each
    // player's cluster straight off the game's roster records):
    // partition the batch — routed groups resolve on their REPORTED realm
    // with the cross pass off (the realm is known; probing would be
    // guessing), everything the probe could not report (older build /
    // no plugin) rides the panel realm with the cross-realm pass as
    // before.
    const realmMap = options.realms?.() ?? null;
    const groups: Array<{ realm: string; names: string[]; cross: boolean }> = [];
    if (realmMap) {
      const rest: string[] = [];
      for (const name of names) {
        const reported = realmMap[name];
        if (reported) {
          const group = groups.find((g) => g.realm === reported);
          if (group) group.names.push(name);
          else groups.push({ realm: reported, names: [name], cross: false });
        } else {
          rest.push(name);
        }
      }
      if (rest.length > 0) {
        groups.push({
          realm: options.realm(),
          names: rest,
          cross: options.crossRealm?.() ?? false,
        });
      }
    } else {
      groups.push({
        realm: options.realm(),
        names,
        cross: options.crossRealm?.() ?? false,
      });
    }
    const landed: Array<{ name: string; row: PlayerStats | null }> = [];
    const failed: string[] = [];
    // Names whose row came back NULL (not-found OR a backend-degraded
    // lookup — see paintPending). They are painted LOADING, never cached,
    // and the ladder below re-asks them: a throttled name must not settle
    // as permanent "no data" while its ladder still lives.
    const softMiss: string[] = [];
    // Set when any chunk's rejection says the region API REFUSED this
    // client (the CN 401/403 marker) — see the ladder below: a block is
    // not healed by retrying, so the burst/re-probe schedule is skipped.
    let refused = false;
    try {
      // Sub-batches: every realm group splits into ROSTER_QUERY_CHUNK-sized
      // pipeline messages that resolve independently — the pipeline's lanes
      // run up to three at once, and each landed chunk applies (and
      // unlocks its players' ship lookups) the moment it arrives, instead
      // of the whole roster appearing in one block when a single
      // mega-batch resolves.
      const jobs: Promise<void>[] = [];
      // The battle's roster is one snapshot for this whole wave; its rows
      // are what turn each chunk into the backend's cheap id path.
      const vehicles = options.arena()?.vehicles ?? [];
      for (const group of groups) {
        for (let i = 0; i < group.names.length; i += ROSTER_QUERY_CHUNK) {
          const chunkNames = group.names.slice(i, i + ROSTER_QUERY_CHUNK);
          const chunkIds = chunkAccountIds(chunkNames, vehicles);
          jobs.push(
            enqueueRosterBatch(chunkNames, chunkIds, group.realm, group.cross).then(
              (rows) => {
                chunkNames.forEach((name, j) =>
                  landed.push({ name, row: rows[j] ?? null }),
                );
                if (gen !== battleGen) return;
                for (let j = 0; j < chunkNames.length; j += 1) {
                  const name = chunkNames[j];
                  const row = rows[j] ?? null;
                  if (!row) {
                    // No row: keep the chasing dots WITHOUT caching the
                    // verdict (paintPending) and hand the name to the soft
                    // ladder — the answer may be a degraded lookup, not a
                    // verdict; the dash settles when the ladder exhausts
                    // (settleSoftMissed).
                    paintPending(name);
                    softMiss.push(name);
                    continue;
                  }
                  const st = rosterStatOf(row);
                  applyStat(name, st);
                  gateClanWinrate(name, st, gen);
                }
                // The answers carry the account ids the ship-scoped
                // pipeline keys on — start attaching the moment they
                // exist.
                ensureShipLists();
              },
              (rejection) => {
                failed.push(...chunkNames);
                // The CN backend tags wholesale refusals (401/403 from the
                // region edge) with a marker. Retrying a block is what
                // turned a two-battle scrape into a lasting ban on issue
                // #2016, so record it and let the ladder stop below
                // instead of scheduling the burst + 30 s re-probes.
                if (isApiRefusal(rejection)) refused = true;
              },
            ),
          );
        }
      }
      await Promise.all(jobs);
      if (gen !== battleGen) return;
      // Success: landed failures from earlier rounds are answered now —
      // stop the slow re-probe once nothing is left waiting on it.
      for (const { name } of landed) failedNames.delete(name);
      // Soft misses are still unanswered, so they park in `failedNames` too:
      // one record has to serve both wave-bookkeeping duties — a landed
      // answer clears the name, and a name still waiting keeps the
      // re-probe timer alive. Their re-asks ride the separate soft budget
      // below, never the hard ladder (that timer carries only the hard
      // staging set), and they stay out of `statCache` the whole time —
      // once the soft budget is spent the next battle retries from scratch.
      for (const name of softMiss) failedNames.add(name);
      if (failedNames.size === 0 && reprobeTimer) {
        clearTimeout(reprobeTimer);
        reprobeTimer = null;
      }
      if (failed.length > 0 || softMiss.length > 0) {
        // Transient (WG limits / network): settle the failed groups'
        // spinners, then retry them after a backoff pause — at most
        // `retriesLeft` times per battle (a hard-down API must not be
        // probed all battle long). Cards show "—" until a retry lands.
        for (const name of failed) {
          for (const v of options.arena()?.vehicles ?? []) {
            const prev = stats.get(v.id);
            if (v.name === name && prev?.loading) {
              // A failed batch must not wipe already-loaded stats: keep the
              // previous values (spinner off) and only true spinners resolve
              // to "—" — the manual refresh relies on this too.
              const hasData =
                prev.winrate != null || prev.pr != null || prev.avgDamage != null;
              stats.set(v.id, hasData ? { ...prev, loading: false } : emptyStat(false));
            }
          }
        }
        for (const name of failed) failedNames.add(name);
        // A refusal (CN 401/403) is settled here: spinners go off above,
        // the names stay in `failedNames` for the manual refresh to retry,
        // and NEITHER ladder schedules a round. Issue #2016: the old
        // ladder kept re-probing a host that had just blocked this client,
        // which is how a two-battle scrape became a session-long ban.
        if (refused) {
          // The wave's soft-missed names settle too: a blocked client is
          // not "loading", it is "no data this battle" (the hard-failed
          // names already settled through the spinner loop above).
          settleSoftMissed(softMiss);
          return;
        }
        // ── Hard-failure ladder (unchanged budget: 2 bursts, 10 re-probes)
        if (failed.length > 0) {
          if (retriesLeft > 0) {
            retriesLeft -= 1;
            for (const name of failed) retryNames.add(name);
            if (!retryTimer) {
              retryTimer = setTimeout(() => {
                retryTimer = null;
                if (gen !== battleGen) return;
                for (const name of retryNames) pendingNames.add(name);
                retryNames.clear();
                if (!batchTimer && !inFlight && pendingNames.size > 0) {
                  batchTimer = setTimeout(runBatch, 100);
                }
              }, 3000);
            }
          } else {
            // Burst retries exhausted (an outage longer than ~9 s): park the
            // failures on a SLOW re-probe — once per 30 s, a bounded number of
            // times per battle — so stats appear the moment the network heals
            // instead of staying dead for the whole battle.
            for (const name of failed) retryNames.add(name);
            if (reprobesLeft > 0 && !reprobeTimer) {
              reprobeTimer = setTimeout(() => {
                reprobeTimer = null;
                if (gen !== battleGen) return;
                reprobesLeft -= 1;
                for (const name of retryNames) pendingNames.add(name);
                retryNames.clear();
                if (!batchTimer && !inFlight && pendingNames.size > 0) {
                  batchTimer = setTimeout(runBatch, 100);
                }
              }, 30_000);
            }
          }
        }
        // ── Soft-miss ladder (own, SMALLER budget: 2 bursts then 3
        // re-probes — max 5 re-asks per absent name per battle). They are
        // already painted LOADING, so no settling until the ladder runs
        // dry; the separate counters keep a merely-absent name from
        // eating the hard budget a real transport failure needs later in
        // this same battle.
        if (softMiss.length > 0) {
          if (softRetriesLeft > 0) {
            softRetriesLeft -= 1;
            for (const name of softMiss) softRetryNames.add(name);
            if (!softRetryTimer) {
              softRetryTimer = setTimeout(() => {
                softRetryTimer = null;
                if (gen !== battleGen) return;
                if (softRetriesLeft <= 0 && softReprobesLeft <= 0 && !softReprobeTimer) {
                  // Belt-and-braces: under today's timer topology this arm
                  // cannot fire into an exhausted ladder (a burst only arms
                  // while burst budget lives, and the re-probes drain only
                  // after the bursts are gone) — but if a future change
                  // ever lets it, firing here must settle the staged names,
                  // never re-queue them: a re-ask with zero budget would
                  // only land another wave that settles again.
                  settleSoftMissed(softRetryNames);
                  softRetryNames.clear();
                  return;
                }
                for (const name of softRetryNames) pendingNames.add(name);
                softRetryNames.clear();
                if (!batchTimer && !inFlight && pendingNames.size > 0) {
                  batchTimer = setTimeout(runBatch, 100);
                }
              }, 3000);
            }
          } else {
            for (const name of softMiss) softRetryNames.add(name);
            if (softReprobesLeft > 0 && !softReprobeTimer) {
              softReprobeTimer = setTimeout(() => {
                softReprobeTimer = null;
                if (gen !== battleGen) return;
                softReprobesLeft -= 1;
                for (const name of softRetryNames) pendingNames.add(name);
                softRetryNames.clear();
                if (!batchTimer && !inFlight && pendingNames.size > 0) {
                  batchTimer = setTimeout(runBatch, 100);
                }
              }, 30_000);
            } else if (!softReprobeTimer) {
              // The soft ladder is exhausted for this battle: no burst
              // budget, no re-probe budget and nothing armed — these staged
              // names will never be re-asked, so settle their chasing dots
              // to the honest dash now (dots that can never resolve would
              // lie) instead of leaving them spinning until the battle
              // ends. The dash is painted, never memoized (settleSoftMissed
              // — the next battle re-asks from scratch).
              settleSoftMissed(softRetryNames);
              softRetryNames.clear();
            }
          }
        }
      }
    } finally {
      inFlight = false;
      // Players often load into the roster mid-battle — pick up the delta
      // here. Fresh names only: a scheduled backoff retry owns its own
      // timing and drains `retryNames` on fire.
      if (pendingNames.size > 0 && !batchTimer && !retryTimer) {
        batchTimer = setTimeout(runBatch, 250);
      }
    }
  }

  // The arena object is re-read every few seconds while a live pane is open,
  // and every read arrives as a fresh object — so the snapshot must never be
  // compared by reference. Reset the queue only when the battle itself
  // changed (dateTime is the battle-start stamp); within one battle, just
  // pick up roster additions and keep every finished lookup (cache hits are
  // instant anyway).
  let battleStamp: string | null | undefined;
  watch(
    () => options.arena(),
    (a) => {
      const stamp = a?.dateTime ?? null;
      if (a && stamp === battleStamp) {
        ensureStats(a.vehicles);
        return;
      }
      battleStamp = stamp;
      battleGen += 1;
      stats.clear();
      pendingNames.clear();
      retryNames.clear();
      failedNames.clear();
      shipPending.clear();
      shipFailedGen.clear();
      if (shipTimer) {
        clearTimeout(shipTimer);
        shipTimer = null;
      }
      if (reprobeTimer) {
        clearTimeout(reprobeTimer);
        reprobeTimer = null;
      }
      if (softRetryTimer) {
        clearTimeout(softRetryTimer);
        softRetryTimer = null;
      }
      if (softReprobeTimer) {
        clearTimeout(softReprobeTimer);
        softReprobeTimer = null;
      }
      softRetryNames.clear();
      retriesLeft = 2;
      reprobesLeft = 10;
      softRetriesLeft = 2;
      softReprobesLeft = 3;
      if (a) ensureStats(a.vehicles);
    },
    { immediate: true },
  );

  /** Manual full refresh: wipe the backend session cache, re-queue the
   *  WHOLE roster, and mark every loaded row as refreshing WITHOUT
   *  clearing its values (a failed re-request keeps what was shown). */
  async function forceRefresh() {
    const arena = options.arena();
    if (!arena || inFlight) return;
    try {
      await api.clearRosterStatsCache();
    } catch {
      // older shell — the re-request may answer from cache; still useful
    }
    const vehicles = arena.vehicles.filter((v) => !isAiName(v.name));
    // The ship-scoped lists re-fetch too: drop their session cache entries
    // and the per-battle failure budget, and reset the attachments, so the
    // refreshed rows aggregate fresh numbers instead of the pre-refresh
    // lists. Each entry carries its own resolved realm (cross-server CW
    // rows live under their cluster's key).
    shipFailedGen.clear();
    forgetShipLists(
      vehicles.flatMap((v) => {
        const st = stats.get(v.id);
        const accountId = st?.accountId;
        if (accountId == null) return [];
        return [{ accountId, realm: st?.realm ?? options.realm() }];
      }),
    );
    for (const v of vehicles) {
      const st = stats.get(v.id);
      if (st && (st.ships !== undefined || st.shipsLoading)) {
        st.ships = undefined;
        st.shipsLoading = false;
      }
    }
    for (const v of vehicles) {
      const prev = stats.get(v.id);
      if (prev && !prev.loading) stats.set(v.id, { ...prev, loading: true });
    }
    for (const v of vehicles) pendingNames.add(v.name);
    if (!batchTimer && !inFlight && pendingNames.size > 0) {
      batchTimer = setTimeout(runBatch, 100);
    }
  }

  // Flipping the stats-source dimensions from the live head's mode popover
  // (or the settings) must attach lists to the rows already on screen —
  // the attached lists are scope-independent, so this only ever fills the
  // gaps. A PR-algorithm flip additionally drops the attachments (per-ship
  // PR values differ per algorithm, and shipListCacheKey re-keys with it),
  // so the lists re-fetch under the new caliber.
  watch(
    () => [shipScopeActive(), prAlgoForRequest()] as const,
    ([, algo], [, prevAlgo]) => {
      if (algo !== prevAlgo) {
        for (const v of options.arena()?.vehicles ?? []) {
          releaseShipRowsBySlot(v.id);
        }
      }
      ensureShipLists();
    },
  );

  // A late-resolved (or switched) realm changes every cache key — re-seed
  // the roster so lookups fire against the right realm instead of spinning
  // on "no data" results cached under the old one.
  watch(
    () => options.realm(),
    () => {
      const a = options.arena();
      if (a) ensureStats(a.vehicles);
    },
  );

  // The probe's identity lands seconds after the roster (a stable roster
  // plus the poller cadence), so the FIRST batch usually fires before any
  // per-name realm exists. Rows the ground truth then contradicts —
  // settled "no data" under the panel realm, or arbitrated onto another
  // cluster by the cross pass — re-queue under their REPORTED realm, or
  // the truth never reaches them (ensureStats skips rows that already
  // settled).
  watch(
    () => options.realms?.() ?? null,
    (map, prev) => {
      const a = options.arena();
      if (!map || !a) return;
      let gained = false;
      for (const name of Object.keys(map)) {
        if (map[name] && map[name] !== (prev?.[name] ?? "")) {
          gained = true;
          break;
        }
      }
      if (!gained) return;
      const panelRealm = options.realm();
      for (const v of a.vehicles) {
        if (isAiName(v.name)) continue;
        const reported = map[v.name];
        if (!reported || reported === panelRealm) continue;
        const st = stats.get(v.id);
        if (!st || st.loading) continue;
        if (st.accountId == null || (st.realm ?? panelRealm) !== reported) {
          stats.delete(v.id);
          pendingNames.add(v.name);
        }
      }
      if (pendingNames.size > 0 && !batchTimer && !inFlight) {
        batchTimer = setTimeout(runBatch, 250);
      }
    },
  );

  onBeforeUnmount(() => {
    rosterProgressAppliers.delete(applyProgressRow);
    battleGen += 1;
    if (batchTimer) clearTimeout(batchTimer);
    if (retryTimer) clearTimeout(retryTimer);
    if (reprobeTimer) clearTimeout(reprobeTimer);
    if (softRetryTimer) clearTimeout(softRetryTimer);
    if (softReprobeTimer) clearTimeout(softReprobeTimer);
    if (shipTimer) clearTimeout(shipTimer);
    // Empty the queues so an in-flight batch's reschedule path finds
    // nothing to re-run after unmount.
    pendingNames.clear();
    retryNames.clear();
    softRetryNames.clear();
    shipPending.clear();
  });

  return {
    forceRefresh, stats };
}

/**
 * One-shot name-keyed roster lookup for the post-battle panels. Serves warm
 * entries from the same module-scope cache the live pipeline uses (players
 * just seen in the live roster render instantly) and sends only the misses
 * as roster sub-batches through the shared pipeline's lanes. Names that
 * fail to resolve (not found / RPC error) are simply absent from the
 * returned map — callers render "—".
 *
 * `onArrive` (optional) fires for every entry the moment it lands — cache
 * hits synchronously, each sub-batch's rows as its RPC resolves, and once
 * more per player when the ship-scoped list attaches — so progressive
 * surfaces render first-arrived-first-shown instead of waiting for the
 * whole roster. Callers that only await the returned map are unaffected.
 *
 * `vehicles` (optional) is the arena roster the caller holds, when it
 * holds one: its per-row account ids ride each sub-batch so the backend
 * resolves the chunk with ONE account/info request instead of a per-name
 * account/list sweep (the live pipeline's cheap path). Callers without
 * any id source omit it and keep the name-only shape.
 */
export async function fetchRosterStatsByNames(
  names: string[],
  realm: string,
  onArrive?: (name: string, entry: RosterStat) => void,
  vehicles?: ReadonlyArray<{ name: string; id: number }> | null,
): Promise<Map<string, RosterStat>> {
  const out = new Map<string, RosterStat>();
  if (!realm) return out;
  const misses: string[] = [];
  // Cache hits answer a COPY, not the cached object itself: the ship-scoped
  // attach below writes `ships` onto the returned entries, and writing it
  // onto the shared cache entry would leak this battle's list verdict into
  // every FUTURE battle's cache hit — the live pipeline copies the entry
  // verbatim (ensureStats) and then skips the player's per-ship attach as
  // "already attached", pinning a stale or empty list for the rest of the
  // session.
  const settle = (name: string, entry: RosterStat) => {
    out.set(name, entry);
    onArrive?.(name, entry);
    // The copy does not receive resolveClanGate's in-place writeback on the
    // cache entry, so the gate re-fires against the COPY for the hidden +
    // clanful rows the post-battle seals grade (already-judged entries are a
    // no-op; concurrent lookups dedupe inside utils/clanWinrate). A
    // cross-server CW entry's clan lives on ITS cluster — the gate queries
    // there, not the panel realm (same rule as the live pipeline's gate).
    const key = rosterCacheKey(realm, name);
    resolveClanGate(entry, key, entry.realm ?? realm, (wr) => {
      if (entry.clanWinrate === undefined) entry.clanWinrate = wr;
    });
  };
  for (const name of names) {
    if (isAiName(name)) continue;
    const cached = statCache.get(rosterCacheKey(realm, name));
    if (cached) settle(name, { ...cached });
    else misses.push(name);
  }
  try {
    if (misses.length > 0) {
      // Sub-batches like the live pipeline: independent pipeline messages
      // whose landed chunks settle (and surface to `onArrive`) as they
      // arrive. The S1 never-memoize rule holds here too: a NULL row is
      // 'not known YET' (degraded vs genuinely absent), so it settles the
      // caller's dash but seeds NOTHING — a memoized dash would leak this
      // view's verdict into the live pipeline's cache and pin 'no data'
      // past the battle (ensureStats would never re-ask). A failed chunk
      // settles its names to dashes as well — the panels must not hold
      // the loading face on a state that will never ask again.
      const jobs: Promise<void>[] = [];
      for (let i = 0; i < misses.length; i += ROSTER_QUERY_CHUNK) {
        const chunkNames = misses.slice(i, i + ROSTER_QUERY_CHUNK);
        jobs.push(
          enqueueRosterBatch(
            chunkNames,
            // The caller's roster rides each chunk (see the docstring):
            // null when it holds no roster — the name-only shape.
            chunkAccountIds(chunkNames, vehicles ?? []),
            realm,
            false,
          ).then(
            (results) => {
              chunkNames.forEach((name, j) => {
                const r = results[j];
                const st = r ? rosterStatOf(r) : emptyStat(false);
                if (r) {
                  const key = rosterCacheKey(realm, name);
                  if (statCache.size >= STAT_CACHE_MAX) statCache.clear();
                  // The cache keeps the pristine entry; the caller gets a copy for
                  // the same ships-attachment isolation as the cache-hit path above.
                  statCache.set(key, st);
                }
                settle(name, { ...st });
              });
            },
            () => {
              // Transient lookup failure: settle the chunk's names to
              // dashes (never cache them) so the rows do not keep the
              // loading face on a wave that will never come.
              for (const name of chunkNames) settle(name, emptyStat(false));
            },
          ),
        );
      }
      await Promise.all(jobs);
    }
    // Ship-scoped source active → attach every resolved account's per-ship
    // list before returning, so the caller's rows aggregate complete data
    // (the same session-cached fetch the live pipeline uses). Runs on EVERY
    // call — including fully-warm ones (no batch misses): the returned
    // copies never inherit an earlier call's attachment, so a warm re-run
    // (the post-battle panel's dims watch, a second replay with overlapping
    // names) must re-attach or its ship-scoped columns dash. Warm
    // attachments answer from the session cache without new requests.
    if (
      columnsNeedShipStats(
        statsPrefsState.value.overlayColumns,
        statsPrefsState.value.prEnabled,
      )
    ) {
      // One pipeline message per account — each list attaches (and its row
      // re-settles through `onArrive`) the moment it lands; a slow player
      // no longer delays the rest of the wave. Each entry carries its own
      // realm: a cross-server CW row's list lives under ITS cluster's key.
      const shipJobs: Promise<void>[] = [];
      for (const [name, st] of out) {
        if (st.hidden || st.accountId == null) continue;
        const entryRealm = st.realm ?? realm;
        st.shipsLoading = true;
        // Surface the pending flag right away: the copies are not reactive,
        // so the caller's rows only re-render when `onArrive` replaces the
        // map — without this the row shows dashes (not the ship spinner)
        // until some other player's arrival happens to repaint it.
        onArrive?.(name, st);
        shipJobs.push(
          enqueueShipListQuery(entryRealm, st.accountId).then(
            (ships) => {
              // Only SUCCESSFUL lists attach to the caller's copies: a null
              // verdict here would pin the player to "no data" for the rest
              // of the session (the live pipeline skips ships !== undefined),
              // so failures stay "not requested" and retry with the next
              // battle.
              if (ships != null) st.ships = ships;
              st.shipsLoading = false;
              onArrive?.(name, st);
            },
            // The queue message itself rejected (a defensive arm — the
            // fetch resolves null on failure): never leave the copy's
            // spinner pinned, and re-settle so the row repaints.
            () => {
              st.shipsLoading = false;
              onArrive?.(name, st);
            },
          ),
        );
      }
      await Promise.all(shipJobs);
    }
  } catch {
    /* transient lookup failure — leave the misses out; cells show "—" */
  }
  return out;
}

/** Resolve ONE roster name's account key (id + cluster) for a follow-up
 *  lookup — the warm-cache read and the single-name batch of
 *  `fetchRosterStatsByNames` WITHOUT its ship-list attachment and
 *  hidden-profile clan gate: a caller that only needs the key (the kudos
 *  card's baseline lookup, stores/battleKudos) pays at most one request
 *  and triggers nothing on the side. Null for an empty realm, a name the
 *  batch could not answer, a hidden profile or an id-less row.
 *
 * `accountId` (optional) is the roster row's id when the caller holds one:
 *  it rides the single-name batch so the backend resolves the name without
 *  a nickname account/list request (null = the name-only path). */
export async function fetchRosterAccount(
  name: string,
  realm: string,
  accountId?: number | null,
): Promise<{ accountId: number; realm: string } | null> {
  if (!realm) return null;
  const key = rosterCacheKey(realm, name);
  const cached = statCache.get(key);
  let stat = cached;
  if (!stat) {
    const rows = await enqueueRosterBatch(
      [name],
      // The >0 filter mirrors the id path's own slot rule (a 0/negative id
      // is a walk-sourced placeholder, not an account) — without it a caller
      // holding a placeholder would ship an array the backend drops anyway.
      accountId != null && accountId > 0 ? [accountId] : null,
      realm,
      false,
    ).catch(() => null);
    const row = rows?.[0];
    if (!row) return null;
    stat = rosterStatOf(row);
    if (statCache.size >= STAT_CACHE_MAX) statCache.clear();
    statCache.set(key, stat);
  }
  if (stat.hidden || stat.accountId == null) return null;
  return { accountId: stat.accountId, realm: stat.realm ?? realm };
}
