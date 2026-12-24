//! Cache-mesh client surface (docs/en/designs/cache-mesh.md §6).
//!
//! The stats lookups crawl where the game is played — in CN the vortex
//! transport can take 30 s+ at evening peak. The cache mesh turns one
//! player's slow fetch into everyone's cache hit: a WoWSP server
//! (official node, a legion's self-host, a community deployment) answers
//! `GET|POST /api/lookup/fetch?url=…` from its store before the client
//! ever dials the upstream itself. This module holds the client side:
//!
//!   - the §6.2 transport hook ([`send_via_cache_mesh`]) — called by
//!     `upstream_health::send_with_fallback` BEFORE the proxy→direct
//!     chain, it walks the ordered server list and returns the first 2xx
//!     answer with a JSON-looking body as-if-upstream (content-type
//!     passthrough, §3.4); every miss — including a 2xx whose body fails
//!     the JSON sniff — falls through to the unchanged chain. No call
//!     site anywhere else changes — the overlay and streaming paths all
//!     funnel through the same choke point.
//!   - the `stats_cache_probe` command (§6.3, the github_mirror_probe
//!     pattern): one row per server root — `GET {root}/api/health`,
//!     manifest + capabilities parsed leniently (§2: absent capabilities
//!     = gateway-only, `lookup: false`).
//!   - the `stats_cache_autodiscover` command (§6.1): subscribe the
//!     official `GET /api/peers` broadcast list, keep the lookup-capable
//!     rows, verify the top entries by probing, answer the verified roots.
//!     Result cached in memory 6 h; the transport hook appends the cached
//!     list AFTER the user's own servers (never before, §6.1).
//!   - the per-root negative cache (§6.2 backoff): every missed walk
//!     attempt records the server root for a 30-minute window (a
//!     `Retry-After` seconds header rides as the window, floored at
//!     10 min and capped at 1 h). The ladder builder skips recorded
//!     roots, so a mesh-disabled node costs one probe per TTL window
//!     instead of one 404 per query.
//!   - the CONSENT GATE (match-sharing): every AUTOMATIC path above —
//!     the transport hook's plan and the background autodiscover
//!     refresh — runs only under the user's CURRENT match-sharing
//!     consent (`crate::commands::match_sharing::cache_allowed`). Without it the
//!     lookups go straight to the official upstream chain, the
//!     autodiscovered tail answers empty and no peer sync is ever
//!     kicked. The two explicit commands (`stats_cache_probe`,
//!     `stats_cache_autodiscover`) stay available either way: the user
//!     pressed the button.
//!
//! Server roots come from `NetworkConfig` (network.rs) — https-only with
//! the loopback plain-http exception, sanitized like the mirror ladders.

use std::sync::LazyLock;
use std::time::{Duration, Instant};

use serde::Deserialize;

// The §6.2 walk re-attaches the serving node's fetch URL to the rebuilt
// response, so a decode failure downstream names the node it came from.
use reqwest::ResponseBuilderExt;

use wowsp_tauri_shared::{
    CacheNodeHealthDoc, CapabilitiesDoc, CommandResult, OFFICIAL_CACHE_SERVER_URL,
    StatsCacheProbeRow,
};

use crate::commands::network::HttpPair;

/// `GET /api/health` probe budget (§6.3). The document is tiny and
/// edge-cached — same class the gateway health fetch allows.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// A health body beyond this is not ours (gateway health parity).
const PROBE_MAX_BYTES: usize = 64 * 1024;

/// `GET /api/peers` budget (§5.1: cache-control max-age=60, CORS-open).
const PEERS_TIMEOUT: Duration = Duration::from_secs(6);
/// A peers body beyond this is not a broadcast list.
const PEERS_MAX_BYTES: usize = 256 * 1024;
/// How many community candidates autodiscover verifies (§6.1: "probes the
/// top entries and uses up to 3 verified community nodes").
const AUTODISCOVER_PROBE_TOP: usize = 3;
/// How long an autodiscovered list stays fresh (§6.1 "periodically
/// subscribes" — hours-scale, so the official node is never hammered).
const AUTODISCOVER_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// Floor between background refresh kicks: an empty result (no community
/// nodes — a legitimate state) must not re-kick a walk on every request.
const AUTODISCOVER_KICK_FLOOR: Duration = Duration::from_secs(10 * 60);

/// The §6.2 transport-hook budget per cache-server attempt.
pub(crate) const LOOKUP_BUDGET: Duration = Duration::from_secs(6);
/// §3.1: a POST forwards its body verbatim only up to 8 KiB — anything
/// larger (or streaming, unreadable for re-encoding) skips the mesh and
/// rides the direct chain.
pub(crate) const LOOKUP_BODY_MAX_BYTES: usize = 8 * 1024;

/// How long a root whose mesh lookup failed (non-2xx, transport error,
/// timeout) stays out of the ladder — one probe per TTL window instead
/// of one 404 per query (§6.2 backoff).
const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
/// A `Retry-After` shorter than this still buys the floor: a
/// seconds-scale window would re-probe on every query and defeat the
/// backoff.
const NEGATIVE_CACHE_FLOOR: Duration = Duration::from_secs(10 * 60);
/// …and a `Retry-After` longer than this is capped — one misbehaving
/// header must not silence a root for a day.
const NEGATIVE_CACHE_CAP: Duration = Duration::from_secs(60 * 60);

// ── probe (§6.3) ─────────────────────────────────────────────────────────────

/// Probe ONE server root: `GET {root}/api/health` through the
/// proxy→direct chain, parse the manifest leniently. Never fails — every
/// failure shape lands in its row (the github_mirror_probe pattern).
pub(crate) async fn probe_server(pair: &HttpPair, root: &str) -> StatsCacheProbeRow {
    let url = format!("{root}/api/health");
    let host = crate::commands::upstream_health::host_of_url(&url).to_string();
    let started = Instant::now();
    let sent = crate::commands::upstream_health::send_proxy_direct_chain(
        pair,
        &host,
        "cache-probe",
        |client| {
            client
                .get(&url)
                .header(reqwest::header::CACHE_CONTROL, "no-store")
                .timeout(PROBE_TIMEOUT)
        },
    )
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    let row = |error: Option<String>| StatsCacheProbeRow {
        url: root.to_string(),
        ok: error.is_none(),
        latency_ms,
        capabilities: None,
        error,
    };
    match sent {
        Err(e) => row(Some(format!("{e}"))),
        Ok(resp) if !resp.status().is_success() => {
            row(Some(format!("unexpected status {}", resp.status())))
        },
        Ok(resp) => match resp.bytes().await {
            Err(e) => row(Some(format!("body read: {e}"))),
            Ok(body) if body.len() > PROBE_MAX_BYTES => {
                row(Some("health document too large".into()))
            },
            Ok(body) => match serde_json::from_slice::<CacheNodeHealthDoc>(&body) {
                Err(e) => row(Some(format!("health parse: {e}"))),
                Ok(doc) => StatsCacheProbeRow {
                    url: root.to_string(),
                    ok: true,
                    latency_ms,
                    // §2: an alive node without a capabilities object is an
                    // old deployment / foreign 200 — gateway-only, spelled
                    // out as lookup=false instead of a null block so the
                    // settings pane renders one shape.
                    capabilities: Some(doc.capabilities.unwrap_or(CapabilitiesDoc {
                        gateway: true,
                        lookup: false,
                        peers: false,
                        blocks: false,
                    })),
                    error: None,
                },
            },
        },
    }
}

