//! Upstream host health registry — the data behind the title bar's
//! "upstream service fault" chip.
//!
//! The stats lookups fan out over a fixed set of upstream hosts (the
//! WG/Lesta API realms, the vortex transports, the CN clans host — see
//! [`super::wg_realm`]). When one of them degrades (the 2026-10-09
//! evening-peak vortex slowdown answered 30s+ TTFB behind a 15s client
//! timeout), every tool in the ecosystem fails at once and users have
//! no way to tell "wowsp broke" from "the game vendor's service broke".
//! This module records, per host, the outcome of the transport-level
//! requests the app already makes — never a probe of its own — and the
//! `upstream_health` command serves the joined catalogue + health table
//! so the frontend can flag and DISCLOSE the failing domains.
//!
//! Recording discipline:
//!   - only the stats-family hosts are wired (`kind: "stats"` in the
//!     catalogue); GitHub/Bilibili/CDN surfaces have their own failure
//!     UIs and stay unrecorded until a need shows up,
//!   - a request counts through its SEND + status outcome only. Business
//!     errors behind a healthy 200 (an API `error: …` payload, a 404 the
//!     CN clans endpoint answers for clanless accounts) are semantics,
//!     not outages, and never touch the registry,
//!   - best-effort everywhere: a poisoned mutex degrades to a no-op, a
//!     recording failure must never fail the lookup it rode on.

use anyhow::anyhow;
use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use wowsp_tauri_shared::CommandResult;

/// The disclosed host catalogue (one row per external host the app can
/// talk to — including the unrecorded content family, so the tooltip can
/// answer "where do requests go" in full). The parity test below keeps
/// this file and the hosts `wg_realm` actually dials from drifting.
const CATALOGUE_JSON: &str = include_str!("../../../../../res/config/upstream-endpoints.json");

/// Longest `last_error` tail kept per host — enough to recognize an
/// "HTTP 503" vs a timeout, not enough to store a wall of text.
const ERROR_TRUNC: usize = 120;

#[derive(Deserialize)]
struct CatalogueFile {
    entries: Vec<CatalogueEntry>,
}

/// One catalogue row. `purpose` is an i18n key suffix under
/// `upstream.purpose.*`; `kind` splits the recorded stats family from
/// the content family (updates/avatars/images/relay/telemetry).
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogueEntry {
    pub id: String,
    pub host: String,
    pub purpose: String,
    pub realms: Vec<String>,
    pub kind: String,
}

/// Per-host rolling outcome. Consecutive failures drive the frontend's
/// "currently failing" verdict; a success resets the streak.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostHealth {
    pub consecutive_failures: u32,
    pub last_success_ts: Option<i64>,
    pub last_failure_ts: Option<i64>,
    pub last_error: Option<String>,
    /// Wall time of the most recent RECORDED success (failures keep
    /// the previous value). The slow-proxy disclosure renders it: a
    /// crawling proxy shows up as numbers instead of a vague feeling.
    pub last_elapsed_ms: Option<u64>,
}

static HOST_HEALTH: LazyLock<std::sync::Mutex<BTreeMap<String, HostHealth>>> =
    LazyLock::new(|| std::sync::Mutex::new(BTreeMap::new()));

fn now_ts() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn health_of(host: &str) -> HostHealth {
    HOST_HEALTH
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(host.to_string())
        .or_default()
        .clone()
}

pub(crate) fn record_success(host: &str) {
    let mut map = HOST_HEALTH.lock().unwrap_or_else(|p| p.into_inner());
    let h = map.entry(host.to_string()).or_default();
    h.consecutive_failures = 0;
    h.last_success_ts = Some(now_ts());
}

/// record_success plus the request's wall time. The stats family's
/// recorded_get measures the whole fallback chain and stores it, so a
/// slow-but-alive path stays visible (see last_elapsed_ms).
pub(crate) fn record_success_with_latency(host: &str, elapsed_ms: u64) {
    let mut map = HOST_HEALTH.lock().unwrap_or_else(|p| p.into_inner());
    let h = map.entry(host.to_string()).or_default();
    h.consecutive_failures = 0;
    h.last_success_ts = Some(now_ts());
    h.last_elapsed_ms = Some(elapsed_ms);
}

pub(crate) fn record_failure(host: &str, error: &str) {
    // Truncate on a char boundary — the tail of a reqwest error can carry
    // non-ASCII (a URL-escaped host, a localized OS message), and a blind
    // byte truncate would panic on a split code point.
    let mut error = error.to_string();
    if error.len() > ERROR_TRUNC {
        let boundary = error
            .char_indices()
            .map(|(i, _)| i)
            .take_while(|&i| i <= ERROR_TRUNC)
            .last()
            .unwrap_or(0);
        error.truncate(boundary);
    }
    let mut map = HOST_HEALTH.lock().unwrap_or_else(|p| p.into_inner());
    let h = map.entry(host.to_string()).or_default();
    h.consecutive_failures = h.consecutive_failures.saturating_add(1);
    h.last_failure_ts = Some(now_ts());
    h.last_error = Some(error);
}

/// How long a host stays on the direct path after a proxy failure handed
/// it over. The mark keeps a black-holing proxy from taxing every request
/// with a dead-connection wait; its expiry is also the proxy's periodic
/// re-probe — the next request after the TTL pays proxy-first again, and a
/// healed proxy takes the host back on the spot.
const DIRECT_PREFERRED_TTL_MS: i64 = 10 * 60 * 1000;

/// host → the unix-ms instant until which requests prefer the direct path.
static DIRECT_PREFERRED: LazyLock<std::sync::Mutex<BTreeMap<String, i64>>> =
    LazyLock::new(|| std::sync::Mutex::new(BTreeMap::new()));

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Whether `host` currently rides the direct path — a mark that is still
/// fresh at `now`. Lock-poisoned or absent both read as "no mark", the
/// same degrade-to-normal-policy stance the health table takes.
fn direct_preferred_at(host: &str, now: i64) -> bool {
    DIRECT_PREFERRED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(host)
        .is_some_and(|until| *until > now)
}

/// Hand the host to the direct path for [`DIRECT_PREFERRED_TTL_MS`].
fn prefer_direct(host: &str) {
    DIRECT_PREFERRED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(host.to_string(), now_millis() + DIRECT_PREFERRED_TTL_MS);
}

/// Drop the direct-path mark; true when one existed (fresh or stale).
fn clear_direct_preferred(host: &str) -> bool {
    DIRECT_PREFERRED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(host)
        .is_some()
}

/// Hosts currently riding the direct path because a proxy attempt failed
/// (fresh marks only, sorted for a stable render). The diagnostics panel
/// discloses this as the "proxy broken right now, direct works" state.
/// Note the title-bar fault chip does NOT show this: it reads transport
/// failures, and a proxy failure rescued by the direct path leaves the
/// host healthy — the direct-preference mark is the only signal of it.
pub(crate) fn direct_preferred_hosts() -> Vec<String> {
    let now = now_millis();
    let mut hosts: Vec<String> = DIRECT_PREFERRED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .filter(|(_, until)| **until > now)
        .map(|(host, _)| host.clone())
        .collect();
    hosts.sort();
    hosts
}

/// The live predicate behind [direct_preferred_hosts] — used by the
/// WebSocket dialer (gateway::ws), which shares these per-host TTL
/// marks so a dead proxy costs the relay ONE failed dial per window
/// instead of one per reconnect (the bridge redials on a <=30 s cadence).
pub(crate) fn host_prefers_direct(host: &str) -> bool {
    direct_preferred_at(host, now_millis())
}

/// Hand `host` to the direct path after a WebSocket-level proxy failure
/// — same semantics as the HTTP chain's automatic demotion.
pub(crate) fn mark_host_direct_preferred(host: &str) {
    prefer_direct(host)
}

// ── WG/Lesta request pacing ──────────────────────────────────────────────
//
// Lesta documents a per-IP cap of 10 requests/second on api.korabli.su for
// standalone clients, and the WG clusters are rate-limited the same way. The
// live-roster batch is the app's densest consumer: one `account/list` search
// per nickname, the main window AND the in-game overlay each firing their own
// sub-batches (separate JS contexts, separate caches), plus the 3 s/30 s
// retries. The 2026-12-27 RU battles logged 84/90/138 searches each, peaks of
// 24-28 per second, and 9× `account/list: REQUEST_LIMIT_EXCEEDED` — whole
// 6-name chunks rejected, every player in them "no data" for the battle.
//
// The limiter below is a per-host send-slot gate on the ONE choke point every
// stats-family request rides ([`send_proxy_direct_chain`]), so every call site
// — wg_api, ship_stats, clans, ranked, encyclopedia, the CN vortex — inherits
// it without changes, and a request never pays the gate twice (the gate sits
// BELOW the helpers those call sites use, not inside each of them).

