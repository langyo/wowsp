//! The content-addressed block store (design contract:
//! docs/en/designs/cache-mesh.md §4) — `GET /api/blocks/<cid>`,
//! `/api/blocks/<cid>/raw`, `/ipfs/<cid>` and the storage seam the
//! lookup handler fills through. Policy lives in
//! [`relay_core::lookup`]; this module owns the R2 plumbing.
//!
//! Storage layout: ONE R2 object per CID in the LOOKUP_R2 bucket —
//! key = the BARE CID (no `blocks/` prefix and no extension; §4.1's
//! one-file-per-CID shape is about the NATIVE server's on-disk tree,
//! where each CID is a file under `blocks/` whose content is the
//! envelope JSON — the R2 bucket is dedicated, so the prefix would be
//! redundant), body = the envelope JSON. R2 replaced the original KV
//! layout for quota economics (review finding 1b): block fills are
//! WRITE traffic, and the free KV namespace budget (1000 writes/day,
//! shared with the feedback pipeline) cannot absorb them — R2's free
//! tier (1M class-A ops/month) can. The edge Cache API still fronts
//! every hot read, so serves stay off storage entirely when warm.
//!
//! TTL semantics (§4.3, lazy — deliberately NO cron): a row lives
//! until its TTL + 24 h grace; an expired read is treated as a MISS
//! and the object is deleted best-effort right then, and any later
//! refill overwrites the key anyway. Rows are CID-verified at ingress
//! (peer rows fail closed in lookup.rs); serving re-checks the belt —
//! a stored `line` that does not hash to the requested CID is a 404,
//! never served. A row without a `line` anchor is served on
//! local-store trust.
//!
//! CORS-open (public data). Abuse budget (§3.5's sibling): the family
//! fronts every read with the edge Cache API and spends a per-IP
//! hourly counter (BLOCKS_RATE_PER_HOUR, default 480) in the shared
//! LookupRate DO before any R2 read — a scripted flood pays 429
//! instead of draining R2 class-B reads (KV→DO counter migration,
//! 2026-12). The lookup route fronts everything hot with its own edge
//! entries; this family is the cold path peers and late joiners hit.

use relay_core::lookup::{self, LookupEnvelope};
use worker::*;

use crate::feedback::err;
use crate::lookup_rate::{spend_bucket, Spend, RATE_DO, TTL_HOUR_SECS, WINDOW_HOUR_MS};

/// The block store's R2 binding (wrangler.toml, bucket
/// wowsp-lookup-blocks).
const BLOCKS_R2: &str = "LOOKUP_R2";
/// Default response content-type (§3.4).
const DEFAULT_CONTENT_TYPE: &str = "application/json";

/// Load one block row: R2 get → parse → grace check → CID re-check.
/// `None` = absent, corrupt, past its TTL+grace, or mismatched — all
/// are a miss to the callers (lookup treats it as a cold miss, the
/// blocks routes as 404).
pub(crate) async fn load_block(env: &Env, cid: &str) -> Option<LookupEnvelope> {
    let bucket = env.bucket(BLOCKS_R2).ok()?;
    let object = bucket.get(cid).execute().await.ok()??;
    let body = object.body()?.bytes().await.ok()?;
    let envelope = serde_json::from_slice::<LookupEnvelope>(&body).ok()?;
    // §4.3 lazy expiry: past TTL + grace the row is gone; the delete
    // is best-effort (a failed delete only costs a later overwrite).
    let now_secs = (Date::now().as_millis() / 1000) as u64;
    if envelope
        .fetched_at
        .saturating_add(envelope.ttl)
        .saturating_add(lookup::BLOCK_GRACE_SECS)
        <= now_secs
    {
        let _ = bucket.delete(cid).await;
        return None;
    }
    match &envelope.line {
        // The §4.2 belt: the stored line must hash to the CID the
        // caller asked for. (Ingress already refused unverifiable
        // PEER rows; this catches a misplaced/mis-keyed local row.)
        Some(line) if !lookup::cid_verify(cid, line) => None,
        _ => Some(envelope),
    }
}