/// `#[tauri::command]`: reachability probe over the cache-server ladder.
/// Default rows = the configured servers; an explicit list probes exactly
/// those roots (the pane's "test all" sends its visible rows, saved or
/// not). All probes run concurrently so one dead root cannot stretch the
/// wait past a single timeout; the command itself never fails — every
/// failure lands in its row.
///
/// NOT consent-gated, unlike the automatic paths: a server is dialed here
/// only because the user pressed the pane's probe button, so the command
/// stays available while the match-sharing consent is missing. Nothing is
/// cached from a probe — the rows feed the settings pane alone.
#[tauri::command]
pub async fn stats_cache_probe(
    urls: Option<Vec<String>>,
) -> CommandResult<Vec<StatsCacheProbeRow>> {
    // Rows echo the roots verbatim — the pane folds pills by url key, so a
    // normalized-but-different string would orphan them. Values from the
    // config are already sanitized; an invalid draft root simply probes
    // its own failure.
    let targets: Vec<String> = match urls {
        Some(list) => {
            let mut seen: Vec<String> = Vec::with_capacity(list.len());
            for root in list {
                let trimmed = root.trim().trim_end_matches('/').to_string();
                if !trimmed.is_empty() && !seen.iter().any(|s| s.eq_ignore_ascii_case(&trimmed)) {
                    seen.push(trimmed);
                }
            }
            seen
        },
        None => crate::commands::network::load_config().stats_cache_servers,
    };
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let pair = HttpPair::build(|b| b)?;
    Ok(futures::future::join_all(targets.iter().map(|root| {
        let pair = &pair;
        async move { probe_server(pair, root).await }
    }))
    .await)
}

// ── autodiscover (§6.1, §5.1) ────────────────────────────────────────────────

