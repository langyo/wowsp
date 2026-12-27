//! Player stats lookups and the live-roster batch: the process-lifetime
//! session cache, the name/id resolution passes (home realm + cross-server
//! Clan-Battles probes) and the `PlayerStats` assembly. Split from the former
//! single-file `commands/wg_api.rs`.

use anyhow::Result;

use std::collections::HashMap;
use std::time::Duration;

use futures::stream::{self, StreamExt};
use wowsp_tauri_shared::{CommandResult, PlayerStats};

use super::clans::{ClanTagInfo, fetch_clan_info_for_accounts};
use super::lookup_error::LookupError;
use super::shared::{
    AccountListEntry, WgError, WgResponse, account_list_one, account_nickname_by_id, encode_query,
    nickname_matches, parse_dog_tag, pick_verified_entry,
};
use super::stats_math::{PrAlgo, PvpStats, account_expected_pr_for, karma_of};
use crate::commands::network::HttpPair;

/// Fan-out cap for the batch name→account resolution — four searches in
/// flight. This is a LATENCY knob, not the rate limiter: WG and Lesta document
/// roughly 10 requests per second per IP, and the stats-family transport paces
/// every WG-family host at that budget (`upstream_health::pacing_interval_for`,
/// applied in `send_proxy_direct_chain`). The cap only decides how fast a
/// 24-name roster fills the paced slots.
const BATCH_CONCURRENCY: usize = 4;

/// Exact-name search hits carried per roster name into the account/info
/// sweep. The search index keeps STALE entries: an account renamed away
/// stays listed under its old nickname, and a freed nickname can later be
/// claimed by another account — so the first exact hit is not always the
/// account that actually bears the name (ghost + live pairs observed in
/// the wild). Three slots cover such pairs with margin while a full
/// 24-name roster stays far under the info endpoint's 100-id cap.
const EXACT_HIT_CANDIDATES: usize = 3;

/// account/info ids accepted per request (the endpoint's documented cap).
/// The batch's candidate ids stay well under one chunk; the cap only
/// guards pathological caller input.
const WG_INFO_IDS_PER_REQUEST: usize = 100;

/// Wait ladder between rate-limited (REQUEST_LIMIT_EXCEEDED) roster
/// attempts. The stats-family transport already paces every WG/Lesta request
/// under the documented 10 req/s per-IP cap (see
/// `upstream_health::pacing_interval_for`), so this ladder only has to cover
/// the burst a SECOND window spent before the gate could help: the main
/// window and the in-game overlay hold separate caches and fire the same
/// roster names at once.
const RATE_LIMIT_BACKOFF: [Duration; 2] = [Duration::from_millis(750), Duration::from_millis(1500)];

/// Total attempts one roster request may spend on rate limits: the initial
/// send plus one per rung of [`RATE_LIMIT_BACKOFF`].
const RATE_LIMIT_ATTEMPTS: usize = RATE_LIMIT_BACKOFF.len() + 1;

/// How long to wait before retrying a rate-limited answer, given how many
/// rate-limited answers this request already paid for (`spent`). `None`
/// means the answer is final — either it is not a rate limit (the caller
/// applies its own policy: the SOURCE_NOT_AVAILABLE single retry, or
/// degradation) or the ladder is exhausted. Pure — unit-tested.
fn rate_limit_backoff(error: &WgError, spent: usize) -> Option<Duration> {
    if !error.is_rate_limited() {
        return None;
    }
    RATE_LIMIT_BACKOFF.get(spent).copied()
}

/// What a non-`ok` WG answer means for the caller's failure policy.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum RefusalClass {
    /// The request was never served for a reason that clears by itself: the
    /// per-IP rate limit (once the ladder is spent) or the intermittent
    /// SOURCE_NOT_AVAILABLE envelope (once its single retry is spent). The
    /// affected name degrades — uncached — and a later poll retries.
    Transient,
    /// Anything else: INVALID_APPLICATION_ID (407 — the documented symptom of
    /// a WG id used on Lesta), ACCESS_DENIED, a blocked client, a schema
    /// change. Retrying and rendering "no data" would hide a configuration or
    /// access fault behind a blank roster, so the batch fails LOUDLY and the
    /// frontend ladder retries the few requests it costs.
    Hard,
}

/// Classify one non-`ok` answer — the seam between "degrade this name" and
/// "fail the batch". Pure — unit-tested: a misclassification either hides a
/// configuration fault (Hard treated as Transient) or turns a recoverable
/// burst into a failed battle (Transient treated as Hard).
fn classify_refusal(error: &WgError) -> RefusalClass {
    if error.is_rate_limited() || error.is_source_unavailable() {
        RefusalClass::Transient
    } else {
        RefusalClass::Hard
    }
}

/// One log-friendly summary of a chunk's transient search refusals: the
/// official message when they all agree, a count when they do not, empty when
/// there are none. Pure — unit-tested. (The nickname never appears: these are
/// API messages, not queries.)
fn refusal_summary(label: &str, messages: &[String]) -> String {
    let mut unique: Vec<&str> = messages.iter().map(String::as_str).collect();
    unique.sort_unstable();
    unique.dedup();
    match unique.as_slice() {
        [] => String::new(),
        [one] => format!("{label}: {one}"),
        distinct => format!("{label}: {} distinct refusals", distinct.len()),
    }
}

/// The next step for one non-`ok` roster answer: back off and retry (rate
/// limit), take the ONE SOURCE_NOT_AVAILABLE retry, or accept the answer as
/// final. Pure — unit-tested: this is the single expression of the retry
/// policy, so the search loop and the info loop cannot drift apart.
fn next_retry_step(error: &WgError, rate_limited: usize, source_retried: bool) -> RetryStep {
    if let Some(wait) = rate_limit_backoff(error, rate_limited) {
        return RetryStep::Wait(wait);
    }
    if error.is_source_unavailable() && !source_retried {
        return RetryStep::SourceRetry;
    }
    RetryStep::Final(classify_refusal(error))
}

/// What [`next_retry_step`] decided. See there.
#[derive(PartialEq, Eq, Debug)]
enum RetryStep {
    /// Sleep this long, then retry (a rate-limited answer with ladder left).
    Wait(Duration),
    /// Retry at once — the intermittent SOURCE_NOT_AVAILABLE envelope gets
    /// exactly one of these per request (the behavior this path always had).
    SourceRetry,
    /// Stop: degrade (`Transient`) or fail the batch (`Hard`).
    Final(RefusalClass),
}

/// One roster request's answer after the retry policy.
enum RosterAnswer<T> {
    /// A decoded `status: "ok"` answer.
    Ok(WgResponse<T>),
    /// A TRANSIENT refusal that outlived the policy, carrying the official
    /// message so the caller's log says WHAT was refused. The caller degrades
    /// the affected names (and never caches them).
    Degraded(String),
}

/// Drive one roster request through the retry policy — the ONLY place the
/// policy is applied, shared by the account/list search and the account/info
/// sweep so neither can lose an arm (the A1 regression was the info loop
/// silently missing the SOURCE_NOT_AVAILABLE retry). `fetch` performs exactly
/// one request + decode; its `Err` is the hard transport/decode shape and is
/// returned unchanged. `label` prefixes the hard-refusal error so the
/// historical `"{label}: {message}"` text survives.
async fn with_roster_retry<T, Fut, F>(label: &str, mut fetch: F) -> Result<RosterAnswer<T>>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<WgResponse<T>>>,
{
    let mut rate_limited = 0usize;
    let mut source_retried = false;
    loop {
        let parsed = fetch().await?;
        if parsed.status == "ok" {
            return Ok(RosterAnswer::Ok(parsed));
        }
        match next_retry_step(&parsed.error, rate_limited, source_retried) {
            RetryStep::Wait(wait) => {
                rate_limited += 1;
                tracing::debug!(
                    label,
                    attempt = rate_limited + 1,
                    total = RATE_LIMIT_ATTEMPTS,
                    wait_ms = wait.as_millis() as u64,
                    "roster request rate limited — backing off"
                );
                tokio::time::sleep(wait).await;
            },
            RetryStep::SourceRetry => {
                source_retried = true;
                tracing::debug!(
                    label,
                    "roster request answered SOURCE_NOT_AVAILABLE — retrying once"
                );
            },
            RetryStep::Final(RefusalClass::Transient) => {
                return Ok(RosterAnswer::Degraded(
                    parsed.error.message.unwrap_or_default(),
                ));
            },
            RetryStep::Final(RefusalClass::Hard) => {
                anyhow::bail!("{label}: {}", parsed.error.message.unwrap_or_default())
            },
        }
    }
}

/// Process-lifetime roster answers, keyed (realm, name) — see the batch
/// command's doc comment. Values are PRE-algo base stats; `None` (not
/// found) is cached too, mirroring the client-side caches this serves.
type RosterStatsCache = HashMap<(String, String), Option<PlayerStats>>;
static ROSTER_STATS_CACHE: std::sync::LazyLock<std::sync::Mutex<RosterStatsCache>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// Cached answer for one roster name — `Some(None)` is a cached MISS, an
/// absent entry still needs resolving. Infallible on a poisoned lock (the
/// critical sections are trivial clones, and degrading to a cache miss
/// just re-fetches). Shared by the WG and CN batch arms.
pub(crate) fn roster_cache_get(realm: &str, name: &str) -> Option<Option<PlayerStats>> {
    let cache = ROSTER_STATS_CACHE.lock().ok()?;
    cache.get(&(realm.to_string(), name.to_string())).cloned()
}

/// Wipe the process-lifetime roster cache — the manual "refresh stats"
/// button clears this before re-queueing the roster so the batch is a true
/// from-scratch request instead of instant session-cache answers. The
/// per-ship session cache (the ship-scoped roster source both windows
/// share — see ship_stats.rs) rides along, so a forced refresh stays
/// forced there too.
#[tauri::command]
pub fn clear_roster_stats_cache() -> CommandResult<()> {
    if let Ok(mut cache) = ROSTER_STATS_CACHE.lock() {
        cache.clear();
    }
    forget_absent_ids();
    super::ship_stats::clear_ship_stats_session_cache();
    Ok(())
}

/// Store one roster name's PRE-algo answer. See [`roster_cache_get`].
pub(crate) fn roster_cache_insert(realm: &str, name: &str, stats: Option<PlayerStats>) {
    if let Ok(mut cache) = ROSTER_STATS_CACHE.lock() {
        cache.insert((realm.to_string(), name.to_string()), stats);
    }
}

/// Ids the API has PROVEN absent, keyed (realm, account_id).
///
/// The name cache cannot answer this: an id-carrying slot only trusts a cached
/// row whose `account_id` IS its id (anything else is a namesake), so an
/// absent id has no cache entry to hit and every re-ask wave re-issued one
/// account/info + one clans sweep for the same chunk — up to a dozen waves a
/// battle. An id's absence IS definitive, though: account/info answers
/// `status: "ok"` with NO node for an unknown id (the documented shape, see
/// `account_nickname_by_id`), which is a fact about the account rather than a
/// transient upstream mood. Remembering it costs the common (id) path ONE
/// network round per absent id per process. Degraded sweeps and transport
/// failures never reach here — only a successful sweep can prove absence.
type RosterIdAbsence = std::collections::HashSet<(String, i64)>;
static ROSTER_ID_ABSENT: std::sync::LazyLock<std::sync::Mutex<RosterIdAbsence>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

