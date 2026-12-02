//! The shared per-identity budget buckets (§3.5 and friends) — a tiny
//! SQLite Durable Object, NOT a KV counter. The KV-counter shape the
//! feedback pipeline used to use costs one WRITE per request against
//! the namespace's 1000-writes/day free budget; /api/lookup at 240
//! requests/hour/IP would exhaust it in minutes and (fail-closed) take
//! every KV-dependent route down with it — exactly the 2026-10-22
//! incident shape. DO storage has no such shared quota.
//!
//! Since the KV-to-DO counter migration the SAME class fronts every
//! worker-side throttle: lookup (LOOKUP_RATE_PER_HOUR), the blocks
//! family (BLOCKS_RATE_PER_HOUR), peer announces, the replay quotas
//! (uploads/checks/archive + public reads), the feedback
//! submit/history counters and the erp login budget. Every namespace
//! gets its own bucket string, so different rate families never share
//! a shard.
//!
//! Sharding: one instance per (bucket, window, identity) via
//! id_from_name, so hot identities never contend on one object and no
//! cross-identity state exists. The window is part of the instance
//! name, so a shard is born, serves its window and dies — the alarm
//! (armed on the first spend, window + slack ahead) deletes the
//! storage and the instance goes idle until workerd reaps it. No
//! sweep cron is needed.
//!
//! Internal routes (the GatewayAuth DO is the pattern):
//!   GET /spend?limit=<u64>[&ttl=<u64>]
//!                            -> 200 (counted, under/at limit)
//!                            | 429 (over limit)
//! ttl is the alarm window in SECONDS (default 7200, the original
//! hour-bucket behavior — deployed instances ignore the parameter,
//! and older workers never send it: backward compatible both ways).
//! The value MUST exceed the bucket window span so the alarm never
//! fires mid-window and resets a live counter; day buckets send
//! 90000.

use worker::*;

/// The shared throttle DO binding (wrangler.toml; class LookupRate,
/// migration v6).
pub(crate) const RATE_DO: &str = "LOOKUP_RATE";

/// Bucket window: one clock-aligned hour (the §3.5/§5.2 shape).
pub(crate) const WINDOW_HOUR_MS: i64 = 3_600_000;
/// Bucket window: one clock-aligned UTC day (the replay §7 quotas).
pub(crate) const WINDOW_DAY_MS: i64 = 86_400_000;
/// Alarm delay for hour buckets (2x the window: the alarm always
/// lands past the rollover, so a live counter can never be wiped
/// mid-window).
pub(crate) const TTL_HOUR_SECS: u64 = 7_200;
/// Alarm delay for day buckets (window 86400 s + slack — must exceed
/// the window span for the same reason).
pub(crate) const TTL_DAY_SECS: u64 = 90_000;

/// The outcome of one [spend_bucket] call. The distinction exists so
/// every call site states its MISSING-BINDING posture explicitly: the
/// lookup/blocks/erp family refuses (Unbound -> 429, fail-closed —
/// the DO binding is part of the mesh/gateway config), while the
/// best-effort public-read speed bumps (digests/sponsors/wanted/mine,
/// announce) allow (Unbound -> the route keeps serving, exactly the
/// posture the KV counters had).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Spend {
    /// Counted, under/at the limit.
    Allowed,
    /// Over the limit, or the DO errored — the fail-closed refusal.
    Refused,
    /// The DO binding is missing on this deployment (config-dependent).
    Unbound,
}

/// Spend one (bucket, window, identity) shard of a rate budget in the
/// LookupRate DO. Fail-closed on a DO fetch error (Refused: a failing
/// limiter refuses rather than flows unthrottled). A MISSING BINDING
/// answers Unbound so the caller picks its own posture — see the
/// enum's docs.
pub(crate) async fn spend_bucket(
    env: &Env,
    binding: &str,
    bucket: &str,
    key: &str,
    now_ms: i64,
    window_ms: i64,
    limit: u64,
    ttl_secs: u64,
) -> Spend {
    let Ok(namespace) = env.durable_object(binding) else {
        return Spend::Unbound;
    };
    let window = now_ms.div_euclid(window_ms);
    // The bucket prefix keeps rate families from sharing shards (and
    // a misconfigured shared key from cross-counting namespaces).
    let Ok(stub) = namespace
        .id_from_name(&format!("{bucket}:{window}:{key}"))
        .and_then(|id| id.get_stub())
    else {
        return Spend::Refused;
    };
    match stub
        .fetch_with_str(&format!("https://lookup-rate/spend?limit={limit}&ttl={ttl_secs}"))
        .await
    {
        Ok(resp) if resp.status_code() == 200 => Spend::Allowed,
        _ => Spend::Refused,
    }
}

/// The lookup rate-limit DO (binding LOOKUP_RATE, migration v6).
#[durable_object]
pub struct LookupRate {
    state: State,
}

impl DurableObject for LookupRate {
    fn new(state: State, _env: Env) -> Self {
        Self { state }
    }

    async fn fetch(&self, req: Request) -> Result<Response> {
        let url = req.url()?;
        if url.path() != "/spend" || req.method() != Method::Get {
            return Response::error("not found", 404);
        }
        let query = url.query().unwrap_or("");
        let limit = relay_core::route::query_get(query, "limit")
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(relay_core::lookup::LOOKUP_RATE_PER_HOUR);
        // Alarm window in seconds; the 7200 default IS the deployed
        // v6 behavior (older workers never send the parameter).
        let ttl = relay_core::route::query_get(query, "ttl")
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(7_200)
            .max(1);
        let count: u64 = self
            .state
            .storage()
            .get::<u64>("count")
            .await
            .ok()
            .flatten()
            .unwrap_or(0)
            .saturating_add(1);
        if count > limit {
            return Ok(Response::empty()?.with_status(429));
        }
        self.state.storage().put("count", count).await?;
        // Arm the self-destruct for the bucket window + slack if no
        // alarm is pending (first spend of the shard). The window id
        // is part of the instance name, so this shard is never
        // counted again once the window rolls — the alarm only
        // cleans up.
        let now = Date::now().as_millis() as i64;
        // The safety cap only guards against a nonsensical caller value
        // overflowing i64 millis (u64::MAX as i64 is negative, which would
        // arm an alarm in the past); day buckets (TTL_DAY_SECS = 90_000)
        // must keep their promised 1 h of cleanup slack past the 24 h
        // window, so the cap sits far above every real caller.
        let deadline = now + ttl.min(604_800) as i64 * 1_000;
        if self
            .state
            .storage()
            .get_alarm()
            .await
            .ok()
            .flatten()
            .is_none()
        {
            let _ = self.state.storage().set_alarm(deadline).await;
        }
        Ok(Response::empty()?.with_status(200))
    }

    /// The shard window has passed: delete the counter. The
    /// instance name embeds the window, so this shard is never asked
    /// to count again.
    async fn alarm(&self) -> Result<Response> {
        let _ = self.state.storage().delete_all().await;
        Response::ok("expired")
    }
}