/// `GET /api/peers` broadcast list (§5.1) — rows kept as raw values and
/// parsed PER-ROW leniently below: one malformed entry in a list this
/// client never writes must not zero the whole walk.
#[derive(Deserialize)]
struct PeersDoc {
    #[serde(default)]
    peers: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct PeerRow {
    url: String,
    #[serde(default)]
    capabilities: Option<CapabilitiesDoc>,
}

/// In-memory autodiscovery state: the verified roots, when they were
/// fetched, and when a refresh was last ATTEMPTED. The transport hook
/// reads this from the request path — it must never block on the network,
/// so refreshes are kicked in the background and rate-limited by
/// [`AUTODISCOVER_KICK_FLOOR`] alone (no in-flight flag: a spawned walk
/// that panics or dies with the runtime simply never stores, and the
/// floor's expiry re-arms the next kick — the state self-heals).
struct AutodiscoverState {
    urls: Vec<String>,
    fetched_at: Option<Instant>,
    attempt_at: Option<Instant>,
}

static AUTODISCOVERED: LazyLock<std::sync::Mutex<AutodiscoverState>> = LazyLock::new(|| {
    std::sync::Mutex::new(AutodiscoverState {
        urls: Vec::new(),
        fetched_at: None,
        attempt_at: None,
    })
});

/// Publish a discovery result: non-empty walks advance the 6 h stamp;
/// empty walks (nothing found, or the walk itself failed) leave the
/// previous list in place instead of pinning an empty one for hours.
fn store_autodiscovered(urls: Vec<String>) {
    let mut state = AUTODISCOVERED.lock().unwrap_or_else(|p| p.into_inner());
    if !urls.is_empty() {
        state.fetched_at = Some(Instant::now());
        state.urls = urls;
    }
}

/// The autodiscovered community roots the transport hook appends AFTER
/// the user's own list (§6.1). Cache-served only — when the cache is
/// stale a best-effort background refresh is kicked (rate-limited by
/// [`AUTODISCOVER_KICK_FLOOR`], and only where a tokio runtime exists,
/// so unit tests calling the pure planning helpers never spawn).
///
/// CONSENT-GATED (match-sharing): without the user's CURRENT consent this
/// answers empty AND never kicks the refresh — a declined client never
/// dials the official `/api/peers` broadcast on its own. The explicit
/// preview command ([`stats_cache_autodiscover`]) stays available; a list
/// it stored while consent was missing sits inert until consent is
/// granted (and is subject to the same 6 h freshness).
pub(crate) fn autodiscovered_servers() -> Vec<String> {
    autodiscovered_servers_for(crate::commands::match_sharing::cache_allowed())
}
pub(crate) fn autodiscovered_servers_for(consent_granted: bool) -> Vec<String> {
    if !consent_granted {
        return Vec::new();
    }
    let (urls, kick) = {
        let mut state = AUTODISCOVERED.lock().unwrap_or_else(|p| p.into_inner());
        let stale = state
            .fetched_at
            .is_none_or(|at| at.elapsed() >= AUTODISCOVER_TTL);
        let recent_attempt = state
            .attempt_at
            .is_some_and(|at| at.elapsed() < AUTODISCOVER_KICK_FLOOR);
        let kick = stale && !recent_attempt;
        if kick {
            state.attempt_at = Some(Instant::now());
        }
        (state.urls.clone(), kick)
    };
    if kick && tokio::runtime::Handle::try_current().is_ok() {
        tracing::debug!("cache mesh: autodiscover cache stale — kicking a background refresh");
        tokio::spawn(async move {
            match HttpPair::build(|b| b) {
                Ok(pair) => store_autodiscovered(discover_mesh_servers(&pair).await),
                Err(e) => {
                    tracing::debug!(error = %e, "cache mesh: background autodiscover client build failed");
                },
            }
        });
    }
    urls
}
/// One live walk (§6.1): subscribe the official broadcast list
/// (`GET {OFFICIAL_CACHE_SERVER_URL}/api/peers`), keep the
/// lookup-capable rows, verify the top entries with the health probe,
/// answer the verified roots in list order.
async fn discover_mesh_servers(pair: &HttpPair) -> Vec<String> {
    let url = format!("{OFFICIAL_CACHE_SERVER_URL}/api/peers");
    let host = crate::commands::upstream_health::host_of_url(&url).to_string();
    let sent = tokio::time::timeout(
        PEERS_TIMEOUT,
        crate::commands::upstream_health::send_proxy_direct_chain(
            pair,
            &host,
            "cache-peers",
            |client| client.get(&url).timeout(PEERS_TIMEOUT),
        ),
    )
    .await;
    let resp = match sent {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => {
            tracing::debug!(error = %e, "cache mesh: peers list fetch failed");
            return Vec::new();
        },
        Err(_) => {
            tracing::debug!("cache mesh: peers list fetch timed out");
            return Vec::new();
        },
    };
    if !resp.status().is_success() {
        tracing::debug!(
            status = resp.status().as_u16(),
            "cache mesh: peers list non-2xx"
        );
        return Vec::new();
    }
    let body = match resp.bytes().await {
        Ok(body) => body,
        Err(e) => {
            tracing::debug!(error = %e, "cache mesh: peers list body read failed");
            return Vec::new();
        },
    };
    if body.len() > PEERS_MAX_BYTES {
        return Vec::new();
    }
    let doc = match serde_json::from_slice::<PeersDoc>(&body) {
        Ok(doc) => doc,
        Err(e) => {
            tracing::debug!(error = %e, "cache mesh: peers list parse failed");
            return Vec::new();
        },
    };
    // Capability filter (§6.1): only lookup nodes serve stats; dedupe in
    // list order (the official node's ordering is its own ranking). Rows
    // that fail to parse (or carry no usable url) are skipped, not fatal.
    let mut candidates: Vec<String> = Vec::new();
    for raw in doc.peers {
        let Ok(peer) = serde_json::from_value::<PeerRow>(raw) else {
            continue;
        };
        // Same URL policy the config ladder holds (§6.1): bare hosts gain
        // https://, plain http survives only on loopback — a broadcast row
        // must not smuggle a weaker root past the sanitize the user's own
        // list goes through.
        let Ok(root) = super::gateway::urls::normalize_https_root(&peer.url) else {
            continue;
        };
        if !peer
            .capabilities
            .is_some_and(|capabilities| capabilities.lookup)
        {
            continue;
        }
        if !candidates.iter().any(|c| c.eq_ignore_ascii_case(&root)) {
            candidates.push(root);
        }
    }
    if candidates.is_empty() {
        return Vec::new();
    }
    // Verify the top entries: the broadcast row may be stale, the health
    // probe is the live truth (a node that dropped lookup since is cut).
    let verified = futures::future::join_all(
        candidates
            .iter()
            .take(AUTODISCOVER_PROBE_TOP)
            .map(|root| async move { probe_server(pair, root).await }),
    )
    .await;
    verified
        .into_iter()
        .filter(|row| row.ok && row.capabilities.is_some_and(|c| c.lookup))
        .map(|row| row.url)
        .collect()
}

/// `#[tauri::command]`: discover community cache nodes now — subscribe
/// the official broadcast list, verify the top lookup-capable candidates,
/// answer the verified roots (a list-only PREVIEW: nothing is auto-added
/// to the user's config; the transport hook appends the cached list on
/// its own while `stats_peer_autodiscover` is on). A fresh 6 h cache
/// answers without a network walk.
///
/// NOT consent-gated either — the user pressed "discover" — but its
/// result is INERT without consent: the transport hook's tail
/// ([`autodiscovered_servers`]) answers empty until the match-sharing
/// consent stands, so a previewed list joins a lookup ladder only after
/// the user has consented (and while it is still fresh).
#[tauri::command]
pub async fn stats_cache_autodiscover() -> CommandResult<Vec<String>> {
    {
        let mut state = AUTODISCOVERED.lock().unwrap_or_else(|p| p.into_inner());
        let fresh = state
            .fetched_at
            .is_some_and(|at| at.elapsed() < AUTODISCOVER_TTL);
        if fresh && !state.urls.is_empty() {
            return Ok(state.urls.clone());
        }
        state.attempt_at = Some(Instant::now());
    }
    let pair = HttpPair::build(|b| b)?;
    let urls = discover_mesh_servers(&pair).await;
    store_autodiscovered(urls.clone());
    Ok(urls)
}

// ── negative cache (§6.2 server backoff) ─────────────────────────────────────

/// Server root → the instant until which a ladder must skip it. The
/// same in-memory shape as the autodiscovery state above: unlocked
/// reads through the request path, a poisoned mutex degrades to an
/// empty cache (every root probed again), and the entries are
/// [`Instant`]s so the whole state is unit-testable with an injected
/// clock.
type NegativeCacheMap = std::collections::BTreeMap<String, Instant>;

static MESH_NEGATIVE_CACHE: LazyLock<std::sync::Mutex<NegativeCacheMap>> =
    LazyLock::new(|| std::sync::Mutex::new(NegativeCacheMap::new()));

/// The backoff window one failed attempt buys: a `Retry-After`
/// (seconds form; the HTTP-date spelling parses as nothing and lands
/// on the default) clamps into
/// `NEGATIVE_CACHE_FLOOR`..=`NEGATIVE_CACHE_CAP`, while everything
/// else — no header, an unparseable one, or a failure with no response
/// at all (transport error, timeout) — buys the default
/// [`NEGATIVE_CACHE_TTL`].
fn negative_cache_backoff_for(retry_after_secs: Option<u64>) -> Duration {
    match retry_after_secs {
        Some(secs) => Duration::from_secs(secs).clamp(NEGATIVE_CACHE_FLOOR, NEGATIVE_CACHE_CAP),
        None => NEGATIVE_CACHE_TTL,
    }
}

/// Record `root` until `now + ttl` (the freshest failure wins).
/// Injectable-clock core behind [`record_mesh_failure`].
fn negative_cache_record(core: &mut NegativeCacheMap, root: &str, ttl: Duration, now: Instant) {
    core.insert(root.to_string(), now + ttl);
}

/// Drop every entry for `root` — a 2xx answer is live proof the root
/// serves lookups again, however it got marked (self-heals a root
/// another in-flight walk recorded mid-window).
fn negative_cache_clear(core: &mut NegativeCacheMap, root: &str) {
    core.retain(|key, _| !key.eq_ignore_ascii_case(root));
}

/// The fresh (unexpired) entries at `now`, purging the expired ones
/// along the way so the map stays at the handful of live roots —
/// injectable-clock core behind [`mesh_negative_cached_roots`]. Roots
/// compare case-insensitively, matching the ladder dedupe.
fn negative_cache_fresh(core: &mut NegativeCacheMap, now: Instant) -> Vec<String> {
    core.retain(|_, until| *until > now);
    core.keys().cloned().collect()
}

/// Live: record one missed walk attempt ([`lookup_via_servers`] calls
/// this per failed server). Never blocks on the network — the state is
/// a plain map insert, done before the next attempt starts.
fn record_mesh_failure(root: &str, retry_after_secs: Option<u64>) {
    let ttl = negative_cache_backoff_for(retry_after_secs);
    negative_cache_record(
        &mut MESH_NEGATIVE_CACHE
            .lock()
            .unwrap_or_else(|p| p.into_inner()),
        root,
        ttl,
        Instant::now(),
    );
}

/// Live: clear a root the walk just saw answer 2xx.
fn clear_mesh_failure(root: &str) {
    negative_cache_clear(
        &mut MESH_NEGATIVE_CACHE
            .lock()
            .unwrap_or_else(|p| p.into_inner()),
        root,
    );
}

/// The roots currently negative-cached — the view
/// [`upstream_health::stats_cache_lookup_target`] folds into the
/// ladder builder. Expired entries drop here too, so the live snapshot
/// is fresh-only and sorted (BTreeMap order).
pub(crate) fn mesh_negative_cached_roots() -> Vec<String> {
    negative_cache_fresh(
        &mut MESH_NEGATIVE_CACHE
            .lock()
            .unwrap_or_else(|p| p.into_inner()),
        Instant::now(),
    )
}

/// Remaining backoff of one root — test visibility into the live state.
#[cfg(test)]
fn mesh_negative_remaining(root: &str) -> Option<Duration> {
    let core = MESH_NEGATIVE_CACHE
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    core.iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(root))
        .map(|(_, until)| until.saturating_duration_since(Instant::now()))
}