/// Whether `realm`/#`id` is a known-absent account (see
/// [`ROSTER_ID_ABSENT`]). A poisoned lock reads as "not known absent": the
/// only cost is one re-ask.
fn id_known_absent(realm: &str, id: i64) -> bool {
    ROSTER_ID_ABSENT
        .lock()
        .map(|absent| absent.contains(&(realm.to_string(), id)))
        .unwrap_or(false)
}

/// Remember that `realm`/#`id` does not exist; false when it was already
/// known. See [`ROSTER_ID_ABSENT`].
fn remember_id_absent(realm: &str, id: i64) -> bool {
    ROSTER_ID_ABSENT
        .lock()
        .map(|mut absent| absent.insert((realm.to_string(), id)))
        .unwrap_or(false)
}

/// Wipe the id-absence set — the manual "refresh stats" button clears it with
/// the name cache, so a forced refresh re-asks even the ids proven absent.
fn forget_absent_ids() {
    if let Ok(mut absent) = ROSTER_ID_ABSENT.lock() {
        absent.clear();
    }
}

/// The ids a SUCCESSFUL sweep proved absent: the requested ids with no node in
/// the answer. A refused sweep proves NOTHING — not even with partial data
/// from the chunks that landed, because the ids of the failed chunk are
/// simply unasked — so it yields no ids. Pure — unit-tested; this is the rule
/// that keeps a transient failure from becoming a permanent "no such
/// account".
fn ids_absent_from_sweep(sweep: &InfoSweep, ids: &[i64]) -> Vec<i64> {
    if sweep.refused.is_some() {
        return Vec::new();
    }
    let Some(data) = sweep.data.as_ref() else {
        return Vec::new();
    };
    ids.iter()
        .copied()
        .filter(|id| data.get(id.to_string()).is_none())
        .collect()
}

/// Look up one player's stats by name on the given realm. `pr_algo` selects
/// the PR algorithm ("winrate" default / "expected" = wows-numbers); see
/// [`PrAlgo`]. Rejects with a structured [`LookupError`] so the UI can
/// localize "not found" and show the official API's error detail.
///
/// Logging: one line at each end of the request — the QUERY'S LENGTH, never
/// the nickname itself, matching the roster batch's count-only discipline —
/// plus ONE `warn` on the failure exit (see the wrapper below).
#[tauri::command]
pub async fn lookup_player_stats(
    name: String,
    realm: String,
    pr_algo: Option<String>,
) -> Result<PlayerStats, LookupError> {
    // Field-report anchor: successful lookups log nothing anywhere on this
    // path, so a "the app dies when I query X" report could not be told
    // apart from "the lookup never ran" (the 2026-10-13 crash triage paid
    // for that gap).
    let algo = PrAlgo::from_param(pr_algo.as_deref());
    let lookup_started = std::time::Instant::now();
    let query_len = name.trim().chars().count();
    tracing::info!(
        realm = %realm,
        algo = ?algo,
        query_len,
        "interactive stats lookup started"
    );
    match lookup_player_stats_inner(name, realm.clone(), algo).await {
        Ok(stats) => {
            tracing::info!(
                realm = %stats.realm,
                account_id = stats.account_id,
                hidden = stats.hidden,
                elapsed_ms = lookup_started.elapsed().as_millis() as u64,
                "interactive stats lookup finished"
            );
            Ok(stats)
        },
        // The failure exit used to be silent — a "the card shows an error"
        // report left only the "started" line to reason from. ONE warn line
        // carries the realm, the structured kind (not found / api) and the
        // OFFICIAL API message when one came back, which is what a support
        // bundle needs.
        //
        // NOT the error's Display: for AccountNotFound that embeds the queried
        // nickname, the exact thing the doc above promises never leaves memory.
        // The length plus the official detail identify the failure without it.
        Err(e) => {
            tracing::warn!(
                realm = %realm,
                kind = ?e.kind,
                elapsed_ms = lookup_started.elapsed().as_millis() as u64,
                query_len,
                detail = %e.detail.as_deref().unwrap_or(""),
                "interactive stats lookup failed"
            );
            Err(e)
        },
    }
}

/// [`lookup_player_stats`] body — the command above owns the started /
/// finished / failed log lines, so this stays a plain request path.
async fn lookup_player_stats_inner(
    name: String,
    realm: String,
    algo: PrAlgo,
) -> Result<PlayerStats, LookupError> {
    if realm == "cn" {
        return super::wg_api_cn::lookup_player_stats(name, algo).await;
    }
    let app_id = super::wg_realm::application_id(&realm);
    let host = super::wg_realm::api_host(&realm).map_err(|e| LookupError::from(e.to_string()))?;
    let vortex_host =
        super::wg_realm::vortex_host(&realm).map_err(|e| LookupError::from(e.to_string()))?;
    // Per-request timeout — a hung connection must not block a UI lookup
    // indefinitely.
    let clients = crate::commands::network::HttpPair::build(|b| b.timeout(Duration::from_secs(15)))
        .map_err(|e| LookupError::from(e.to_string()))?;

    // 1. Resolve the query to an account. A purely numeric query is a UID
    //    ("nickname or UID" search): hit account/info directly and only fall
    //    back to the name search when the id doesn't resolve (numeric-looking
    //    nicknames are rare but exist). `resolved_by_uid` marks the direct
    //    path — its nickname came live from account/info, so the ghost
    //    guard below has nothing to add.
    let mut resolved_by_uid = false;
    let entry = match name.trim().parse::<i64>() {
        // anyhow→LookupError boundary: the structured rejection keeps its
        // `From<String>` bridge, so the anyhow error renders through its
        // Display (the historical message) on the way in.
        Ok(uid) if uid > 0 => {
            match account_nickname_by_id(&clients, &app_id, host, uid)
                .await
                .map_err(|e| e.to_string())?
            {
                Some(nickname) => {
                    resolved_by_uid = true;
                    Some(AccountListEntry {
                        account_id: uid,
                        nickname,
                    })
                },
                None => account_list_one(&clients, &app_id, host, &name).await?,
            }
        },
        _ => account_list_one(&clients, &app_id, host, &name).await?,
    }
    .ok_or_else(|| LookupError::not_found_account(name.clone(), realm.clone()))?;

    // 2-4. account/info, clan tag and Vortex dog tag only need the account
    //    id — run the three requests concurrently instead of serially.
    let info_fut = async {
        // pvp_solo/div2/div3 and the rank_* splits are extra-gated: without
        // the `extra` param the API omits them entirely (division winrates
        // render "—", ranked stats vanish).
        let url = format!(
            "https://{host}/wows/account/info/?application_id={app_id}&account_id={}\
             &extra=statistics.pvp_solo,statistics.pvp_div2,statistics.pvp_div3,\
             statistics.rank_solo,statistics.rank_div2,statistics.rank_div3",
            entry.account_id
        );
        let resp = super::upstream_health::recorded_get(&clients, host, "account/info", url)
            .await
            .map_err(|e| e.to_string())?;
        super::shared::decode_wg_json::<WgResponse<serde_json::Value>>(resp, "account/info")
            .await
            .map_err(|e| e.to_string())
    };
    let clan_fut =
        async { fetch_clan_info_for_accounts(&clients, &app_id, host, &[entry.account_id]).await };
    let dog_tag_fut = async {
        let resp = super::upstream_health::best_effort_get(
            &clients,
            vortex_host,
            "vortex dog tag",
            format!("https://{vortex_host}/api/accounts/{}", entry.account_id),
        )
        .await?;
        let vortex: Option<serde_json::Value> = resp.json().await.ok();
        vortex
            .as_ref()
            .and_then(|v| {
                v.get("data")
                    .and_then(|d| d.get(entry.account_id.to_string()))
                    .and_then(|p| p.get("dog_tag"))
                    .filter(|t| !t.is_null())
            })
            .and_then(parse_dog_tag)
    };
    let (info, clan_map, dog_tag) = tokio::join!(info_fut, clan_fut, dog_tag_fut);
    let info: WgResponse<serde_json::Value> = info?;

    // Ghost guard: the search index keeps stale entries under names their
    // account renamed away (and freed names other accounts later claimed),
    // and account_list_one takes the first exact hit. account/info answers
    // the LIVE nickname — when it disagrees with the query, the resolved
    // account is a dormant ghost, and "not found" beats pinning a
    // stranger's (possibly hidden) profile on the card. The UID fast path
    // already answered a live nickname; nothing to verify there.
    if !resolved_by_uid {
        let live = info
            .data
            .as_ref()
            .and_then(|d| d.get(entry.account_id.to_string()))
            .and_then(|v| v.get("nickname"))
            .and_then(|n| n.as_str());
        if let Some(live) = live {
            if !nickname_matches(&name, live) {
                return Err(LookupError::not_found_account(name, realm));
            }
        }
    }

    // Expected algorithm: replace the winrate proxy with the wows-numbers PR
    // aggregated over the player's per-ship randoms (one extra ships/stats
    // request — see `account_expected_pr_for`). Computed before the assembly
    // below consumes `entry`/`realm`. Unavailable inputs (expected table or
    // ship rows) yield None — the card renders "--", the lookup itself must
    // not fail over a rating.
    let expected_pr = if algo == PrAlgo::Expected {
        account_expected_pr_for(&realm, entry.account_id).await
    } else {
        None
    };
    // Hidden profiles return null statistics; player_stats_from_info surfaces
    // that as hidden=true.
    let mut stats = player_stats_from_info(entry, realm, info.data.as_ref(), &clan_map);
    stats.dog_tag = dog_tag;
    if algo == PrAlgo::Expected {
        stats.pr = expected_pr;
        // Same school-consistency guard as the batch (apply_batch_pr_algo):
        // the expected algorithm has no ranked per-ship path, so the
        // winrate-proxy ranked/global PRs must not ride along on the same
        // card.
        stats.ranked_pr = None;
        stats.global_pr = None;
    }
    Ok(stats)
}

/// Event carrying one settled slot of a CN roster batch — the UI paints
/// the name the moment it resolves instead of waiting for the whole chunk
/// (the CN arm resolves each miss serially in two stages, so a degraded
/// vortex used to hold every row hostage for the full chunk). Wire shape
/// mirrors the frontend's `RosterStatsProgress` (camelCase).
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RosterStatsProgress {
    /// The realm the batch ran on (always "cn" — only the CN arm resolves
    /// per-name).
    pub realm: String,
    /// The roster name the slot settled for.
    pub name: String,
    /// The PR algorithm the batch ran under ([`PrAlgo::as_param`]) — a
    /// pref flip between request and event must not adopt the stale
    /// caliber.
    pub algo: &'static str,
    /// The settled row — EXACTLY what the batch answer array carries for
    /// the slot (already PR-algo shaped; null = settled not-found).
    pub stats: Option<PlayerStats>,
}

