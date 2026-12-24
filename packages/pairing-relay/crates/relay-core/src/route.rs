//! URL classification for the gateway's HTTP + WebSocket routes. The
//! worker answers a fixed list of paths and nothing else: the API under
//! `/api` (no version segment — the health document carries the version
//! instead). The `run_worker_first` list in `wrangler.toml` (with the
//! doc-carrying digest channels NEGATED back to the assets layer, per
//! channel) sends these paths here — a served digest lookup never
//! arrives (the generated `_redirects` answers it statically); the
//! doc-less channels still do, for the gated 404;
//! the rest of the hostname — including the hikari console pages
//! `/feedback` and `/erp` (packages/console build) — is served by the
//! worker's static-assets layer.
//!
//!   GET  /api/health                     — liveness + identity doc
//!   GET  /api/digests/<channel>[/tag]    — release digests (updater trust)
//!   GET  /gateway/health                — push namespace config doc
//!   POST /gateway/session               — auth exchange → single-use
//!                                        ticket (Turnstile/password)
//!   WS   /gateway/pub?route=&ticket=    — desktop publisher (role=host)
//!   WS   /gateway/sub?route=&ticket=    — phone subscriber (role=client)
//!   POST /api/feedback/submit            — form target (multipart)
//!   GET  /api/feedback/list              — records JSON (erp session)
//!   POST /api/feedback/update            — status/PR-link write (erp session)
//!   GET  /api/feedback/attachment?file_token=… — 302 to a Feishu tmp url
//!   GET  /api/erp/login                  — 302 to the Feishu authorize page
//!   GET  /api/erp/callback?code=…&state=… — OAuth return, mints session
//!   GET  /api/erp/session                — console whoami probe
//!   POST /api/erp/logout                 — clear the session cookie
//!   GET  /api/replays/wanted             — replay-share ruleset (cached)
//!   POST /api/replays/check              — per-replay verdicts (no auth)
//!   GET  /api/replays/mine               — the caller's staged set (auth)
//!   GET  /api/replays/archive            — the caller's shard stream (auth)
//!   POST /api/replays/upload             — tar.zst shard + manifest (auth)
//!   GET  /api/replays/admin/list         — drain console rows (erp session)
//!   GET  /api/replays/admin/archive?anon_id=… — one shard (erp session)
//!   POST /api/replays/admin/drain        — mark drained + free space
//!   POST /api/matches                   — opt-in match-summary intake
//!   GET  /api/sponsors                   — afdian sponsor list (KV cache)
//!   GET|POST /api/lookup/fetch?url=…     — stats-cache proxy (the
//!                                        cache-mesh lookup namespace,
//!                                        docs/en/designs/cache-mesh.md §3)
//!   GET  /api/blocks/<cid>[/raw]         — content-addressed blocks (§4)
//!   GET  /ipfs/<cid>                      — IPFS-gateway alias of /raw
//!   GET  /api/peers                       — broadcast server list (§5)
//!   POST /api/peers/announce              — self-announce (§5.2)