/// Lesta's documented cap for standalone clients is 10 requests/second per IP
/// (api.korabli.su / vortex.korabli.su). A 125 ms spacing is 8/s — the
/// documented budget with headroom, because the app is not the only client a
/// shared/NATed IP may have running.
const LESTA_INTERVAL_MS: u64 = 125;

/// Spacing kept between two requests to a WG-operated host. WG's per-IP limit
/// is the same shape as Lesta's; 100 ms (10/s) keeps the app exactly at the
/// documented budget, and the roster batch's own 4-in-flight cap keeps a
/// 24-player roster inside a few seconds.
const WG_INTERVAL_MS: u64 = 100;

/// Field-triage override for the pacing rate: WHOLE requests per second,
/// applied to every paced host. Unparsable or zero values are ignored (the
/// built-in intervals stand) — a typo must never switch the limiter off
/// mid-battle.
const REQUESTS_PER_SECOND_ENV: &str = "WOWSP_WG_REQUESTS_PER_SECOND";

/// Bare, lowercase host used as the pacing key (an optional `:port` is
/// dropped, matching [`is_stats_host`]).
fn pacing_key(host: &str) -> String {
    let bare = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
    bare.to_ascii_lowercase()
}

/// The pacing BUCKET a host belongs to — the unit the documented per-IP cap
/// is spent in, which is NOT the host. Lesta documents 10 requests/second per
/// IP for standalone clients, and its api + vortex hosts sit behind the same
/// IP: a battle that drives both (the roster search plus the ship-scoped
/// columns) would otherwise spend up to twice the cap. WG's cap is per
/// application id per IP, and the app holds one id per family, so the WG hosts
/// share one bucket the same way. Keying the ledger by host was the bug.
///
/// One consequence worth stating: honoring the cap with ONE application id per
/// family means every request in that family queues behind the others, so an
/// interactive player-card lookup issued during a roster burst waits its turn
/// (head-of-line blocking). That is inherent to the per-IP budget, not a
/// defect — the alternative is exceeding the cap and losing whole chunks — and
/// the wait is bounded by the bucket's spacing (125 ms / 100 ms per queued
/// request), not by the burst's total length.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum PacingBucket {
    /// Lesta's RU cluster: api.korabli.su + vortex.korabli.su, one budget.
    LestaRu,
    /// Every WG-operated host (eu/na/asia api + vortex, the CN vortex and
    /// clans hosts), one budget under this app id.
    Wg,
}

/// The paced host set, DERIVED from the realm tables instead of hand-listed a
/// third time: every `api_host`/`vortex_host` over the WG realms plus the CN
/// vortex and clans hosts. A host `wg_realm` starts dialing therefore joins
/// the limiter automatically — it cannot ride un-paced by accident, which a
/// hardcoded copy could only guarantee through review. Built once
/// ([`PACED_HOSTS`]) — this is on every request's path.
fn paced_hosts() -> Vec<(&'static str, PacingBucket)> {
    let mut hosts: Vec<(&'static str, PacingBucket)> = Vec::new();
    let mut push = |host: &'static str, bucket: PacingBucket| {
        if !hosts.iter().any(|(known, _)| *known == host) {
            hosts.push((host, bucket));
        }
    };
    for realm in ["ru", "eu", "na", "asia"] {
        let bucket = if realm == "ru" {
            PacingBucket::LestaRu
        } else {
            PacingBucket::Wg
        };
        for host in [
            super::wg_realm::api_host(realm),
            super::wg_realm::vortex_host(realm),
        ]
        .into_iter()
        .flatten()
        {
            push(host, bucket);
        }
    }
    // The CN cluster never joined the WG developer program: only its vortex
    // and clans hosts exist for it (see wg_realm's module docs).
    if let Ok(host) = super::wg_realm::vortex_host("cn") {
        push(host, PacingBucket::Wg);
    }
    push(super::wg_realm::cn_clans_host(), PacingBucket::Wg);
    hosts
}

/// The derived table, resolved once: `pacing_bucket` runs for every
/// stats-family request, and rebuilding a Vec per dial would allocate on the
/// hot path for data that never changes.
static PACED_HOSTS: LazyLock<Vec<(&'static str, PacingBucket)>> = LazyLock::new(paced_hosts);

/// The bucket `host` is paced in — `None` for every host the limiter must NOT
/// touch (loopback dev mirrors, GitHub, wows-numbers, the content family).
/// Pure — unit-tested.
fn pacing_bucket(host: &str) -> Option<PacingBucket> {
    let key = pacing_key(host);
    PACED_HOSTS
        .iter()
        .find(|(known, _)| *known == key)
        .map(|(_, bucket)| *bucket)
}

/// The spacing to keep between two requests inside `bucket`: the Lesta pair
/// keeps [`LESTA_INTERVAL_MS`], the WG bucket [`WG_INTERVAL_MS`], and a
/// positive `requests_per_second` override replaces both. `div_ceil` keeps an
/// override from ever EXCEEDING the requested rate (7/s must not become
/// 142 ms ≈ 7.04/s).
fn interval_for_bucket(bucket: PacingBucket, requests_per_second: Option<u32>) -> Duration {
    if let Some(rps) = requests_per_second.filter(|n| *n > 0) {
        // Never a zero-length interval (a >1000 rps override would be one).
        return Duration::from_millis(1000u64.div_ceil(u64::from(rps)).max(1));
    }
    Duration::from_millis(match bucket {
        PacingBucket::LestaRu => LESTA_INTERVAL_MS,
        PacingBucket::Wg => WG_INTERVAL_MS,
    })
}

/// The `WOWSP_WG_REQUESTS_PER_SECOND` override as a whole positive figure.
/// Read per request (the value exists for field triage, so it wins without a
/// restart); anything unparsable or zero reads as "no override".
fn requests_per_second_override() -> Option<u32> {
    std::env::var(REQUESTS_PER_SECOND_ENV)
        .ok()?
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|n| *n > 0)
}

/// bucket → the instant its next request may be sent. Each reservation pushes
/// the slot one interval forward, so concurrent callers queue at a constant
/// spacing instead of colliding on the same instant.
static NEXT_PACED_SLOT: LazyLock<std::sync::Mutex<BTreeMap<PacingBucket, Instant>>> =
    LazyLock::new(|| std::sync::Mutex::new(BTreeMap::new()));

/// Reserve `bucket`'s next send slot and answer how long the caller must wait
/// before dialing. The lock only covers the map arithmetic and is released
/// BEFORE the sleep — no `std::sync::Mutex` is ever held across an `.await`.
/// Pure over the ledger — unit-tested.
fn reserve_paced_slot(
    ledger: &std::sync::Mutex<BTreeMap<PacingBucket, Instant>>,
    bucket: PacingBucket,
    interval: Duration,
    now: Instant,
) -> Duration {
    let mut slots = ledger.lock().unwrap_or_else(|p| p.into_inner());
    let slot = slots.entry(bucket).or_insert(now);
    let start = (*slot).max(now);
    *slot = start + interval;
    start.saturating_duration_since(now)
}

/// Gated sends since process start — the pacing gate's WIRING WITNESS. The
/// gate sits below every stats helper (recorded_get & friends), so a wiring
/// mistake at that seam would silently unwire the whole per-IP fix while every
/// behavioral pacing test stayed green; `the_chain_passes_its_paced_gate_before_dialing`
/// pins it hermetically by watching this counter.
pub(crate) static PACED_SENDS: AtomicU64 = AtomicU64::new(0);

/// Test-only serialization for the TWO wiring-witness tests that read
/// [`PACED_SENDS`] as a process-global delta (upstream_health's chain witness
/// and network.rs's probe witness): both assert `delta == 1` on the same
/// counter, and the test binary runs them in parallel threads — without this
/// lock their load/gate/assert sequences can interleave and fail each other
/// spuriously. Held across each witness's whole observe window (a tokio
/// mutex, because that window spans awaits); test-only, so the lib build
/// never sees it.
#[cfg(test)]
pub(crate) static PACED_WITNESS_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Wait for `host`'s bucket's next send slot — the pacing gate
/// [`send_proxy_direct_chain`] runs before it dials. A no-op for every unpaced
/// host (loopback, GitHub, wows-numbers), so the cache-mesh fetches and the
/// content downloads are untouched.
pub(crate) async fn pace_before_dial(host: &str) {
    // ONE table lookup feeds both the ledger key and the interval: resolving
    // the bucket twice would scan the derived table twice per dial for the
    // same answer.
    let Some(bucket) = pacing_bucket(host) else {
        return;
    };
    let interval = interval_for_bucket(bucket, requests_per_second_override());
    PACED_SENDS.fetch_add(1, Ordering::SeqCst);
    let wait = reserve_paced_slot(&NEXT_PACED_SLOT, bucket, interval, Instant::now());
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
    }
}