/// Event the roster batch streams its per-slot settlements on.
pub(crate) const ROSTER_STATS_PROGRESS_EVENT: &str = "wowsp://roster-stats-progress";

/// The command's progress sink: serializes one settled slot and emits it
/// to every window. Emission failures are logged and swallowed — a dead
/// webview must never fail the lookup it paints.
struct RosterStatsProgressEmitter {
    app: tauri::AppHandle,
    realm: String,
    algo: &'static str,
}

impl RosterStatsProgressEmitter {
    fn emit(&self, name: &str, row: Option<&PlayerStats>) {
        let payload = RosterStatsProgress {
            realm: self.realm.clone(),
            name: name.to_string(),
            algo: self.algo,
            stats: row.cloned(),
        };
        use tauri::Emitter;
        if let Err(e) = self.app.emit(ROSTER_STATS_PROGRESS_EVENT, &payload) {
            tracing::warn!(error = %e, "emit roster-stats progress failed");
        }
    }
}

/// The batch command's core for direct in-process callers (contribution's
/// team-winrate enrichment) and the `ids`-carrying command arm: no progress
/// stream, and the roster ids path as an explicit parameter.
///
/// `ids` is index-aligned with `names` (`None` where a name carries no
/// account id). An EMPTY vec is "no ids", which keeps the name-only behavior
/// byte for byte; a slot carrying an id resolves through the EXACT path
/// instead — one account/info for up to [`WG_INFO_IDS_PER_REQUEST`] ids,
/// verified against the live nickname — so an RU roster costs a couple of
/// requests instead of one account/list search per player (Lesta's per-IP
/// budget is what the 2026-12-27 battles exhausted).
pub(crate) async fn lookup_players_stats_batch_core(
    names: Vec<String>,
    ids: Vec<Option<i64>>,
    realm: String,
    pr_algo: Option<String>,
    cross_realm: Option<bool>,
) -> CommandResult<Vec<Option<PlayerStats>>> {
    let algo = PrAlgo::from_param(pr_algo.as_deref());
    if names.is_empty() {
        return Ok(Vec::new());
    }
    if realm == "cn" {
        return Ok(super::wg_api_cn::lookup_players_stats_batch(names, algo, None).await?);
    }
    Ok(lookup_roster(names, ids, realm, cross_realm.unwrap_or(false), algo).await?)
}

/// Look up many players in one shot (live-roster fast path): N× account/list
/// resolved with bounded parallelism, then ONE account/info and ONE
/// clans/accountinfo for all resolved ids combined. Returns one entry per input name,
/// in order; `None` = account not found, no exact-name match, or the lookup
/// failed — roster UIs render that as "no data" rather than failing the
/// whole panel.
///
/// Answers are memoized per process, keyed (realm, name): the main window
/// and the in-game overlay each fire the same roster names every battle,
/// and without the shared cache each re-fetches the other's answers —
/// twice the WG request storm per battle, which is how the shared per-IP
/// rate limit ends up starving both windows mid-session. Values are the
/// PRE-algo base stats (`apply_batch_pr_algo` runs per response, so both
/// PR algorithms share one cache). Cached session-long, mirroring the
/// client-side caches it serves: neither window refreshes roster stats
/// mid-session today either.
///
/// Name resolution additionally verifies the search index's exact hits
/// against account/info's LIVE nickname (see [`pick_verified_entry`]):
/// the index keeps stale entries under names their account renamed away,
/// and an innocent-looking exact match can be a dormant ghost — the rosters
/// then show a stranger's (possibly hidden) profile, the false "hidden
/// stats" reports.
///
/// `pr_algo` selects the PR algorithm. Under "expected" every entry answers
/// PR=None (see [`apply_batch_pr_algo`]): the roster line then renders its
/// "—" fallback instead of a winrate proxy the player card wouldn't agree
/// with.
///
/// `cross_realm` enables the cross-server Clan-Battles pass — CW rosters
/// can field players from the other WG clusters, whose names the home
/// cluster cannot explain (see [`lookup_roster`]). Omitted/None keeps the
/// historical single-realm behavior; adopted entries carry their true
/// realm in [`PlayerStats::realm`].
///
/// `ids` is the roster ids path (the in-game plugin's rows carry the WG
/// account id of every player): index-aligned with `names`, `None` where a
/// name has none, and omitted/`null` keeps today's name-only behavior
/// byte for byte. Id-carrying slots resolve through ONE account/info over up
/// to [`WG_INFO_IDS_PER_REQUEST`] ids instead of one account/list search per
/// nickname — the request volume that keeps the RU cluster inside Lesta's
/// per-IP limit. The RPC argument names are frozen (`names`, `ids`, `realm`,
/// `prAlgo`, `crossRealm`; snake_case spellings accepted) and the answer
/// stays index-aligned with `names`.
///
/// The `AppHandle` is injected by Tauri, never passed by the caller: each CN
/// slot settles → one [`ROSTER_STATS_PROGRESS_EVENT`] with the slot's final
/// row, while the returned array stays the authoritative, ordered answer.
#[tauri::command]
pub async fn lookup_players_stats_batch(
    app: tauri::AppHandle,
    names: Vec<String>,
    ids: Option<Vec<Option<i64>>>,
    realm: String,
    pr_algo: Option<String>,
    cross_realm: Option<bool>,
) -> CommandResult<Vec<Option<PlayerStats>>> {
    if realm == "cn" && !names.is_empty() {
        let algo = PrAlgo::from_param(pr_algo.as_deref());
        let emitter = RosterStatsProgressEmitter {
            app,
            realm: realm.clone(),
            algo: algo.as_param(),
        };
        let sink = |name: &str, row: Option<&PlayerStats>| emitter.emit(name, row);
        return Ok(super::wg_api_cn::lookup_players_stats_batch(names, algo, Some(&sink)).await?);
    }
    lookup_players_stats_batch_core(names, ids.unwrap_or_default(), realm, pr_algo, cross_realm)
        .await
}

/// The WG clusters that can interleave rosters in cross-server Clan
/// Battles (the live arena file carries no realm per player — only
/// nicknames — so a foreign opponent is indistinguishable from a
/// not-found name until the other clusters are asked). Lesta (ru) and CN
/// (cn) run isolated account pools that never meet the WG clusters, so a
/// home realm outside the pool disables the cross pass outright.
const CROSS_REALM_POOL: [&str; 3] = ["eu", "na", "asia"];

/// How recent a candidate's `last_battle_time` must be (unix seconds
/// before "now") to count as "this account is playing right now" evidence
/// in [`pick_cross_realm_hit`]. Clan Battles queue back-to-back within a
/// session; a foreign same-name account that last played days ago is a
/// namesake, not the roster player.
const CROSS_RECENT_WINDOW_SECS: i64 = 6 * 3600;

/// The cross-realm probe set for a home realm: the other WG clusters, or
/// empty when the home realm's matchmaking never meets foreign players.
/// Pure — unit-tested.
pub(crate) fn cross_probe_realms(home: &str) -> Vec<String> {
    if CROSS_REALM_POOL.contains(&home) {
        CROSS_REALM_POOL
            .iter()
            .filter(|probe| **probe != home)
            .map(|probe| probe.to_string())
            .collect()
    } else {
        Vec::new()
    }
}

