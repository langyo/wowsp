# wowsp-pairing-relay

A Cloudflare Worker that is the **dynamic half of the WoWSP site**
`wowsp.langyo.xyz`: the account-routed battle-push gateway under
`/gateway/*` (the phone's live-stats channel — see
`docs/en/designs/gateway-push.md`), the release-digest, replay-share,
feedback and erp APIs under `/api/*`, and the site's two console pages
(`/feedback`, `/erp`). The static website + docs are served by this
SAME worker through **Workers static assets** (`[assets]` in
`wrangler.toml`), with the GitHub Pages mirror as backup and as the
first-choice origin for the heavy entry assets (see "Site hosting
model" below).

> **The PIN pairing rooms are gone (2026-11-13).** This package used to
> host the internet pairing gateway — the `/api/relay/*` rendezvous +
> raw byte tunnel a phone used to pair with a desktop over a six-digit
> code and pull its replays. The pairing mode was retired end to end:
> the Room + Directory Durable Objects are deleted (migration `v5`),
> the routes answer 404, and the wire protocol frames live only in git
> history. Live-stats pairing is the account-routed gateway push
> (`gateway.rs` in both crates); the phone acquires replays by
> importing local files.

The worker is **Rust compiled to WebAssembly** (the
[`workers-rs`](https://github.com/cloudflare/workers-rs) `worker` crate,
target `wasm32-unknown-unknown`). Two crates:

- `crates/relay-core` — the pure protocol/policy core (gateway push
  auth/channel state machines, feedback + replay-share policy, digest
  channel gates, manifest, route classification). No Cloudflare types,
  no wasm-bindgen; every TTL / rate-limit / cap rule is a plain state
  machine over an injected clock and RNG, unit-tested on the host.
- `crates/relay-worker` — the thin wasm shell: routing, the Durable
  Objects, WebSocket glue. Every decision delegates to relay-core.

> This is a **hidden built-in service**, not something users configure
> (the gateway-push ROUTE ENTRY is the one user-visible knob — the
> official default or a self-host). The production deployment is
> reachable at **`wowsp.langyo.xyz`** and the apps hardcode the host
> (`BUILTIN_WORKER_ROOT_URL` in `packages/app/tauri/src/commands/gateway/urls.rs`,
> consumed by the gateway-push clients and the digest/sponsor/share
> HTTP faces). The only supported development override is the
> undocumented `WOWSP_RELAY_URL` environment variable (e.g.
> `WOWSP_RELAY_URL=ws://127.0.0.1:8787` against `wrangler dev`); there
> is no UI field for it anywhere.

## Route surface

| Route | Meaning |
| --- | --- |
| everything outside the rows below | the WEBSITE + docs — served by this worker's `[assets]` layer (static files; the shell loads heavy entry JS/CSS from the GitHub Pages mirror first) |
| `GET /feedback` | the embedded feedback form (see the feedback section below) |
| `GET /erp` | the embedded admin review console page |
| `GET /api/health` | liveness + identity document (see below), `cache-control: no-store` |
| `GET /api/digests/<channel>` | the channel's latest release-digest doc (see the release-digests section), `cache-control: public, max-age=300` |
| `GET /api/digests/<channel>/<tag>` | the digest doc pinned to one tag |
| `GET /gateway/health` | battle-push namespace config doc (Turnstile/password demands, `minClientVersion`), CORS-open, `cache-control: public, max-age=60` |
| `POST /gateway/session` | auth exchange (Turnstile token and/or password) → single-use `{ticket, route, ttl}`; password failures rate-limit 5/min → 5 min IP lock (429 + `retryAfter`) |
| `WS /gateway/pub?route=&ticket=[&hostId=]` | desktop publisher for `r:<realm>:<accountId>` — one per channel, a different persistent hostId replaces the first |
| `WS /gateway/sub?route=&ticket=` | phone subscriber — hello → host presence → current battle snapshot; live battle frames fan out verbatim (≤ 64 KiB, over → close 1009) |
| `GET\|POST /api/lookup/fetch?url=` | cache-mesh stats proxy: allowlisted upstream fetch with server-side caching, `x-wowsp-cache: hit\|miss\|peer-hit` (see the Cache mesh section) |
| `GET /api/blocks/<cid>[/raw]` | content-addressed cached envelope by CID (`/raw` = the decoded body bytes with the stored content-type) |
| `GET /ipfs/<cid>` | IPFS-gateway alias of `/raw` (rides its own `/ipfs*` `run_worker_first` entry — it sits outside `/api*` on purpose) |
| `GET /api/peers` | the broadcast server list: own registry ∪ `PEERS_UPSTREAM`'s, `max-age=60` + ETag, edge-cached |
| `POST /api/peers/announce` | self-announce with liveness callback (`GET {url}/api/health`); rows live 48 h, registry caps at 128 |
| `POST /api/matches` | opt-in match-summary intake (the client's "share post-battle summaries → cache acceleration" exchange): a validated ≤ 64 KiB JSON document stored idempotently by `contentId` → `{"ok":true,"dedup":false\|true}`; `400` invalid (short `detail`), `413` over the cap, `429` over the per-IP hourly budget (default 60); `404` on a node without the `MATCHES_R2` binding (then `capabilities.matches = false`). No read API |

The pre-unification spellings (`/v1/*`, `/health`, bare `/control` …) are
**retired** — as are the `/api/relay/*` pairing sockets (control / resolve /
data): the PIN pairing mode they served was removed on 2026-11-13 and the
routes answer 404. Old phone builds that still speak the code flow find
the rooms gone.

The battle-push namespace's own policy (tickets, lockouts, channel caps,
snapshot retention) is documented in `docs/en/designs/gateway-push.md` and
unit-tested in `crates/relay-core/src/gateway.rs`.

`/api/health` (default deployment):

```json
{
  "ok": true,
  "provider": "wowsp-gateway",
  "name": "WoWSP Gateway",
  "version": "0.5.0",
  "notice": null
}
```

The pairing-era fields (`minClientVersion`, `protocol`, `endpoints`,
`upstream`, `features`) were dropped with the relay clients — the
gateway-push namespace carries its own version gate in `/gateway/health`.

## Feedback pipeline (`/feedback`, `/erp`)

### QQ 通知机器人（查询凭证绑定 + 受理/结果回访）

提交反馈**不要求任何验证**；机器人只负责回访通知与进度查询。QQ 官方
机器人平台不给 QQ 号 ↔ openid 的互换接口，普通群也没有成员查询 API，
自报 QQ 号的旧绑定等于任何人都能绑定任何受害者（audit M-7），所以
“绑定”改为**查询凭证证明提交**（凭证只证明「我提交过一条带此联系
方式的反馈」，不证明「我拥有该联系方式」——公开历史查询已按
record_id 收敛到凭证对应的那一条）：

1. 提交成功页会下发一个一次性的查询凭证（32 字节 CSPRNG 的 64 位
   十六进制，仅显示一次；KV 只落它的 SHA-256：`fbtok:{hash}` →
   规范化联系方式 + 该次提交的 record_id）。用户在通知群里 @机器人
   或私聊发送「绑定 <查询凭证>」（旧口令「验证」同样接受）。回调
   `POST /api/qqbot/callback`（Ed25519 验签，URL 配置走 op 13/14；
   op 13 只为纯数字 `event_ts` + 英数字 `plain_token` 签名，防止被当成
   事件签名工具）在 KV 行里常时比对出该反馈的联系方式，把发送者的
   member/group openid（群内）或 c2c openid（私聊）合并进绑定记录
   （KV `qqbind:*`，长期）；凭证形态不对或查不到时拒绑。已知残余
   （audit M-7 修订记录在案）：绑定后可按该联系方式「查询」，持他人
   联系方式提交者理论上仍能走这条 QQ 路径——彻底关闭需要联系方式
   归属验证（邮件/短信回路），属后续工作。
2. 回访：受理成功 → C2C 私聊（自限额 3 条/人/月，留平台配额余量）；
   `/erp` 状态改到「已开PR」→ 群内 markdown `<@member_openid>` 单独
   @（群主动消息配额珍贵，只留给这个场景）。全部尽力而为，失败静默。
3. 用户随时可在群里 @机器人 发「查询」被动拉取自己的最新处理状态；
   未绑定时机器人会提示先绑定。表单里 QQ 联系方式旁的 ? 弹窗只给出
   加群建议与“管理员可私聊跟进”的说明。

控制台配置（q.qq.com → 机器人 → 开发设置）：回调地址填
`https://wowsp.langyo.xyz/api/qqbot/callback` 即可——回调校验的
Ed25519 密钥按官方方案从 `QQBOT_SECRET` 直接派生（Secret 翻倍到
32 字节作种子，见 wiki event-emit.html / sign.html），不需要也从
不存在控制台下发的密钥对；secrets 只需 `QQBOT_APPID` 与
`QQBOT_SECRET` 两项。


The same worker also hosts WoWSP's self-service feedback flow. The
`/feedback` and `/erp` PAGES are the hikari console (`packages/console`,
built by the site workflow into `assets/` and served by the worker's
static-assets layer); the worker itself answers only their JSON APIs:

- **`GET /api/feedback/config`** — the public page config the console
  fetches at boot: the Turnstile sitekey (public by design) and the
  version prefill (wrangler var `FEEDBACK_LATEST_VERSION`, kept in sync
  by scripts/sync_versions.py). A missing var answers empty-string,
  never an error. The WoWSP desktop app's 设置 ▸ 问题反馈 pane links to
  the console with `?version=…&sysinfo=…&channel=desktop&lang=…` prefill
  (plus `server`/`game_id` when an account is bound; the history lookup
  link adds `focus=history`); the console mints a localStorage anonymous
  id and remembers the contact, server and game-ID fields.
- **`POST /api/feedback/submit`** (multipart, multi-file) — normalize →
  Turnstile siteverify (every channel — `channel` is client-supplied, and
  desktop users submit through this same console page in their browser) → KV
  rate limits (5/h per IP, 10/day per anonymous id, 300/day global) → a
  record in the 飞书多维表「WoWSP 反馈」(created/bootstrapped on first
  use; see below) → a one-time lookup token (32 bytes of CSPRNG, shown
  once in the response; only its SHA-256 is stored in KV as
  `fbtok:{hash}` together with the minting record id — the public
  history lookup answers exactly that one record, audit M-7 revision: a
  token proves "I submitted this", never "I am this contact"; the row's
  contact field feeds only the QQ bot's bind/notify routing) → optional
  log-bundle upload via `drive/v1/medias/upload_all` attached to the
  record's 日志包 field.
- **`/erp` console APIs** — the maintainer's review surface (Feishu-OAuth
  gated): lists records, flips 处理状态, writes PR links, downloads
  attachments through `/api/feedback/attachment` (302 to a Feishu
  temporary URL). Login is the app's own Feishu OAuth — the callback
  mints an HMAC-signed session cookie (7 days) for open_ids on the
  console allowlist (`ERP_ALLOWED_OPEN_IDS` ∪ `FEEDBACK_ADMIN_OPEN_ID`,
  see [Console access](#console-access-erp_allowed_open_ids)); everyone
  else lands back on the login page with `reason=denied`.
- **`GET /api/feedback/list` / `POST /api/feedback/update`** — the JSON
  surface behind the console, also what fix-agents consume (the same
  session cookie; the old `X-Admin-Key` header gate is retired). There
  is no separate agent credential: a fix-agent replays an `erp_session`
  cookie copied from a maintainer's logged-in browser, so it carries
  that maintainer's open_id and lives or dies with it on the allowlist.
  `update` additionally refuses browser requests that are not
  same-origin (`Origin` / `Sec-Fetch-Site`); header-less clients such as
  fix-agents are unaffected.

Anti-abuse is layered: Turnstile (human check) → KV counters (speed) →
every record starts as 待审查 and only matters once a human flips it.

### Configuration (secrets & vars)

```
npx wrangler secret put FEISHU_APP_ID        # 飞书自建应用 app_id (cli_…)
npx wrangler secret put FEISHU_APP_SECRET    # … its app_secret
npx wrangler secret put TURNSTILE_SECRET     # Turnstile widget secret key
npx wrangler secret put ERP_ALLOWED_OPEN_IDS # /erp allowlist: ou_…,ou_… (see below)
# FEEDBACK_ADMIN_KEY is retired — /erp now logs in via Feishu OAuth.
# The app's 开放平台 安全设置 must list <origin>/api/erp/callback as a
# 重定向 URL for the login round trip to land.
# dashboard ▶ Settings ▶ Variables (plaintext vars):
#   TURNSTILE_SITEKEY        — Turnstile sitekey (public; form shows a
#                              maintenance notice until it is set)
#   FEEDBACK_ADMIN_OPEN_ID   — optional; granted full_access on the
#                              bootstrapped Bitable so a human can open it,
#                              and always on the /erp allowlist (a secret
#                              works too, and survives deploys — see below)
#   FEEDBACK_BITABLE_APP_TOKEN / FEEDBACK_BITABLE_TABLE_ID — optional pin
#                              to a pre-existing base instead of bootstrap
```

The optional settings (`ERP_ALLOWED_OPEN_IDS`, `FEEDBACK_*`) are read
with workers-rs `env.var`, which sees plaintext vars and secrets alike.
Note that `wrangler deploy` (and therefore the Deploy
Site workflow) **deletes dashboard-set plaintext vars** that are not in
`wrangler.toml` (no `keep_vars` here) — secrets are never touched by a
deploy, which is why the allowlist goes in as a secret.

#### Console access (`ERP_ALLOWED_OPEN_IDS`)

The Feishu app being 自建 only limits login to the tenant members inside
its 可用范围; the console narrows that further to an explicit allowlist:

- **Allowed** = `ERP_ALLOWED_OPEN_IDS` (open_ids separated by commas or
  whitespace) ∪ `FEEDBACK_ADMIN_OPEN_ID`. The open_ids are THIS app's
  (`ou_…`, app-scoped — the same id `FEEDBACK_ADMIN_OPEN_ID` already
  uses for the Bitable grant).
- **Checked twice** — at the OAuth callback (not listed → redirected to
  `/erp?login=failed&reason=denied`, no cookie) and on every console
  request against the open_id inside the signed cookie, so deleting an
  open_id from the list revokes that person's (and any fix-agent's
  copy of their) unexpired cookies on the very next request instead of
  after the 7-day TTL.
- **Set it as a secret.** Do not rely on a dashboard-only
  `FEEDBACK_ADMIN_OPEN_ID` var to close the gate: the next deploy deletes
  it and the console silently falls back to the open mode below.
- **Neither set** — the legacy gate stays: anyone the Feishu app lets in
  gets the console. This keeps an upgrade from locking the owner out
  (failing closed would shut the console on deploy, before anyone has
  configured the list). Every such login writes a `console.warn` to the
  worker log, and every console page load shows an error toast with the
  logged-in open_id — paste it into the secret to close the gate. A
  refused login is logged too (`erp: denied open_id …`, visible in
  `npx wrangler tail`), which is the easy way to learn a new
  maintainer's open_id before adding it:

```sh
npx wrangler secret put ERP_ALLOWED_OPEN_IDS   # e.g. ou_xxx,ou_yyy
# remove someone: put the list again without them (takes effect at once)
# back to the legacy open gate (not recommended):
npx wrangler secret delete ERP_ALLOWED_OPEN_IDS
```

Fix-agents need no change as long as the open_id their copied cookie
was minted for stays allowlisted; a cookie minted for anyone else stops
working the moment the list is set.

The Bitable is bootstrapped by the worker on first submission: it creates
the base「WoWSP 反馈」+ the 反馈 table (schema in
`crates/relay-core/src/feedback.rs`, verified live against the Feishu
OpenAPI), caches the ids in `FEEDBACK_KV`, and — when
`FEEDBACK_ADMIN_OPEN_ID` is set — grants that user `full_access` so they
can review records in the Feishu app. The Feishu app needs the Bitable
read/write + drive upload + permission-member scopes.

A `FEEDBACK_TURNSTILE_BYPASS` **secret** exists purely for post-deploy
smoke tests: a submission whose `_bypass` field equals the secret skips
siteverify. Set it, curl a submission through, then `npx wrangler secret
delete FEEDBACK_TURNSTILE_BYPASS` — never leave it in place.

The `FEEDBACK_KV` namespace is bound in `wrangler.toml` (rate-limit
counters + the tenant-token and base-id caches; create it once with
`npx wrangler kv namespace create FEEDBACK_KV`).

## Release digests (`/api/digests`)

The app updater's **second official channel** for "which version, and
which sha256 does it install against" (the first being api.github.com —
`packages/app/tauri/src/commands/update.rs` prefers this endpoint,
cross-checks the two, and refuses on disagreement). The hostname is
reachable where api.github.com is not, which is the whole point; a
payload mirror can influence neither channel.

Served shape (`relay-core::digests::DigestDoc`):

```json
{
  "channel": "app",
  "tag": "v0.6.1",
  "seq": 12,
  "generated_at": "2026-10-14T12:00:00Z",
  "assets": { "WoWSP_0.6.1_x64-installer-lite.exe": "<64-hex>" }
}
```

Docs may carry an optional Ed25519 signature layer (`key_id` +
`sig`, see `scripts/catalog_signing.py` and
`packages/app/tauri/res/keys/README.md`): this worker only transports
the fields; the app verifies them against compile-time pinned public
keys, at which point neither the store nor the worker can forge a
doc (an old signed doc can still be replayed — the `seq` ratchet
refuses that).

Channels and their publishers: `app` ← the maintainer after a release,
`mod-hub` ← mod_hub_publish.py, `res` ← release_models.py, `data` ←
publish_data_pack.py — all through `scripts/publish_digests.py`, which
writes the tracked tree `digests/<channel>/<tag>.json` (plus the
`<channel>/latest.json` pointer) with a per-channel strictly increasing
`seq`.

**Static since 2026-10-22** — the docs ride the worker's [assets] layer
(`digests/` in this package, copied to `assets/api/digests/**` by
`scripts/build_worker_site.py`, which also generates an `_redirects` of
EXACT-path rules mapping the extensionless client paths onto those
`.json` files). Each doc-carrying channel is negated out of
`run_worker_first` PER CHANNEL (never a blanket `!/api/digests*`: with
the SPA `not_found_handling` an asset miss serves the shell HTML
instead of reaching the worker), so a served lookup is pure static
asset traffic — no worker invocation, no read budget, nothing to
rate-limit. The runtime KV store this section used to describe is
RETIRED — on 2026-10-22 the installed app fleet polling
never-published channels turned every request into a guaranteed KV
miss and burned the free tier's daily read quota; static files cannot
miss that way. Channels WITHOUT docs stay worker-first:
`DIGEST_PUBLISHED_CHANNELS` in `wrangler.toml` (default `app`) gates
them to the edge-cached 404 — the app's absent-channel signal (it then
remembers the absent channel for 30 min). A channel's FIRST publish
must BOTH add its two `!` negation entries to `run_worker_first`
(`scripts/build_worker_site.py` fails the build otherwise) AND extend
`DIGEST_PUBLISHED_CHANNELS`.

Publishing is the maintainer's step, no credentials involved:

```sh
python scripts/publish_digests.py --channel app --tag v0.6.2 \
    --from-gh-release --latest
# then either commit the digests/ tree (the Deploy Site workflow ships
# it), or for an immediate upload:
cd packages/pairing-relay && npx wrangler deploy
```

A doc failing the worker's shape validation answers 500 — that is
store corruption or tampering, never something to serve.

**Ops notes**: the channel must keep moving with GitHub — a release
published without its digest makes the app updater refuse (the two
official channels disagreeing is fail-closed by design). Rebuilding the
digests tree from scratch restarts the per-channel `seq` counters at 1:
harmless (a GitHub-reachable client accepts the reset and re-climbs;
the rollback refusal only applies when the relay doc is the sole
decider), but avoid deleting the tree casually.
## Replay share (`/api/replays/*`)

The replay-collection program: players who opt in ship whole-replay
packages to the gateway; the maintainer periodically drains them for
map/position analysis. No accounts — each app generates and persists an
`anonId` (uuid v4) + `uploadToken` (32 chars) pair and sends them as
`x-anon-id` / `x-upload-token` headers; the FIRST successful upload
registers sha256(token) in the ledger and every later call must match.
All policy lives in `crates/relay-core/src/replay.rs` (pure, host
tested); `crates/relay-worker/src/replay.rs` is the plumbing and
`src/replay_index.rs` the ledger Durable Object.

| Route | Meaning |
| --- | --- |
| `GET /api/replays/wanted` | the wanted ruleset + live watermark/counters, `max-age=300` |
| `POST /api/replays/check` | per-replay verdicts `accept\|own_staged\|duplicate\|unwanted` (≤400 facts, no auth) |
| `GET /api/replays/mine` (auth) | the caller's staged set; 404 = unknown contributor |
| `GET /api/replays/archive` (auth) | the caller's `shards/<anonId>.tar.zstd` streamed from R2 |
| `POST /api/replays/upload` (auth) | RAW tar.zst body + `x-manifest` (base64url JSON) header; Content-Length required |
| `GET /api/replays/admin/list` | contributor rows + watermark (erp session) |
| `GET /api/replays/admin/archive?anon_id=…` | one contributor's shard (erp session) |
| `POST /api/replays/admin/drain` | `{anonIds}` → mark drained, free space (erp session) |
| `POST /api/replays/admin/rename` | `{anonId, name}` → correct a credited name, 404 unknown anon (erp session or x-admin-key) |
| `POST /api/replays/admin/backfill` | `{name, realm, members:[{sha256, fileName, sizeBytes, ruleId}]}` → credit manual replays, 409 identity conflict (erp session or x-admin-key) |

What the server accepts is **server-authoritative**: the maintainer
writes ONE KV value — `FEEDBACK_KV` key `replays:wanted` — holding the
ruleset (`{rulesetVersion, updatedAt, clientVersionMin, rules:[{id,
maxCount, maps, modes, realms, shipClasses, shipIds, tiers,
playerCountMin/Max, botMax, teamWinRateMin, clientVersionMin}]}`; absent or
empty rules = collection CLOSED. Rules are matched against client-claimed,
plausibility-checked facts. The top-level `clientVersionMin` (dot-numeric,
e.g. `0.6.1`) floors the APP build itself: uploads from older builds are
refused with 426 `client_too_old` (an empty/malformed manifest version
counts as too old), and the app self-gates so an outdated install never
plans or packs a share — the per-rule `clientVersionMin` stays a facts
dimension (the game client inside the replay).
Edit the ruleset either directly in KV or from the /erp console's
录像征集 view (编辑需求单 — a strict server-side validation, the
canonical form is stored with a server-stamped updatedAt); 关闭征集
is the one-click empty-ruleset save. A GET/POST pair backs the editor
at /api/replays/admin/wanted (admin session or x-admin-key).
(`crates/relay-core/src/replay.rs` carries every bound); verdict
precedence is duplicate > own_staged > accept > unwanted, and `accept`
additionally needs an open rule (`collected < maxCount`) plus watermark
headroom. An upload must be a SUPERSET of the contributor's staged set
(dropping staged members → 422 `dropped_members`), every member must be
`accept`/`own_staged` NOW (else 422 `rejected`), and the new blob must
keep the global staged total under the 8 GiB watermark (503 `watermark`,
retry-after). Archives are capped at 256 MiB / 400 members (413), and
one contributor's staged blob at 0.5 GiB (413
`archive_per_anon_too_large` — the explicit policy bound; today the
tighter per-upload 256 MiB cap dominates because re-uploads REPLACE the
contributor's blob).

`teamWinRateMin` (integer percent, 0..=100) gates on game quality: the
facts row claims `teamAvgWinRates` — one floored average account winrate
per listed team, computed client-side over the humans its stats lookup
resolved (bots/hidden profiles excluded) — and the bound requires a
two-team claim with BOTH entries at/above it. A replay without the claim
(older app builds, offline lookups, single-team rosters) simply cannot
satisfy the bound, the same "no testimony, no match" doctrine as
tiers/shipIds.

Storage layout:

- **R2 bucket `wowsp-replay-shards`** (binding `REPLAY_R2`) — one
  `shards/<anonId>.tar.zstd` blob per contributor. Create it once
  before the first deploy: `npx wrangler r2 bucket create
  wowsp-replay-shards`. The upload streams through the worker into R2
  (never buffered); `/archive` streams it back out.
- **`ReplayIndex` Durable Object** (singleton `idFromName("index")`,
  SQLite-backed, migration `v3`) — the ledger: `h:<sha256>` rows
  (`{contributor, status: staged|drained, ruleId, size, fileName, at}`),
  `c:<anonId>:<sha256>` mirrors, `tok:<anonId>` token hashes,
  `meta:<anonId>` (`creditedName, realm, archiveBytes, creditCount`),
  `rule:<ruleId>` collected counters (drain never decrements them — a
  closed rule stays closed) and `wm` (staged-bytes total). Alarm-free:
  drained rows persist forever so duplicate detection survives.
- **FEEDBACK_KV counters** (prefix `replays:rl:`) — the quotas: uploads
  8/day per anonId + 24/day per IP, archive fetches 20/day per anonId,
  checks 60/day per IP; 429s carry `Retry-After`.

**Maintainer drain flow** — two equivalent faces:

- The CLI (preferred, `packages/tools/replay-drain`, root-workspace
  member): `just drain-replays` (= `cargo run -p replay-drain -- pull`)
  lists contributors, streams every staged shard, re-hashes each member
  against its `<sha256>.<ext>` name while storing it content-addressed
  under `replay-archive/raw/`, and — only when a shard verified clean —
  drains it. Flags: `--relay`, `--key`, `--out`, `--only <anon>`,
  `--min-staged <n>`, `--dry-run`. Set the key via
  `WOWSP_REPLAY_ADMIN_KEY` or `--key`; the relay URL defaults to
  https://wowsp.langyo.xyz (env `WOWSP_RELAY_URL`).
- The `/erp` console's 录像征集 view: the wanted ruleset with live
  progress, the contributor table with per-row shard downloads, and
  two-step-armed drain buttons (browser session auth).

`replay-drain credits [--out contributors.json]` exports the
per-identity lifetime counts (`GET /api/replays/admin/credits`) as the
webui's `contributors.json` envelope (auto-incrementing `version`,
RFC3339 `generatedAt`) — copy it to
`packages/webui/src/data/contributors.json` before building a release.

`replay-drain rename --anon <id> --name <corrected>` fixes a credited
name in place (`POST /api/replays/admin/rename`): the identity is
self-reported free text, so typos surface only when the credits list
ships and a lookup by that name finds nobody. Everything but the name
(credit count, blob totals, staged set) is kept, and a rename landing
on another anon's (realm, name) folds the two into one credits row.
The fix holds until THAT contributor's next upload — every claim
re-declares the identity from its manifest, so a stale client would
revert it (the app's share wizard now warns when its credited name
matches none of the scanned recorders, so re-declarations should
carry the corrected name). Re-run `credits` afterwards so the next
res pack carries the fix.

`replay-drain backfill <file|dir>... --realm <code> [--force] [--dry-run]`
credits MANUALLY collected replays (`POST /api/replays/admin/backfill`) —
the contributor sent the files outright, so no upload ever rode the
pipeline and the ledger knows nobody. Per file: sha256 + the lite header
projection (the same reader the app's wizard plans with) → one batched
`/check` against the live wanted ruleset → the `accept` verdicts group
under each file's recorded recorder and submit in one call per identity.
Members land directly at drained status: credited + duplicate-protected
forever, NO R2 blob, watermark and rule counters untouched (quota stays
the operator's call). `--force` credits replays no current rule wants
(rule-less) — for collections made under an earlier ruleset; the anon id
is derived deterministically from (realm, name), so repeated backfills
of one person land on one ledger row.

The admin routes accept EITHER a logged-in erp session OR an
`x-admin-key` header matching the `REPLAY_ADMIN_KEY` secret
(`wrangler secret put REPLAY_ADMIN_KEY`; a high-entropy random value).
While the secret is unset the routes answer to the browser flow only.

## Cache mesh (`/api/lookup`, `/api/blocks`, `/ipfs`, `/api/peers`)

The battle-record lookup cache and its peer mesh — the routes in the
five mesh rows of the table above. The full contract (routes, wire
shapes, TTL table, CID scheme, trust model) is
[docs/en/designs/cache-mesh.md](../../docs/en/designs/cache-mesh.md);
this section is the package-side map.

- **Capabilities** — the mesh namespaces report through the same
  `/api/health` manifest as an optional `capabilities` object
  (`gateway` / `lookup` / `peers` / `blocks`) plus a `node`
  block (stable id, role, sync flag, peers upstream). Absent
  capabilities = gateway-only; clients probe before use.
- **Storage layout** (free-tier quota economics, see the design
  doc §7):
  - the edge **Cache API** fronts every hot lookup
    (`https://lookup.edge/<cid>`, the digests pattern) — warm
    traffic burns no storage reads and no rate budget;
  - **block envelopes** live in R2 (binding `LOOKUP_R2`, ONE
    object per CID, bucket `wowsp-lookup-blocks`) — create it
    ONCE before the first mesh-enabled deploy:
    `npx wrangler r2 bucket create wowsp-lookup-blocks`;
  - **match summaries** (`POST /api/matches`) live in R2 (binding
    `MATCHES_R2`, ONE object per `contentId`, bucket
    `wowsp-matches`) — create it ONCE before the first deploy that
    binds it: `npx wrangler r2 bucket create wowsp-matches`. An
    absent binding keeps the intake OFF (`404`,
    `capabilities.matches = false`); the native server keeps the
    same collection in its SQLite `matches` table behind
    `matches_enabled`, and the Vercel edge adapter does NOT serve
    `/api/matches`. There is no read API over stored summaries.
  - the **per-IP hourly lookup budget** lives in the `LookupRate`
    SQLite Durable Object (binding `LOOKUP_RATE`, migration
    **v6**, one self-deleting shard per (hour, IP)) — NOT a KV
    counter, which would PUT once per request against the shared
    1000-writes/day free budget;
  - **KV** (binding `LOOKUP_KV`, a third binding over the shared
    namespace) holds only the tiny announce-bounded state: the
    ONE-document own peer registry (`peers:own`), the cached
    upstream list (`peers:upstream`, 60 s), `node:id` and the
    announce rate counters.
- **Off-switch** — `LOOKUP_ENABLED = "0"` gates the six mesh
  routes to 404 and lowers the health capabilities to false; ABSENT
  means ON. The selfhost template ships it set (gateway-only by
  default); tuning vars: `LOOKUP_SYNC`, `SYNC_PEERS_MAX`,
  `LOOKUP_RATE_PER_HOUR`, `PEERS_UPSTREAM`, `NODE_ROLE`,
  `PEERS_ACCEPT_ANNOUNCES`.
- **Self-hosting** — the step-by-step operations guide (all three
  shapes) is [docs/en/guides/self-host-gateway.md](../../docs/en/guides/self-host-gateway.md).
  Sibling implementations: the NATIVE server
  (`crates/relay-server`, VPS/LAN/Docker, all four capabilities,
  SQLite — PR #2068) and the Vercel edge adapter
  (`packages/relay-vercel`, HTTP-only subset, Upstash KV or
  memory) share the same contract; `relay-core` and the TS adapter
  pin the shared policy via the same fixture vectors.

## Deploy

**CI is the deploy path** (live): the Deploy Site workflow
(`.github/workflows/site.yml`) builds the site artifact (docs +
website), bundles it into `packages/pairing-relay/assets` via
`scripts/build_worker_site.py` — digests tree included — and runs
`npx wrangler deploy` on every master push touching this package. The
wasm worker and the site assets ship TOGETHER (a worker without a
current asset bundle would serve a stale site). The `deploy-worker`
job ran opt-in-gated until its `CLOUDFLARE_API_TOKEN` secret +
`DEPLOY_CF_WORKER=true` variable went in (2026-10-12; keep them in
place — dropping either silently reverts to Pages-only deploys):

```sh
gh secret   set CLOUDFLARE_API_TOKEN -b "<token>"
gh variable set DEPLOY_CF_WORKER --body true
```

The token (dashboard ▶ My Profile ▶ API Tokens ▶ Create Token ▶
"Edit Cloudflare Workers" template, plus Zone ▶ Workers Routes ▶ Edit
for the `langyo.xyz` zone — the deploy re-asserts the Custom Domain
binding). The manual commands below remain the hotfix path (and the
only way to deploy UNMERGED code); run them from a tree whose
`packages/pairing-relay/assets` matches the live Pages artifact
(`just bundle-site` + the docs build — or simply wait for CI).

Prerequisites: Rust (rustup with the `wasm32-unknown-unknown` target:
`rustup target add wasm32-unknown-unknown`), the webui deps
(`pnpm install` from the repo root — the feedback theme exporter
compiles the token sheet relay-core embeds), and a one-time install of
the build tool:

```sh
cargo install worker-build@0.8.7 --locked
```

(Pinned: worker-build 0.9+ requires the `worker` crate >= 0.9.0 while
relay-worker stays on `worker = "^0.8"`; bump both together.)

Then:

```sh
pnpm install              # once, from the repo root (deps + wrangler)
just bundle-site          # website + console → packages/pairing-relay/assets
cd packages/pairing-relay
npx wrangler login        # once
npx wrangler deploy
```

`just bundle-site` bundles the website ONLY (no docs — fine for a
quick site-only refresh or `wrangler dev`); the workflow's merged
docs+website bundle is the full artifact. It also builds the **hikari
console** (`packages/console` — the real-hikari `/erp` and `/feedback`
pages) and merges its `dist/console` into the worker assets, so a
manual deploy is `just bundle-site && npx wrangler deploy`.

`[build] command = "worker-build --release crates/relay-worker"` in
`wrangler.toml` compiles the Rust workspace to
`crates/relay-worker/build/worker/shim.mjs` + wasm automatically
(wasm-opt is disabled via crate metadata — see the note in
`crates/relay-worker/Cargo.toml`; the bundle is ~0.9 MB raw / ~0.27 MB
gzipped, far under the Workers free-plan size limit).

**Network-restricted builds** — worker-build downloads a matching
`wasm-bindgen-cli` from GitHub releases on first use. If that download
fails on your network, install it from crates.io and point worker-build
at it (the version must match the `wasm-bindgen` crate version pinned in
this package's `Cargo.lock`, currently 0.2.128):

```sh
cargo install wasm-bindgen-cli --version 0.2.128
export WASM_BINDGEN_BIN="$(cygpath -m "$HOME")/.cargo/bin/wasm-bindgen.exe"  # Git Bash
# (plain Windows: set WASM_BINDGEN_BIN=C:\Users\<you>\.cargo\bin\wasm-bindgen.exe)
npx wrangler deploy
```

The env override is only consulted when set and resolvable; unset, it
falls back to the normal download.

Site hosting model: `wowsp.langyo.xyz` is bound to this worker as a
**Workers Custom Domain** — the worker owns every path. The static site
(website + docs) rides the worker's **static assets** (`[assets]` in
`wrangler.toml`, served before any worker code), with
`not_found_handling = "single-page-application"` so unknown paths serve
the SPA shell; the dynamic paths (`/api*`, minus the digest lookups —
see the negated `!/api/digests*`) are pulled in front of the assets via
`run_worker_first` (they MUST be:
with `compatibility_date ≥ 2025-04-01` a browser navigation that
matches no asset serves the SPA shell directly and never reaches worker
code). The assets are laid out by `scripts/build_worker_site.py`:

- `/` and every non-asset path → the loader-injected **shell**
  `index.html`: its inline loader pulls the entry JS/CSS from the
  GitHub Pages mirror `https://langyo.github.io/wowsp` FIRST and falls
  back to this worker's own `/wowsp/**` copy — the heavy app bundle
  stays on the Pages mirror; the worker carries the shell, the public
  files and the docs;
- `/wowsp/**` → the full-build fallback copy (same build, same hashes
  as the Pages artifact — both are published by the same Deploy Site
  workflow run).

GitHub Pages stays the **backup host**: the same artifact is deployed
to `langyo.github.io/wowsp/` on every site build, so if the worker (or
the whole Cloudflare account) is ever unavailable, pointing DNS at
Pages restores the site — only `/api*`, `/feedback` and `/erp` would be
missing until the worker is back.

The pre-#1029 model (Pages as the primary host through zone routes +
a proxied CNAME) left the then-existing Workers Custom Domain
capturing the hostname with no `[assets]` layer attached — the worker
404'd everything outside its routes and the site was unreachable at
`wowsp.langyo.xyz` from 2026-10-09 until this model landed. The three
stale zone routes (`wowsp.langyo.xyz/{api,feedback,erp}*`) are inert
under the Custom Domain — they point at the same script — and can be
deleted in the dashboard (zone `langyo.xyz` ▶ Workers Routes); the
wrangler OAuth token carries no zone-routes delete scope.

Smoke checks: `curl https://wowsp.langyo.xyz/api/health` (the JSON
above) and `curl -I https://wowsp.langyo.xyz/` (the site's shell
`index.html`, HTTP 200).

**Migrations note** — v1 (`Room`) and v2 (`Directory`) declared the
TypeScript era's pairing classes; v3 added `ReplayIndex` (replay-share
wave), v4 `GatewayAuth` + `GatewayChannel` (battle-push wave), and **v5
deletes `Room` + `Directory`** (PIN-pairing retirement, 2026-11-13) —
deploying applies the tags incrementally over the live worker and drops
the retired classes together with their (tiny, transient) storage.

## Local development

```sh
pnpm --filter @wowsp/pairing-relay dev        # wrangler dev on :8787
```

Point the app at it with the undocumented override
(`WOWSP_RELAY_URL=ws://127.0.0.1:8787`, see
`packages/app/tauri/src/commands/gateway/urls.rs`).

Rust-side checks (no Cloudflare account needed):

```sh
cargo test -p relay-core                            # host unit tests
cargo check --target wasm32-unknown-unknown         # both crates, wasm
just check-relay                                    # both, from repo root
```

## Self-hosting the gateway

The battle-push namespace (`/gateway/*`, mobile-service wave) is
first-class self-hostable: **the same wasm build** this package ships
also serves a private instance — a legion commander can offer phone
battle-push as a member benefit without touching the official node. The
step-by-step operations guide (prerequisites, dashboard walkthroughs,
phone-side custom domain entry) lives at
`docs/en/guides/self-host-gateway.md` (+ `zh-CN` and the other locales);
this section is the package-side map.

- **Template** — [`wrangler.selfhost.toml.example`](wrangler.selfhost.toml.example)
  is the tracked template. The desktop app's **self-host wizard**
  (settings ▸ connection ▸ self-host) substitutes it and deploys;
  doing it by hand works the same way: copy the file, replace the two
  loud placeholder tokens and deploy:

  | Token | Replace with |
  | --- | --- |
  | `GATEWAY_EXAMPLE_INVALID` (routes pattern) | your custom domain — a hostname in a Cloudflare zone of the logged-in account (wrangler creates the custom domain + DNS record) |
  | `GATEWAY_KV_ID_EXAMPLE_INVALID` (KV id) | the 32-hex id from `npx wrangler kv namespace create GATEWAY_KV` |

  An unsubstituted deploy fails loudly on purpose. The generated file
  (`wrangler.selfhost.toml` / the wizard's `wrangler.selfhost.local.toml`)
  is gitignored — account ids never land in the tree.

- **What a self-host serves** — `/gateway/*` only: `health`,
  `session`, `pub`, `sub`. No site assets, no R2, no crons, no feedback
  vars; the DO migration chain is the same v1→v4 the official node runs
  (a fresh install applies the tags in order). The battle-snapshot KV
  mirror (`battle:<route>`, TTL 1 h) is fire-and-forget — a missing or
  capped namespace degrades cold-start snapshots, never the live path.

- **Secrets (all optional)** — an ungated node mints session tickets
  freely (fine for a private legion node). To gate it:
  - *Turnstile*: set the `GATEWAY_TURNSTILE_SITEKEY` var +
    `npx wrangler secret put GATEWAY_TURNSTILE_SECRET`. **The widget's
    hostname allowlist must cover the origins your CLIENTS run in** —
    `tauri.localhost` (Windows desktop webview), `asset.localhost`
    (Android) and `localhost` (wrangler dev) — not your server's
    hostname. A missing allowlist entry is the #1 "captcha always
    fails" misconfiguration.
  - *Password*: `npx wrangler secret put GATEWAY_PASSWORD`
    (constant-time compare; 5 failures within a minute locks the source
    IP for 5 minutes). Absent ⇒ off.
  - *Notice*: the `GATEWAY_NOTICE` var rides `/gateway/health`.

- **Verify** — `curl https://<your-domain>/gateway/health` must answer
  the gateway document (`{"gateway":"v1",...}`); then enter
  `https://<your-domain>/gateway/` as the route entry on the phone
  (and/or desktop). The official deployment's widget already carries
  the app-webview hostnames; your own widget needs them added by you.

## Cloudflare facts this design is built on

- **WebSockets on every plan** — outbound and inbound WebSocket support
  is available on all Workers plans, including Free.
  Source: developers.cloudflare.com/workers/runtime-apis/websockets/ and
  the Workers pricing page.
- **~100 s proxy idle cutoff** — proxied connections without traffic are
  dropped after roughly 100 s, so the gateway-push sockets send keepalive
  text frames every 30 s (see `crates/relay-core/src/gateway.rs`).
  Source: developers.cloudflare.com/workers/platform/limits/ (WebSockets).
- **Durable Objects on Free** — the free plan provisions SQLite-backed
  DO classes ONLY (no KV-backed classes), with 100 000 DO requests/day,
  ~13 000 GB-s duration/day, 5 M row reads + 100 k row writes/day, and
  5 GB storage per account. Sources:
  developers.cloudflare.com/durable-objects/platform/pricing/ and the
  Workers pricing page.
- **No hard duration cap while active** — DO duration is not capped by a
  per-invocation wall clock while the object stays active with I/O in
  flight (an open WebSocket counts); SQLite-backed duration billing only
  accrues while the object is actually running.
- **~6 simultaneous outbound connections per invocation** — a Worker is
  limited to about 6 connections awaiting response headers at once; the
  siteverify round trip dials at most one at a time.

## Caveats

- **Trust (gateway push)**: the worker's operator sees every route's
  pub/sub traffic. This is why the official endpoint is a first-party
  deployment — self-hosted nodes are the supported escape hatch
  (see the self-hosting section above and docs/en/guides/
  self-host-gateway.md).
- **Eviction**: a DO eviction mid-battle fails that socket (the app
  surfaces it and resubscribes — retry).

## Repository integration

- `packages/pairing-relay` is its OWN Cargo workspace (the repo root
  `Cargo.toml` `exclude`s it) with its own tracked `Cargo.lock`, so
  the wasm/worker dependency tree never touches the app crates' builds.
- `just check-relay` (repo root) runs both the host tests and the
  wasm32 check.
- The Rust clients of the live namespace (desktop publisher + phone
  subscriber, plus the URL/WS helpers) live in
  `packages/app/tauri/src/commands/gateway/`.
- No TypeScript sources remain in this package (the `typecheck` script is
  gone with them; `pnpm -r typecheck` skips this package naturally).