/// One request attempt over one client. The point is the per-attempt log
/// line: every connection the app makes leaves one here (host, endpoint
/// label, which path rode, how long it took, how it ended), so a support
/// bundle can tell a hung proxy from a dead host instead of staring at
/// silence.
async fn attempt_send(
    req: reqwest::RequestBuilder,
    host: &str,
    label: &str,
    via: &str,
) -> Result<reqwest::Response, reqwest::Error> {
    let started = std::time::Instant::now();
    let outcome = req.send().await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match &outcome {
        Ok(_) => tracing::debug!(host, label, via, elapsed_ms, "http transport attempt ok"),
        Err(e) => {
            tracing::debug!(host, label, via, elapsed_ms, error = %e, "http transport attempt failed")
        },
    }
    outcome
}

/// One GET through the proxy→direct chain — the stats family's transport
/// primitive. Proxy first (the configured policy is the user's explicit
/// choice); a TRANSPORT-level failure over the proxy (timeout, connect,
/// TLS — not an HTTP error status, which proves the path works) degrades
/// to one attempt on the direct twin; only both failing fails the request.
/// After a proxy failure the host rides the direct path for
/// [`DIRECT_PREFERRED_TTL_MS`], and a proxy success takes it back at once.
///
/// Errors come back UNPREFIXED — callers add their own shape
/// (`recorded_get` restores the historical `"{label} request: …"`).
/// No health is recorded here: callers own the recording
/// ([`recorded_get`] / [`record_transport`]) and key it on the FINAL
/// outcome — a proxy failure rescued by the direct path leaves the host
/// healthy.
/// Loopback targets never ride the proxy in the first place (the base
/// builder exempts `localhost`/`127.0.0.1` — see `http_builder_for`), so
/// the chain must not narrate a proxy→direct fallback for them — nor burn
/// a direct-preference mark on a host whose "proxied" attempt was never a
/// proxy path at all.
pub(crate) fn is_loopback_host(host: &str) -> bool {
    host == "localhost" || host.starts_with("127.") || host == "::1" || host.starts_with("[::1]")
}

pub(crate) async fn get_with_fallback(
    pair: &super::network::HttpPair,
    host: &str,
    label: &str,
    url: String,
) -> anyhow::Result<reqwest::Response> {
    send_with_fallback(pair, host, label, move |client| client.get(&url)).await
}

/// The chain behind `get_with_fallback`, generalized to any request
/// shape: `build` receives whichever client the chain picks and returns the
/// request to send, so per-request headers and timeouts ride along
/// unchanged. Same semantics as the stats family's primitive — proxy first
/// (the configured policy is the user's explicit choice); a TRANSPORT-level
/// failure over the proxy (timeout, connect, TLS — not an HTTP error
/// status, which proves the path works) degrades to one attempt on the
/// direct twin; only both failing fails the request. After a proxy failure
/// the host rides the direct path for `DIRECT_PREFERRED_TTL_MS`, and a
/// proxy success takes it back at once. Errors come back UNPREFIXED.
///
/// ONE HARD RULE: the request must be replayable. The fallback re-runs
/// `build` against the direct twin, so a builder carrying a
/// non-replayable body (a file stream, a socket pipe) must not ride this
/// chain — build a direct-only client for those instead.
/// No health is recorded here: callers own the recording
/// (`recorded_get` / `record_transport`) and key it on the FINAL
/// outcome — a proxy failure rescued by the direct path leaves the host
/// healthy.
/// Loopback targets never ride the proxy in the first place (the base
/// builder exempts loopback — and the RFC1918/link-local ranges — from any
/// configured proxy, see `http_builder_for`), so the chain must not
/// narrate a proxy→direct fallback for them — nor burn a direct-preference
/// mark on a host whose "proxied" attempt was never a proxy path at all.
///
/// CACHE-MESH HOOK (docs/en/designs/cache-mesh.md §6.2): before the chain
/// runs, allowlisted stats URLs try the user's cache servers first — one
/// 2xx answer from the mesh returns as-if-upstream and the chain never
/// dials. The hook lives HERE, in the single choke point every stats
/// request already rides, so no call site changes; [`recorded_get`] keeps
/// mesh-served rows out of the health table (a cache hit must not flatter
/// the upstream row). The mesh rides only under the user's CURRENT
/// match-sharing consent — see [`stats_cache_lookup_target`].
pub(crate) async fn send_with_fallback(
    pair: &super::network::HttpPair,
    host: &str,
    label: &str,
    build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
) -> anyhow::Result<reqwest::Response> {
    if let Some(response) = super::stats_cache::send_via_cache_mesh(pair, host, label, &build).await
    {
        return Ok(response);
    }
    send_proxy_direct_chain(pair, host, label, build).await
}

/// The proxy→direct chain proper (the former body of
/// [`send_with_fallback`], split out so the cache-server fetches
/// themselves can ride it WITHOUT re-entering the mesh hook — a server
/// root that happens to be a stats host must not recurse).
///
/// PACING: the WG/Lesta per-IP rate limit is honoured right here — one
/// [`pace_before_dial`] reservation per logical request, before either path
/// is dialed (a proxy→direct fallback is still ONE request's worth of
/// budget). Unpaced hosts skip the gate entirely.
pub(crate) async fn send_proxy_direct_chain(
    pair: &super::network::HttpPair,
    host: &str,
    label: &str,
    build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
) -> anyhow::Result<reqwest::Response> {
    pace_before_dial(host).await;
    let can_proxy = pair.has_proxy() && !is_loopback_host(host);
    if can_proxy && !direct_preferred_at(host, now_millis()) {
        match attempt_send(build(pair.proxied()), host, label, "proxy").await {
            Ok(resp) => {
                if clear_direct_preferred(host) {
                    tracing::info!(
                        host,
                        label,
                        "proxy transport recovered — host back on the proxy path"
                    );
                }
                return Ok(resp);
            },
            Err(proxy_err) => {
                tracing::info!(
                    host,
                    label,
                    error = %proxy_err,
                    "proxy transport failed — falling back to the direct path"
                );
                prefer_direct(host);
                return match attempt_send(build(pair.direct()), host, label, "direct-fallback")
                    .await
                {
                    Ok(resp) => Ok(resp),
                    Err(direct_err) => Err(anyhow!(
                        "{proxy_err}; the direct fallback also failed: {direct_err}"
                    )),
                };
            },
        }
    }
    let via = if can_proxy {
        "direct-preferred"
    } else {
        "direct"
    };
    attempt_send(build(pair.direct()), host, label, via)
        .await
        .map_err(|e| anyhow!("{e}"))
}

/// Send one GET through the fallback chain with the outcome recorded
/// against `host` — the transport choke point for the stats family. Error
/// strings keep the caller's historical `"{label} request: …"` shape so
/// the raw texts the cards already render stay stable. Parse-level
/// failures are NOT recorded: behind a healthy 200 they are ambiguous (a
/// proxy answering HTML, a truncated body) and the send/status pair
/// already covers the outage shapes a degraded host produces.
pub(crate) async fn recorded_get(
    pair: &super::network::HttpPair,
    host: &str,
    label: &str,
    url: String,
) -> anyhow::Result<reqwest::Response> {
    let started = std::time::Instant::now();
    let outcome = get_with_fallback(pair, host, label, url).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match &outcome {
        // Cache-mesh hit (§6.2): the upstream was never dialed — the row
        // stays untouched so the fault chip keeps describing the real
        // upstream path (a miss below falls through to the chain and
        // records exactly as before).
        Ok(resp) if is_cache_served(resp) => {},
        Ok(resp) => {
            let status = resp.status();
            if status.is_success() {
                record_success_with_latency(host, elapsed_ms);
            } else {
                record_failure(host, &format!("HTTP {status}"));
            }
        },
        Err(e) => record_failure(host, &format!("{label} request: {e}")),
    }
    outcome.map_err(|e| anyhow!("{label} request: {e}"))
}

/// `recorded_get` for callers that swallow errors (best-effort paths):
/// records the outcome, discards the error, returns whether it worked.
pub(crate) async fn best_effort_get(
    pair: &super::network::HttpPair,
    host: &str,
    label: &str,
    url: String,
) -> Option<reqwest::Response> {
    recorded_get(pair, host, label, url).await.ok()
}