/// Whether a body reads as the JSON document family the stats endpoints
/// speak. Every meshed consumer decodes a `{`-rooted object today; `[` is
/// accepted conservatively for array-rooted JSON — a shape mismatch behind
/// a passing sniff degrades to the ordinary decode error (which now names
/// the serving node's URL) through the existing per-consumer handling, so
/// the sniff only has to keep HTML/plain-text/empty bodies OUT. The §6.2
/// walk sniffs before accepting a mesh 2xx — one broken peer answering
/// 200 with an HTML block page, a plain-text stub or an empty body must
/// not surface at the call site as a JSON decode error with the fault
/// chip still green.
pub(crate) fn is_json_body(body: &[u8]) -> bool {
    body.iter()
        .find(|byte| !byte.is_ascii_whitespace())
        .is_some_and(|byte| *byte == b'{' || *byte == b'[')
}

/// The first ≤240 bytes of a body as a diagnostics-log string — trimmed
/// back to a whole UTF-8 character, so a binary/garbage prefix degrades
/// to an empty snippet instead of mojibake. An interception page or a
/// plain-text error names itself this way.
pub(crate) fn json_body_snippet(body: &[u8]) -> String {
    let cut = body.len().min(240);
    let mut end = cut;
    while end > 0 && std::str::from_utf8(&body[..end]).is_err() {
        end -= 1;
    }
    String::from_utf8_lossy(&body[..end]).into_owned()
}

// ── transport hook (§6.2) ────────────────────────────────────────────────────

/// The §6.2 hook `upstream_health::send_with_fallback` calls BEFORE its
/// proxy→direct chain. Inspects the request the caller's `build` closure
/// produces (method + full URL + a buffered POST body); when the URL is
/// an allowlisted stats URL (§3.2), the mesh is on AND the user's
/// match-sharing consent stands (the plan comes from the consent-gated
/// `upstream_health::stats_cache_lookup_target`), walks the ordered
/// server list. `Some(response)` = a cache server answered 2xx with a
/// JSON-looking body and the response returns as-if-upstream (the node
/// passes the original content-type through, §3.4); `None` = not the
/// hook's business (or every server missed) and the caller's chain runs
/// unchanged.
pub(crate) async fn send_via_cache_mesh(
    pair: &HttpPair,
    host: &str,
    label: &str,
    build: &impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
) -> Option<reqwest::Response> {
    // Cheap pre-gate on the host param (no I/O, no request build): only
    // stats-family traffic ever reaches the inspection below.
    if !crate::commands::upstream_health::is_stats_host(host) {
        return None;
    }
    // Build the request ONCE against the direct twin purely to inspect it
    // — the real chain re-runs `build` itself (the replayable rule).
    let inspect = build(pair.direct()).build().ok()?;
    let url = inspect.url().to_string();
    let (servers, encoded_url) = crate::commands::upstream_health::stats_cache_lookup_target(&url)?;
    let method = inspect.method().clone();
    // §3.1 mirrors GET|POST only; a streaming body (unreadable bytes) or
    // one past the 8 KiB forward cap skips the mesh.
    if method != reqwest::Method::GET && method != reqwest::Method::POST {
        return None;
    }
    let has_body = inspect.body().is_some();
    let body = inspect
        .body()
        .as_ref()
        .and_then(|body| body.as_bytes())
        .map(<[u8]>::to_vec);
    // A PRESENT body we cannot read back (a stream, not buffered bytes)
    // must never be re-sent empty — the mesh would answer a different
    // request. Skip it (§3.1 forwards bodies verbatim).
    if has_body && body.is_none() {
        return None;
    }
    if body
        .as_ref()
        .is_some_and(|bytes| bytes.len() > LOOKUP_BODY_MAX_BYTES)
    {
        return None;
    }
    let content_type = inspect
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .cloned();
    let plan = LookupPlan {
        servers: &servers,
        encoded_url: &encoded_url,
        method: &method,
        body: body.as_deref(),
        content_type: content_type.as_ref(),
    };
    lookup_via_servers(pair, host, label, &plan).await
}

/// The §6.2 walk's inputs — the ordered server roots plus everything the
/// re-built `{server}/api/lookup/fetch?url=…` request needs to mirror
/// the original (method, buffered body ≤ 8 KiB, content-type).
pub(crate) struct LookupPlan<'a> {
    servers: &'a [String],
    encoded_url: &'a str,
    method: &'a reqwest::Method,
    body: Option<&'a [u8]>,
    content_type: Option<&'a reqwest::header::HeaderValue>,
}