/// Store one block row (overwrite-and-lazy-expire, §4.3). Failures
/// are swallowed — callers serve from memory regardless.
pub(crate) async fn store_block(env: &Env, cid: &str, envelope: &LookupEnvelope) {
    let Ok(bucket) = env.bucket(BLOCKS_R2) else {
        return;
    };
    let Ok(json) = serde_json::to_vec(envelope) else {
        return;
    };
    let _ = bucket.put(cid.to_string(), json).execute().await;
}

/// GET /api/blocks/<cid> — the envelope JSON itself (§4.2).
pub async fn handle_block_get(req: Request, env: Env, cid: &str) -> Result<Response> {
    match req.method() {
        Method::Options => return cors_preflight(),
        Method::Get => {},
        _ => return err(405, "method_not_allowed"),
    }
    // Edge cache first (§3.4's discipline): a warm CID burns no R2
    // read and no budget; the rate counter only spends on a miss.
    let cache = Cache::default();
    let cache_key = edge_cache_key("get", cid);
    if let Ok(Some(cached)) = cache.get(cache_key.clone(), true).await {
        return serve_edge_hit(cached).await;
    }
    if let Some(resp) = throttle(&req, &env).await? {
        return Ok(resp);
    }
    let Some(envelope) = load_block(&env, cid).await else {
        return err(404, "unknown_block");
    };
    let now_secs = (Date::now().as_millis() / 1000) as u64;
    let remaining = lookup::remaining_max_age(envelope.ttl, envelope.age(now_secs));
    let mut resp = Response::from_json(&envelope)?;
    decorate(&mut resp, remaining)?;
    fill_edge_cache(&cache, &cache_key, resp.cloned()?, remaining).await;
    Ok(resp)
}

/// GET /api/blocks/<cid>/raw — the decoded body bytes with the stored
/// content-type (§4.2).
pub async fn handle_block_raw(req: Request, env: Env, cid: &str) -> Result<Response> {
    match req.method() {
        Method::Options => return cors_preflight(),
        Method::Get => {},
        _ => return err(405, "method_not_allowed"),
    }
    serve_body(&req, &env, cid).await
}

/// GET /ipfs/<cid> — the IPFS-gateway alias of /raw (§4.2): every
/// wowsp server is literally an IPFS HTTP gateway for its blocks.
pub async fn handle_ipfs(req: Request, env: Env, cid: &str) -> Result<Response> {
    handle_block_raw(req, env, cid).await
}

/// Shared body-serving path of /raw and /ipfs (one edge entry — the
/// two spellings serve identical bytes).
async fn serve_body(req: &Request, env: &Env, cid: &str) -> Result<Response> {
    let cache = Cache::default();
    let cache_key = edge_cache_key("raw", cid);
    if let Ok(Some(cached)) = cache.get(cache_key.clone(), true).await {
        return serve_edge_hit(cached).await;
    }
    if let Some(resp) = throttle(req, env).await? {
        return Ok(resp);
    }
    let Some(envelope) = load_block(env, cid).await else {
        return err(404, "unknown_block");
    };
    let Some(body) = envelope.body() else {
        // A corrupt base64 member is a corrupt row — same answer as a
        // missing one, so no client retries it.
        return err(404, "unknown_block");
    };
    let status = if (200..=299).contains(&envelope.status) {
        envelope.status
    } else {
        // A stored non-2xx upstream answer is never minted by this
        // implementation (the lookup route 502s those); if one lands
        // here anyway, serve the bytes as a plain 200 — the status is
        // metadata, the content is what the CID addresses.
        200
    };
    let now_secs = (Date::now().as_millis() / 1000) as u64;
    let remaining = lookup::remaining_max_age(envelope.ttl, envelope.age(now_secs));
    let mut resp = Response::from_bytes(body)?.with_status(status);
    let headers = resp.headers_mut();
    headers.set(
        "Content-Type",
        if envelope.content_type.is_empty() {
            DEFAULT_CONTENT_TYPE
        } else {
            &envelope.content_type
        },
    )?;
    decorate(&mut resp, remaining)?;
    fill_edge_cache(&cache, &cache_key, resp.cloned()?, remaining).await;
    Ok(resp)
}