/// Transport-only variant for endpoints whose HTTP status is BUSINESS
/// semantics, not health: the CN vortex answers 404 for unknown accounts
/// and clanless profiles / unknown clans, so counting EVERY status there
/// would flag the host every time someone queries an absent id.
///
/// The carve-out is 401/403: those are not business not-founds, they are
/// the edge refusing this client (a WAF rule / per-IP ban — issue #2016),
/// which is exactly the outage shape the health chip must show. Counting a
/// refusal as "alive" is what kept the title-bar fault light dark while
/// every CN lookup 403'd. A served status still proves the host is up, so
/// only the refusal statuses and SEND failures record a failure.
pub(crate) fn record_transport(host: &str, result: &anyhow::Result<reqwest::Response>) {
    match result {
        // Cache-mesh hit (§6.2): not an upstream outcome — see
        // [`is_cache_served`] / the recorded_get carve-out.
        Ok(resp) if is_cache_served(resp) => {},
        Ok(resp) if is_refusal(resp.status()) => {
            record_failure(host, &format!("HTTP {}", resp.status()))
        },
        Ok(_) => record_success(host),
        Err(e) => record_failure(host, &format!("request: {e}")),
    }
}

/// Whether a status means the edge refused this client outright. Distinct
/// from 429 (a rate limit that can clear) and from 5xx (a transient
/// upstream fault) — see [`record_transport`].
pub(crate) fn is_refusal(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN
}

/// The catalogue, parsed once per call site (a few-hundred-byte file —
/// parsing on demand keeps the command self-contained and the test
/// honest about what actually ships).
pub(crate) fn host_catalogue() -> Vec<CatalogueEntry> {
    match serde_json::from_str::<CatalogueFile>(CATALOGUE_JSON) {
        Ok(f) => f.entries,
        Err(e) => {
            // A broken catalogue would leave the fault chip blind (empty
            // table, parity test red in CI) — say so at runtime too.
            tracing::warn!(%e, "upstream-endpoints catalogue failed to parse");
            Vec::new()
        },
    }
}

/// One reported row: catalogue metadata + live health.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamHostReport {
    #[serde(flatten)]
    pub entry: CatalogueEntry,
    pub recorded: bool,
    #[serde(flatten)]
    pub health: HostHealth,
}

/// `#[tauri::command]`: the joined catalogue + health table. Stateless —
/// the frontend polls it around its own lookup failures and renders the
/// verdict (streak threshold, staleness) itself.
#[tauri::command]
pub async fn upstream_health() -> CommandResult<Vec<UpstreamHostReport>> {
    let catalogue = host_catalogue();
    Ok(catalogue
        .into_iter()
        .map(|entry| {
            let recorded = entry.kind == "stats";
            let health = if recorded {
                health_of(&entry.host)
            } else {
                HostHealth::default()
            };
            UpstreamHostReport {
                entry,
                recorded,
                health,
            }
        })
        .collect())
}

/// Host of any URL — the CN module's shared `get_json` and the fallback
/// chain's call sites know only the full URL, and both key on bare hosts.
pub(crate) fn host_of_url(url: &str) -> &str {
    // Any scheme prefix is stripped: mirror ladders mix https
    // candidates with loopback http dev mirrors, and both key the
    // fallback chain + health catalogue on the bare host.
    let no_scheme = match url.split_once("://") {
        Some((_, rest)) => rest,
        None => url,
    };
    no_scheme.split('/').next().unwrap_or("")
}

// ── cache-mesh lookup planning (docs/en/designs/cache-mesh.md §6.2) ──────

/// The stats-family host set of the embedded catalogue (`kind == "stats"`
/// rows) — the client-side mirror of the mesh's lookup allowlist (§3.2:
/// "exactly the stats family of upstream-endpoints.json"). Parsed once.
static STATS_HOSTS: LazyLock<std::collections::HashSet<String>> = LazyLock::new(|| {
    host_catalogue()
        .into_iter()
        .filter(|entry| entry.kind == "stats")
        .map(|entry| entry.host.to_ascii_lowercase())
        .collect()
});

/// Whether `host` (bare host, an optional `:port` tolerated) belongs to
/// the stats family — the cheap pre-gate the mesh hook keys on before it
/// ever touches the config or builds a request for inspection.
pub(crate) fn is_stats_host(host: &str) -> bool {
    let bare = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
    STATS_HOSTS.contains(&bare.to_ascii_lowercase())
}

/// Whether a full URL points into the stats family (§3.2 allowlist).
pub(crate) fn is_stats_lookup_url(url: &str) -> bool {
    is_stats_host(host_of_url(url))
}

/// Percent-encode `value` for a query slot (the `?url=` of
/// `/api/lookup/fetch`, §3.1): RFC 3986 unreserved characters pass
/// through, every other byte becomes `%XX` — a strict spelling every
/// server-side query parser reads back identically (no form-style `+`
/// ambiguity).
fn percent_encode_query_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            },
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The §6.2 lookup plan: whether `url` rides the cache mesh, and with
/// which servers. `None` unless the user's match-sharing consent stands
/// (`match_sharing::cache_allowed` — declined or revoked sends every
/// lookup straight to the upstream chain, nothing else changes), the mesh
/// is enabled in the network config, the URL's host is in the stats
/// family (§3.2) and at least one server is configured or autodiscovered.
/// The consent is checked FIRST, before the config is read, so a
/// declined client never touches the mesh's config path at all.
/// `Some((servers, encoded_url))` carries the ordered, deduped roots —
/// the user's saved list first, autodiscovered community nodes after
/// (§6.1) — and the percent-encoded upstream URL for the `?url=` slot.
pub(crate) fn stats_cache_lookup_target(url: &str) -> Option<(Vec<String>, String)> {
    let gate = super::match_sharing::cache_allowed();
    if !gate || !is_stats_lookup_url(url) {
        return None;
    }
    let config = super::network::load_config();
    if !config.stats_cache_enabled {
        return None;
    }
    let discovered = if config.stats_peer_autodiscover {
        super::stats_cache::autodiscovered_servers()
    } else {
        Vec::new()
    };
    let negative = super::stats_cache::mesh_negative_cached_roots();
    stats_cache_lookup_target_production(url, &config, &discovered, &negative, gate)
}
/// Production planning core: the strict early gates, then the ordered ladder
/// over the already-discovered roots (the caller ran discovery itself, after
/// the consent gate, so a declined client never dials the peers list).
pub(crate) fn stats_cache_lookup_target_production(
    url: &str,
    config: &super::network::NetworkConfig,
    autodiscovered: &[String],
    negative: &[String],
    consent_granted: bool,
) -> Option<(Vec<String>, String)> {
    stats_cache_lookup_target_with(url, config, autodiscovered, negative, consent_granted)
}
/// Testable core used by the hermetic production gate test
/// (stats_cache.rs): the REAL gate (`cache_allowed`, which reads the test
/// record dir) over the caller's config, no discovery. The caller must hold
/// `match_sharing::test_gate()`.
#[cfg(test)]
pub(crate) fn stats_cache_lookup_target_in(
    url: &str,
    config: &super::network::NetworkConfig,
    autodiscovered: &[String],
    negative: &[String],
) -> Option<(Vec<String>, String)> {
    stats_cache_lookup_target_production(
        url,
        config,
        autodiscovered,
        negative,
        super::match_sharing::cache_allowed(),
    )
}
/// Testable core of [`stats_cache_lookup_target`] — consent, config,
/// discovered list and negative-cache view injected, no filesystem or
/// mesh state. `consent_granted` (the match-sharing consent view) and
/// the config's `stats_cache_enabled` must BOTH hold — either one
/// declining answers `None`. `negative` carries the roots currently
/// backed off (the §6.2 negative cache): both the configured ladder and
/// the autodiscovered tail skip them, so a mesh-disabled node costs one
/// probe per TTL window instead of one 404 per query.
pub(crate) fn stats_cache_lookup_target_with(
    url: &str,
    config: &super::network::NetworkConfig,
    autodiscovered: &[String],
    negative: &[String],
    consent_granted: bool,
) -> Option<(Vec<String>, String)> {
    if !consent_granted || !config.stats_cache_enabled || !is_stats_lookup_url(url) {
        return None;
    }
    let mut servers: Vec<String> =
        Vec::with_capacity(config.stats_cache_servers.len() + autodiscovered.len());
    for root in config
        .stats_cache_servers
        .iter()
        .chain(autodiscovered.iter())
    {
        if negative.iter().any(|off| off.eq_ignore_ascii_case(root)) {
            continue;
        }
        if !servers.iter().any(|kept| kept.eq_ignore_ascii_case(root)) {
            servers.push(root.clone());
        }
    }
    if servers.is_empty() {
        return None;
    }
    Some((servers, percent_encode_query_value(url)))
}