/// The roster resolution core behind the batch command above (the plugin's
/// roster rows feed it). `ids` optionally carries each name's
/// WG account id (the plugin's roster rows have them; index-aligned, None
/// where absent). An id that verifies against the LIVE nickname is exact —
/// and for a slot WITH an id that exactness rules everything: a cached or
/// name-searched answer belonging to a DIFFERENT account is a namesake and
/// must never preempt the id evidence (cache hits are checked against the
/// id, and the name path runs for such slots only as a last-resort
/// fallback for ids the API cannot verify anywhere). `cross_realm` enables
/// the cross-server Clan-Battles pass: slots the home realm cannot explain
/// are probed on the other WG clusters — id-carrying slots by their EXACT id,
/// id-less ones by name — and a slot degraded by the home pass, or one the
/// home realm resolved, never joins it (see [`cross_probe_slots`]), so a
/// same-realm battle
/// answers exactly as before.
pub(crate) async fn lookup_roster(
    names: Vec<String>,
    ids: Vec<Option<i64>>,
    realm: String,
    cross_realm: bool,
    algo: PrAlgo,
) -> Result<Vec<Option<PlayerStats>>> {
    // CN runs its own API surface (`wg_api_cn`, vortex + clanbase) with no
    // id-based path — ids and the cross-server pass are WG-cluster
    // concepts. The command above routes here after its own CN check, so
    // this guard exists for the in-game bridge, which calls in directly.
    // No progress sink: the bridge is an internal caller and keeps the
    // resolve-barrier-only contract.
    if realm == "cn" {
        return super::wg_api_cn::lookup_players_stats_batch(names, algo, None).await;
    }
    // Per-request timeout so one hung connection can't stall the roster all
    // battle long, plus a short connect budget: a dead host (or a proxy
    // about to fall back to the direct twin) must fail its handshake in
    // seconds instead of crawling toward the 15s total per attempt.
    let clients = crate::commands::network::HttpPair::build(|b| {
        b.timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(3))
    })?;

    // Ids are only trusted when they line up with the names one-to-one: a
    // misaligned array would attribute one player's id to another slot, and in
    // a cross-capable group that can surface the WRONG realm's player. A
    // mismatch is treated as "no ids" — the byte-identical name-only contract
    // — and said out loud, because it is a caller bug.
    let supplied_ids = ids.len();
    let ids = match trusted_roster_ids(&names, ids) {
        Some(ids) => ids,
        None => {
            tracing::warn!(
                ids = supplied_ids,
                names = names.len(),
                "roster ids ignored — length does not match the name list"
            );
            Vec::new()
        },
    };

    // The slot's exact account id, when the caller has one (> 0).
    let slot_id =
        |slot: usize| -> Option<i64> { ids.get(slot).copied().flatten().filter(|id| *id > 0) };

    // 0. Session cache: answer the hits on the spot, resolve only the
    //    misses. Slots track the original positions so the response order
    //    keeps matching the input order. Values are PRE-algo; the algorithm
    //    pass at the very end shapes the response copies.
    //    An id-carrying slot trusts a cached hit only when it IS that
    //    account — anything else under the same nickname is a namesake.
    let mut answers: Vec<Option<PlayerStats>> = vec![None; names.len()];
    let mut misses: Vec<(usize, String)> = Vec::new();
    for (slot, name) in names.iter().enumerate() {
        let id_trusted = match slot_id(slot) {
            Some(id) => {
                answers[slot] = roster_cache_get(&realm, name)
                    .flatten()
                    .filter(|st| st.account_id == id);
                answers[slot].is_some()
            },
            None => match roster_cache_get(&realm, name) {
                Some(cached) => {
                    answers[slot] = cached;
                    true
                },
                None => false,
            },
        };
        if !id_trusted {
            misses.push((slot, name.clone()));
        }
    }

    // Slots the HOME name pass failed TRANSIENTLY. They are sealed off from
    // the cross-server pass and the id fallback below: a name that merely
    // timed out is not evidence that the player is on another cluster, and
    // letting a foreign namesake be adopted over a real home player would
    // trade "no data" for wrong data.
    let mut degraded: Vec<bool> = vec![false; names.len()];

    // 1+2. Id-carrying slots resolve by id ONLY (home cluster first): a
    //      home name-search answer for them could only be a different,
    //      same-named account. Id-less slots take the classic name path.
    //      Both paths share the merged info/clan sweep below.
    let mut id_misses: Vec<(usize, String, i64)> = Vec::new();
    let mut name_misses: Vec<(usize, String)> = Vec::new();
    for (slot, name) in &misses {
        match slot_id(*slot) {
            Some(id) => id_misses.push((*slot, name.clone(), id)),
            None => name_misses.push((*slot, name.clone())),
        }
    }
    // An id the API already PROVED absent needs no request. Without this every
    // re-ask wave (up to a dozen a battle) re-issued one account/info + one
    // clans sweep for the same chunk — see ROSTER_ID_ABSENT. The slot stays
    // unresolved (absence is an answer, not a failure) and the name fallback
    // at step 4 still runs, because it exists for ids the API does not know.
    let id_misses_before_absence = id_misses.len();
    id_misses.retain(|(_, _, id)| !id_known_absent(&realm, *id));
    if id_misses.len() < id_misses_before_absence {
        tracing::debug!(
            realm = %realm,
            skipped = id_misses_before_absence - id_misses.len(),
            "roster id misses skipped — absence already proven"
        );
    }
    if !id_misses.is_empty() {
        // A home-realm transport/API failure rejects the batch like the
        // name path below — the bridge's FAILURE_BACKOFF then retries
        // instead of the request settling as permanent "no data".
        let hits = match resolve_ids_on_realm(&clients, &realm, &id_misses).await {
            Ok(hits) => hits,
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    realm = %realm,
                    names = id_misses.len(),
                    "roster id resolution failed"
                );
                return Err(e);
            },
        };
        id_misses.retain(|(slot, name, _)| match hits.get(slot) {
            Some(stats) => {
                roster_cache_insert(&realm, name, Some(stats.clone()));
                answers[*slot] = Some(stats.clone());
                false
            },
            None => true,
        });
    }
    if !name_misses.is_empty() {
        let miss_names: Vec<String> = name_misses.iter().map(|(_, n)| n.clone()).collect();
        let resolved = match resolve_names_on_realm(&clients, &realm, &miss_names).await {
            Ok(resolved) => resolved,
            Err(e) => {
                // Only a HARD failure reaches here now (the API was never
                // reached, or its body would not decode): the frontend retries
                // with backoff and then re-probes slowly, but a field report
                // needs the failure HERE — until this line existed a
                // dead-battle report had zero server-side evidence. A
                // rate-limited name degrades per name instead (see
                // resolve_names_on_realm).
                tracing::warn!(
                    error = %e,
                    realm = %realm,
                    names = miss_names.len(),
                    "roster stats batch failed"
                );
                return Err(e);
            },
        };
        for ((slot, name), outcome) in name_misses.iter().zip(resolved) {
            if matches!(outcome, NameOutcome::Unresolved) {
                degraded[*slot] = true;
            }
            if let Some(stats) = cache_name_outcome(&realm, name, &outcome) {
                answers[*slot] = Some(stats);
            }
        }
    }

    // 3. Cross-server Clan-Battles pass. Only slots the home cluster FAILED
    //    to explain participate, so the common same-realm battle costs
    //    nothing extra and a home-realm answer is never second-guessed.
    if cross_realm {
        let probes = cross_probe_realms(&realm);
        // A degraded slot stays out of the pass entirely, and the heuristic
        // NAME probe is id-less slots only: an exact id is the only thing that
        // may answer an id-carrying slot across clusters (see cross_probe_slots
        // / the degraded ledger above).
        let resolved_flags: Vec<bool> = answers.iter().map(Option::is_some).collect();
        let has_id_flags: Vec<bool> = (0..names.len())
            .map(|slot| slot_id(slot).is_some())
            .collect();
        let (id_probe, name_probe) = cross_probe_slots(&resolved_flags, &degraded, &has_id_flags);
        if !probes.is_empty() && !(id_probe.is_empty() && name_probe.is_empty()) {
            // 3a. Foreign id probe for id-carrying slots (exact): a
            //     verified id + LIVE-nickname pair on any cluster IS the
            //     player — WG account ids are only unique per realm, but
            //     the nickname check rejects every wrong cluster's
            //     same-numbered stranger. First verifying cluster wins; two
            //     clusters agreeing on BOTH the id and the nickname would
            //     be an unresolvable same-numbered namesake pair, too rare
            //     to trade the near-certain hit for a None.
            let mut id_entries: Vec<(usize, String, i64)> = id_probe
                .iter()
                .filter_map(|&slot| slot_id(slot).map(|id| (slot, names[slot].clone(), id)))
                .collect();
            if !id_entries.is_empty() {
                for probe in &probes {
                    // Session-cache consult first (keyed (probe, name)): a
                    // CW rematch against the same clan answers the foreign
                    // ids with zero WG calls, mirroring the name probe.
                    let cached_hits: HashMap<usize, PlayerStats> = id_entries
                        .iter()
                        .filter_map(|(slot, name, id)| {
                            roster_cache_get(probe, name)
                                .flatten()
                                .filter(|st| st.account_id == *id)
                                .map(|st| (*slot, st))
                        })
                        .collect();
                    id_entries.retain(|(slot, _, _)| match cached_hits.get(slot) {
                        Some(stats) => {
                            answers[*slot] = Some(stats.clone());
                            false
                        },
                        None => true,
                    });
                    if id_entries.is_empty() {
                        break;
                    }
                    // Ids this cluster already proved absent are skipped here
                    // too, so the absence ledger pays off on every cluster
                    // (the set is keyed (realm, id), so a home-cluster absence
                    // never hides a foreign hit). The filtered copy keeps the
                    // full list intact for the remaining probes.
                    let probe_entries: Vec<(usize, String, i64)> = id_entries
                        .iter()
                        .filter(|(_, _, id)| !id_known_absent(probe, *id))
                        .cloned()
                        .collect();
                    if probe_entries.is_empty() {
                        continue;
                    }
                    // Probe failures degrade (the cache consult above plus
                    // the name probe below still get their chance).
                    let hits = resolve_ids_on_realm(&clients, probe, &probe_entries)
                        .await
                        .unwrap_or_default();
                    id_entries.retain(|(slot, name, _)| match hits.get(slot) {
                        Some(stats) => {
                            roster_cache_insert(probe, name, Some(stats.clone()));
                            answers[*slot] = Some(stats.clone());
                            false
                        },
                        None => true,
                    });
                    if id_entries.is_empty() {
                        break;
                    }
                }
            }

            // 3b. Foreign NAME probe for whatever is still unexplained — the
            //     id-LESS slots only. An id-carrying slot never rides this
            //     path: the heuristic cannot prove an account id, so a
            //     foreign namesake bearing the same nickname must not stand in
            //     for it (its exact-id probe above is its only cross-cluster
            //     evidence). Each probe realm shares the session cache keyed
            //     by its own realm, so a re-met cross-server enemy answers
            //     from cache; a probe failure degrades to "not on this realm"
            //     instead of failing the batch.
            let still: Vec<usize> = name_probe
                .into_iter()
                .filter(|&slot| answers[slot].is_none())
                .collect();
            if !still.is_empty() {
                let mut per_slot: Vec<Vec<RealmHit>> =
                    (0..names.len()).map(|_| Vec::new()).collect();
                for probe in &probes {
                    let mut live: Vec<(usize, String)> = Vec::new();
                    for &slot in &still {
                        if answers[slot].is_some() {
                            continue;
                        }
                        match roster_cache_get(probe, &names[slot]) {
                            Some(Some(cached)) => per_slot[slot].push(RealmHit { stats: cached }),
                            Some(None) => {},
                            None => live.push((slot, names[slot].clone())),
                        }
                    }
                    if live.is_empty() {
                        continue;
                    }
                    let live_names: Vec<String> = live.iter().map(|(_, n)| n.clone()).collect();
                    match resolve_names_on_realm(&clients, probe, &live_names).await {
                        Ok(resolved) => {
                            for ((slot, name), outcome) in live.iter().zip(resolved) {
                                if let Some(stats) = cache_name_outcome(probe, name, &outcome) {
                                    per_slot[*slot].push(RealmHit { stats });
                                }
                            }
                        },
                        Err(e) => {
                            tracing::warn!(
                                error = %e,
                                realm = %probe,
                                names = live.len(),
                                "cross-realm roster probe failed"
                            );
                        },
                    }
                }
                let now: i64 = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                for slot in still {
                    if answers[slot].is_some() {
                        continue;
                    }
                    let hits = std::mem::take(&mut per_slot[slot]);
                    // `still` is id-less by construction (3b only probes those),
                    // so the heuristic can never hand an id-carrying slot a
                    // namesake. Assert it rather than trust it.
                    debug_assert!(
                        slot_id(slot).is_none(),
                        "the name probe must never answer an id-carrying slot"
                    );
                    let decided = pick_cross_realm_hit(now, hits);
                    if let Some(hit) = decided {
                        // Already cached under its own realm by the probe
                        // pass above — only the answer slot moves.
                        answers[slot] = Some(hit.stats);
                    }
                }
            }
        }
    }

    // 4. Last-resort HOME name fallback for id-carrying slots no cluster
    //    could verify by id — in practice a plugin id the API does not know
    //    (a transient account/info refusal bails out of step 1+2 instead, and
    //    a hard one rejects the batch). A candidate bearing the exact id is
    //    adopted outright; a plain verified hit only when this battle cannot
    //    be cross-server (in a roster that CAN field foreign players, an
    //    unexplained home namesake must not stand in for the foreign player —
    //    no data beats wrong data; a home realm with an empty probe set, like
    //    Lesta, can never be cross-server). Errors degrade: every other path
    //    already had its chance.
    //
    //    The `!degraded[slot]` term cannot fire as the code stands: `degraded`
    //    is only ever set by the HOME NAME pass (whose slots are id-less by
    //    construction), while this fallback holds id-carrying slots only. It
    //    is kept as an explicit belt-and-braces guard, NOT as protection this
    //    path exercises: if a future change ever makes an id-carrying slot
    //    degradable, adopting a name-path row here would be exactly the
    //    wrong-data risk the ledger exists to stop. The load-bearing exclusion
    //    lives in [`cross_probe_slots`] and its `debug_assert`, both pinned by
    //    unit tests.
    let id_fallback: Vec<(usize, String)> = (0..names.len())
        .filter(|&slot| answers[slot].is_none() && !degraded[slot] && slot_id(slot).is_some())
        .map(|slot| (slot, names[slot].clone()))
        .collect();
    let can_be_cross = cross_realm && !cross_probe_realms(&realm).is_empty();
    if !id_fallback.is_empty() {
        let fb_names: Vec<String> = id_fallback.iter().map(|(_, n)| n.clone()).collect();
        if let Ok(resolved) = resolve_names_on_realm(&clients, &realm, &fb_names).await {
            for ((slot, name), outcome) in id_fallback.iter().zip(resolved) {
                let Some(stats) = cache_name_outcome(&realm, name, &outcome) else {
                    continue;
                };
                let exact_id = slot_id(*slot).is_some_and(|id| stats.account_id == id);
                if exact_id || !can_be_cross {
                    answers[*slot] = Some(stats);
                }
            }
        }
    }

    for stats in answers.iter_mut().flatten() {
        apply_batch_pr_algo(stats, algo);
    }
    Ok(answers)
}

