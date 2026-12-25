//! `POST /api/matches` — the native side of the opt-in match-summary
//! intake. Policy is `relay_core::matches` (the wire model, every cap,
//! the order of the early answers, the dedup receipt); this module is
//! the axum plumbing: the per-IP hourly window (`ratelimit.rs`), the
//! bounded body read, and the SQLite store behind the `MatchStore`
//! seam (`store.rs`, table `matches`).
//!
//! The feature is OPT-IN per node: `matches_enabled` (default false)
//! turns the route on, a node without it answers 404 for every method
//! (exactly like an absent route) and reports `capabilities.matches =
//! false` in the health document — a self-host that wants no part of
//! the collection never stores a byte.

use std::sync::Arc;

use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use relay_core::matches::{
    self, Invalid, MatchStore, Receipt, Refusal, RequestFacts, StoreError, ValidatedMatch,
    ERR_INVALID, ERR_RATE_LIMITED, ERR_STORE_UNAVAILABLE, ERR_TOO_LARGE,
};

use crate::state::{AppState, client_ip};
use crate::store::Store;

/// POST /api/matches — store one validated summary, answer the receipt.
///
/// Routed with `any(..)` on purpose: the method is relay-core's `gate` to
/// refuse (405 with `Allow: POST`), so the answer shape matches the
/// Worker's for every request line, including a disabled node's 404.
pub async fn submit(
    State(app): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    headers: axum::http::HeaderMap,
    req: axum::extract::Request,
) -> Response {
    let facts = RequestFacts {
        enabled: app.cfg.matches_enabled,
        post: req.method() == Method::POST,
        content_type: headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        content_length: headers
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok()),
    };
    if let Err(refusal) = matches::gate(&facts) {
        return refuse(refusal, None);
    }

    // The per-IP hourly window, checked BEFORE the body is read (the
    // window is written through to SQLite, so a restart keeps it).
    let now = app.now();
    if let Err(retry) = app.matches_rate.check(&client_ip(&app.cfg, &headers, addr), now) {
        return refuse(
            Refusal {
                status: 429,
                code: ERR_RATE_LIMITED,
            },
            Some(retry),
        );
    }

    // The read carries its own limit: past the cap it stops (a chunked
    // body, or a Content-Length that lies) and refuses with 413. Any
    // other read failure (a dropped upload) answers the same — nothing
    // was parsed.
    let body = match axum::body::to_bytes(req.into_body(), matches::BODY_MAX).await {
        Ok(body) => body,
        Err(_) => {
            return refuse(
                Refusal {
                    status: 413,
                    code: ERR_TOO_LARGE,
                },
                None,
            );
        },
    };

    let summary = match matches::validate(&body) {
        Ok(summary) => summary,
        Err(invalid) => return invalid_response(invalid),
    };
    let existed = match MatchStore::put(&app.store, &summary).await {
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

/// The SQLite store behind the seam: one atomic `INSERT … ON CONFLICT DO
/// NOTHING` decides between "stored" and "already stored" (`store.rs`).
impl MatchStore for Store {
    async fn put(&self, summary: &ValidatedMatch) -> Result<bool, StoreError> {
        let body = std::str::from_utf8(summary.body()).map_err(|_| StoreError::Unavailable)?;
        self.put_match(summary.content_id(), body, crate::state::now_secs())
            .map_err(|_| StoreError::Unavailable)
    }
}

/// Every answer of this route: JSON, never cached, a `Retry-After` where
/// one applies.
fn json(status: StatusCode, body: serde_json::Value, retry_after: Option<u64>) -> Response {
    let mut resp = (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        axum::Json(body),
    )
        .into_response();
    if let Some(secs) = retry_after {
        resp.headers_mut().insert(
            header::RETRY_AFTER,
            HeaderValue::from_str(&secs.to_string()).expect("Retry-After digits"),
        );
    }
    resp
}

/// A refusal without detail: `{"error":"<code>"}` (+ `Allow: POST` on 405).
fn refuse(refusal: Refusal, retry_after: Option<u64>) -> Response {
    let status = StatusCode::from_u16(refusal.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut resp = json(status, serde_json::json!({ "error": refusal.code }), retry_after);
    if refusal.status == 405 {
        resp.headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("POST"));
    }
    resp
}

/// 400 with the short detail (the contract's only detailed refusal).
fn invalid_response(invalid: Invalid) -> Response {
    json(
        StatusCode::BAD_REQUEST,
        serde_json::json!({ "error": ERR_INVALID, "detail": invalid.detail }),
        None,
    )
}

/// 200 with the dedup receipt.
fn receipt(receipt: Receipt) -> Response {
    json(
        StatusCode::OK,
        serde_json::to_value(receipt).expect("the receipt always serializes"),
        None,
    )
}