/// What a request path (+query) asks for. Values borrow from the input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route<'a> {
    /// GET /api/health — the liveness/identity document.
    Health,
    /// GET /gateway/health — the push namespace's deployment config
    /// document (no auth, CORS-open, edge-cached 60 s).
    GatewayHealth,
    /// POST /gateway/session — the auth exchange (Turnstile token
    /// and/or password) minting a single-use ticket.
    GatewaySession,
    /// WS /gateway/pub — the desktop publisher. `route`/`ticket`/`hostId`
    /// are the raw query values; validation happens in the handler
    /// (this layer only routes). `hostId` is the persistent host id the
    /// one-publisher replacement rule keys on.
    GatewayPub {
        route: Option<&'a str>,
        ticket: Option<&'a str>,
        host_id: Option<&'a str>,
    },
    /// WS /gateway/sub — the phone subscriber; raw query values, the
    /// handler validates.
    GatewaySub {
        route: Option<&'a str>,
        ticket: Option<&'a str>,
    },
    /// GET /api/erp/login — 302 into the Feishu OAuth authorize page.
    ErpLogin,
    /// GET /api/erp/callback?code=…&state=… — OAuth return (the handler
    /// re-parses code/state plus the origin, so nothing is carried here).
    ErpCallback,
    /// GET /api/erp/session — the console shell's whoami probe.
    ErpSession,
    /// POST /api/erp/logout — clear the session cookie.
    ErpLogout,
    /// GET /api/erp/users — one page of the Feishu org's users for the
    /// console's people-management view (admin tier).
    ErpUsers,
    /// /api/erp/members — GET lists the console-managed member tier,
    /// POST grants/revokes console view access (admin tier; the handler
    /// branches on the method).
    ErpMembers,
    /// POST /api/feedback/submit — multipart form target.
    FeedbackSubmit,
    /// GET /api/feedback/config — the public page config the worker used
    /// to server-inject into its embedded HTML (Turnstile sitekey, latest
    /// version prefill). The hikari console page fetches it at boot.
    FeedbackConfig,
    /// GET /api/feedback/list — records JSON for the console / agents.
    FeedbackList,
    /// GET /api/feedback/history?token=… — public lookup of one submitter's
    /// own submissions + processing status (rate-limited). The key is the
    /// one-time lookup token issued at submit time (M-7); the legacy
    /// `?contact=` spelling is retired — the handler answers 400 without
    /// a well-formed `token`.
    FeedbackHistory { token: Option<&'a str> },
    /// POST /api/feedback/update — status/PR-link write.
    FeedbackUpdate,
    /// POST /api/qqbot/callback — QQ 开放平台 webhook（URL 校验 + 事件）。
    QqBotCallback,
    /// GET /api/sponsors — the cached afdian sponsor-list document (the
    /// daily cron that refreshes it lives in the worker's scheduled
    /// handler; before the first poll this answers 503).
    Sponsors,
    /// GET /api/feedback/attachment?file_token=… — 302 to a Feishu
    /// temporary download URL; `file_token` is the raw query value.
    FeedbackAttachment { file_token: Option<&'a str> },
    /// GET /api/digests/<channel> — the channel's latest digest doc.
    /// GET /api/digests/<channel>/<tag> — the doc pinned to one tag.
    /// `channel`/`tag` are the raw path segments — validation happens
    /// in the handler (this layer only routes).
    Digests {
        channel: &'a str,
        tag: Option<&'a str>,
    },
    /// GET /api/replays/wanted — the replay-share ruleset with live
    /// counters (cacheable for 5 minutes).
    ReplaysWanted,
    /// POST /api/replays/check — per-replay verdicts (headers optional).
    ReplaysCheck,
    /// GET /api/replays/mine — the caller's staged set (auth headers).
    ReplaysMine,
    /// GET /api/replays/archive — the caller's shard as a zstd stream.
    ReplaysArchive,
    /// POST /api/replays/upload — tar.zst body + `x-manifest` header.
    ReplaysUpload,
    /// GET /api/replays/admin/list — drain-console contributor rows
    /// (erp session; the handler gates).
    ReplaysAdminList,
    /// GET /api/replays/admin/archive?anon_id=… — one contributor's
    /// shard (erp session); `anon_id` is the raw query value.
    ReplaysAdminArchive { anon_id: Option<&'a str> },
    /// GET|POST /api/replays/admin/wanted — the raw KV ruleset for the
    /// console editor / the validated save (erp session or machine key).
    ReplaysAdminWanted,
    /// GET /api/replays/admin/credits — per-identity lifetime share
    /// counts (erp session or machine key; the handler gates).
    ReplaysAdminCredits,
    /// POST /api/replays/admin/drain — mark staged members drained,
    /// decrement the watermark, delete the shards (erp session).
    ReplaysAdminDrain,
    /// POST /api/replays/admin/rename — correct one contributor's
    /// credited name (erp session or machine key; the handler gates).
    ReplaysAdminRename,
    /// POST /api/replays/admin/backfill — credit manually collected
    /// replays (erp session or machine key; the handler gates).
    ReplaysAdminBackfill,
    /// POST /api/matches — the opt-in match-summary intake (one finished
    /// PvP battle per request; policy in `crate::matches`). Any other
    /// method is the handler's 405, a node without the store its 404.
    MatchesSubmit,
    /// GET|POST /api/lookup/fetch?url=… — the cache-mesh stats proxy
    /// (cache-mesh.md §3.1). `url` is the RAW query value; the handler
    /// percent-decodes it and runs the allowlist gate.
    LookupFetch { url: Option<&'a str> },
    /// GET /api/blocks/<cid> — one stored envelope (§4.2). `cid` is
    /// validated against the base58 CID charset here; existence is the
    /// handler's KV lookup.
    BlockGet { cid: &'a str },
    /// GET /api/blocks/<cid>/raw — the decoded body bytes (§4.2).
    BlockRaw { cid: &'a str },
    /// GET /ipfs/<cid> — the IPFS-gateway alias of /raw (§4.2).
    IpfsGateway { cid: &'a str },
    /// GET /api/peers — the broadcast server list (§5.1).
    PeersList,
    /// POST /api/peers/announce — self-announce with liveness
    /// callback (§5.2).
    PeersAnnounce,
    /// Nothing we serve — every path outside `run_worker_first` is
    /// answered by the static-assets layer (any miss gets the SPA
    /// shell, navigation or not), so in production this only happens
    /// on unknown shapes under `/api*` (plus `/feedback` and `/erp`
    /// themselves, which are assets-layer pages now).
    NotFound,
}

/// Strip a trailing slash so `/api/relay/control` and
/// `/api/relay/control/` route identically.
fn trim_path(path: &str) -> &str {
    let p = path.trim_end_matches('/');
    // Keep "/" as-is (it is NotFound either way — the site's index.html
    // comes from the static-assets layer, never this code).
    if p.is_empty() { "/" } else { p }
}

/// Classify a request. `query` is the raw query string WITHOUT the `?`
/// (may be empty).
pub fn classify<'a>(path: &'a str, query: &'a str) -> Route<'a> {
    let path = trim_path(path);
    match path {
        "/api/health" => return Route::Health,
        "/api/feedback/submit" => return Route::FeedbackSubmit,
        "/api/feedback/config" => return Route::FeedbackConfig,
        "/api/feedback/list" => return Route::FeedbackList,
        "/api/feedback/history" => {
            return Route::FeedbackHistory {
                token: query_get(query, "token"),
            };
        },
        "/api/feedback/update" => return Route::FeedbackUpdate,
        "/api/qqbot/callback" => return Route::QqBotCallback,
        "/api/sponsors" => return Route::Sponsors,
        "/api/lookup/fetch" => {
            return Route::LookupFetch {
                url: query_get(query, "url"),
            };
        },
        "/api/peers" => return Route::PeersList,
        "/api/peers/announce" => return Route::PeersAnnounce,
        "/api/erp/login" => return Route::ErpLogin,
        "/api/erp/callback" => return Route::ErpCallback,
        "/api/erp/session" => return Route::ErpSession,
        "/api/erp/logout" => return Route::ErpLogout,
        "/api/erp/users" => return Route::ErpUsers,
        "/api/erp/members" => return Route::ErpMembers,
        "/api/feedback/attachment" => {
            return Route::FeedbackAttachment {
                file_token: query_get(query, "file_token"),
            };
        },
        "/api/replays/wanted" => return Route::ReplaysWanted,
        "/api/replays/check" => return Route::ReplaysCheck,
        "/api/replays/mine" => return Route::ReplaysMine,
        "/api/replays/archive" => return Route::ReplaysArchive,
        "/api/replays/upload" => return Route::ReplaysUpload,
        "/api/replays/admin/list" => return Route::ReplaysAdminList,
        "/api/replays/admin/archive" => {
            return Route::ReplaysAdminArchive {
                anon_id: query_get(query, "anon_id"),
            };
        },
        "/api/replays/admin/wanted" => return Route::ReplaysAdminWanted,
        "/api/replays/admin/credits" => return Route::ReplaysAdminCredits,
        "/api/replays/admin/drain" => return Route::ReplaysAdminDrain,
        "/api/replays/admin/rename" => return Route::ReplaysAdminRename,
        "/api/replays/admin/backfill" => return Route::ReplaysAdminBackfill,
        "/api/matches" => return Route::MatchesSubmit,
        "/gateway/health" => return Route::GatewayHealth,
        "/gateway/session" => return Route::GatewaySession,
        "/gateway/pub" => {
            return Route::GatewayPub {
                route: query_get(query, "route"),
                ticket: query_get(query, "ticket"),
                host_id: query_get(query, "hostId"),
            };
        },
        "/gateway/sub" => {
            return Route::GatewaySub {
                route: query_get(query, "route"),
                ticket: query_get(query, "ticket"),
            };
        },
        _ => {},
    }
    if let Some(rest) = path.strip_prefix("/api/digests/") {
        let mut segs = rest.split('/');
        let channel = segs.next().unwrap_or("");
        let tag_in_path = segs.next();
        if segs.next().is_some() || channel.is_empty() {
            return Route::NotFound;
        }
        return Route::Digests {
            channel,
            tag: tag_in_path.filter(|t| !t.is_empty()),
        };
    }
    // /api/blocks/<cid> and /api/blocks/<cid>/raw — the cid segment is
    // validated against the base58 charset HERE so a garbage path
    // never reaches the KV store (cache-mesh.md §4.2).
    if let Some(rest) = path.strip_prefix("/api/blocks/") {
        let mut segs = rest.split('/');
        let cid = segs.next().unwrap_or("");
        let tail = segs.next();
        if segs.next().is_some() || !crate::lookup::valid_cid(cid) {
            return Route::NotFound;
        }
        return match tail {
            None => Route::BlockGet { cid },
            Some("raw") => Route::BlockRaw { cid },
            Some(_) => Route::NotFound,
        };
    }
    // /ipfs/<cid> — the IPFS-gateway alias (§4.2); same charset gate.
    if let Some(cid) = path.strip_prefix("/ipfs/") {
        if cid.contains('/') {
            return Route::NotFound;
        }
        if crate::lookup::valid_cid(cid) {
            return Route::IpfsGateway { cid };
        }
        return Route::NotFound;
    }
    Route::NotFound
}

/// Tiny query-string getter for the handful of well-known keys. Values
/// on the wire are always plain `[0-9a-zA-Z_-]` shapes; anything percent
/// encoded simply fails the caller's validation.
pub fn query_get<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k == key).then_some(v)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_routes_classify() {
        assert_eq!(classify("/api/health", ""), Route::Health);
        assert_eq!(classify("/api/health/", ""), Route::Health);
        assert_eq!(classify("/nope", ""), Route::NotFound);
        assert_eq!(classify("/", ""), Route::NotFound);
        assert_eq!(classify("/api", ""), Route::NotFound);
        assert_eq!(classify("/api/", ""), Route::NotFound);
    }

    #[test]
    fn feedback_routes_classify() {
        // /feedback and /erp themselves are NOT worker routes anymore —
        // the hikari console pages are served by the assets layer.
        assert_eq!(classify("/feedback", ""), Route::NotFound);
        assert_eq!(classify("/erp", ""), Route::NotFound);
        assert_eq!(classify("/erp/", ""), Route::NotFound);
        assert_eq!(classify("/api/erp/login", ""), Route::ErpLogin);
        assert_eq!(
            classify("/api/erp/callback", "code=c1&state=s1"),
            Route::ErpCallback
        );
        assert_eq!(classify("/api/erp/callback", ""), Route::ErpCallback);
        assert_eq!(classify("/api/erp/session", ""), Route::ErpSession);
        assert_eq!(classify("/api/erp/logout", ""), Route::ErpLogout);
        // Unknown erp subpaths stay NotFound.
        assert_eq!(classify("/api/erp/other", ""), Route::NotFound);
        assert_eq!(classify("/api/feedback/submit", ""), Route::FeedbackSubmit);
        assert_eq!(classify("/api/feedback/config", ""), Route::FeedbackConfig);
        assert_eq!(classify("/api/feedback/list", ""), Route::FeedbackList);
        assert_eq!(
            classify("/api/feedback/history", "token=0f0f"),
            Route::FeedbackHistory {
                token: Some("0f0f")
            }
        );
        assert_eq!(
            classify("/api/feedback/history", ""),
            Route::FeedbackHistory { token: None }
        );
        // 旧的联系方式的拼法不再是查询键（handler 会直接 400）。
        assert_eq!(
            classify("/api/feedback/history", "contact=12345"),
            Route::FeedbackHistory { token: None }
        );
        assert_eq!(classify("/api/feedback/update", ""), Route::FeedbackUpdate);
        assert_eq!(
            classify("/api/feedback/attachment", "file_token=ftok123"),
            Route::FeedbackAttachment {
                file_token: Some("ftok123")
            }
        );
        assert_eq!(
            classify("/api/feedback/attachment", ""),
            Route::FeedbackAttachment { file_token: None }
        );
        // Unknown feedback subpaths stay NotFound.
        assert_eq!(classify("/api/feedback/other", ""), Route::NotFound);
        assert_eq!(classify("/feedback/sub", ""), Route::NotFound);
    }

    #[test]
    fn retired_routes_are_not_found() {
        // The pre-unification spellings (v1 bare, /v1/*, /relay/*) are
        // retired: the only consumers are the unreleased 0.5.0 apps that
        // this same change updates, so no compatibility shims remain.
        for path in [
            "/health",
            "/v1/health",
            "/v1/manifest",
            "/manifest",
            "/control",
            "/resolve",
            "/relay/control",
            "/relay/resolve",
            "/relay/data/a/b",
            "/data/a",
            "/api/relay/control",
            "/api/relay/resolve",
            "/api/relay/data/aaaa/bbbb1111",
        ] {
            assert_eq!(classify(path, ""), Route::NotFound, "path {path}");
        }
    }

    #[test]
    fn gateway_routes_classify() {
        assert_eq!(classify("/gateway/health", ""), Route::GatewayHealth);
        assert_eq!(classify("/gateway/health/", ""), Route::GatewayHealth);
        assert_eq!(classify("/gateway/session", ""), Route::GatewaySession);
        assert_eq!(
            classify(
                "/gateway/pub",
                "route=r:asia:123&ticket=0f1e&hostId=deadbeef"
            ),
            Route::GatewayPub {
                route: Some("r:asia:123"),
                ticket: Some("0f1e"),
                host_id: Some("deadbeef")
            }
        );
        // hostId is optional (anonymous host, last-writer-wins).
        assert_eq!(
            classify("/gateway/pub", "route=r:asia:123&ticket=0f1e"),
            Route::GatewayPub {
                route: Some("r:asia:123"),
                ticket: Some("0f1e"),
                host_id: None
            }
        );
        assert_eq!(
            classify("/gateway/sub", "route=r:eu:7&ticket=0f1e"),
            Route::GatewaySub {
                route: Some("r:eu:7"),
                ticket: Some("0f1e")
            }
        );
        // Missing params route fine; the handler rejects them.
        assert_eq!(
            classify("/gateway/sub", ""),
            Route::GatewaySub {
                route: None,
                ticket: None
            }
        );
        // Unknown gateway subpaths stay NotFound (nothing static lives
        // under /gateway* — run_worker_first sends the whole prefix in).
        assert_eq!(classify("/gateway", ""), Route::NotFound);
        assert_eq!(classify("/gateway/", ""), Route::NotFound);
        assert_eq!(classify("/gateway/other", ""), Route::NotFound);
        assert_eq!(classify("/gateway/pub/x", ""), Route::NotFound);
    }

    #[test]
    fn query_get_handles_the_edge_keys() {
        assert_eq!(query_get("route=r:asia:123", "route"), Some("r:asia:123"));
        assert_eq!(query_get("a=1&route=42", "route"), Some("42"));
        assert_eq!(query_get("route=", "route"), Some(""));
        assert_eq!(query_get("route=1", "rout"), None);
        assert_eq!(query_get("", "route"), None);
        assert_eq!(query_get("router=1", "route"), None);
    }

    #[test]
    fn classify_qqbot_routes() {
        assert_eq!(classify("/api/qqbot/callback", ""), Route::QqBotCallback);
        // The retired verification endpoints (qq/code, qq/status) stay gone.
        assert_eq!(classify("/api/feedback/qq/code", ""), Route::NotFound);
        assert_eq!(classify("/api/feedback/qq/status", ""), Route::NotFound);
    }

    #[test]
    fn classify_sponsors_route() {
        assert_eq!(classify("/api/sponsors", ""), Route::Sponsors);
        // Trailing slash routes like the bare path; nothing else is close.
        assert_eq!(classify("/api/sponsors/", ""), Route::Sponsors);
        assert_eq!(classify("/api/sponsors/x", ""), Route::NotFound);
        assert_eq!(classify("/api/sponsor", ""), Route::NotFound);
    }

    #[test]
    fn digest_routes_classify() {
        assert_eq!(
            classify("/api/digests/app", ""),
            Route::Digests {
                channel: "app",
                tag: None
            }
        );
        // Trailing slash routes like the bare channel path.
        assert_eq!(
            classify("/api/digests/app/", ""),
            Route::Digests {
                channel: "app",
                tag: None
            }
        );
        assert_eq!(
            classify("/api/digests/res/res-delta-a-b", ""),
            Route::Digests {
                channel: "res",
                tag: Some("res-delta-a-b")
            }
        );
        // The bare endpoint and deeper paths are NotFound.
        assert_eq!(classify("/api/digests", ""), Route::NotFound);
        assert_eq!(classify("/api/digests/", ""), Route::NotFound);
        assert_eq!(
            classify("/api/digests/app/v0.6.1/extra", ""),
            Route::NotFound
        );
        // trim_path strips every trailing slash, so `app//` is `app`.
        assert_eq!(
            classify("/api/digests/app//", ""),
            Route::Digests {
                channel: "app",
                tag: None
            }
        );
        // Raw values ride along; validation is the handler's job.
        assert_eq!(
            classify("/api/digests/../evil", ""),
            Route::Digests {
                channel: "..",
                tag: Some("evil")
            },
            "path-injected segments route; the handler's channel/tag \
             validation is what refuses them"
        );
    }

    #[test]
    fn replay_routes_classify() {
        assert_eq!(classify("/api/replays/wanted", ""), Route::ReplaysWanted);
        assert_eq!(classify("/api/replays/wanted/", ""), Route::ReplaysWanted);
        assert_eq!(classify("/api/replays/check", ""), Route::ReplaysCheck);
        assert_eq!(classify("/api/replays/mine", ""), Route::ReplaysMine);
        assert_eq!(classify("/api/replays/archive", ""), Route::ReplaysArchive);
        assert_eq!(classify("/api/replays/upload", ""), Route::ReplaysUpload);
        assert_eq!(
            classify("/api/replays/admin/list", ""),
            Route::ReplaysAdminList
        );
        assert_eq!(
            classify(
                "/api/replays/admin/archive",
                "anon_id=01234567-89ab-4cde-8f01-23456789abcd"
            ),
            Route::ReplaysAdminArchive {
                anon_id: Some("01234567-89ab-4cde-8f01-23456789abcd")
            }
        );
        assert_eq!(
            classify("/api/replays/admin/archive", ""),
            Route::ReplaysAdminArchive { anon_id: None }
        );
        assert_eq!(
            classify("/api/replays/admin/wanted", ""),
            Route::ReplaysAdminWanted
        );
        assert_eq!(
            classify("/api/replays/admin/credits", ""),
            Route::ReplaysAdminCredits
        );
        assert_eq!(
            classify("/api/replays/admin/drain", ""),
            Route::ReplaysAdminDrain
        );
        assert_eq!(
            classify("/api/replays/admin/rename", ""),
            Route::ReplaysAdminRename
        );
        assert_eq!(
            classify("/api/replays/admin/backfill", ""),
            Route::ReplaysAdminBackfill
        );
        // Unknown replays subpaths stay NotFound.
        assert_eq!(classify("/api/replays/other", ""), Route::NotFound);
        assert_eq!(classify("/api/replays/admin/other", ""), Route::NotFound);
        assert_eq!(classify("/api/replays", ""), Route::NotFound);
        assert_eq!(classify("/api/replays/", ""), Route::NotFound);
    }

    #[test]
    fn matches_route_classifies() {
        assert_eq!(classify("/api/matches", ""), Route::MatchesSubmit);
        // Trailing slash routes like the bare path.
        assert_eq!(classify("/api/matches/", ""), Route::MatchesSubmit);
        // The method is the handler's business (405), the query rides
        // unused; nothing else sits under the prefix.
        assert_eq!(classify("/api/matches", "x=1"), Route::MatchesSubmit);
        assert_eq!(classify("/api/match", ""), Route::NotFound);
        assert_eq!(classify("/api/matches/other", ""), Route::NotFound);
    }

    #[test]
    fn lookup_routes_classify() {
        assert_eq!(
            classify("/api/lookup/fetch", ""),
            Route::LookupFetch { url: None }
        );
        assert_eq!(
            classify("/api/lookup/fetch/", ""),
            Route::LookupFetch { url: None }
        );
        // The raw query value rides along STILL percent-encoded — the
        // handler decodes; this layer only routes.
        assert_eq!(
            classify(
                "/api/lookup/fetch",
                "url=https%3A%2F%2Fvortex.wowsgame.cn%2Fapi%2Faccounts%2F1%2F"
            ),
            Route::LookupFetch {
                url: Some("https%3A%2F%2Fvortex.wowsgame.cn%2Fapi%2Faccounts%2F1%2F")
            }
        );
        // Unknown lookup subpaths stay NotFound.
        assert_eq!(classify("/api/lookup", ""), Route::NotFound);
        assert_eq!(classify("/api/lookup/", ""), Route::NotFound);
        assert_eq!(classify("/api/lookup/other", ""), Route::NotFound);
    }

    #[test]
    fn block_and_ipfs_routes_classify() {
        let cid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
        assert_eq!(
            classify(&format!("/api/blocks/{cid}"), ""),
            Route::BlockGet { cid }
        );
        // Trailing slash routes like the bare block path.
        assert_eq!(
            classify(&format!("/api/blocks/{cid}/"), ""),
            Route::BlockGet { cid }
        );
        assert_eq!(
            classify(&format!("/api/blocks/{cid}/raw"), ""),
            Route::BlockRaw { cid }
        );
        assert_eq!(
            classify(&format!("/ipfs/{cid}"), ""),
            Route::IpfsGateway { cid }
        );
        // Charset violations (0/O/I/l, garbage) never route.
        assert_eq!(classify("/api/blocks/0OOOllll", ""), Route::NotFound);
        assert_eq!(classify("/api/blocks/short", ""), Route::NotFound);
        assert_eq!(
            classify(&format!("/api/blocks/{}", "a".repeat(81)), ""),
            Route::NotFound
        );
        assert_eq!(classify("/ipfs/0OOOllll", ""), Route::NotFound);
        // Unknown tails and the bare prefixes stay NotFound.
        assert_eq!(
            classify(&format!("/api/blocks/{cid}/json"), ""),
            Route::NotFound
        );
        assert_eq!(
            classify(&format!("/api/blocks/{cid}/raw/x"), ""),
            Route::NotFound
        );
        assert_eq!(classify("/api/blocks", ""), Route::NotFound);
        assert_eq!(classify("/api/blocks/", ""), Route::NotFound);
        assert_eq!(classify("/ipfs", ""), Route::NotFound);
        assert_eq!(classify("/ipfs/", ""), Route::NotFound);
        assert_eq!(classify(&format!("/ipfs/{cid}/x"), ""), Route::NotFound);
    }

    #[test]
    fn peers_routes_classify() {
        assert_eq!(classify("/api/peers", ""), Route::PeersList);
        assert_eq!(classify("/api/peers/", ""), Route::PeersList);
        assert_eq!(classify("/api/peers/announce", ""), Route::PeersAnnounce);
        assert_eq!(classify("/api/peers/announce/", ""), Route::PeersAnnounce);
        // Unknown peers subpaths stay NotFound.
        assert_eq!(classify("/api/peer", ""), Route::NotFound);
        assert_eq!(classify("/api/peers/other", ""), Route::NotFound);
        assert_eq!(classify("/api/peers/announce/x", ""), Route::NotFound);
    }
}
