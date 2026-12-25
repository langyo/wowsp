//! `POST /api/matches` — the I/O half of the opt-in match-summary
//! intake. Policy (the wire model, every cap, the order of the early
//! answers, the dedup receipt) is `relay_core::matches`; this module
//! owns the plumbing: the `MATCHES_R2` bucket, the shared LookupRate DO
//! budget, and the streamed body read that never buffers past the cap.
//!
//! Storage: ONE R2 object per summary, key `matches/<contentId>.json`,
//! body = the canonical JSON of the validated document. The put is
//! idempotent and never rewrites: a `head` that finds the key answers
//! dedup without touching the object, and the write itself is
//! conditional (`etagDoesNotMatch: "*"` — RFC 7232's `If-None-Match`,
//! "only if the object does not exist"), so two clients racing one
//! contentId cannot overwrite the first document either. The head is
//! kept alongside the conditional write on purpose: the class-B read
//! is cheap, and it keeps the dedup answer correct even if a bucket
//! ever ignored the wildcard (the write would then still be preceded by
//! the existence check).
//!
//! A deployment WITHOUT the `MATCHES_R2` binding does not serve the
//! feature: the route answers 404 for every method (exactly like an
//! absent route) and `/api/health` advertises
//! `capabilities.matches = false` (lib.rs `manifest_capabilities`).

use futures_util::StreamExt;
use relay_core::matches::{
    self, BodyCap, Invalid, MatchStore, Receipt, Refusal, RequestFacts, StoreError,
    ValidatedMatch, ERR_INVALID, ERR_RATE_LIMITED, ERR_STORE_UNAVAILABLE, ERR_TOO_LARGE,
};
use serde_json::json;
use worker::{Bucket, Conditional, Date, Env, Method, Request, Response, Result};

use crate::feedback::client_ip;
use crate::lookup_rate::{RATE_DO, TTL_HOUR_SECS, WINDOW_HOUR_MS, Spend, spend_bucket};

/// The intake's R2 binding (wrangler.toml `r2_buckets`, bucket
/// `wowsp-matches`). Absent = the feature is off on this node.
pub(crate) const MATCHES_R2: &str = "MATCHES_R2";

/// Per-IP hourly budget knob (an optional var; absent = relay-core's
/// `RATE_PER_HOUR`). Same discipline as `LOOKUP_RATE_PER_HOUR`: a var
/// written into wrangler.toml IS a deployed value, so it is not set
/// there.
const RATE_VAR: &str = "MATCHES_RATE_PER_HOUR";
/// The LookupRate bucket string — a rate family of its own.
const RATE_BUCKET: &str = "matches";

/// POST /api/matches — store one validated summary, answer the receipt.
pub async fn handle_submit(mut req: Request, env: Env) -> Result<Response> {
    // Binding presence is the node's switch, read BEFORE anything else
    // so a disabled node answers 404 without spending a rate slot.
    let bucket = env.bucket(MATCHES_R2).ok();
    let content_type = req.headers().get("Content-Type").ok().flatten();
    let content_length = req
        .headers()
        .get("Content-Length")
        .ok()
        .flatten()
        .and_then(|v| v.parse::<u64>().ok());
    let facts = RequestFacts {
        enabled: bucket.is_some(),
        post: req.method() == Method::Post,
        content_type: content_type.as_deref(),
        content_length,
    };
    if let Err(refusal) = matches::gate(&facts) {
        return refuse(refusal, None);
    }

    // The per-IP hourly budget, spent in the shared LookupRate DO
    // BEFORE the body is read. FAIL-CLOSED like the lookup/blocks
    // family: a missing DO binding or a failing spend refuses (429)
    // rather than letting an unthrottled writer reach R2.
    let now_ms = Date::now().as_millis() as i64;
    let spent = spend_bucket(
        &env,
        RATE_DO,
        RATE_BUCKET,
        &client_ip(&req),
        now_ms,
        WINDOW_HOUR_MS,
        rate_limit(&env),
        TTL_HOUR_SECS,
    )
    .await;
    if spent != Spend::Allowed {
        let retry = relay_core::lookup::hour_retry_after_secs(now_ms);
        return refuse(
            Refusal {
                status: 429,
                code: ERR_RATE_LIMITED,
            },
            Some(retry),
        );
    }

    // Streamed read cut off at the cap: a chunked body, or a Content-
    // Length that lies, is refused at 64 KiB + 1 without buffering the
    // rest. `stream()` errors only for a body-less request — an empty
    // body, which the validator then refuses.
    let mut cap = BodyCap::default();
    if let Ok(mut stream) = req.stream() {
        while let Some(chunk) = stream.next().await {
            let Ok(chunk) = chunk else {
                return refuse(
                    Refusal {
                        status: 400,
                        code: ERR_INVALID,
                    },
                    None,
                );
            };
            if !cap.push(&chunk) {
                break;
            }
        }
    }
    let Some(body) = cap.finish() else {
        return refuse(
            Refusal {
                status: 413,
                code: ERR_TOO_LARGE,
            },
            None,
        );
    };

    let summary = match matches::validate(&body) {
        Ok(summary) => summary,
        Err(invalid) => return invalid_response(invalid),
    };
    let Some(bucket) = bucket else {
        // The gate above already refused a binding-less node.
        return refuse(
            Refusal {
                status: 404,
                code: relay_core::matches::ERR_NOT_FOUND,
            },
            None,
        );
    };
    let store = R2MatchStore { bucket };
    let existed = match store.put(&summary).await {
        Ok(existed) => existed,
        Err(StoreError::Unavailable) => {
            return refuse(
                Refusal {
                    status: 503,
                    code: ERR_STORE_UNAVAILABLE,
                },
                None,
            );
        },
    };
    receipt(Receipt::for_put(existed))
}