/// One name's verified hit on one probe realm — the cross-server decision's
/// input. `stats.realm` names the cluster that produced the entry.
pub(super) struct RealmHit {
    pub(super) stats: PlayerStats,
}

/// Decide which probe realm's verified hit is the player actually on the
/// roster when more than one cluster bears the exact nickname (every probe
/// already live-verified the nickname, so each candidate IS a real holder
/// of that name somewhere — several can exist because nicknames are unique
/// only per realm).
///
/// 1. A lone hit needs no arbitration.
/// 2. Clan Battles are clan teams: when any hit is clanned, clanless ones
///    are namesakes (a hit that never joined a clan cannot be fielded in
///    CW; a real player who LEFT the clan after the season is accepted as
///    a miss here rather than risk the reverse).
/// 3. The roster player is in a battle right now, so their previous battle
///    ended within the session — a strictly-newer `last_battle_time`
///    inside [`CROSS_RECENT_WINDOW_SECS`] of `now` wins.
/// 4. Anything still tied is genuinely ambiguous: None — no data beats a
///    coin flip between strangers.
///
/// Pure — unit-tested.
pub(super) fn pick_cross_realm_hit(now: i64, mut hits: Vec<RealmHit>) -> Option<RealmHit> {
    if hits.len() <= 1 {
        return hits.into_iter().next();
    }
    if hits.iter().any(|h| h.stats.clan_id.is_some()) {
        hits.retain(|h| h.stats.clan_id.is_some());
    }
    if hits.len() == 1 {
        return hits.into_iter().next();
    }
    let window_start = now - CROSS_RECENT_WINDOW_SECS;
    let newest_in_window = hits
        .iter()
        .filter_map(|h| h.stats.last_battle_time)
        .filter(|t| *t >= window_start)
        .max();
    if let Some(newest) = newest_in_window {
        let fresh: Vec<RealmHit> = hits
            .into_iter()
            .filter(|h| h.stats.last_battle_time == Some(newest))
            .collect();
        if fresh.len() == 1 {
            return fresh.into_iter().next();
        }
    }
    None
}

/// One name's account/list answer: the exact hits the search returned, or a
/// TRANSIENT refusal carrying the official message (a rate limit that
/// outlived the ladder, or SOURCE_NOT_AVAILABLE after its retry). A refusal
/// degrades its name instead of failing the batch — and the message rides
/// along so the one degraded-batch log line can say WHAT was refused instead
/// of an empty string.
enum ListOutcome {
    Searched(Vec<AccountListEntry>),
    Refused(String),
}

/// One name's outcome inside [`resolve_names_on_realm`]. `Resolved(None)` is
/// a REAL answer — the search ran and no account bears that nickname — and is
/// cacheable as such. `Unresolved` is a TRANSIENT failure: the batch
/// degrades that name instead of failing, and the answer must never be
/// memoized as "no data" so the next battle or refresh can still win.
///
/// The payload is boxed because `PlayerStats` is large (every roster slot
/// would otherwise carry a few hundred bytes through the answer vector) and
/// the outcome is consumed once, by [`cache_name_outcome`].
#[derive(Debug)]
pub(super) enum NameOutcome {
    Resolved(Option<Box<PlayerStats>>),
    Unresolved,
}

/// Memoize one name outcome and hand back the row for the answer slot.
/// Resolved answers — negative ones included — are cached (the session cache
/// this batch exists to serve); [`NameOutcome::Unresolved`] names are NOT,
/// which is the whole point of the per-name degradation: a rate limit must
/// not turn into a process-lifetime "no data" for that player.
fn cache_name_outcome(realm: &str, name: &str, outcome: &NameOutcome) -> Option<PlayerStats> {
    match outcome {
        NameOutcome::Resolved(stats) => {
            let stats = stats.as_deref().cloned();
            roster_cache_insert(realm, name, stats.clone());
            stats
        },
        NameOutcome::Unresolved => None,
    }
}

/// One name's account/list through the shared retry policy
/// ([`with_roster_retry`]): the SOURCE_NOT_AVAILABLE single retry this path
/// always had, plus the rate-limit ladder. `RosterAnswer::Ok` is a decoded
/// `status: "ok"` answer; `RosterAnswer::Degraded` is a FINAL transient
/// refusal (the caller degrades that name, uncached); `Err` is a hard shape —
/// transport/decode failure or a hard refusal (`account/list: {message}`) —
/// and the only one that fails the whole batch.
async fn fetch_account_list(
    clients: &HttpPair,
    host: &str,
    url: &str,
) -> Result<RosterAnswer<Vec<AccountListEntry>>> {
    with_roster_retry("account/list", || async {
        let resp =
            super::upstream_health::recorded_get(clients, host, "account/list", url.to_string())
                .await?;
        super::shared::decode_wg_json::<WgResponse<Vec<AccountListEntry>>>(resp, "account/list")
            .await
    })
    .await
}

/// The per-name decision of [`resolve_names_on_realm`], hoisted out so its
/// four rules are pinnable without a network:
///
/// | search answer      | sweep                  | outcome               |
/// |--------------------|------------------------|-----------------------|
/// | refused            | —                      | `Unresolved`          |
/// | no exact hit       | —                      | `Resolved(None)`      |
/// | candidates         | refused (transient)    | `Unresolved`          |
/// | candidates         | answered               | `Resolved(build(..))` |
///
/// `build` is the verified stats build — it only ever runs in the one arm
/// where verification is possible (the closure's counter is what the unit test
/// uses to prove the other three arms do not reach it). Pure — unit-tested.
fn decide_name_outcome(
    cands: Option<&[AccountListEntry]>,
    sweep_refused: bool,
    build: impl FnOnce(&[AccountListEntry]) -> Option<PlayerStats>,
) -> NameOutcome {
    match (cands, sweep_refused) {
        (None, _) => NameOutcome::Unresolved,
        (Some([]), _) => NameOutcome::Resolved(None),
        (Some(_), true) => NameOutcome::Unresolved,
        (Some(cands), false) => NameOutcome::Resolved(build(cands).map(Box::new)),
    }
}

/// One chunk's per-name outcomes — the assembly loop of
/// [`resolve_names_on_realm`], hoisted so the MIXED chunk (some names answered,
/// one refused) is pinnable: the chunk never fails as a whole, it answers per
/// name, and exactly the refused slot degrades. Pure — unit-tested.
fn decide_chunk_outcomes(
    names: &[String],
    candidates: Vec<Option<Vec<AccountListEntry>>>,
    sweep_refused: bool,
    mut build: impl FnMut(&str, &[AccountListEntry]) -> Option<PlayerStats>,
) -> Vec<NameOutcome> {
    names
        .iter()
        .zip(candidates)
        .map(|(name, cands)| {
            decide_name_outcome(cands.as_deref(), sweep_refused, |cands| build(name, cands))
        })
        .collect()
}

/// The slots the cross-server Clan-Battles pass may still probe, split by the
/// evidence each slot allows: `(id_probe, name_probe)`.
///
/// A slot unresolved by the home pass joins only when it was NOT degraded
/// there — a transient home failure is not evidence that the player is
/// foreign, and letting the pass answer it would trade "no data" for a
/// stranger's row.
///
/// The split is the second guard: an ID-carrying slot may only be answered by
/// its exact account id (its own probe against the foreign clusters), so it is
/// never handed to the name heuristic — a same-nickname stranger on another
/// cluster is not the player. ID-less slots keep the historical name probe.
///
/// Unknown map entries read as "resolved: no" / "degraded: no" / "no id", so a
/// short map can never hide a probe. Pure — unit-tested.
fn cross_probe_slots(
    resolved: &[bool],
    degraded: &[bool],
    has_id: &[bool],
) -> (Vec<usize>, Vec<usize>) {
    let mut id_probe = Vec::new();
    let mut name_probe = Vec::new();
    for (slot, is_resolved) in resolved.iter().enumerate() {
        if *is_resolved || degraded.get(slot).copied().unwrap_or(false) {
            continue;
        }
        if has_id.get(slot).copied().unwrap_or(false) {
            id_probe.push(slot);
        } else {
            name_probe.push(slot);
        }
    }
    (id_probe, name_probe)
}

/// The ids a batch may actually trust: the caller's array only when it lines
/// up with `names` one-to-one (`None` = ignore it). A misaligned array would
/// attribute one player's account id to another slot — and in a cross-capable
/// group that can surface the WRONG realm's player — so it is treated as "no
/// ids" (the name-only contract) instead of being used speculatively.
/// `Some` carries the ids unchanged. Pure — unit-tested.
fn trusted_roster_ids(names: &[String], ids: Vec<Option<i64>>) -> Option<Vec<Option<i64>>> {
    (ids.len() == names.len()).then_some(ids)
}