/// The family's shared response decoration: CORS-open + a public cap.
/// Blocks are immutable per CID, so the cap only bounds how long a
/// deleted row lingers in shared caches: the REMAINING envelope
/// freshness where one exists, else the one-minute cap a stale
/// (§4.3 grace) row has always carried.
fn decorate(resp: &mut Response, remaining: u64) -> Result<()> {
    let headers = resp.headers_mut();
    headers.set("Access-Control-Allow-Origin", "*")?;
    headers.set("Cache-Control", &format!("public, max-age={}", remaining.max(60)))?;
    Ok(())
}

/// The blocks family's edge-cache key (the lookup edge host is taken;
/// a sibling host keeps the two families' entries disjoint). The raw
/// spelling covers /ipfs too — identical bytes, one fill serves both.
fn edge_cache_key(kind: &str, cid: &str) -> String {
    format!("https://blocks.edge/{kind}/{cid}")
}

/// Spend the family's per-IP hourly budget (§3.5's sibling) in the
/// shared LookupRate DO, BEFORE the R2 read. FAIL-CLOSED like the
/// lookup route: the DO binding is part of the mesh config, and an
/// unthrottled R2 drain is exactly the incident shape the budget
/// exists to prevent. `Some(resp)` = the 429 to return.
async fn throttle(req: &Request, env: &Env) -> Result<Option<Response>> {
    let now_ms = Date::now().as_millis() as i64;
    let limit = env
        .var("BLOCKS_RATE_PER_HOUR")
        .ok()
        .and_then(|v| v.to_string().parse::<u64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(lookup::BLOCKS_RATE_PER_HOUR);
    let ip = crate::feedback::client_ip(req);
    if spend_bucket(
        env,
        RATE_DO,
        "blocks",
        &ip,
        now_ms,
        WINDOW_HOUR_MS,
        limit,
        TTL_HOUR_SECS,
    )
    .await
        == Spend::Allowed
    {
        return Ok(None);
    }
    Ok(Some(crate::replay::err_retry(
        429,
        "rate_limited",
        lookup::hour_retry_after_secs(now_ms),
    )?))
}

/// Best-effort edge fill (§3.4's pattern): the stored entry's max-age
/// mirrors the envelope's REMAINING freshness so edge expiry and the
/// §3.3 TTL stay aligned (a fill without max-age is a no-op).
async fn fill_edge_cache(cache: &Cache, cache_key: &str, mut cached: Response, remaining: u64) {
    if remaining == 0 {
        return;
    }
    let _ = cached
        .headers_mut()
        .set("Cache-Control", &format!("public, max-age={remaining}"));
    let _ = cache.put(cache_key.to_string(), cached).await;
}

/// Rebuild an edge-cache hit for the client: the age from the stored
/// Date header and a cache-control recomputed to the REMAINING window
/// (the cached object's max-age dates from the fill).
async fn serve_edge_hit(mut cached: Response) -> Result<Response> {
    let now_secs = (Date::now().as_millis() / 1000) as u64;
    let headers = cached.headers();
    let stored_max_age = headers
        .get("Cache-Control")?
        .and_then(|cc| {
            cc.split(',')
                .find_map(|part| part.trim().strip_prefix("max-age="))
                .and_then(|n| n.trim().parse::<u64>().ok())
        })
        .unwrap_or(0);
    let date_secs = headers
        .get("Date")?
        .and_then(|d| crate::lookup::parse_http_date_secs(&d))
        .unwrap_or(now_secs);
    let content_type = headers
        .get("Content-Type")?
        .unwrap_or_else(|| DEFAULT_CONTENT_TYPE.into());
    let status = cached.status_code();
    let body = cached.bytes().await?;
    let age = now_secs.saturating_sub(date_secs);
    let remaining = lookup::remaining_max_age(stored_max_age, age);
    let mut resp = Response::from_bytes(body)?.with_status(status);
    let out = resp.headers_mut();
    out.set("Content-Type", &content_type)?;
    out.set("Cache-Control", &format!("public, max-age={}", remaining.max(60)))?;
    out.set("Age", &age.to_string())?;
    Ok(resp)
}

/// CORS preflight (the lookup client may be a browser).
fn cors_preflight() -> Result<Response> {
    let mut resp = Response::empty()?.with_status(204);
    let headers = resp.headers_mut();
    headers.set("Access-Control-Allow-Origin", "*")?;
    headers.set("Access-Control-Allow-Methods", "GET, OPTIONS")?;
    headers.set("Access-Control-Max-Age", "600")?;
    Ok(resp)
}