/// The §6.2 walk proper — testable core with the plan injected (the live
/// path derives it from the config). For each server in order:
/// `GET|POST {server}/api/lookup/fetch?url=…` through the PLAIN
/// proxy→direct chain (never the hooked one — a server root that is
/// itself a stats host must not re-enter the mesh), 6 s budget per
/// attempt; the first 2xx with a JSON-looking body returns, carrying the
/// §3.4 provenance header (force-set when a non-conformant node omitted
/// it, so upstream-health accounting can always tell a mesh-served row
/// from an upstream one).
///
/// Every MISSED attempt (non-2xx, transport error, timeout, a 2xx body
/// that fails the JSON sniff) records the root into the negative cache
/// (§6.2 backoff) so the next ladder skips it, and an accepted 2xx clears
/// the root's entry — see [`record_mesh_failure`] / [`clear_mesh_failure`].
pub(crate) async fn lookup_via_servers(
    pair: &HttpPair,
    host: &str,
    label: &str,
    plan: &LookupPlan<'_>,
) -> Option<reqwest::Response> {
    for server in plan.servers {
        let fetch_url = format!("{server}/api/lookup/fetch?url={}", plan.encoded_url);
        let server_host = crate::commands::upstream_health::host_of_url(server).to_string();
        let attempt = tokio::time::timeout(
            LOOKUP_BUDGET,
            crate::commands::upstream_health::send_proxy_direct_chain(
                pair,
                &server_host,
                label,
                |client| {
                    let request = if *plan.method == reqwest::Method::POST {
                        client.post(&fetch_url)
                    } else {
                        client.get(&fetch_url)
                    };
                    let request = match plan.body {
                        Some(bytes) => request.body(bytes.to_vec()),
                        None => request,
                    };
                    let request = match plan.content_type {
                        Some(value) => request.header(reqwest::header::CONTENT_TYPE, value.clone()),
                        None => request,
                    };
                    request.timeout(LOOKUP_BUDGET)
                },
            ),
        )
        .await;
        match attempt {
            Ok(Ok(resp)) if resp.status().is_success() => {
                // The 2xx trust rule: accept the answer only when the body
                // actually reads as the JSON document family the stats
                // endpoints speak. Buffer it, sniff the first non-whitespace
                // byte, and treat non-JSON exactly like a miss — one broken
                // peer answering 200 with an HTML block page (or an empty
                // body) falls through to the next server instead of surfacing
                // at the call site as a JSON decode error.
                let status = resp.status();
                let version = resp.version();
                let mut headers: Vec<(reqwest::header::HeaderName, reqwest::header::HeaderValue)> =
                    resp.headers()
                        .iter()
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect();
                // §3.4 provenance, force-set when a non-conformant node
                // omitted it — the rebuild below is where the header lands.
                let provenance = reqwest::header::HeaderName::from_static("x-wowsp-cache");
                if !headers.iter().any(|(k, _)| *k == provenance) {
                    headers.push((provenance, reqwest::header::HeaderValue::from_static("hit")));
                }
                let buffered = match resp.bytes().await {
                    Ok(bytes) => bytes,
                    Err(e) => {
                        tracing::debug!(
                            server,
                            host,
                            label,
                            error = %e,
                            "cache mesh body read failed — recording the miss, next server"
                        );
                        record_mesh_failure(server, None);
                        continue;
                    },
                };
                if !is_json_body(&buffered) {
                    tracing::warn!(
                        server,
                        host,
                        label,
                        bytes = buffered.len(),
                        snippet = %json_body_snippet(&buffered),
                        "cache mesh answered 2xx with a non-JSON body — recording the miss, next server"
                    );
                    record_mesh_failure(server, None);
                    continue;
                }
                let mut rebuilt = http::Response::builder().status(status).version(version);
                for (name, value) in &headers {
                    rebuilt = rebuilt.header(name, value);
                }
                // Keep the serving node's fetch URL on the response —
                // `Response::from` otherwise falls back to a placeholder
                // host, and a decode failure downstream must still name
                // the node that served the body. The walk already dialed
                // this URL, so the parse failing is theoretical; the
                // builder then rides bare rather than failing the lookup.
                let rebuilt = match fetch_url.parse::<reqwest::Url>() {
                    Ok(url) => rebuilt.url(url),
                    Err(_) => rebuilt,
                };
                match rebuilt.body(buffered) {
                    Ok(response) => {
                        tracing::debug!(server, host, label, "cache mesh served the lookup");
                        // Live proof the root serves lookups again — drop
                        // any negative-cache entry another walk recorded
                        // mid-window.
                        clear_mesh_failure(server);
                        return Some(reqwest::Response::from(response));
                    },
                    Err(e) => {
                        tracing::debug!(
                            server,
                            host,
                            label,
                            error = %e,
                            "cache mesh response rebuild failed — recording the miss, next server"
                        );
                        record_mesh_failure(server, None);
                    },
                }
            },
            Ok(Ok(resp)) => {
                // A `Retry-After` (seconds) rides as the backoff window
                // (clamped); every other miss lands on the default TTL.
                let retry_after = resp
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.trim().parse::<u64>().ok());
                tracing::debug!(
                    server,
                    host,
                    label,
                    status = resp.status().as_u16(),
                    retry_after = ?retry_after,
                    "cache server answered non-2xx — recording the miss, next server"
                );
                record_mesh_failure(server, retry_after);
            },
            Ok(Err(e)) => {
                tracing::debug!(server, host, label, error = %e, "cache server transport failed — recording the miss, next server");
                record_mesh_failure(server, None);
            },
            Err(_) => {
                tracing::debug!(
                    server,
                    host,
                    label,
                    "cache server timed out — recording the miss, next server"
                );
                record_mesh_failure(server, None);
            },
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A minimal HTTP/1.1 stub with request capture: answers `len`
    /// sequential connections with the given status/body, recording each
    /// request line + body so the tests can assert what the mesh actually
    /// sent (the percent-encoded `?url=`, the forwarded POST bytes).
    fn capturing_stub(
        len: usize,
        status: &'static str,
        content_type: &'static str,
        body: &'static str,
    ) -> (
        std::net::SocketAddr,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        std::thread::JoinHandle<()>,
    ) {
        capturing_stub_with_headers(len, status, content_type, "", body)
    }

    /// The same stub with extra raw response headers (the `Retry-After`
    /// backoff tests) — already CRLF-terminated by the caller.
    fn capturing_stub_with_headers(
        len: usize,
        status: &'static str,
        content_type: &'static str,
        extra_headers: &'static str,
        body: &'static str,
    ) -> (
        std::net::SocketAddr,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        std::thread::JoinHandle<()>,
    ) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("stub bind");
        let addr = listener.local_addr().expect("stub addr");
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_thread = seen.clone();
        let handle = std::thread::spawn(move || {
            for _ in 0..len {
                let (mut stream, _) = listener.accept().expect("stub accept");
                let mut buf = [0u8; 8192];
                let read = std::io::Read::read(&mut stream, &mut buf).unwrap_or(0);
                let text = String::from_utf8_lossy(&buf[..read]).to_string();
                seen_thread
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(text);
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\n{extra_headers}content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = std::io::Write::write_all(&mut stream, response.as_bytes());
            }
        });
        (addr, seen, handle)
    }

    fn stub_pair() -> HttpPair {
        HttpPair::from_clients(
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("healthy"),
            reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("direct"),
            false,
        )
    }

    /// A cache hit returns the node's 2xx body as-if-upstream, carrying
    /// the §3.4 provenance header (force-set here — the stub does not
    /// send one), and the request hit the contract route with the
    /// percent-encoded upstream URL in the `?url=` slot.
    #[tokio::test]
    async fn lookup_hits_the_contract_route_and_marks_provenance() {
        let (addr, seen, server) = capturing_stub(1, "200 OK", "application/json", "{\"ok\":true}");
        let pair = stub_pair();
        let servers = vec![format!("http://{addr}")];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2Fapi%2Faccounts%2Fsearch%2Fx%2F%3Flimit%3D10",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        let resp = lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
            .await
            .expect("the stub cache server serves the lookup");
        assert_eq!(resp.status(), 200);
        assert_eq!(
            resp.headers()
                .get("x-wowsp-cache")
                .and_then(|v| v.to_str().ok()),
            Some("hit"),
            "a mesh-served row always carries the provenance header"
        );
        assert_eq!(
            resp.headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        let requests = seen.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(requests.len(), 1);
        assert!(
            requests[0].starts_with(
                "GET /api/lookup/fetch?url=https%3A%2F%2Fvortex.wowsgame.cn%2Fapi%2Faccounts%2Fsearch%2Fx%2F%3Flimit%3D10 "
            ),
            "the request rode the contract route with the encoded url: {}",
            requests[0]
        );
        server.join().expect("stub served");
    }

    /// A POST forwards its buffered body verbatim (§3.1) with the original
    /// content-type, and the response keeps the node's own provenance
    /// spelling (here sent by the stub — not overwritten).
    #[tokio::test]
    async fn lookup_forwards_post_body_and_content_type() {
        let (addr, seen, server) = capturing_stub(1, "200 OK", "application/json", "[]");
        let pair = stub_pair();
        let payload = br#"{"search":"name"}"#;
        let content_type = reqwest::header::HeaderValue::from_static("application/json");
        let servers = [format!("http://{addr}")];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fapi.korabli.su%2Fwows%2Faccount%2Flist%2F",
            method: &reqwest::Method::POST,
            body: Some(payload),
            content_type: Some(&content_type),
        };
        let resp = lookup_via_servers(&pair, "api.korabli.su", "probe", &plan)
            .await
            .expect("the stub serves the POST lookup");
        assert_eq!(resp.status(), 200);
        let requests = seen.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(requests.len(), 1);
        assert!(
            requests[0].starts_with("POST /api/lookup/fetch?url="),
            "{}",
            requests[0]
        );
        assert!(
            requests[0].contains("content-type: application/json"),
            "{}",
            requests[0]
        );
        assert!(
            requests[0].ends_with(r#"{"search":"name"}"#),
            "the body forwarded verbatim: {}",
            requests[0]
        );
        server.join().expect("stub served");
    }

    /// §6.2 fall-through: a non-2xx answer moves to the NEXT server, and
    /// only when every server missed does the hook hand the request back
    /// to the caller's chain (None).
    #[tokio::test]
    async fn lookup_falls_through_non_2xx_to_the_next_server() {
        // One dead port (connection refused) + one 502 stub + one 200 stub:
        // the walk must survive both failure shapes and land on the third.
        // ONE connection: walk1's live attempt lands here exactly once
        // (the dead root never connects; walk2's success hits its own
        // stub) — a second accept() would block the join below forever.
        let (addr, seen, server) = capturing_stub(1, "502 Bad Gateway", "application/json", "{}");
        let dead_root = "http://127.0.0.1:9".to_string();
        let servers = vec![dead_root.clone(), format!("http://{addr}")];
        let pair = stub_pair();
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fclans.wowsgame.cn%2Fapi%2Fclan%2Fbattle%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        let resp = lookup_via_servers(&pair, "clans.wowsgame.cn", "probe", &plan).await;
        assert!(
            resp.is_none(),
            "both live attempts answered 502 → fall through"
        );
        // `plan` holds references only (no Drop) — dropping it would
        // be a no-op lifetime extension, so the borrow just ends here.
        drop(servers);
        server.join().expect("stub served");
        assert_eq!(
            seen.lock().unwrap_or_else(|p| p.into_inner()).len(),
            1,
            "the dead root was skipped, the live attempt answered 502"
        );

        // The same walk with a 200 at the end of the ladder succeeds.
        let (ok_addr, ok_seen, ok_server) = capturing_stub(1, "200 OK", "application/json", "{}");
        let ok_servers = vec![dead_root, format!("http://{ok_addr}")];
        let ok_plan = LookupPlan {
            servers: &ok_servers,
            encoded_url: "https%3A%2F%2Fclans.wowsgame.cn%2Fapi%2Fclan%2Fbattle%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        let resp = lookup_via_servers(&pair, "clans.wowsgame.cn", "probe", &ok_plan)
            .await
            .expect("the 200 server at the end serves the lookup");
        assert_eq!(resp.status(), 200);
        assert_eq!(ok_seen.lock().unwrap_or_else(|p| p.into_inner()).len(), 1);
        ok_server.join().expect("stub served");
    }

    /// An empty server list is a no-op (the hook hands the request back).
    #[tokio::test]
    async fn lookup_with_no_servers_is_none() {
        let pair = stub_pair();
        let empty: [String; 0] = [];
        let plan = LookupPlan {
            servers: &empty,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        assert!(
            lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
                .await
                .is_none()
        );
    }

    /// The probe core folds every failure shape into its row — an
    /// unreachable root reports ok=false with the error text, never a
    /// command failure.
    #[tokio::test]
    async fn probe_row_reports_an_unreachable_root() {
        let pair = stub_pair();
        let row = probe_server(&pair, "http://127.0.0.1:9").await;
        assert_eq!(row.url, "http://127.0.0.1:9");
        assert!(!row.ok);
        assert!(row.error.is_some());
        assert_eq!(row.capabilities, None);
    }

    /// The probe parses a full §2 manifest with capabilities.
    #[tokio::test]
    async fn probe_row_parses_the_health_manifest() {
        let (addr, _seen, server) = capturing_stub(
            1,
            "200 OK",
            "application/json",
            r#"{"ok":true,"name":"WoWSP Gateway","version":"0.5.0","capabilities":{"gateway":true,"lookup":true,"peers":true,"blocks":true}}"#,
        );
        let pair = stub_pair();
        let row = probe_server(&pair, &format!("http://{addr}")).await;
        assert!(row.ok, "error: {:?}", row.error);
        assert_eq!(
            row.capabilities,
            Some(CapabilitiesDoc {
                gateway: true,
                lookup: true,
                peers: true,
                blocks: true
            })
        );
        server.join().expect("stub served");
    }

    /// The probe treats a capabilities-less manifest as gateway-only
    /// (§2): the row is ok (the node IS alive) with lookup=false spelled
    /// out — never a null block.
    #[tokio::test]
    async fn probe_row_spells_gateway_only_as_lookup_false() {
        let (addr, _seen, server) = capturing_stub(
            1,
            "200 OK",
            "application/json",
            r#"{"ok":true,"name":"Old Gateway","version":"0.1.0"}"#,
        );
        let pair = stub_pair();
        let row = probe_server(&pair, &format!("http://{addr}")).await;
        assert!(row.ok);
        assert_eq!(
            row.capabilities,
            Some(CapabilitiesDoc {
                gateway: true,
                lookup: false,
                peers: false,
                blocks: false
            })
        );
        server.join().expect("stub served");
    }

    /// The `Retry-After` window policy (§6.2): a seconds value clamps
    /// into the 10-min..1 h window; no header (or an unparseable /
    /// HTTP-date spelling, which parses as nothing here) lands on the
    /// default 30-min TTL.
    #[test]
    fn negative_cache_backoff_clamps_retry_after() {
        assert_eq!(negative_cache_backoff_for(None), NEGATIVE_CACHE_TTL);
        assert_eq!(
            negative_cache_backoff_for(Some(5)),
            NEGATIVE_CACHE_FLOOR,
            "a seconds-scale window still buys the floor"
        );
        assert_eq!(
            negative_cache_backoff_for(Some(900)),
            Duration::from_secs(900),
            "an in-window value rides verbatim"
        );
        assert_eq!(negative_cache_backoff_for(Some(3600)), NEGATIVE_CACHE_CAP);
        assert_eq!(
            negative_cache_backoff_for(Some(86_400)),
            NEGATIVE_CACHE_CAP,
            "a day-scale header caps at one hour"
        );
    }

    /// The negative-cache core with an injected clock: a recorded root
    /// stays fresh across the TTL window (the ladder builder would skip
    /// it), drops out the moment the window passes — the next ladder
    /// probes it again, which is the recovery — and the purge keeps the
    /// map at the live roots only.
    #[test]
    fn negative_cache_core_marks_skips_and_recovers() {
        let mut core = NegativeCacheMap::new();
        let now = Instant::now();
        negative_cache_record(
            &mut core,
            "https://mesh.example.org",
            NEGATIVE_CACHE_TTL,
            now,
        );
        negative_cache_record(
            &mut core,
            "https://legion.example.org",
            NEGATIVE_CACHE_TTL,
            now,
        );

        let fresh = negative_cache_fresh(&mut core, now + Duration::from_secs(60));
        assert_eq!(
            fresh,
            vec![
                "https://legion.example.org".to_string(),
                "https://mesh.example.org".to_string(),
            ],
            "both roots fresh mid-window, BTreeMap-sorted"
        );

        // The window passing recovers every root and purges the map.
        let fresh =
            negative_cache_fresh(&mut core, now + NEGATIVE_CACHE_TTL + Duration::from_secs(1));
        assert!(fresh.is_empty());
        assert!(core.is_empty(), "expired entries were purged");

        // Re-recording after expiry marks the root fresh again.
        negative_cache_record(
            &mut core,
            "https://mesh.example.org",
            NEGATIVE_CACHE_TTL,
            now,
        );
        assert_eq!(
            negative_cache_fresh(&mut core, now),
            vec!["https://mesh.example.org".to_string()]
        );
    }

    /// A 404 miss records the root into the negative cache at the
    /// default TTL: the walk still falls through (None), and the next
    /// ladder builds without the root — the mesh-disabled official node
    /// drops from one 404 per query to one probe per TTL window.
    #[tokio::test]
    async fn walk_records_a_404_miss_into_the_negative_cache() {
        let (addr, _seen, server) = capturing_stub(1, "404 Not Found", "application/json", "{}");
        let pair = stub_pair();
        let servers = vec![format!("http://{addr}")];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        assert!(
            lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
                .await
                .is_none()
        );
        let remaining =
            mesh_negative_remaining(&format!("http://{addr}")).expect("the miss was recorded");
        assert!(
            remaining <= NEGATIVE_CACHE_TTL
                && remaining > NEGATIVE_CACHE_TTL - Duration::from_secs(10),
            "default window is the 30-min TTL, got {remaining:?}"
        );
        server.join().expect("stub served");
    }

    /// A 429 with a `Retry-After` (seconds) backs the root off by the
    /// header's window — here 900 s, inside the clamp, so verbatim. The
    /// client's cooperation with the mesh's rate-limit posture once the
    /// mesh re-opens.
    #[tokio::test]
    async fn walk_honors_the_retry_after_header_on_429() {
        let (addr, _seen, server) = capturing_stub_with_headers(
            1,
            "429 Too Many Requests",
            "application/json",
            "retry-after: 900\r\n",
            "{}",
        );
        let pair = stub_pair();
        let servers = vec![format!("http://{addr}")];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        assert!(
            lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
                .await
                .is_none()
        );
        let remaining =
            mesh_negative_remaining(&format!("http://{addr}")).expect("the miss was recorded");
        let window = Duration::from_secs(900);
        assert!(
            remaining <= window && remaining > window - Duration::from_secs(10),
            "the Retry-After window rides verbatim, got {remaining:?}"
        );
        server.join().expect("stub served");
    }

    /// A transport-level failure (connection refused, no response at
    /// all) records the root too — the walk never sees a status, and a
    /// dead root must not tax the next ladder with another dial.
    #[tokio::test]
    async fn walk_records_transport_failures_too() {
        let dead_root = "http://127.0.0.1:9";
        let pair = stub_pair();
        let servers = vec![dead_root.to_string()];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        assert!(
            lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
                .await
                .is_none()
        );
        let remaining = mesh_negative_remaining(dead_root).expect("the miss was recorded");
        assert!(
            remaining <= NEGATIVE_CACHE_TTL
                && remaining > NEGATIVE_CACHE_TTL - Duration::from_secs(10),
            "default window is the 30-min TTL, got {remaining:?}"
        );
    }

    /// A 2xx answer clears a stale negative-cache entry: a root another
    /// in-flight walk marked mid-window comes back the moment it serves.
    #[tokio::test]
    async fn walk_success_clears_a_stale_negative_entry() {
        let (addr, _seen, server) = capturing_stub(1, "200 OK", "application/json", "{}");
        let pair = stub_pair();
        let root = format!("http://{addr}");
        record_mesh_failure(&root, None);
        assert!(mesh_negative_remaining(&root).is_some());
        let servers = vec![root.clone()];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        let resp = lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
            .await
            .expect("the stub serves the lookup");
        assert_eq!(resp.status(), 200);
        assert!(
            mesh_negative_remaining(&root).is_none(),
            "the 2xx cleared the stale mark"
        );
        server.join().expect("stub served");
    }

    /// The consent gate on the autodiscover tail: without the match-sharing
    /// consent the tail answers EMPTY and arms nothing — not even a stale
    /// (never-fetched) cache kicks the background `/api/peers` refresh, so a
    /// declined client never dials the broadcast on its own. With consent the
    /// cached tail is served and the stale cache arms the refresh (this test
    /// runs without a tokio runtime, so nothing spawns — the attempt stamp is
    /// the observable). The shared state is restored at the end.
    #[test]
    fn autodiscover_tail_stays_empty_and_silent_without_consent() {
        // Shares the AUTODISCOVERED global with the production gate test.
        let _serial = crate::commands::match_sharing::test_gate();
        fn seed(urls: &[&str]) {
            *AUTODISCOVERED.lock().unwrap_or_else(|p| p.into_inner()) = AutodiscoverState {
                urls: urls.iter().map(|s| s.to_string()).collect(),
                fetched_at: None,
                attempt_at: None,
            };
        }
        fn attempt_armed() -> bool {
            AUTODISCOVERED
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .attempt_at
                .is_some()
        }

        seed(&["https://mesh.example.org"]);
        assert!(
            autodiscovered_servers_for(false).is_empty(),
            "no consent → the tail answers empty even with a cached list"
        );
        assert!(!attempt_armed(), "no consent → no background refresh armed");

        assert_eq!(
            autodiscovered_servers_for(true),
            vec!["https://mesh.example.org".to_string()],
            "with consent the cached tail is served"
        );
        assert!(
            attempt_armed(),
            "with consent the stale cache arms the refresh"
        );
        // Leave the shared state as the other tests found it.
        seed(&[]);
    }
    #[test]
    fn production_cache_gates_read_only_temp_consent() {
        // ONE test_gate() for the whole test (the lock is not reentrant, so
        // nothing in this test may take it again); the record dir is pointed
        // at this test's temp dir for the whole run and restored on drop.
        let _serial = crate::commands::match_sharing::test_gate();
        let dir = std::env::temp_dir().join(format!(
            "wowsp-test-stats-gate-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        struct Clean(std::path::PathBuf);
        impl Drop for Clean {
            fn drop(&mut self) {
                *crate::commands::match_sharing::TEST_RECORD_DIR
                    .lock()
                    .unwrap_or_else(|p| p.into_inner()) = None;
                crate::commands::match_sharing::reset_cache_for_test();
                *AUTODISCOVERED.lock().unwrap_or_else(|p| p.into_inner()) = AutodiscoverState {
                    urls: vec![],
                    fetched_at: None,
                    attempt_at: None,
                };
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _clean = Clean(dir.clone());
        *crate::commands::match_sharing::TEST_RECORD_DIR
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(dir.clone());
        *AUTODISCOVERED.lock().unwrap_or_else(|p| p.into_inner()) = AutodiscoverState {
            urls: vec!["https://mesh.example.org".into()],
            fetched_at: None,
            attempt_at: None,
        };
        let url = "https://vortex.wowsgame.cn/";
        let write_config = |enabled: bool| {
            let cfg = crate::commands::network::NetworkConfig {
                stats_cache_enabled: enabled,
                stats_peer_autodiscover: false,
                ..crate::commands::network::NetworkConfig::default()
            };
            crate::commands::appdata::write_json_in(
                &dir,
                crate::commands::network::NETWORK_CONFIG_FILE,
                crate::commands::network::canonical_toml(&cfg)
                    .unwrap()
                    .as_str(),
            )
            .unwrap();
        };
        // The production planner reads the config through `network::load_config()`
        // (the REAL app-data dir). To stay hermetic it is driven through the
        // by-directory core with the same gate value the production fn would
        // compute — the gate itself is the REAL cache_allowed() below.
        let plan = |enabled: bool| {
            let config = crate::commands::network::load_config_from(&dir);
            assert_eq!(config.stats_cache_enabled, enabled);
            crate::commands::upstream_health::stats_cache_lookup_target_in(url, &config, &[], &[])
        };
        // No consent file at all.
        crate::commands::match_sharing::reset_cache_for_test();
        assert!(autodiscovered_servers().is_empty());
        assert!(
            plan(true).is_none(),
            "no consent → no plan, even with the mesh preference on"
        );
        write_config(true);
        assert!(plan(true).is_none());
        // A consent at the CURRENT version unlocks both gates.
        crate::commands::appdata::write_json_in(
            &dir,
            crate::commands::match_sharing::MATCH_SHARING_FILE,
            &format!(
                r#"{{"consentVersion":{}}}"#,
                wowsp_tauri_shared::MATCH_SHARING_CURRENT_VERSION
            ),
        )
        .unwrap();
        crate::commands::match_sharing::reset_cache_for_test();
        assert!(plan(true).is_some(), "consent + preference on → a plan");
        crate::commands::match_sharing::reset_cache_for_test();
        assert!(
            autodiscovered_servers()
                .iter()
                .any(|u| u == "https://mesh.example.org")
        );
        // Preference off still declines (the AND of the two).
        write_config(false);
        assert!(plan(false).is_none());
        // A revoked consent locks both again.
        crate::commands::appdata::write_json_in(
            &dir,
            crate::commands::match_sharing::MATCH_SHARING_FILE,
            r#"{"consentVersion":null}"#,
        )
        .unwrap();
        crate::commands::match_sharing::reset_cache_for_test();
        write_config(true);
        assert!(plan(true).is_none());
        crate::commands::match_sharing::reset_cache_for_test();
        assert!(autodiscovered_servers().is_empty());
    }
    // ── the §6.2 body guard ──────────────────────────────────────────────────

    /// A mesh 2xx whose body is not JSON (an interception/block page) is
    /// rejected like any other miss — the root lands in the negative cache
    /// and the walk falls through (None here; in production the caller's
    /// proxy→direct chain).
    #[tokio::test]
    async fn mesh_2xx_with_a_non_json_body_is_rejected_and_negative_cached() {
        let (addr, seen, server) = capturing_stub(1, "200 OK", "text/html", "<html>blocked</html>");
        let pair = stub_pair();
        let servers = vec![format!("http://{addr}")];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        assert!(
            lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
                .await
                .is_none(),
            "a non-JSON 2xx must not pass as-if-upstream"
        );
        assert!(
            mesh_negative_remaining(&format!("http://{addr}")).is_some(),
            "the dirty 2xx was recorded as a miss"
        );
        assert_eq!(
            seen.lock().unwrap_or_else(|p| p.into_inner()).len(),
            1,
            "the rejection happened after the stub was actually dialed"
        );
        server.join().expect("stub served");
    }

    /// An empty 2xx body fails the sniff the same way — a node answering 200
    /// with nothing must not become the upstream's answer.
    #[tokio::test]
    async fn mesh_2xx_with_an_empty_body_is_rejected() {
        let (addr, seen, server) = capturing_stub(1, "200 OK", "application/json", "");
        let pair = stub_pair();
        let servers = vec![format!("http://{addr}")];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        assert!(
            lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
                .await
                .is_none()
        );
        assert!(
            mesh_negative_remaining(&format!("http://{addr}")).is_some(),
            "the empty 2xx was recorded as a miss"
        );
        assert_eq!(
            seen.lock().unwrap_or_else(|p| p.into_inner()).len(),
            1,
            "the rejection happened after the stub was actually dialed"
        );
        server.join().expect("stub served");
    }

    /// A dirty 2xx falls through to the NEXT server: only the bad root is
    /// negative-cached, the walk lands on the healthy peer's JSON answer
    /// with the body (and the provenance header) intact.
    #[tokio::test]
    async fn mesh_dirty_body_falls_through_to_the_next_server() {
        let (bad_addr, _bad_seen, bad_server) =
            capturing_stub(1, "200 OK", "text/html", "<html>blocked</html>");
        let (good_addr, good_seen, good_server) =
            capturing_stub(1, "200 OK", "application/json", "{\"status\":\"ok\"}");
        let pair = stub_pair();
        let servers = vec![format!("http://{bad_addr}"), format!("http://{good_addr}")];
        let plan = LookupPlan {
            servers: &servers,
            encoded_url: "https%3A%2F%2Fvortex.wowsgame.cn%2F",
            method: &reqwest::Method::GET,
            body: None,
            content_type: None,
        };
        let resp = lookup_via_servers(&pair, "vortex.wowsgame.cn", "probe", &plan)
            .await
            .expect("the healthy peer serves the lookup");
        assert_eq!(resp.status(), 200);
        assert_eq!(
            resp.headers()
                .get("x-wowsp-cache")
                .and_then(|v| v.to_str().ok()),
            Some("hit"),
            "the accepted answer still carries the provenance header"
        );
        let body = resp.bytes().await.expect("the body buffers through");
        assert_eq!(body, "{\"status\":\"ok\"}");
        assert!(
            mesh_negative_remaining(&format!("http://{bad_addr}")).is_some(),
            "only the dirty root was marked"
        );
        assert!(
            mesh_negative_remaining(&format!("http://{good_addr}")).is_none(),
            "the healthy root stays clean"
        );
        assert_eq!(
            good_seen.lock().unwrap_or_else(|p| p.into_inner()).len(),
            1,
            "the walk stopped at the healthy peer"
        );
        bad_server.join().expect("bad stub served");
        good_server.join().expect("good stub served");
    }

    /// The sniff itself: objects and arrays pass, whitespace-led JSON passes,
    /// HTML / plain text / empty bodies fail.
    #[test]
    fn json_body_sniff_covers_the_document_shapes() {
        assert!(is_json_body(br#"{"status":"ok"}"#));
        assert!(is_json_body(b"[]"));
        assert!(is_json_body(b"\r\n\t {\"ok\":true}"));
        assert!(!is_json_body(b"<html>blocked</html>"));
        assert!(!is_json_body(b"not found"));
        assert!(!is_json_body(b""));
        assert!(!is_json_body(b"   "));
    }
}