/// Name → stats resolution on ONE realm: the account/list fan-out, the
/// merged account/info + clan sweep, and the live-nickname verify. Shared
/// by the home pass and every cross-realm probe — callers own caching
/// ([cache_name_outcome] enforces the transient rule). Answer order matches
/// `names`.
///
/// Per-name degradation (the RU-cluster incident): ONE name's failing
/// account/list must not fail the batch. A name whose search still answers a
/// TRANSIENT refusal after the retry policy — a rate limit that outlived the
/// ladder, or SOURCE_NOT_AVAILABLE after its single retry — comes back
/// [`NameOutcome::Unresolved`], never as a cached "not found", so a later poll
/// can still win. A HARD failure rejects the batch instead: a transport/decode
/// failure (the request never reached the API, or its body would not decode)
/// and a hard API refusal (INVALID_APPLICATION_ID, ACCESS_DENIED — see
/// [`classify_refusal`]) both surface to the frontend's backoff rather than
/// pretending every player is missing.
async fn resolve_names_on_realm(
    clients: &HttpPair,
    realm: &str,
    names: &[String],
) -> Result<Vec<NameOutcome>> {
    let app_id = super::wg_realm::application_id(realm);
    let host = super::wg_realm::api_host(realm)?;

    // 1. name → account, bounded-parallel. Every exact-prefix hit is kept
    //    (capped — see [`EXACT_HIT_CANDIDATES`]): the first hit is not
    //    always the live account, the live-nickname check below needs the
    //    alternatives to pick from.
    let results: Vec<Result<ListOutcome>> = {
        let pair_ref = clients;
        stream::iter(names.iter().cloned())
            .map(|name| {
                let url = format!(
                    "https://{host}/wows/account/list/?application_id={app_id}&search={}&limit=10",
                    encode_query(&name)
                );
                async move {
                    Ok(match fetch_account_list(pair_ref, host, &url).await? {
                        // Same exact-match guard as account_list_one: only the
                        // queried account's name qualifies — a lookalike's
                        // stats must not leak into the roster batch.
                        RosterAnswer::Ok(list) => ListOutcome::Searched(
                            list.data
                                .map(|d| {
                                    d.into_iter()
                                        .filter(|found| nickname_matches(&name, &found.nickname))
                                        .take(EXACT_HIT_CANDIDATES)
                                        .collect()
                                })
                                .unwrap_or_default(),
                        ),
                        RosterAnswer::Degraded(message) => ListOutcome::Refused(message),
                    })
                }
            })
            .buffered(BATCH_CONCURRENCY)
            .collect()
            .await
    };
    // anyhow errors are not Clone, so the first HARD failure is MOVED out of
    // the collected vec (Display-identical to the historical cloned String).
    if results.iter().any(Result::is_err) {
        return Err(results.into_iter().find_map(Result::err).unwrap());
    }
    // The refused searches keep their official message: the ONE degraded-batch
    // log line below names what was refused instead of printing an empty
    // string (A2), and several distinct messages collapse to a count.
    let mut list_refusals: Vec<String> = Vec::new();
    let mut candidates: Vec<Option<Vec<AccountListEntry>>> = Vec::with_capacity(names.len());
    for result in results {
        match result.unwrap_or(ListOutcome::Refused(String::new())) {
            ListOutcome::Searched(cands) => candidates.push(Some(cands)),
            ListOutcome::Refused(message) => {
                list_refusals.push(message);
                candidates.push(None);
            },
        }
    }

    // 2+3. ONE account/info + ONE clan-tag lookup for the whole set (the
    //       endpoints accept comma-joined id lists); independent, so run
    //       them concurrently. The info sweep carries EVERY candidate id —
    //       ghosts included — so the live-nickname pick has its data; the
    //       id list stays capped well under the endpoint's 100-id cap
    //       (24 names × 3 candidates), chunked defensively regardless.
    let mut ids: Vec<i64> = Vec::new();
    for cands in candidates.iter().flatten() {
        for entry in cands {
            if !ids.contains(&entry.account_id) {
                ids.push(entry.account_id);
            }
        }
    }
    let (sweep, clan_map) = if ids.is_empty() {
        (InfoSweep::default(), HashMap::new())
    } else {
        let info_fut = async { fetch_account_info_chunked(clients, &app_id, host, &ids).await };
        let clan_fut = async { fetch_clan_info_for_accounts(clients, &app_id, host, &ids).await };
        let (info, clan_map) = tokio::join!(info_fut, clan_fut);
        (info?, clan_map)
    };

    // 4. Verify each name's candidates against the LIVE nicknames and build
    //    its stats (the decision itself is [decide_name_outcome] — see there
    //    for the four rules).
    let sweep_refused = sweep.refused.is_some();
    // The two degradation sources, counted separately: a refused SEARCH and an
    // unverifiable due to a refused SWEEP need different follow-ups, and one
    // combined number could not tell them apart in a field report.
    let search_refusals = list_refusals.len();
    let unverifiable = if sweep_refused {
        candidates
            .iter()
            .flatten()
            .filter(|cands| !cands.is_empty())
            .count()
    } else {
        0
    };
    let outcomes = decide_chunk_outcomes(names, candidates, sweep_refused, |name, cands| {
        pick_verified_entry(cands, name, sweep.data.as_ref()).map(|entry| {
            player_stats_from_info(entry, realm.to_string(), sweep.data.as_ref(), &clan_map)
        })
    });
    let degraded = outcomes
        .iter()
        .filter(|outcome| matches!(outcome, NameOutcome::Unresolved))
        .count();
    if degraded > 0 {
        // Field evidence: a degraded batch used to be indistinguishable from
        // a clean one in the log until the whole thing failed.
        tracing::warn!(
            realm,
            names = names.len(),
            degraded,
            search_refusals,
            unverifiable,
            list_refused = %refusal_summary("account/list", &list_refusals),
            sweep_refused = %sweep
                .refused
                .as_deref()
                .map(|message| format!("account/info: {message}"))
                .unwrap_or_default(),
            "roster name resolution degraded — unresolved names stay uncached"
        );
    }
    Ok(outcomes)
}

/// Id → stats resolution on ONE realm (the in-game bridge path — the
/// plugin's roster rows carry the exact WG account ids). ONE merged
/// account/info + ONE clans sweep for the whole set; an id answers only
/// when its LIVE nickname still equals the roster name, so a
/// same-numbered account on the wrong cluster can never leak through.
/// Errors propagate: the HOME pass rejects the batch on them (the bridge's
/// backoff then retries), while the cross-realm probe call sites degrade
/// on the same signal — each caller owns its failure policy.
async fn resolve_ids_on_realm(
    clients: &HttpPair,
    realm: &str,
    entries: &[(usize, String, i64)],
) -> Result<HashMap<usize, PlayerStats>> {
    let mut out: HashMap<usize, PlayerStats> = HashMap::new();
    if entries.is_empty() {
        return Ok(out);
    }
    let app_id = super::wg_realm::application_id(realm);
    let host = super::wg_realm::api_host(realm)?;
    let ids: Vec<i64> = entries.iter().map(|(_, _, id)| *id).collect();
    let info_fut = async { fetch_account_info_chunked(clients, &app_id, host, &ids).await };
    let clan_fut = async { fetch_clan_info_for_accounts(clients, &app_id, host, &ids).await };
    let (info, clan_map) = tokio::join!(info_fut, clan_fut);
    let sweep = info?;
    // Computed BEFORE the refusal bail, so a degraded sweep records NOTHING
    // (see ids_absent_from_sweep): a transient refusal is not evidence of
    // absence, only a status-ok answer with no node for the id is.
    let absent_ids = ids_absent_from_sweep(&sweep, &ids);
    let info_data = match sweep.refused {
        // The id path keeps its historical failure shape: the home pass
        // rejects the batch and the bridge's own backoff retries it — cheap
        // here, because the ids path costs one info sweep instead of a
        // search per name.
        Some(message) => anyhow::bail!("account/info: {message}"),
        None => sweep.data,
    };
    for id in &absent_ids {
        remember_id_absent(realm, *id);
    }
    for (slot, name, id) in entries {
        let live = info_data
            .as_ref()
            .and_then(|d| d.get(id.to_string()))
            .and_then(|v| v.get("nickname"))
            .and_then(|n| n.as_str());
        let Some(live) = live else {
            continue;
        };
        if !nickname_matches(name, live) {
            continue;
        }
        out.insert(
            *slot,
            player_stats_from_info(
                AccountListEntry {
                    account_id: *id,
                    nickname: live.to_owned(),
                },
                realm.to_string(),
                info_data.as_ref(),
                &clan_map,
            ),
        );
    }
    Ok(out)
}

/// One merged account/info sweep answer. `refused` names the TRANSIENT
/// refusal that ended the sweep early (a rate limit that outlived the ladder,
/// or the SOURCE_NOT_AVAILABLE envelope): the NAME path degrades the affected
/// names on it (no unverified absence may be cached — the RU-cluster rule),
/// while the ID path fails the batch so the bridge's own backoff retries the
/// couple of requests it costs. A HARD refusal never reaches here (it is an
/// `Err`). `data` keeps whatever chunks merged before the refusal — real data,
/// just not complete enough to verify a name against, which is why consumers
/// must gate on `refused` first.
#[derive(Default)]
struct InfoSweep {
    data: Option<serde_json::Value>,
    refused: Option<String>,
}

/// The merged, extra-gated account/info sweep over a candidate id list
/// (chunks of [`WG_INFO_IDS_PER_REQUEST`]), combined into one id-keyed map
/// and carrying the refusal that ended it, if any. Shared by the
/// name-resolution and id-resolution paths.
///
/// Every chunk rides the SAME retry policy as the search loop
/// ([`with_roster_retry`]) — the rate-limit ladder AND the single
/// SOURCE_NOT_AVAILABLE retry (A1: this loop had lost the latter) — and a
/// chunk the policy still could not get through ends the sweep as a TRANSIENT
/// refusal, keeping the chunks that already landed. A hard refusal is an
/// `Err` with the historical `account/info: {message}` text.
async fn fetch_account_info_chunked(
    clients: &HttpPair,
    app_id: &str,
    host: &str,
    ids: &[i64],
) -> Result<InfoSweep> {
    // Same extra-gated division splits as the single lookup; the
    // per-chunk results merge into one id-keyed map.
    let mut roster = serde_json::Map::new();
    for chunk in ids.chunks(WG_INFO_IDS_PER_REQUEST) {
        let id_list = chunk
            .iter()
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let url = format!(
            "https://{host}/wows/account/info/?application_id={app_id}&account_id={id_list}\
             &extra=statistics.pvp_solo,statistics.pvp_div2,statistics.pvp_div3,\
             statistics.rank_solo,statistics.rank_div2,statistics.rank_div3"
        );
        let answer = with_roster_retry("account/info", || async {
            let resp =
                super::upstream_health::recorded_get(clients, host, "account/info", url.clone())
                    .await?;
            super::shared::decode_wg_json::<WgResponse<serde_json::Value>>(resp, "account/info")
                .await
        })
        .await?;
        let parsed = match answer {
            RosterAnswer::Ok(parsed) => parsed,
            // Transient: keep whatever earlier chunks already merged (a chunk
            // that landed is real data) and carry the refusal so every
            // candidate-bearing name stays UNVERIFIED — never a cached absence.
            RosterAnswer::Degraded(message) => {
                return Ok(InfoSweep {
                    data: Some(serde_json::Value::Object(roster)),
                    refused: Some(message),
                });
            },
        };
        if let Some(data) = parsed.data.and_then(|d| d.as_object().cloned()) {
            roster.extend(data);
        }
    }
    Ok(InfoSweep {
        data: Some(serde_json::Value::Object(roster)),
        refused: None,
    })
}