/// Whether a response was served by the stats-cache mesh: the §3.4
/// provenance header only a lookup node sets (the hook force-inserts it
/// when a non-conformant node omitted it, so this check cannot miss). A
/// mesh-served row is NOT an upstream outcome — the health table records
/// direct-path outcomes only (§6.2: a cache hit must not flatter the
/// upstream's row).
pub(crate) fn is_cache_served(response: &reqwest::Response) -> bool {
    response
        .headers()
        .contains_key(reqwest::header::HeaderName::from_static("x-wowsp-cache"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn success_resets_the_failure_streak() {
        let host = "test-success-reset.example";
        record_failure(host, "HTTP 503");
        record_failure(host, "request timeout");
        assert_eq!(health_of(host).consecutive_failures, 2);
        record_success(host);
        let h = health_of(host);
        assert_eq!(h.consecutive_failures, 0);
        assert!(h.last_success_ts.is_some());
        assert!(h.last_failure_ts.is_some(), "the failure history stays");
        assert!(h.last_error.is_some());
    }

    #[test]
    fn failures_accumulate_and_errors_truncate() {
        let host = "test-truncate.example";
        let long = "x".repeat(ERROR_TRUNC * 3);
        record_failure(host, &long);
        record_failure(host, &long);
        let h = health_of(host);
        assert_eq!(h.consecutive_failures, 2);
        assert_eq!(h.last_error.as_ref().unwrap().len(), ERROR_TRUNC);
    }

    /// Issue #2016: the CN edge refusing this client (401/403) must reach
    /// the health chip. Counting refusals as "alive" kept the fault light
    /// dark while every CN lookup 403'd, so the carve-out that keeps
    /// business not-founds out of the registry must not swallow them.
    #[test]
    fn refusals_are_classified_as_failures() {
        use reqwest::StatusCode;
        assert!(is_refusal(StatusCode::FORBIDDEN));
        assert!(is_refusal(StatusCode::UNAUTHORIZED));
        // Not refusals: a rate limit can clear, and 404/200 are business
        // semantics on the CN endpoints.
        assert!(!is_refusal(StatusCode::TOO_MANY_REQUESTS));
        assert!(!is_refusal(StatusCode::NOT_FOUND));
        assert!(!is_refusal(StatusCode::OK));
        assert!(!is_refusal(StatusCode::SERVICE_UNAVAILABLE));
    }

    /// recorded_get stores the chain's wall time on success — the
    /// slow-proxy disclosure renders it.
    #[tokio::test]
    async fn recorded_get_stores_latency_on_success() {
        let (addr, server) = stub_server(1);
        let host = format!("latency-{addr}");
        let pair = crate::commands::network::HttpPair::from_clients(
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("healthy"),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("direct"),
            false,
        );
        let resp = recorded_get(&pair, &host, "probe", format!("http://{addr}/probe"))
            .await
            .expect("stub serves");
        assert_eq!(resp.status(), 200);
        let h = health_of(&host);
        assert_eq!(h.consecutive_failures, 0);
        assert!(
            h.last_elapsed_ms.is_some(),
            "the success records its wall time"
        );
        server.join().expect("stub served");
    }

    #[test]
    fn hosts_are_independent() {
        let a = "test-independent-a.example";
        let b = "test-independent-b.example";
        record_failure(a, "HTTP 500");
        assert_eq!(health_of(b).consecutive_failures, 0);
        assert_eq!(health_of(a).consecutive_failures, 1);
    }

    #[test]
    fn catalogue_parses_and_covers_every_wg_realm_host() {
        let catalogue = host_catalogue();
        assert!(!catalogue.is_empty(), "the catalogue file must parse");
        let hosts: std::collections::HashSet<&str> =
            catalogue.iter().map(|e| e.host.as_str()).collect();
        // Every host the realm tables can produce must be disclosed —
        // the parity fence between wg_realm.rs and the config file.
        for realm in ["ru", "eu", "na", "asia"] {
            assert!(hosts.contains(super::super::wg_realm::api_host(realm).unwrap()));
            assert!(hosts.contains(super::super::wg_realm::vortex_host(realm).unwrap()));
        }
        assert!(hosts.contains(super::super::wg_realm::vortex_host("cn").unwrap()));
        assert!(hosts.contains(super::super::wg_realm::cn_clans_host()));
        // The content family is present but unrecorded.
        let github = catalogue.iter().find(|e| e.id == "github").unwrap();
        assert_eq!(github.kind, "content");
    }

    #[test]
    fn catalogue_ids_and_hosts_are_unique() {
        let catalogue = host_catalogue();
        let mut ids: Vec<_> = catalogue.iter().map(|e| e.id.as_str()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), catalogue.len(), "duplicate catalogue id");
        // The one deliberate overlap: the encyclopedia row shares the
        // asia API host with the stats row — same domain, two purposes.
        // Everything else must be 1:1.
        let mut hosts: Vec<_> = catalogue.iter().map(|e| e.host.as_str()).collect();
        hosts.sort();
        let dupes = hosts.windows(2).filter(|w| w[0] == w[1]).count();
        assert!(dupes <= 1, "unexpected duplicate hosts beyond asia");
    }

    #[test]
    fn catalogue_discloses_the_telemetry_hosts() {
        // The webui's opt-out GA telemetry dials these (see the CSP in
        // tauri.conf.json) — the "every external host" claim must hold.
        let catalogue = host_catalogue();
        for host in ["www.googletagmanager.com", "*.google-analytics.com"] {
            let row = catalogue
                .iter()
                .find(|e| e.host == host)
                .unwrap_or_else(|| panic!("{host} missing from the catalogue"));
            assert_eq!(row.kind, "content", "{host} is never health-recorded");
            assert_eq!(row.purpose, "analytics");
        }
    }

    #[test]
    fn host_of_url_extracts_the_bare_host() {
        assert_eq!(
            host_of_url("https://vortex.wowsgame.cn/api/accounts/search/x/?limit=10"),
            "vortex.wowsgame.cn"
        );
        assert_eq!(
            host_of_url("https://api.korabli.su/wows/account/list/"),
            "api.korabli.su"
        );
        assert_eq!(
            host_of_url("http://127.0.0.1:8787/relay/manifest"),
            "127.0.0.1:8787"
        );
        assert_eq!(host_of_url("not-a-url"), "not-a-url");
    }

    /// The cache-mesh gate (§3.2/§6.2): exactly the catalogue's
    /// kind == "stats" hosts qualify — the content family (GitHub,
    /// mirrors, CDNs) and loopback never ride the mesh.
    #[test]
    fn stats_family_gate_matches_only_catalogue_stats_hosts() {
        for host in [
            "vortex.wowsgame.cn",
            "api.korabli.su",
            "clans.wowsgame.cn",
            "api.wows-numbers.com",
            "VORTEX.Wowsgame.CN",
        ] {
            assert!(is_stats_host(host), "{host} must be a stats host");
        }
        for host in [
            "github.com",
            "api.github.com",
            "wowsp.langyo.xyz",
            "127.0.0.1:8787",
            "localhost",
            "",
        ] {
            assert!(!is_stats_host(host), "{host} must NOT be a stats host");
        }
        assert!(is_stats_lookup_url(
            "https://vortex.wowsgame.cn/api/accounts/search/x/?limit=10"
        ));
        assert!(!is_stats_lookup_url("https://github.com/langyo/wowsp"));
        assert!(!is_stats_lookup_url("http://127.0.0.1:8787/api/health"));
    }

    /// §6.2 gating: a non-stats URL, a disabled mesh and an empty server
    /// list all decline the hook (None) — the request rides the existing
    /// chain unchanged.
    #[test]
    fn stats_cache_lookup_target_declines_non_stats_disabled_and_empty() {
        let enabled = super::super::network::NetworkConfig {
            stats_cache_servers: vec!["https://wowsp.langyo.xyz".into()],
            ..Default::default()
        };
        assert!(
            stats_cache_lookup_target_with(
                "https://vortex.wowsgame.cn/api/accounts/1",
                &enabled,
                &[],
                &[],
                true
            )
            .is_some()
        );

        let disabled = super::super::network::NetworkConfig {
            stats_cache_enabled: false,
            ..enabled.clone()
        };
        assert!(
            stats_cache_lookup_target_with(
                "https://vortex.wowsgame.cn/api/accounts/1",
                &disabled,
                &[],
                &[],
                true
            )
            .is_none(),
            "disabled mesh never hooks"
        );

        assert!(
            stats_cache_lookup_target_with(
                "https://github.com/langyo/wowsp",
                &enabled,
                &[],
                &[],
                true
            )
            .is_none(),
            "non-stats URLs never hook"
        );

        let empty_list = super::super::network::NetworkConfig {
            stats_cache_servers: Vec::new(),
            ..enabled
        };
        assert!(
            stats_cache_lookup_target_with(
                "https://vortex.wowsgame.cn/api/accounts/1",
                &empty_list,
                &[],
                &[],
                true
            )
            .is_none(),
            "no servers configured means no mesh"
        );
    }

    /// Consent gate (match-sharing): without the user's CURRENT consent the
    /// plan is declined for an otherwise fully eligible lookup — stats URL,
    /// mesh enabled, a configured server — so the request rides the
    /// official upstream chain untouched. The consent view and the config
    /// switch are independent: either one alone keeps the mesh off, and
    /// only both together let the same plan apply.
    #[test]
    fn stats_cache_lookup_target_declines_without_consent() {
        let config = super::super::network::NetworkConfig {
            stats_cache_servers: vec!["https://wowsp.langyo.xyz".into()],
            ..Default::default()
        };
        let url = "https://vortex.wowsgame.cn/api/accounts/1";
        assert!(
            stats_cache_lookup_target_with(url, &config, &[], &[], false).is_none(),
            "no consent → no mesh, whatever else holds"
        );
        assert!(
            stats_cache_lookup_target_with(
                url,
                &config,
                &["https://mesh.example.org".into()],
                &[],
                false,
            )
            .is_none(),
            "an autodiscovered tail never overrides a missing consent"
        );
        assert!(
            stats_cache_lookup_target_with(url, &config, &[], &[], true).is_some(),
            "the same plan applies once consent stands"
        );
        let disabled = super::super::network::NetworkConfig {
            stats_cache_enabled: false,
            ..config
        };
        assert!(
            stats_cache_lookup_target_with(url, &disabled, &[], &[], true).is_none(),
            "consent never overrides the mesh switch — both must hold"
        );
    }

    /// §6.1 server ordering: the user's saved list first, autodiscovered
    /// community nodes after, deduped (a community row echoing a
    /// configured root adds nothing) — and the plan carries the strictly
    /// percent-encoded upstream URL for the ?url= slot.
    #[test]
    fn stats_cache_lookup_target_orders_and_dedupes_servers() {
        let config = super::super::network::NetworkConfig {
            stats_cache_servers: vec![
                "https://wowsp.langyo.xyz".into(),
                "https://legion.example.org".into(),
            ],
            ..Default::default()
        };
        let autodiscovered = [
            "https://wowsp.langyo.xyz".to_string(), // duplicate
            "https://mesh.example.org".to_string(),
            "https://MESH.example.org".to_string(), // case duplicate
        ];
        let (servers, encoded) = stats_cache_lookup_target_with(
            "https://vortex.wowsgame.cn/api/accounts/search/x/?limit=10",
            &config,
            &autodiscovered,
            &[],
            true,
        )
        .expect("the plan applies");
        assert_eq!(
            servers,
            vec![
                "https://wowsp.langyo.xyz".to_string(),
                "https://legion.example.org".to_string(),
                "https://mesh.example.org".to_string(),
            ]
        );
        assert_eq!(
            encoded,
            "https%3A%2F%2Fvortex.wowsgame.cn%2Fapi%2Faccounts%2Fsearch%2Fx%2F%3Flimit%3D10"
        );
    }

    /// §6.2 negative-cache filter: backed-off roots sit out of the
    /// ladder — the configured list AND the autodiscovered tail both
    /// skip them (case-insensitively, matching the dedupe), and a
    /// ladder that is entirely backed off declines the hook (None) so
    /// the request rides the direct chain with zero wasted probes.
    #[test]
    fn stats_cache_lookup_target_skips_negative_cached_roots() {
        let config = super::super::network::NetworkConfig {
            stats_cache_servers: vec![
                "https://wowsp.langyo.xyz".into(),
                "https://legion.example.org".into(),
            ],
            ..Default::default()
        };
        let autodiscovered = ["https://mesh.example.org".to_string()];

        let (servers, _) = stats_cache_lookup_target_with(
            "https://vortex.wowsgame.cn/api/accounts/1",
            &config,
            &autodiscovered,
            &["https://wowsp.langyo.xyz".to_string()],
            true,
        )
        .expect("the official root sits out, the rest ride");
        assert_eq!(
            servers,
            vec![
                "https://legion.example.org".to_string(),
                "https://mesh.example.org".to_string(),
            ]
        );

        // The mark matches case-insensitively (the cache stores what
        // the walk saw; the ladder holds what the config saved).
        let (servers, _) = stats_cache_lookup_target_with(
            "https://vortex.wowsgame.cn/api/accounts/1",
            &config,
            &[],
            &["https://LEGION.example.org".to_string()],
            true,
        )
        .expect("only the marked root sits out");
        assert_eq!(servers, vec!["https://wowsp.langyo.xyz".to_string()]);

        assert!(
            stats_cache_lookup_target_with(
                "https://vortex.wowsgame.cn/api/accounts/1",
                &config,
                &autodiscovered,
                &[
                    "https://wowsp.langyo.xyz".to_string(),
                    "https://legion.example.org".to_string(),
                    "https://MESH.example.org".to_string(),
                ],
                true,
            )
            .is_none(),
            "every root backed off declines the hook"
        );
    }

    /// A mesh-served response never touches the health table (§6.2): the
    /// provenance header marks it, and recorded_get leaves the row at its
    /// previous values — a cache hit must not flatter the upstream.
    #[tokio::test]
    async fn recorded_get_skips_cache_served_rows() {
        let (addr, server) = mesh_stub_server(1);
        let host = format!("mesh-served-{addr}");
        let pair = crate::commands::network::HttpPair::from_clients(
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("healthy"),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("direct"),
            false,
        );
        let resp = recorded_get(&pair, &host, "probe", format!("http://{addr}/probe"))
            .await
            .expect("stub serves");
        assert_eq!(resp.status(), 200);
        assert!(is_cache_served(&resp));
        let health = health_of(&host);
        assert_eq!(health.consecutive_failures, 0, "nothing was recorded");
        assert!(health.last_success_ts.is_none(), "no success recorded");
        assert!(
            health.last_failure_ts.is_none(),
            "no failure recorded either"
        );
        assert!(health.last_elapsed_ms.is_none(), "no latency recorded");
        server.join().expect("stub served");
    }

    /// The loopback stub of the mesh tests: answers with a 200 carrying
    /// the §3.4 provenance header (what a conformant cache node sends).
    fn mesh_stub_server(len: usize) -> (std::net::SocketAddr, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("stub bind");
        let addr = listener.local_addr().expect("stub addr");
        let handle = std::thread::spawn(move || {
            for _ in 0..len {
                let (mut stream, _) = listener.accept().expect("stub accept");
                let mut buf = [0u8; 1024];
                let _ = std::io::Read::read(&mut stream, &mut buf);
                let _ = std::io::Write::write_all(
                    &mut stream,
                    b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-wowsp-cache: hit\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok",
                );
            }
        });
        (addr, handle)
    }

    /// The diagnostics snapshot lists only FRESH marks, sorted, and never
    /// leaks a stale one into the panel.
    #[test]
    fn direct_preferred_hosts_lists_only_fresh_marks_sorted() {
        let fresh_a = "test-diag-fresh-a.example";
        let fresh_b = "test-diag-fresh-b.example";
        let stale = "test-diag-stale.example";
        prefer_direct(fresh_b);
        prefer_direct(fresh_a);
        DIRECT_PREFERRED
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(stale.to_string(), now_millis() - 60_000);
        let hosts = direct_preferred_hosts();
        assert!(hosts.contains(&fresh_a.to_string()));
        assert!(hosts.contains(&fresh_b.to_string()));
        assert!(!hosts.contains(&stale.to_string()), "stale mark leaked");
        let fresh: Vec<&String> = hosts
            .iter()
            .filter(|h| **h == fresh_a || **h == fresh_b)
            .collect();
        assert_eq!(fresh.len(), 2);
        assert!(fresh[0] < fresh[1], "sorted for a stable render");
        let _ = clear_direct_preferred(fresh_a);
        let _ = clear_direct_preferred(fresh_b);
        let _ = clear_direct_preferred(stale);
    }

    #[test]
    fn direct_preference_marks_expires_and_clears() {
        let host = "test-preference.example";
        assert!(!direct_preferred_at(host, 1000), "no mark yet");
        prefer_direct(host);
        let until = DIRECT_PREFERRED
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(host)
            .copied()
            .expect("mark stored");
        assert!(until > now_millis(), "the mark reaches into the future");
        assert!(direct_preferred_at(host, until - 1), "fresh inside the TTL");
        assert!(
            !direct_preferred_at(host, until),
            "stale exactly at the expiry instant"
        );
        assert!(clear_direct_preferred(host), "a mark existed");
        assert!(!clear_direct_preferred(host), "the second clear finds none");
    }

    /// A minimal HTTP/1.1 stub: answers `len` sequential connections with a
    /// fixed 200 body. The fallback chain tests point the direct twin at it.
    fn stub_server(len: usize) -> (std::net::SocketAddr, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("stub bind");
        let addr = listener.local_addr().expect("stub addr");
        let handle = std::thread::spawn(move || {
            for _ in 0..len {
                let (mut stream, _) = listener.accept().expect("stub accept");
                let mut buf = [0u8; 1024];
                let _ = std::io::Read::read(&mut stream, &mut buf);
                let _ = std::io::Write::write_all(
                    &mut stream,
                    b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok",
                );
            }
        });
        (addr, handle)
    }

    /// The dead-proxy client: an explicit proxy on a refused loopback port,
    /// system detection off — fails in milliseconds regardless of env.
    fn dead_proxy_client() -> reqwest::Client {
        reqwest::Client::builder()
            .proxy(reqwest::Proxy::http("http://127.0.0.1:1").expect("dead proxy"))
            .build()
            .expect("dead proxy client")
    }

    #[tokio::test]
    async fn proxy_failure_falls_back_to_direct_and_marks_the_host() {
        let host = "test-fallback.example";
        let (addr, server) = stub_server(2);
        let pair = crate::commands::network::HttpPair::from_clients(
            dead_proxy_client(),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("direct"),
            true,
        );
        let url = format!("http://{addr}/probe");

        // First request: the proxy arm fails, the direct twin lands.
        let resp = get_with_fallback(&pair, host, "probe", url.clone())
            .await
            .expect("direct fallback rescues");
        assert_eq!(resp.status(), 200);
        assert!(
            direct_preferred_at(host, now_millis()),
            "the proxy failure hands the host to the direct path"
        );

        // Second request inside the TTL: straight onto the direct path.
        let resp = get_with_fallback(&pair, host, "probe", url)
            .await
            .expect("direct-preferred request");
        assert_eq!(resp.status(), 200);
        server.join().expect("stub served both connections");
        let _ = clear_direct_preferred(host);
    }

    /// The generalized chain (send_with_fallback) carries non-GET
    /// requests: a POST through a dead proxy arm lands on the direct
    /// twin with method, headers and JSON body intact.
    #[tokio::test]
    async fn post_rides_the_same_fallback_chain() {
        let host = "test-post-fallback.example";
        let (addr, server) = stub_server(1);
        let pair = crate::commands::network::HttpPair::from_clients(
            dead_proxy_client(),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("direct"),
            true,
        );
        let url = format!("http://{addr}/probe");
        let resp = send_with_fallback(&pair, host, "probe", |client| {
            client
                .post(&url)
                .header("X-Wowsp-Probe", "1")
                .json(&serde_json::json!({"ok": true}))
        })
        .await
        .expect("direct fallback rescues the POST");
        assert_eq!(resp.status(), 200);
        server.join().expect("stub served");
        assert!(
            direct_preferred_at(host, now_millis()),
            "the mark is written for POST failures too"
        );
        let _ = clear_direct_preferred(host);
    }

    #[tokio::test]
    async fn proxy_success_takes_the_host_back_from_the_direct_path() {
        let host = "test-recovery.example";
        prefer_direct(host);
        // Age the mark past its expiry: a FRESH mark sends requests straight
        // down the direct path (the proxy is not re-probed until the TTL
        // lapses); a STALE mark lets the proxy arm run again, and its
        // success clears the leftover mark on the spot.
        DIRECT_PREFERRED
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(host.to_string(), now_millis() - 1);
        let (addr, server) = stub_server(1);
        // The proxied client talks straight to the stub here (a proxy that
        // WORKS is indistinguishable from a direct client for the chain):
        // its success must clear the stale direct-preference mark.
        let pair = crate::commands::network::HttpPair::from_clients(
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("healthy"),
            dead_proxy_client(),
            true,
        );
        let resp = get_with_fallback(&pair, host, "probe", format!("http://{addr}/probe"))
            .await
            .expect("proxy path serves");
        assert_eq!(resp.status(), 200);
        assert!(
            !direct_preferred_at(host, now_millis()),
            "a proxy success clears the direct-preference mark"
        );
        server.join().expect("stub served");
    }

    #[tokio::test]
    async fn both_paths_failing_fails_the_request_with_both_errors() {
        let host = "test-both-fail.example";
        let pair = crate::commands::network::HttpPair::from_clients(
            dead_proxy_client(),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("direct"),
            true,
        );
        // Port 9 (discard) is refused on loopback — both arms fail.
        let err = get_with_fallback(&pair, host, "probe", "http://127.0.0.1:9/probe".to_string())
            .await
            .expect_err("both paths dead");
        let text = err.to_string();
        assert!(
            text.contains("direct fallback also failed"),
            "both failures surface: {text}"
        );
        let _ = clear_direct_preferred(host);
    }

    #[tokio::test]
    async fn no_proxy_in_effect_means_a_single_direct_attempt() {
        let host = "test-no-proxy.example";
        let pair = crate::commands::network::HttpPair::from_clients(
            dead_proxy_client(),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("direct"),
            false,
        );
        let err = get_with_fallback(&pair, host, "probe", "http://127.0.0.1:9/probe".to_string())
            .await
            .expect_err("direct-only fails");
        let text = err.to_string();
        assert!(
            !text.contains("direct fallback"),
            "no fallback is attempted without a proxy: {text}"
        );
        assert!(
            !direct_preferred_at(host, now_millis()),
            "no mark is written without a proxy"
        );
    }

    #[tokio::test]
    async fn loopback_targets_never_narrate_a_proxy_fallback() {
        // The base builder exempts loopback from any proxy, so the chain
        // must treat a loopback host as direct-only even on a proxying
        // pair: no proxy attempt, no fallback narrative, no mark.
        let pair = crate::commands::network::HttpPair::from_clients(
            dead_proxy_client(),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("direct"),
            true,
        );
        let err = get_with_fallback(
            &pair,
            "127.0.0.1",
            "probe",
            "http://127.0.0.1:9/probe".to_string(),
        )
        .await
        .expect_err("loopback target dead");
        let text = err.to_string();
        assert!(
            !text.contains("direct fallback"),
            "no fallback narrative for a loopback host: {text}"
        );
        assert!(
            !direct_preferred_at("127.0.0.1", now_millis()),
            "no mark is written for a loopback host"
        );
    }

    // ── WG/Lesta pacing ─────────────────────────────────────────────────

    /// Test-local spelling of "the spacing for this host": production resolves
    /// the bucket ONCE per dial ([pace_before_dial]) and derives the interval
    /// from it, so the two pieces are composed here instead.
    fn pacing_interval_for(host: &str, requests_per_second: Option<u32>) -> Option<Duration> {
        pacing_bucket(host).map(|bucket| interval_for_bucket(bucket, requests_per_second))
    }

    /// The limiter covers exactly the WG-family hosts, at the documented
    /// rates: Lesta's clusters at 8/s, the WG-operated ones at 10/s.
    #[test]
    fn pacing_interval_covers_the_wg_family_only() {
        for host in ["api.korabli.su", "vortex.korabli.su"] {
            assert_eq!(
                pacing_interval_for(host, None),
                Some(Duration::from_millis(125)),
                "{host} is a Lesta host"
            );
        }
        for host in [
            "api.worldofwarships.eu",
            "api.worldofwarships.com",
            "api.worldofwarships.asia",
            "vortex.worldofwarships.eu",
            "vortex.worldofwarships.com",
            "vortex.worldofwarships.asia",
            "vortex.wowsgame.cn",
            "clans.wowsgame.cn",
        ] {
            assert_eq!(
                pacing_interval_for(host, None),
                Some(Duration::from_millis(100)),
                "{host} is a WG-operated host"
            );
        }
        // Case and an explicit port never dodge the limiter.
        assert!(pacing_interval_for("API.Korabli.SU", None).is_some());
        assert!(pacing_interval_for("api.korabli.su:443", None).is_some());
        // Everything else keeps its own transport policy: wows-numbers, the
        // mirrors/CDN family and loopback dev targets are never paced.
        for host in [
            "api.wows-numbers.com",
            "github.com",
            "api.github.com",
            "127.0.0.1:8787",
            "localhost",
            "",
        ] {
            assert!(
                pacing_interval_for(host, None).is_none(),
                "{host} must NOT be paced"
            );
            assert!(
                pacing_interval_for(host, Some(2)).is_none(),
                "the override applies to paced hosts only — {host}"
            );
        }
    }

    /// WOWSP_WG_REQUESTS_PER_SECOND retunes every paced host; a zero or
    /// absurd figure never removes the limiter and never yields a
    /// zero-length sleep.
    #[test]
    fn pacing_override_retunes_paced_hosts_without_disabling_them() {
        assert_eq!(
            pacing_interval_for("api.korabli.su", Some(20)),
            Some(Duration::from_millis(50))
        );
        assert_eq!(
            pacing_interval_for("api.worldofwarships.eu", Some(4)),
            Some(Duration::from_millis(250))
        );
        // 0 is not "unlimited": it falls back to the built-in interval.
        assert_eq!(
            pacing_interval_for("api.korabli.su", Some(0)),
            Some(Duration::from_millis(125))
        );
        // A rate above 1000/s truncates to a 1 ms floor, never a zero wait.
        assert_eq!(
            pacing_interval_for("api.korabli.su", Some(100_000)),
            Some(Duration::from_millis(1))
        );
        // Rounding UP keeps an override under the requested rate: 7/s is
        // 143 ms (6.99/s), never 142 ms (7.04/s — above the caller's cap).
        assert_eq!(
            pacing_interval_for("api.korabli.su", Some(7)),
            Some(Duration::from_millis(143))
        );
        assert_eq!(
            pacing_interval_for("api.worldofwarships.eu", Some(7)),
            Some(Duration::from_millis(143))
        );
    }

    /// Consecutive reservations inside ONE bucket spread out by one interval
    /// each, the other bucket stays independent, and a caller arriving after
    /// the reserved horizon waits nothing. Pure over the ledger — no sleeping,
    /// no globals, no wall clock (A8: a timing assertion here was fragile).
    #[test]
    fn pacing_reservations_queue_at_one_interval_spacing() {
        let ledger = std::sync::Mutex::new(BTreeMap::new());
        let interval = Duration::from_millis(100);
        let now = Instant::now();
        assert_eq!(
            reserve_paced_slot(&ledger, PacingBucket::LestaRu, interval, now),
            Duration::ZERO,
            "the first send goes out at once"
        );
        assert_eq!(
            reserve_paced_slot(&ledger, PacingBucket::LestaRu, interval, now),
            interval,
            "the second waits one interval"
        );
        assert_eq!(
            reserve_paced_slot(&ledger, PacingBucket::LestaRu, interval, now),
            interval * 2,
            "a concurrent burst queues instead of colliding"
        );
        assert_eq!(
            reserve_paced_slot(&ledger, PacingBucket::Wg, interval, now),
            Duration::ZERO,
            "the other bucket has its own slot"
        );
        assert_eq!(
            reserve_paced_slot(&ledger, PacingBucket::LestaRu, interval, now + interval * 9),
            Duration::ZERO,
            "an idle bucket owes no wait"
        );
    }

    /// The documented cap is per IP, not per host: Lesta's api + vortex pair
    /// share ONE bucket (a battle drives both), while every WG-operated host
    /// shares the other. Keying the ledger by host would let a Ru battle spend
    /// up to twice the cap.
    #[test]
    fn pacing_buckets_group_the_lesta_pair_and_the_wg_hosts() {
        assert_eq!(pacing_bucket("api.korabli.su"), Some(PacingBucket::LestaRu));
        assert_eq!(
            pacing_bucket("vortex.korabli.su"),
            Some(PacingBucket::LestaRu)
        );
        for host in [
            "api.worldofwarships.eu",
            "api.worldofwarships.com",
            "api.worldofwarships.asia",
            "vortex.worldofwarships.eu",
            "vortex.worldofwarships.com",
            "vortex.worldofwarships.asia",
            "vortex.wowsgame.cn",
            "clans.wowsgame.cn",
        ] {
            assert_eq!(pacing_bucket(host), Some(PacingBucket::Wg), "{host}");
        }
        // The unpaced set stays unpaced (kills the mutant that deletes the
        // "not a WG host" early return: every host would then get a bucket).
        for host in [
            "api.wows-numbers.com",
            "github.com",
            "api.github.com",
            "127.0.0.1:8787",
            "localhost",
            "",
        ] {
            assert_eq!(pacing_bucket(host), None, "{host} must NOT be paced");
        }
        // The two Lesta hosts are the SAME bucket, so one interval apart:
        assert_eq!(
            pacing_interval_for("api.korabli.su", None),
            pacing_interval_for("vortex.korabli.su", None)
        );
    }

    /// The paced set is DERIVED from `wg_realm`, so every host the realm
    /// tables can dial is paced — a new realm host cannot ride un-paced by
    /// accident. (The only hosts `wg_realm` exposes are the four WG realms'
    /// api+vortex pair, the CN vortex and the CN clans host: there is no
    /// realm host that must stay unpaced, so the negative side is covered by
    /// the foreign-host cases above.)
    #[test]
    fn paced_hosts_cover_every_realm_host() {
        for realm in ["ru", "eu", "na", "asia"] {
            for host in [
                super::super::wg_realm::api_host(realm).expect("api host"),
                super::super::wg_realm::vortex_host(realm).expect("vortex host"),
            ] {
                assert!(
                    pacing_interval_for(host, None).is_some(),
                    "{realm}'s {host} must be paced"
                );
            }
        }
        assert!(
            pacing_interval_for(
                super::super::wg_realm::vortex_host("cn").expect("cn vortex"),
                None
            )
            .is_some(),
            "the CN vortex host must be paced"
        );
        assert!(
            pacing_interval_for(super::super::wg_realm::cn_clans_host(), None).is_some(),
            "the CN clans host must be paced"
        );
        // The derived table carries no duplicates and names no non-realm host.
        let derived = paced_hosts();
        let mut names: Vec<&str> = derived.iter().map(|(host, _)| *host).collect();
        let total = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), total, "duplicate paced host");
        assert_eq!(total, 10, "4 realms x (api+vortex) + cn vortex + cn clans");
        assert_eq!(
            derived
                .iter()
                .filter(|(_, bucket)| *bucket == PacingBucket::LestaRu)
                .count(),
            2,
            "only the RU pair is in Lesta's bucket"
        );
    }

    /// m1 guard (mutation review): DELETE the single
    /// `pace_before_dial(host).await;` at the top of
    /// [`send_proxy_direct_chain`] and this goes red — otherwise the whole
    /// per-IP fix is silently unwired while every behavioral pacing test stays
    /// green.
    ///
    /// The `build` closure is the last thing that runs before a socket would
    /// be dialed, so it is the exact seam to observe: it bumps its own counter
    /// and then PANICS with a sentinel. The panic IS the assertion instrument —
    /// it keeps the request unbuildable (nothing is ever sent, no DNS, no
    /// socket) while still proving the chain reached the dial step, and
    /// `catch_unwind` keeps the sentinel from failing the run. What is checked
    /// is the ORDER: the pace counter must have advanced exactly once before
    /// build ran; drop the gate line and it stays put while build still runs.
    #[tokio::test]
    async fn the_chain_passes_its_paced_gate_before_dialing() {
        use futures::FutureExt;
        // Serialize against the probe witness (network.rs) — the delta==1
        // assertion reads a process-global counter (see WITNESS_LOCK).
        let _witness = PACED_WITNESS_LOCK.lock().await;
        let host = "clans.wowsgame.cn";
        let paced_before = PACED_SENDS.load(Ordering::SeqCst);
        let dials = std::sync::Arc::new(AtomicU64::new(0));
        let seen = std::sync::Arc::clone(&dials);
        let pair = crate::commands::network::HttpPair::from_clients(
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("client"),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("client"),
            false,
        );
        let outcome = std::panic::AssertUnwindSafe(send_proxy_direct_chain(
            &pair,
            host,
            "probe",
            move |_| -> reqwest::RequestBuilder {
                seen.fetch_add(1, Ordering::SeqCst);
                panic!("dial reached — the pacing gate must run first");
            },
        ))
        .catch_unwind()
        .await;
        assert!(outcome.is_err(), "the build closure must run (and panic)");
        assert_eq!(dials.load(Ordering::SeqCst), 1, "build ran exactly once");
        assert_eq!(
            PACED_SENDS.load(Ordering::SeqCst) - paced_before,
            1,
            "exactly one paced gate ran before the dial"
        );
    }
}