/// The hourly budget: the `MATCHES_RATE_PER_HOUR` var when it is a
/// positive integer, else relay-core's default (60).
fn rate_limit(env: &Env) -> u64 {
    env.var(RATE_VAR)
        .ok()
        .and_then(|v| v.to_string().parse::<u64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(matches::RATE_PER_HOUR)
}

/// The R2 store behind the seam: `head` (dedup) → conditional `put`.
struct R2MatchStore {
    bucket: Bucket,
}

impl MatchStore for R2MatchStore {
    async fn put(&self, summary: &ValidatedMatch) -> Result<bool, StoreError> {
        let key = summary.object_key();
        match self.bucket.head(&key).await {
            // Already stored: nothing is read, nothing is written.
            Ok(Some(_)) => return Ok(true),
            Ok(None) => {},
            Err(_) => return Err(StoreError::Unavailable),
        }
        let stored = self
            .bucket
            .put(key, summary.body().to_vec())
            .only_if(Conditional {
                etag_does_not_match: Some("*".into()),
                ..Default::default()
            })
            .execute()
            .await;
        match stored {
            // Created: the first document under this contentId.
            Ok(Some(_)) => Ok(false),
            // The precondition failed — a concurrent client stored the
            // id between the head and the put. Its document stands.
            Ok(None) => Ok(true),
            Err(_) => Err(StoreError::Unavailable),
        }
    }
}

/// 400 with the short detail (the contract's only detailed refusal).
fn invalid_response(invalid: Invalid) -> Result<Response> {
    let mut resp = Response::from_json(&json!({
        "error": relay_core::matches::ERR_INVALID,
        "detail": invalid.detail,
    }))?
    .with_status(400);
    resp.headers_mut().set("Cache-Control", "no-store")?;
    Ok(resp)
}

/// 200 with the dedup receipt.
fn receipt(receipt: Receipt) -> Result<Response> {
    let mut resp = Response::from_json(&receipt)?;
    resp.headers_mut().set("Cache-Control", "no-store")?;
    Ok(resp)
}

/// Every non-detailed refusal: `{"error":"<code>"}`, never cached, a
/// `Retry-After` where one applies and `Allow: POST` on the 405.
fn refuse(refusal: Refusal, retry_after: Option<u64>) -> Result<Response> {
    let mut resp = Response::from_json(&json!({ "error": refusal.code }))?.with_status(refusal.status);
    let headers = resp.headers_mut();
    headers.set("Cache-Control", "no-store")?;
    if refusal.status == 405 {
        headers.set("Allow", "POST")?;
    }
    if let Some(secs) = retry_after {
        headers.set("Retry-After", &secs.to_string())?;
    }
    Ok(resp)
}