/// Batch-roster PR policy. The expected algorithm needs each player's
/// per-ship randoms rows (`account_expected_pr_for` — ONE ships/stats fetch
/// per account, the heaviest per-account endpoint WG serves), and a battle
/// roster hands this command up to 24 human names at once: wiring it in
/// would multiply the request budget by the roster size every single battle
/// (several MB and several extra seconds on this live-roster fast path,
/// whose whole contract is speed). That is the same per-row multiplication
/// `lookup_clan_info` documents and rejects, so the batch answers PR=None
/// under `Expected` and the roster renders its "—" fallback — never a
/// winrate proxy the player card wouldn't agree with. Full-card lookups
/// (`lookup_player_stats`) still aggregate the expected PR per player.
/// Shared with the CN batch arm (`wg_api_cn::lookup_players_stats_batch`).
pub(crate) fn apply_batch_pr_algo(stats: &mut PlayerStats, algo: PrAlgo) {
    if algo == PrAlgo::Expected {
        stats.pr = None;
        // The expected algorithm has no ranked per-ship path either — the
        // same never-a-different-school argument as `pr` above. The global
        // blend builds on those winrate-proxy ratings, so it sits out too.
        stats.ranked_pr = None;
        stats.global_pr = None;
    }
}

/// Build a `PlayerStats` from the batch account/info response map. The dog
/// tag is always None here — roster panels render WR/PR only, and the per-id
/// Vortex calls would dominate the request budget.
pub(super) fn player_stats_from_info(
    entry: AccountListEntry,
    realm: String,
    info_data: Option<&serde_json::Value>,
    clan_map: &HashMap<i64, ClanTagInfo>,
) -> PlayerStats {
    let player_node = info_data.and_then(|d| d.get(entry.account_id.to_string()));
    let stats_node = player_node.and_then(|v| v.get("statistics"));
    let p = PvpStats::extract(stats_node);
    let hidden = stats_node.is_none_or(|s| s.get("pvp").is_none_or(|p2| p2.is_null()));
    let (leveling_tier, leveling_points) = leveling_of(player_node);
    let clan = clan_map.get(&entry.account_id);
    PlayerStats {
        account_id: entry.account_id,
        name: entry.nickname,
        realm,
        last_battle_time: player_node
            .and_then(|v| v.get("last_battle_time"))
            .and_then(|v| v.as_i64()),
        battles: p.battles,
        winrate: p.winrate,
        hidden,
        clan_tag: clan.map(|c| c.tag.clone()),
        clan_id: clan.and_then(|c| c.clan_id),
        avg_damage: p.avg_damage,
        avg_xp: p.avg_xp,
        kd_ratio: p.kd_ratio,
        survival_rate: p.survival_rate,
        hit_rate: p.hit_rate,
        pr: p.pr,
        ships_played: p.ships_played,
        leveling_tier,
        leveling_points,
        // Karma rides the same account/info answer (statistics.basic on
        // the WG clusters); hidden profiles simply carry no figure.
        karma: karma_of(player_node),
        dog_tag: None,
        solo_wr: p.solo_wr,
        div2_wr: p.div2_wr,
        div3_wr: p.div3_wr,
        solo_battles: p.solo_battles,
        div2_battles: p.div2_battles,
        div3_battles: p.div3_battles,
        solo_kd_ratio: p.solo_kd_ratio,
        ranked_battles: p.ranked.battles,
        ranked_winrate: p.ranked.winrate,
        ranked_avg_damage: p.ranked.avg_damage,
        ranked_pr: p.ranked.pr,
        ranked_kd_ratio: p.ranked.kd_ratio,
        global_battles: p.global.battles,
        global_winrate: p.global.winrate,
        global_avg_damage: p.global.avg_damage,
        global_pr: p.global.pr,
        global_kd_ratio: p.global.kd_ratio,
    }
}

/// Service-record tier + points (for rank badge rendering).
fn leveling_of(player_node: Option<&serde_json::Value>) -> (Option<i32>, Option<i64>) {
    let tier = player_node
        .and_then(|v| v.get("leveling_tier"))
        .and_then(|v| v.as_i64())
        .map(|v| v as i32);
    let points = player_node
        .and_then(|v| v.get("leveling_points"))
        .and_then(|v| v.as_i64());
    (tier, points)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Parse one WG error envelope into its `WgError`.
    fn wg_error(body: &str) -> WgError {
        serde_json::from_str::<WgResponse<serde_json::Value>>(body)
            .expect("WG envelope parses")
            .error
    }

    /// The rate-limit ladder: 750 ms, then 1500 ms, then final — three
    /// attempts in all — so a burst another window already spent recovers
    /// without a request storm.
    #[test]
    fn rate_limit_backoff_walks_the_ladder_then_stops() {
        let limited =
            wg_error(r#"{"status":"error","error":{"message":"REQUEST_LIMIT_EXCEEDED"}}"#);
        assert_eq!(
            rate_limit_backoff(&limited, 0),
            Some(Duration::from_millis(750))
        );
        assert_eq!(
            rate_limit_backoff(&limited, 1),
            Some(Duration::from_millis(1500))
        );
        assert_eq!(rate_limit_backoff(&limited, 2), None, "the third gives up");
        assert_eq!(rate_limit_backoff(&limited, 9), None, "past the ladder");
        assert_eq!(RATE_LIMIT_ATTEMPTS, 3, "three attempts in all");
    }

    /// The ladder never claims the other envelopes: SOURCE_NOT_AVAILABLE keeps
    /// its own single retry, and a credential error is never retried.
    #[test]
    fn rate_limit_ladder_ignores_the_other_error_envelopes() {
        let source =
            wg_error(r#"{"status":"error","error":{"code":504,"message":"SOURCE_NOT_AVAILABLE"}}"#);
        assert_eq!(rate_limit_backoff(&source, 0), None);
        let invalid = wg_error(
            r#"{"status":"error","error":{"code":407,"message":"INVALID_APPLICATION_ID"}}"#,
        );
        assert_eq!(rate_limit_backoff(&invalid, 0), None);
        assert_eq!(rate_limit_backoff(&WgError::default(), 0), None);
    }

    /// The per-name degradation rule: a transient failure must NOT become a
    /// process-lifetime "no data", while a resolved-but-absent name still
    /// caches its negative answer (the session-cache semantics this batch
    /// exists to serve). Unique keys keep the process-wide cache out of other
    /// tests' way.
    #[test]
    fn unresolved_names_are_never_cached_as_absent() {
        let realm = "test-outcome-realm";
        let transient = "test-outcome-transient";
        assert!(
            cache_name_outcome(realm, transient, &NameOutcome::Unresolved).is_none(),
            "nothing to paint for a degraded name"
        );
        assert!(
            roster_cache_get(realm, transient).is_none(),
            "a transient failure must not be memoized as a miss"
        );

        let absent = "test-outcome-absent";
        assert!(cache_name_outcome(realm, absent, &NameOutcome::Resolved(None)).is_none());
        assert!(
            matches!(roster_cache_get(realm, absent), Some(None)),
            "a resolved-but-absent name caches its negative answer"
        );
    }

    /// The added `ids` parameter changes nothing when it is absent: an empty
    /// batch answers before any host is touched, with and without ids.
    #[tokio::test]
    async fn empty_batch_answers_without_any_lookup() {
        let name_only =
            lookup_players_stats_batch_core(Vec::new(), Vec::new(), "ru".into(), None, None).await;
        assert!(name_only.expect("name-only batch").is_empty());
        let with_ids =
            lookup_players_stats_batch_core(Vec::new(), vec![Some(1)], "ru".into(), None, None)
                .await;
        assert!(with_ids.expect("ids batch").is_empty());
    }

    // ── R1: transient vs hard refusals ──────────────────────────────────

    /// R1 guard: only the two TRANSIENT envelopes degrade a name. Every other
    /// API refusal fails the batch — INVALID_APPLICATION_ID (407) is the
    /// documented symptom of a WG id used on Lesta, and rendering it as "no
    /// data" would hide a configuration fault behind a blank roster.
    #[test]
    fn refusal_classification_splits_transient_from_hard() {
        let limited =
            wg_error(r#"{"status":"error","error":{"message":"REQUEST_LIMIT_EXCEEDED"}}"#);
        assert_eq!(classify_refusal(&limited), RefusalClass::Transient);
        let source =
            wg_error(r#"{"status":"error","error":{"code":504,"message":"SOURCE_NOT_AVAILABLE"}}"#);
        assert_eq!(classify_refusal(&source), RefusalClass::Transient);
        for hard in [
            r#"{"status":"error","error":{"code":407,"message":"INVALID_APPLICATION_ID"}}"#,
            r#"{"status":"error","error":{"code":402,"message":"ACCESS_DENIED"}}"#,
            r#"{"status":"error","error":{}}"#,
        ] {
            assert_eq!(
                classify_refusal(&wg_error(hard)),
                RefusalClass::Hard,
                "{hard} must fail the batch"
            );
        }
    }

    /// A1 guard: the retry policy both roster loops share — rate-limit ladder,
    /// then the ONE SOURCE_NOT_AVAILABLE retry, then the classification. The
    /// search loop and the info sweep both drive it through
    /// [`with_roster_retry`], so no arm can exist in one and be missing from
    /// the other (the A1 regression was exactly that).
    #[test]
    fn next_retry_policy_covers_both_roster_loops() {
        let limited =
            wg_error(r#"{"status":"error","error":{"message":"REQUEST_LIMIT_EXCEEDED"}}"#);
        assert_eq!(
            next_retry_step(&limited, 0, false),
            RetryStep::Wait(Duration::from_millis(750))
        );
        assert_eq!(
            next_retry_step(&limited, 1, false),
            RetryStep::Wait(Duration::from_millis(1500))
        );
        assert_eq!(
            next_retry_step(&limited, 2, false),
            RetryStep::Final(RefusalClass::Transient)
        );

        let source =
            wg_error(r#"{"status":"error","error":{"code":504,"message":"SOURCE_NOT_AVAILABLE"}}"#);
        assert_eq!(next_retry_step(&source, 0, false), RetryStep::SourceRetry);
        assert_eq!(
            next_retry_step(&source, 0, true),
            RetryStep::Final(RefusalClass::Transient),
            "ONE SOURCE_NOT_AVAILABLE retry, then a transient degrade"
        );

        let hard = wg_error(
            r#"{"status":"error","error":{"code":407,"message":"INVALID_APPLICATION_ID"}}"#,
        );
        assert_eq!(
            next_retry_step(&hard, 0, false),
            RetryStep::Final(RefusalClass::Hard)
        );
    }

    /// A1's info-side guard, hermetic (no network): the driver the account/info
    /// sweep calls reruns a SOURCE_NOT_AVAILABLE answer exactly ONCE, and a
    /// hard refusal comes back as the historical `account/info: {message}`
    /// error instead of a silent degrade.
    #[tokio::test]
    async fn the_info_sweep_driver_retries_source_unavailable_once() {
        use std::cell::Cell;

        let scripts = [
            r#"{"status":"error","error":{"code":504,"message":"SOURCE_NOT_AVAILABLE"}}"#,
            r#"{"status":"ok","data":null}"#,
        ];
        let calls = Cell::new(0usize);
        let answer = with_roster_retry("account/info", || {
            let body = scripts[calls.get().min(scripts.len() - 1)];
            calls.set(calls.get() + 1);
            async move {
                Ok(serde_json::from_str::<WgResponse<serde_json::Value>>(body).expect("envelope"))
            }
        })
        .await
        .expect("the driver answers");
        assert!(
            matches!(answer, RosterAnswer::Ok(_)),
            "the single retry answered"
        );
        assert_eq!(calls.get(), 2, "exactly ONE SOURCE_NOT_AVAILABLE retry");

        // Two in a row: the second is final — one retry, then a degrade.
        let source = r#"{"status":"error","error":{"code":504,"message":"SOURCE_NOT_AVAILABLE"}}"#;
        let calls = Cell::new(0usize);
        let answer = with_roster_retry("account/info", || {
            calls.set(calls.get() + 1);
            async move {
                Ok(
                    serde_json::from_str::<WgResponse<serde_json::Value>>(source)
                        .expect("envelope"),
                )
            }
        })
        .await
        .expect("the driver answers");
        assert!(matches!(answer, RosterAnswer::Degraded(_)));
        assert_eq!(
            calls.get(),
            2,
            "one retry, then the transient answer stands"
        );

        // A hard refusal fails the batch with the historical message shape.
        let hard = r#"{"status":"error","error":{"code":407,"message":"INVALID_APPLICATION_ID"}}"#;
        let err = match with_roster_retry("account/info", || async move {
            Ok(serde_json::from_str::<WgResponse<serde_json::Value>>(hard).expect("envelope"))
        })
        .await
        {
            Ok(_) => panic!("a hard refusal must fail the batch"),
            Err(e) => e,
        };
        assert_eq!(err.to_string(), "account/info: INVALID_APPLICATION_ID");
    }

    /// A2 guard: the refusal text is what the degraded warn prints — one
    /// message verbatim, several collapsed to a count, none as empty.
    #[test]
    fn refusal_summary_names_one_message_and_counts_distinct_ones() {
        assert_eq!(refusal_summary("account/list", &[]), "");
        assert_eq!(
            refusal_summary("account/list", &["REQUEST_LIMIT_EXCEEDED".to_string()]),
            "account/list: REQUEST_LIMIT_EXCEEDED"
        );
        assert_eq!(
            refusal_summary(
                "account/list",
                &[
                    "REQUEST_LIMIT_EXCEEDED".to_string(),
                    "REQUEST_LIMIT_EXCEEDED".to_string()
                ]
            ),
            "account/list: REQUEST_LIMIT_EXCEEDED"
        );
        assert_eq!(
            refusal_summary(
                "account/list",
                &[
                    "SOURCE_NOT_AVAILABLE".to_string(),
                    "REQUEST_LIMIT_EXCEEDED".to_string()
                ]
            ),
            "account/list: 2 distinct refusals"
        );
    }

    // ── R3(a): the per-name decision ────────────────────────────────────

    /// R3(a) guard: the four decision rules, each asserted separately, and the
    /// stats build proven to run in the ONE arm where verification is possible.
    #[test]
    fn decide_name_outcome_covers_the_four_rules() {
        let cands = [AccountListEntry {
            account_id: 7,
            nickname: "Seven".to_string(),
        }];
        let mut built = 0usize;

        // 1. The search was refused after its retries -> transient degrade.
        let refused = decide_name_outcome(None, false, |_| {
            built += 1;
            None
        });
        assert!(matches!(refused, NameOutcome::Unresolved));

        // 2. The search answered, no exact hit -> absent, and the sweep cannot
        //    change that.
        let absent = decide_name_outcome(Some(&[]), false, |_| {
            built += 1;
            None
        });
        assert!(matches!(absent, NameOutcome::Resolved(None)));

        // 3. Candidates + a TRANSIENT sweep refusal -> unverifiable, so it
        //    degrades instead of memoizing "no such account" (m6).
        let unverifiable = decide_name_outcome(Some(&cands), true, |_| {
            built += 1;
            None
        });
        assert!(matches!(unverifiable, NameOutcome::Unresolved));
        assert_eq!(built, 0, "no other arm may build stats");

        // 4. Candidates + an answered sweep -> the verified row.
        let answered = decide_name_outcome(Some(&cands), false, |_| {
            built += 1;
            None
        });
        assert!(matches!(answered, NameOutcome::Resolved(None)));
        assert_eq!(built, 1, "only the verifying arm builds");
    }

    /// R3(a) m6 guard: a MIXED chunk — five names the search answered plus one
    /// it refused — must answer per name and never fail the batch: five
    /// Resolved and exactly one Unresolved. Turning the transient-sweep arm
    /// into `Resolved(None)` (m6) makes the sweep-refused phase below report
    /// six resolved and zero degraded, which this catches.
    #[test]
    fn mixed_chunk_degrades_only_the_refused_name() {
        let names: Vec<String> = (0..6).map(|i| format!("player{i}")).collect();
        let entry = |id: i64| AccountListEntry {
            account_id: id,
            nickname: format!("player{id}"),
        };
        let candidates = vec![
            Some(vec![entry(1)]),
            Some(vec![entry(2)]),
            Some(vec![entry(3)]),
            Some(vec![entry(4)]),
            Some(vec![entry(5)]),
            None, // this search was refused after its retries
        ];
        let build = |_: &str, cands: &[AccountListEntry]| {
            cands.first().map(|entry| {
                player_stats_from_info(entry.clone(), "eu".to_string(), None, &HashMap::new())
            })
        };

        // The sweep answered: five rows, the refused search degrades alone.
        let outcomes = decide_chunk_outcomes(&names, candidates.clone(), false, build);
        assert_eq!(
            outcomes.len(),
            names.len(),
            "the answer stays index-aligned"
        );
        assert_eq!(
            outcomes
                .iter()
                .filter(|outcome| matches!(outcome, NameOutcome::Resolved(Some(_))))
                .count(),
            5,
            "the five answered names keep their rows"
        );
        assert_eq!(
            outcomes
                .iter()
                .filter(|outcome| matches!(outcome, NameOutcome::Unresolved))
                .count(),
            1,
            "only the refused search degrades"
        );

        // The sweep itself was refused TRANSIENTLY: every candidate-bearing
        // name is unverifiable (m6 turns these into memoized absences).
        let outcomes = decide_chunk_outcomes(&names, candidates, true, build);
        assert_eq!(
            outcomes
                .iter()
                .filter(|outcome| matches!(outcome, NameOutcome::Resolved(_)))
                .count(),
            0,
            "a transient sweep refusal may resolve nothing"
        );
        assert_eq!(
            outcomes
                .iter()
                .filter(|outcome| matches!(outcome, NameOutcome::Unresolved))
                .count(),
            6
        );
    }

    // ── R2 / A3: the cross-pass seam ────────────────────────────────────

    /// R2 + A3 guard: the cross-server pass may only touch slots the home
    /// realm did not answer AND did not degrade, and the heuristic name probe
    /// is id-LESS slots only (an id-carrying slot may only be answered by its
    /// exact account id). A short map cannot hide a probe.
    #[test]
    fn cross_probe_slots_split_by_evidence_and_skip_degraded() {
        //            slot: 0        1       2        3         4
        let resolved = [true, false, false, false, false];
        let degraded = [false, false, false, true, true];
        let has_id = [false, false, true, false, true];
        let (id_probe, name_probe) = cross_probe_slots(&resolved, &degraded, &has_id);
        assert_eq!(
            id_probe,
            vec![2],
            "only exact-id evidence may answer an id-carrying slot"
        );
        assert_eq!(
            name_probe,
            vec![1],
            "the heuristic probes id-less, non-degraded slots only"
        );

        // Unknown entries read as "not resolved, not degraded, no id".
        let (id_probe, name_probe) = cross_probe_slots(&[false, false], &[], &[]);
        assert!(id_probe.is_empty());
        assert_eq!(name_probe, vec![0, 1]);
    }

    // ── A9: the ids length guard ────────────────────────────────────────

    /// A9 guard: an ids array is only trusted when it lines up with the names
    /// one-to-one — a misaligned array would put one player's account id on
    /// another slot (and could surface the wrong realm's player).
    #[test]
    fn trusted_roster_ids_requires_one_to_one_alignment() {
        let names: Vec<String> = ["a", "b"].iter().map(|n| n.to_string()).collect();
        assert!(trusted_roster_ids(&names, vec![Some(1), None]).is_some());
        assert!(
            trusted_roster_ids(&names, vec![Some(1)]).is_none(),
            "a short array is ignored"
        );
        assert!(
            trusted_roster_ids(&names, vec![Some(1), None, Some(3)]).is_none(),
            "a long array is ignored"
        );
        assert_eq!(trusted_roster_ids(&[], Vec::new()), Some(Vec::new()));
        assert!(trusted_roster_ids(&[], vec![Some(1)]).is_none());
    }

    // ── F1: the id-absence ledger ───────────────────────────────────────

    /// The absent-id ledger: an id the API proved absent is consulted before
    /// any request, remembering is idempotent, the key is (realm, id) — the
    /// same number on another cluster is a different account — and the manual
    /// refresh forgets it. Unique realm keys keep the process-wide set out of
    /// other tests' way.
    #[test]
    fn absent_ids_are_remembered_consulted_and_forgotten() {
        let realm = "test-absent-realm";
        assert!(!id_known_absent(realm, 4242), "nothing known yet");
        assert!(remember_id_absent(realm, 4242), "the first sighting is new");
        assert!(id_known_absent(realm, 4242), "the verdict is consulted");
        assert!(
            !remember_id_absent(realm, 4242),
            "re-remembering reports it was already known"
        );
        assert!(
            !id_known_absent("test-absent-other-realm", 4242),
            "keyed by realm: the same id elsewhere is another account"
        );
        forget_absent_ids();
        assert!(!id_known_absent(realm, 4242), "a forced refresh forgets");
    }

    /// Only a SUCCESSFUL sweep proves absence: the requested ids the answer
    /// carried no node for. A refused sweep proves NOTHING — not even with the
    /// partial data its earlier chunks merged — so a transient failure can
    /// never be memoized as "no such account".
    #[test]
    fn refused_sweeps_never_prove_ids_absent() {
        let data = serde_json::json!({ "11": { "nickname": "present" } });
        let answered = InfoSweep {
            data: Some(data.clone()),
            refused: None,
        };
        assert_eq!(
            ids_absent_from_sweep(&answered, &[11, 22]),
            vec![22],
            "the id with no node is the absent one"
        );

        let refused = InfoSweep {
            data: Some(data),
            refused: Some("REQUEST_LIMIT_EXCEEDED".to_string()),
        };
        assert!(
            ids_absent_from_sweep(&refused, &[11, 22]).is_empty(),
            "a degraded sweep must not memoize anything"
        );

        let no_data = InfoSweep {
            data: None,
            refused: None,
        };
        assert!(ids_absent_from_sweep(&no_data, &[11, 22]).is_empty());
    }
}
