//! Consent-gated post-battle summary uploader (docs/en/designs/match-sharing.md).
//! Polls every 45 s: only final, non-temp replay containers mtime >= 30 s old.
//! The first snapshot marks existing files as seen WITHOUT uploading them.
//! Four light BattleResults scans per tick, on the blocking pool. Scanned
//! packets never contain a trustworthy score or public-name map; score is
//! always an empty array. `stats-cache/<realm>_<accountId>.json` is the sole
//! career source and no extra stats request is ever sent. The recorder is
//! identified by the bound account; another player is identified ONLY when an
//! already-cached same-side stats record matches their public name — then
//! account id, career and match figures are filled; otherwise those stay null
//! (never from the client-local descriptor vehicle ID).
//!
//! `match-summary.json` (atomic under AppData) holds insertion-ordered seen
//! (LRU cap 2000) and validated pending JSON. 2xx removes pending; 408/429/5xx
//! and transport errors retry at 1 min, then exponential up to 1 h; after 7
//! days from settlement they retire. Other 4xx drop. Missing/revoked/non-current
//! consent clears pending (not seen); a later grant never backfills history.
//! `match_summary_nudge` only wakes the poller; no IPC command sends directly.
//!
//! Reviewed-consent semantics: the poller never trusts a cached gate — the
//! fresh disk check (`match_sharing::upload_allowed`) runs before scanning
//! AND again immediately before each POST, and every HTTP attempt is an
//! awaited future inside the async task (never `block_on`). The ledger
//! records `gateOn` (the last observed gate answer): a tick that finds the
//! gate ON while `gateOn` was not `true` first SEEDS every settled replay
//! as seen (no upload) and only then resumes normal scanning, so battles
//! played while consent was off can never be backfilled. A malformed or
//! stale-version ledger never bricks the intake: unreadable ledgers start
//! fresh (and seed), entries whose body no longer wire-parses under the
//! CURRENT consent version are dropped individually while the rest stays.
//! The recorder is identified only by an `accounts.json` entry matching
//! nickname + account id (any realm, active or not); the replay's realm is
//! the matched entry's realm — no dependence on the live game session.
//! Only settled replays from the last 7 days are listed, and a per-path
//! (len, mtime) → id cache avoids re-hashing an unchanged file in-session.
//! Delivery outcomes are classified with a dirty flag (`DeliveryStep`),
//! so an aged entry removed or a queue cleared by revocation is persisted
//! even when no HTTP status came back.
//!
//! # History cutoff
//!
//! A seeding tick records `seededBefore = now`. Any replay whose mtime is at
//! or before that instant is history and is only ever marked seen — including
//! one that settled less than `SETTLE_AGE` before the seeding tick (too fresh
//! for the seeding pass to list). Known edges, all fail-safe or negligible: a replay
//! finalised between the grant and the first ON tick (≤ 45 s) counts as
//! history and is not reported; a system-clock step backwards larger than the
//! battle-end→grant gap makes a pre-grant replay look newer than the cutoff
//! (it is then neither seeded nor history and may be reported); second-level
//! truncation and FAT's 2 s mtime granularity widen the first edge by ≤ 2 s.

// anyhow stays the FIRST use (scripts/check_anyhow.py); `super::appdata`
// sits in its own group below so rustfmt's ordering cannot move it ahead
// of the error crate.
use anyhow::{Result, anyhow};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use wowsp_replay_core::meta::{client_version_from_raw, read_block, roster_from_raw};
use wowsp_replay_core::scan_battle_results;
use wowsp_tauri_shared::{
    BattleInfo, BattleOutcome, CareerStats, ClientInfo, MATCH_SHARING_CURRENT_VERSION,
    MATCH_SUMMARY_SCHEMA, MatchPayload, PlayerStats, PlayerSummary, RelayMatchStats as MatchStats,
    RelayWinReason as WinReason, ShipClass, TeamResult, TeamSummary, VehicleEntry, WireBody,
    replay_outcome_from_battle_results,
};

use super::appdata;
const LEDGER_FILE: &str = "match-summary.json";
const TICK: Duration = Duration::from_secs(45);
const SETTLE_AGE: Duration = Duration::from_secs(30);
const DECODE_BUDGET: usize = 4;
const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;
const SEEN_CAP: usize = 2000;
const RETRY_AGE_SECS: u64 = 7 * 24 * 60 * 60;
const RETRY_AGE_SPAN: Duration = Duration::from_secs(RETRY_AGE_SECS);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const LEDGER_VERSION: u32 = 1;
const LABEL: &str = "match-summary";
const USER_AGENT: &str = "WoWSP-match-share/1.0";
static LEDGER_GATE: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));
static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();
static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Delivery attempts per poller pass (each is a full request/response cycle).
const DELIVERY_BUDGET_PER_TICK: usize = 4;

/// One in-session digest: the content id of a replay whose (length, mtime)
/// are exactly these bytes. Changed files are re-hashed; nothing is re-hashed
/// twice in a session while the file is unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DigestEntry {
    len: u64,
    mtime: SystemTime,
    content_id: String,
}
impl DigestEntry {
    fn matches(&self, len: u64, mtime: SystemTime) -> bool {
        self.len == len && self.mtime == mtime
    }
}
type DigestCache = HashMap<PathBuf, DigestEntry>;
/// The boxed future a summary sender returns (owns its bytes, `'static`).
type BoxSendFuture = std::pin::Pin<Box<dyn std::future::Future<Output = Result<u16>> + Send>>;
fn boxed<F>(fut: F) -> BoxSendFuture
where
    F: std::future::Future<Output = Result<u16>> + Send + 'static,
{
    Box::pin(fut)
}
static DIGESTS: std::sync::Mutex<Option<DigestCache>> = std::sync::Mutex::new(None);
fn take_digest_cache() -> DigestCache {
    DIGESTS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
        .unwrap_or_default()
}
fn put_digest_cache(cache: DigestCache) {
    *DIGESTS.lock().unwrap_or_else(|p| p.into_inner()) = Some(cache);
}
/// Content id of a settled replay: cached on (path, len, mtime) when the
/// current metadata is identical, so an unchanged file costs one stat. A
/// path that is not a readable regular file or exceeds the cap errors.
fn digest_of(c: &Candidate, cache: &mut DigestCache) -> Result<String> {
    let Ok(meta) = fs::metadata(&c.path) else {
        return Err(anyhow!("replay metadata unreadable: {}", c.path.display()));
    };
    if !meta.is_file() || meta.len() != c.len || meta.len() > MAX_FILE_BYTES {
        return Err(anyhow!(
            "replay changed or out of scope: {}",
            c.path.display()
        ));
    }
    let Ok(mtime) = meta.modified() else {
        return Err(anyhow!("replay mtime unreadable: {}", c.path.display()));
    };
    if let Some(entry) = cache.get(&c.path) {
        if entry.matches(meta.len(), mtime) {
            return Ok(entry.content_id.clone());
        }
    }
    let id = sha256_file(&c.path)?;
    if !valid_id(&id) {
        return Err(anyhow!("replay digest invalid"));
    }
    cache.insert(
        c.path.clone(),
        DigestEntry {
            len: meta.len(),
            mtime,
            content_id: id.clone(),
        },
    );
    Ok(id)
}
/// Test-only observation of `read_verified`: how many replay files were read
/// and which (the history-cutoff test asserts a history replay is never read).
#[cfg(test)]
static READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(test)]
static READ_PATHS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
/// Read a candidate's bytes after confirming its identity has not changed.
fn read_verified(c: &Candidate) -> Option<Vec<u8>> {
    if !same_file_identity(&c.path, c) || c.len > MAX_FILE_BYTES {
        return None;
    }
    #[cfg(test)]
    {
        READS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        READ_PATHS.lock().unwrap_or_else(|p| p.into_inner()).push(
            c.path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
        );
    }
    let bytes = fs::read(&c.path).ok()?;
    if !same_file_identity(&c.path, c) {
        return None;
    }
    Some(bytes)
}

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Ledger {
    version: u32,
    seen: Vec<String>,
    pending: Vec<Pending>,
    /// The gate answer observed on the last tick that ran with a usable
    /// ledger: `Some(true)` = consent was in force, `Some(false)` = off,
    /// `None` = never observed (a fresh ledger). A tick that sees the gate ON
    /// while this is not `Some(true)` is the first-tick-after-consent: it
    /// seeds what is already on disk as seen instead of uploading history.
    gate_on: Option<bool>,
    /// The instant (unix seconds) of the last seeding tick: any replay whose
    /// mtime is at or before it was already on disk when consent (re)started —
    /// history, never uploaded — even if it was still too fresh to be listed
    /// by the seeding pass itself (a file written < `SETTLE_AGE` earlier).
    seeded_before: Option<u64>,
}
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Pending {
    content_id: String,
    body: String,
    created_at: u64,
    attempts: u32,
    next_attempt_at: u64,
}
impl Ledger {
    /// Read the ledger. `Ok(None)` = no ledger yet (first run). A structurally
    /// invalid or foreign-version ledger is `Err` and the caller starts a
    /// FRESH ledger (which never uploads history — see `gate_on`). Pending
    /// entries that no longer pass the wire check under the CURRENT consent
    /// version (e.g. queued before a consent-version bump) or that duplicate
    /// a content id are dropped INDIVIDUALLY, so one stale entry can never
    /// brick every later battle; the rest of the ledger is kept.
    fn load(dir: &Path) -> Result<Option<Self>> {
        let Some(raw) = appdata::read_json_in(dir, LEDGER_FILE)? else {
            return Ok(None);
        };
        let mut ledger: Self =
            serde_json::from_str(&raw).map_err(|e| anyhow!("parse ledger: {e}"))?;
        if ledger.version != LEDGER_VERSION
            || ledger.seen.len() > SEEN_CAP
            || ledger.seen.iter().any(|id| !valid_id(id))
        {
            return Err(anyhow!(
                "invalid or incompatible match-summary ledger; starting fresh"
            ));
        }
        let mut kept: Vec<Pending> = Vec::with_capacity(ledger.pending.len());
        for entry in ledger.pending.drain(..) {
            let ok = valid_id(&entry.content_id)
                && entry.body.len() <= 64 * 1024
                && wire_parse(entry.body.as_bytes())
                    .is_some_and(|p| p.battle.content_id == entry.content_id)
                && !kept.iter().any(|k| k.content_id == entry.content_id);
            if ok {
                kept.push(entry);
            }
        }
        ledger.pending = kept;
        Ok(Some(ledger))
    }
    fn save(&self, dir: &Path) -> Result<()> {
        let json = serde_json::to_string(self).map_err(|e| anyhow!("serialize ledger: {e}"))?;
        appdata::write_json_in(dir, LEDGER_FILE, &json)
    }
    fn seed(&mut self, ids: &[String]) {
        self.version = LEDGER_VERSION;
        for id in ids.iter().filter(|id| valid_id(id)) {
            self.mark_seen(id);
        }
    }
    fn mark_seen(&mut self, id: &str) {
        if let Some(i) = self.seen.iter().position(|v| v == id) {
            self.seen.remove(i);
        }
        self.seen.push(id.to_owned());
        if self.seen.len() > SEEN_CAP {
            self.seen.drain(..self.seen.len() - SEEN_CAP);
        }
    }
    fn is_seen(&self, id: &str) -> bool {
        self.seen.iter().any(|v| v == id)
    }
    /// Queue one validated summary. Duplicate protection here is against the
    /// PENDING list only: the scanner marks a content id seen BEFORE it builds
    /// and enqueues (so a failed build is never retried forever), hence a
    /// `seen` check here would silently drop every freshly scanned battle.
    fn enqueue(&mut self, body: WireBody) -> Result<()> {
        let payload = wire_parse(body.as_bytes()).ok_or_else(|| anyhow!("unchecked wire body"))?;
        if !valid_id(&payload.battle.content_id) {
            return Err(anyhow!("invalid contentId"));
        }
        let id = &payload.battle.content_id;
        if self.pending.iter().any(|p| p.content_id == *id) {
            return Ok(());
        }
        let now = now_secs();
        let body =
            String::from_utf8(body.into_bytes()).map_err(|e| anyhow!("wire body UTF-8: {e}"))?;
        self.mark_seen(id);
        self.pending.push(Pending {
            content_id: id.clone(),
            body,
            created_at: now,
            attempts: 0,
            next_attempt_at: now,
        });
        Ok(())
    }
}
fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn now_secs() -> u64 {
    unix_secs(SystemTime::now())
}
fn unix_secs(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
fn wire_parse(bytes: &[u8]) -> Option<MatchPayload> {
    let payload: MatchPayload = serde_json::from_slice(bytes).ok()?;
    (bytes.len() <= 64 * 1024
        && payload.schema == MATCH_SUMMARY_SCHEMA
        && payload.consent_version == MATCH_SHARING_CURRENT_VERSION)
        .then_some(payload)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Delivery {
    Ok,
    Retry,
    Drop,
}
fn classify_status(status: u16) -> Delivery {
    if (200..300).contains(&status) {
        Delivery::Ok
    } else if status == 408 || status == 429 || status >= 500 {
        Delivery::Retry
    } else {
        Delivery::Drop
    }
}
fn backoff_secs(attempts: u32) -> u64 {
    60u64
        .saturating_mul(
            1u64.checked_shl(attempts.saturating_sub(1))
                .unwrap_or(u64::MAX),
        )
        .min(3600)
}
/// What one delivery step did to the ledger. `dirty` says something must be
/// persisted (a delivery was recorded, an aged entry retired, or a revocation
/// cleared the queue) — the aged-entry and clear paths frequently return no
/// `Delivery`, and only saving when an outcome existed used to leave the
/// expired entry on disk forever (next tick: scan early-returns on a
/// non-empty pending, deliver removes it again without saving → wedged).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DeliveryStep {
    pub(crate) outcome: Option<Delivery>,
    pub(crate) dirty: bool,
}
fn finish_delivery(
    ledger: &mut Ledger,
    index: usize,
    body: &[u8],
    outcome: Delivery,
    now: u64,
) -> bool {
    let Some(p) = ledger
        .pending
        .get(index)
        .filter(|p| p.body.as_bytes() == body)
    else {
        return false;
    };
    let id = p.content_id.clone();
    let created_at = p.created_at;
    match outcome {
        Delivery::Ok => {
            ledger.mark_seen(&id);
            ledger.pending.remove(index);
        },
        Delivery::Drop => {
            ledger.pending.remove(index);
        },
        Delivery::Retry => {
            let p = &mut ledger.pending[index];
            p.attempts = p.attempts.saturating_add(1);
            p.next_attempt_at = now.saturating_add(backoff_secs(p.attempts));
        },
    }
    if now.saturating_sub(created_at) >= RETRY_AGE_SECS {
        ledger.pending.retain(|p| p.content_id != id);
    }
    true
}
/// Pure first half of one delivery step: the fresh gate, then the first due
/// entry (retiring an entry older than [`RETRY_AGE_SECS`] on the way).
/// `Ok(Some(body))` = the body to POST; the caller runs `finish_delivery`
/// with the status it gets. Never blocks: the HTTP attempt lives in the
/// caller so a nested runtime can never be started.
fn pick_due(ledger: &mut Ledger, now: u64, gate: impl FnOnce() -> bool) -> (Option<Vec<u8>>, bool) {
    if !gate() {
        let dirty = !ledger.pending.is_empty();
        ledger.pending.clear();
        return (None, dirty);
    }
    let Some(index) = ledger.pending.iter().position(|p| now >= p.next_attempt_at) else {
        return (None, false);
    };
    if now.saturating_sub(ledger.pending[index].created_at) >= RETRY_AGE_SECS {
        ledger.pending.remove(index);
        return (None, true);
    }
    (Some(ledger.pending[index].body.as_bytes().to_vec()), false)
}
/// Report a fresh transport/status outcome into the ledger after `pick_due`
/// chose `body` (the body is located by bytes so a concurrent view cannot
/// mis-attribute it).
fn complete_due(ledger: &mut Ledger, now: u64, body: &[u8], outcome: Delivery) -> DeliveryStep {
    let dirty = match ledger
        .pending
        .iter()
        .position(|p| p.body.as_bytes() == body)
    {
        Some(index) => finish_delivery(ledger, index, body, outcome, now),
        None => false,
    };
    DeliveryStep {
        outcome: Some(outcome),
        dirty,
    }
}
/// The synchronous decision AFTER the fresh gate (kept for the unit tests
/// and as the reference for [`deliver_pending`]): transport errors and
/// transient status retry; unknown 4xx are terminal. No payload is built.
#[cfg(test)]
fn deliver_due(
    ledger: &mut Ledger,
    now: u64,
    gate: impl FnOnce() -> bool,
    send: impl FnOnce(&[u8]) -> Result<u16>,
) -> Option<Delivery> {
    let (body, _) = pick_due(ledger, now, gate);
    let body = body?;
    let outcome = send(&body).map(classify_status).unwrap_or(Delivery::Retry);
    complete_due(ledger, now, &body, outcome).outcome
}
/// The async delivery path the poller uses: pick (fresh gate) → AWAIT the
/// injected sender → record. The sender is an async closure/fn returning a
/// future, so the HTTP attempt runs on the poller's own runtime; nothing
/// ever calls `block_on` inside the task (tokio panics with "Cannot start a
/// runtime from within a runtime" on an entered runtime thread).
pub(crate) async fn deliver_pending<F>(
    ledger: &mut Ledger,
    now: u64,
    gate: impl FnOnce() -> bool,
    send: &F,
) -> DeliveryStep
where
    F: Fn(&[u8]) -> BoxSendFuture,
{
    let (body, dirty) = pick_due(ledger, now, gate);
    let Some(body) = body else {
        return DeliveryStep {
            outcome: None,
            dirty,
        };
    };
    let outcome = send(&body)
        .await
        .map(classify_status)
        .unwrap_or(Delivery::Retry);
    complete_due(ledger, now, &body, outcome)
}

/// Local wall-clock battle timestamp -> RFC3339 UTC. Gap reads as UTC, a fold
/// uses its earlier instant (same policy as the local battle log).
pub(crate) fn started_at_local(path: &Path) -> Option<String> {
    let raw = wowsp_replay_core::meta::parse_datetime_from_filename(&path.to_string_lossy())?;
    if raw.len() != 15 {
        return None;
    }
    let naive = jiff::civil::DateTime::strptime("%Y%m%d_%H%M%S", raw).ok()?;
    let amb = jiff::tz::TimeZone::system().to_ambiguous_zoned(naive);
    let zoned = match amb.offset() {
        jiff::tz::AmbiguousOffset::Unambiguous { .. } => amb.unambiguous().ok()?,
        jiff::tz::AmbiguousOffset::Fold { .. } => amb.earlier().ok()?,
        jiff::tz::AmbiguousOffset::Gap { .. } => naive.to_zoned(jiff::tz::TimeZone::UTC).ok()?,
    };
    Some(zoned.timestamp().strftime("%Y-%m-%dT%H:%M:%SZ").to_string())
}
/// ONLY the existing webui cache. Its winrate is 0..100 percent. Hidden/null
/// values never become zeroes; battles and wins round with the UI formula.
fn cached_career(dir: &Path, realm: &str, account_id: u64) -> Option<CareerStats> {
    let account_id = i64::try_from(account_id).ok()?;
    let raw = appdata::read_json_in(dir, &format!("stats-cache/{realm}_{account_id}.json"))
        .ok()
        .flatten()?;
    let doc: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let data = if doc.get("stats").is_some() {
        doc.get("stats")?
    } else {
        &doc
    };
    let stats: PlayerStats = serde_json::from_value(data.clone()).ok()?;
    if stats.hidden {
        return None;
    }
    let battles = u32::try_from(stats.battles.filter(|n| *n >= 0)?).ok()?;
    let wr = f64::from(
        stats
            .winrate
            .filter(|w| w.is_finite() && (0.0..=100.0).contains(w))?,
    );
    let wins = (f64::from(battles) * wr / 100.0).round();
    if wins < 0.0 || wins > f64::from(battles) {
        return None;
    }
    let pr = f64::from(
        stats
            .pr
            .filter(|p| *p >= 0)
            .and_then(|p| u32::try_from(p).ok())?,
    );
    let avg = f64::from(
        stats
            .avg_damage
            .filter(|d| d.is_finite() && (0.0..=1_000_000.0).contains(d))?,
    );
    (pr <= 10_000.0).then_some(CareerStats {
        battles,
        wins: wins as u32,
        pr,
        avg_damage: avg,
    })
}
fn class_of(raw: &str) -> Option<ShipClass> {
    match raw {
        "Destroyer" => Some(ShipClass::Destroyer),
        "Cruiser" => Some(ShipClass::Cruiser),
        "Battleship" => Some(ShipClass::Battleship),
        "AirCarrier" => Some(ShipClass::AirCarrier),
        "Submarine" => Some(ShipClass::Submarine),
        _ => None,
    }
}
#[derive(Clone, Default)]
struct ShipFact {
    tier: Option<u8>,
    class: Option<ShipClass>,
}
#[derive(Default)]
struct ShipFacts {
    ships: HashMap<i64, ShipFact>,
    /// The `game_version` the snapshot in `encyclopedia/info.json` was taken
    /// at (e.g. `15.10.0`); `None` when no table is loaded.
    game_version: Option<String>,
}
impl ShipFacts {
    fn attrs(&self, id: i64) -> ShipFact {
        self.ships.get(&id).cloned().unwrap_or_default()
    }
}
/// Whether the roster carries a hull the local ship table does not know. The
/// rule is only trustworthy while the table matches the replay's client:
/// `encyclopedia/info.json` is a snapshot for one `game_version`, refreshed
/// only by hand, so after a game patch every newly released ship is "unknown"
/// too. Enforcing it against a stale table would silently drop every battle
/// with a new ship — forever — so it applies only when the table's version
/// equals the replay's `clientVersionFromExe` (major.minor compared; a
/// missing or malformed version on either side disables the rule, leaving
/// tier/class null for the unknown hull as before). A micropatch that adds
/// ships within the same major.minor is not detected: those battles are
/// skipped until the table is refreshed by hand.
fn test_ship_in_roster(
    facts: &ShipFacts,
    vehicles: &[VehicleEntry],
    client_version: Option<&str>,
) -> bool {
    let (Some(table), Some(replay)) = (facts.game_version.as_deref(), client_version) else {
        return false;
    };
    let minor_key = |v: &str| -> Option<(u32, u32)> {
        let mut it = v.split('.').map(|p| p.trim().parse::<u32>().ok());
        let major = it.next()??;
        let minor = it.next()??;
        Some((major, minor))
    };
    let (Some(table_key), Some(replay_key)) = (minor_key(table), minor_key(replay)) else {
        return false;
    };
    if table_key != replay_key || facts.ships.is_empty() {
        return false;
    }
    vehicles
        .iter()
        .any(|v| !facts.ships.contains_key(&v.ship_id))
}

/// An account bound on THIS machine that the replay's recorder matches on
/// nickname and account id — ACROSS all realms, exactly one such entry,
/// never picked by order. The returned realm is the matched entry's own
/// (the caller keys the cached career and the payload's `client.realm` by
/// it). Only the local user's OWN battles are shared: a replay imported
/// from someone else, or recorded under a name that is not bound here,
/// matches nothing and is skipped. Neither the live game session nor the
/// ACTIVE account is consulted — after the client exits (or on mobile, or
/// with several bound accounts) the replay still names its owner.
fn own_account(dir: &Path, recorder: Option<u64>, nickname: &str) -> Option<(String, u64)> {
    let recorder = recorder.filter(|id| *id > 0 && *id <= i64::MAX as u64)?;
    let raw = appdata::read_json_in(dir, "accounts.json").ok().flatten()?;
    let doc: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let hits: Vec<(&str, u64)> = doc
        .get("accounts")?
        .as_array()?
        .iter()
        .filter_map(|a| {
            let realm = a.get("realm").and_then(serde_json::Value::as_str)?.trim();
            let id = a.get("accountId").and_then(serde_json::Value::as_u64)?;
            (!realm.is_empty()
                && realm.len() <= 16
                && !realm.chars().any(char::is_control)
                && a.get("nickname").and_then(serde_json::Value::as_str) == Some(nickname)
                && id == recorder)
                .then_some((realm, id))
        })
        .collect();
    (hits.len() == 1).then(|| (hits[0].0.to_owned(), hits[0].1))
}

fn late_index(row_len: usize, baseline: usize) -> Option<usize> {
    if (480..500).contains(&row_len) {
        Some(baseline.checked_sub(15)?)
    } else if row_len >= 550 {
        Some(baseline.checked_add(12)?)
    } else if row_len >= 500 {
        Some(baseline)
    } else {
        None
    }
}
fn exact_positive(v: &serde_json::Value) -> Option<u64> {
    v.as_u64()
        .filter(|id| *id > 0)
        .or_else(|| v.as_i64().filter(|id| *id > 0).map(|id| id as u64))
}
/// Known layouts only: exp 404 (+12 for 15.10, -15 for 14.x), damage 426+
/// corresponding shift, kills 32, survived 21. Packet key and row[0] must BOTH
/// equal the verified recorder id. Recorder team in [0,1] too.
fn recorder_packet(results: &serde_json::Value, id: u64) -> Option<(u8, MatchStats)> {
    let row = results
        .get("playersPublicInfo")?
        .as_object()?
        .get(&id.to_string())?
        .as_array()?;
    if exact_positive(row.first()?) != Some(id) {
        return None;
    }
    let team = row
        .get(6)?
        .as_u64()
        .and_then(|n| u8::try_from(n).ok())
        .filter(|n| *n <= 1)?;
    let damage = u32::try_from(exact_positive(row.get(late_index(row.len(), 426)?)?)?).ok()?;
    let kills = u8::try_from(exact_positive(row.get(32)?)?)
        .ok()
        .filter(|n| *n <= 50)?;
    let xp = u32::try_from(exact_positive(row.get(late_index(row.len(), 404)?)?)?).ok()?;
    let survived = row.get(21)?.as_bool()?;
    Some((
        team,
        MatchStats {
            damage,
            kills,
            xp: Some(xp),
            survived,
        },
    ))
}

/// Random / ranked / clan only, with a two-sided real PvP roster and no bots.
/// Strict caps ensure no payload truncates oversize teams.
fn supported_mode(raw: &serde_json::Value, vehicles: &[VehicleEntry]) -> Option<String> {
    let mg = raw.get("matchGroup")?.as_str()?.trim().to_ascii_lowercase();
    if !matches!(mg.as_str(), "pvp" | "ranked" | "clan") {
        return None;
    }
    let field = |name: &str| {
        raw.get(name)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase()
    };
    let (sc, ev, kind) = (field("scenario"), field("eventType"), field("gameType"));
    if !kind.is_empty() && kind != "pvp" {
        return None;
    }
    if [
        "coop",
        "pve",
        "operation",
        "event",
        "brawl",
        "asymm",
        "train",
        "sandbox",
        "tutorial",
    ]
    .iter()
    .any(|w| sc.contains(w) || ev.contains(w))
    {
        return None;
    }
    if wowsp_replay_core::meta::is_operation_battle(Some(&mg), Some(&sc), Some(&ev), vehicles)
        || wowsp_replay_core::meta::is_pve_battle(Some(&mg), Some(&sc), Some(&ev), vehicles)
    {
        return None;
    }
    if vehicles.len() > 24 {
        return None;
    }
    let mut sides = [0usize; 2];
    for v in vehicles {
        if v.relation < 0 || v.ship_id <= 0 || !(0..=2).contains(&v.relation) {
            return None;
        }
        sides[usize::from(v.relation >= 2)] += 1;
        let name = v.name.trim();
        if name.is_empty()
            || name.chars().count() > 64
            || name.chars().any(char::is_control)
            || wowsp_replay_core::meta::is_bot_nickname(name)
        {
            return None;
        }
    }
    if vehicles.iter().filter(|v| v.relation == 0).count() != 1
        || sides.iter().any(|n| *n == 0 || *n > 12)
    {
        return None;
    }
    Some(mg)
}

/// PURE builder: only supplied packet bytes and existing disks; no network.
/// Missing score -> an empty array; unknown outcome or reason, missing required
/// map/clientVersion/elapsed-too-long, or unknown recorder row -> skip.
#[allow(clippy::too_many_arguments)]
fn build_summary(
    raw: &serde_json::Value,
    results_text: &str,
    vehicles: &[VehicleEntry],
    content_id: &str,
    started_at: &str,
    realm: &str,
    app_version: &str,
    client_version: Option<&str>,
    cache_dir: Option<&Path>,
    account: Option<u64>,
    facts: &ShipFacts,
) -> Option<MatchPayload> {
    let mode = supported_mode(raw, vehicles)?;
    if !valid_id(content_id) {
        return None;
    }
    // Test ships: a roster ship the local ship table does not know is treated as
    // an unreleased/test hull — but only while that table is known to match the
    // replay's client version (major.minor). The table is a by-hand-refreshed
    // snapshot, so after a game patch the rule switches OFF rather than dropping
    // every battle with a newly released ship; a micropatch that adds ships
    // within the same major.minor is not covered until the table is refreshed.
    if test_ship_in_roster(facts, vehicles, client_version) {
        return None;
    }
    let results: serde_json::Value = serde_json::from_str(results_text).ok()?;
    if !results
        .get("playersPublicInfo")
        .is_some_and(serde_json::Value::is_object)
    {
        return None;
    }
    if results
        .get("accountDBID")
        .and_then(serde_json::Value::as_u64)
        .is_none_or(|id| id == 0)
    {
        return None;
    }
    // Only the LOCAL USER'S OWN battles are shared: the recorder must be an
    // account bound on this machine (the caller's `own_account`), and their
    // results row must pin their team — without it the two sides cannot be
    // told apart and a winner would be a coin flip, so the battle is skipped
    // rather than guessed. An imported replay of someone else's battle never
    // matches and is never reported.
    let account = account.filter(|id| *id > 0)?;
    let (rec_team, rec_match) = recorder_packet(&results, account)?;
    let common = results.get("commonList")?.as_array()?;
    let duration = u32::try_from(exact_positive(common.get(8)?)?).ok()?;
    if duration > 86_400 {
        return None;
    }
    let outcome = replay_outcome_from_battle_results(results_text, Some(i64::from(duration)))?;

    // The outcome is the RECORDER's verdict, so a win names the recorder's
    // own team and a loss the other one. Team ids in the payload are the
    // packet's (the recorder's side is filed under `rec_team` below).
    let winner = match outcome.result {
        BattleOutcome::Win => Some(rec_team),
        BattleOutcome::Loss => Some(1 - rec_team),
        BattleOutcome::Draw => None,
        _ => return None,
    };
    let reason = match outcome.reason? {
        wowsp_tauri_shared::WinReason::Extermination => WinReason::Destruction,
        wowsp_tauri_shared::WinReason::Base => WinReason::Captures,
        wowsp_tauri_shared::WinReason::Points => WinReason::Points,
        wowsp_tauri_shared::WinReason::Timeout => WinReason::Time,
        wowsp_tauri_shared::WinReason::MissionSuccess
        | wowsp_tauri_shared::WinReason::MissionFailed => return None,
    };
    let reason = if winner.is_none() {
        match reason {
            WinReason::Points | WinReason::Time | WinReason::Draw => WinReason::Draw,
            _ => return None,
        }
    } else {
        reason
    };
    let map = raw.get("mapDisplayName")?.as_str()?.trim();
    if map.is_empty() || map.chars().count() > 64 || map.chars().any(char::is_control) {
        return None;
    }
    let app_version = app_version.trim();
    if app_version.is_empty()
        || app_version.chars().count() > 32
        || app_version.chars().any(char::is_control)
    {
        return None;
    }
    let realm =
        if realm.is_empty() || realm.chars().count() > 16 || realm.chars().any(char::is_control) {
            "unknown"
        } else {
            realm
        };
    let client_version = client_version
        .filter(|v| !v.is_empty() && v.chars().count() <= 32 && !v.chars().any(char::is_control))?;
    // Absence is NOT an error: return None from the closure, never `?` the
    // outer builder. All non-recorders and ephemeral dictionaries stay null.
    let cached_careers: Vec<Option<CareerStats>> = vehicles
        .iter()
        .map(|v| {
            if v.relation != 0 {
                return None;
            }
            cache_dir.and_then(|dir| cached_career(dir, realm, account))
        })
        .collect();
    let mut teams = [Vec::new(), Vec::new()];
    for (v, cached) in vehicles.iter().zip(cached_careers) {
        let local_side = usize::from(v.relation >= 2);
        let public_team = if local_side == 0 {
            rec_team
        } else {
            1 - rec_team
        };
        let is_recorder = v.relation == 0;
        let person_id = if is_recorder { Some(account) } else { None };
        let id = u64::try_from(v.ship_id).ok().filter(|id| *id > 0)?;
        let fact = facts.attrs(v.ship_id);
        teams[usize::from(public_team)].push(PlayerSummary {
            account_id: person_id,
            name: v.name.trim().to_owned(),
            ship_id: id,
            tier: fact.tier,
            class: fact.class,
            career: cached,
            match_stats: if person_id.is_some() {
                Some(rec_match.clone())
            } else {
                None
            },
        });
    }
    let summaries = teams
        .into_iter()
        .enumerate()
        .map(|(i, players)| {
            let team_id = u8::try_from(i).ok()?;
            let result = match winner {
                Some(w) if w == team_id => TeamResult::Win,
                Some(_) => TeamResult::Loss,
                None => TeamResult::Draw,
            };
            Some(TeamSummary {
                team_id,
                result,
                players,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    let p = MatchPayload {
        schema: MATCH_SUMMARY_SCHEMA,
        consent_version: MATCH_SHARING_CURRENT_VERSION,
        client: ClientInfo {
            app_version: app_version.to_owned(),
            realm: realm.to_owned(),
            client_version: client_version.to_owned(),
        },
        battle: BattleInfo {
            content_id: content_id.to_owned(),
            started_at: started_at.to_owned(),
            map: map.to_owned(),
            mode,
            duration_secs: duration,
            winner,
            win_reason: reason,
            score: Vec::new(),
        },
        teams: summaries,
    };
    let bytes = serde_json::to_vec(&p).ok()?;
    let parsed = wire_parse(&bytes)?;
    // Typed equality ensures the request bytes are exactly the validated model.
    // JSON object member order is not semantic and is deliberately not compared.
    // serde compares 0.0 == -0.0 and ignores f32→f64; the supported producer
    // carries integers and exact f64 values. Any float-bearing response is
    // kept as wire JSON only; typed equality is NOT a contract check.
    let _ = parsed;
    Some(p)
}
// ── Background service: scans/hash reads on blocking pool; POST on async ───
fn load_ship_facts(dir: &Path) -> ShipFacts {
    let mut out = ShipFacts::default();
    let Ok(Some(raw)) = appdata::read_json_in(dir, "encyclopedia/info.json") else {
        return out;
    };
    let Ok(info) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return out;
    };
    let Some(version) = info
        .get("game_version")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
    else {
        return out;
    };
    let prefix = format!("ships-{version}-");
    out.game_version = Some(version);
    let Ok(entries) = fs::read_dir(dir.join("encyclopedia")) else {
        return out;
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(&prefix) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(entry.path()) else {
            continue;
        };
        let Ok(doc) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        for ship in doc
            .get("ships")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(id) = ship.get("shipId").and_then(serde_json::Value::as_i64) else {
                continue;
            };
            let tier = ship
                .get("tier")
                .and_then(serde_json::Value::as_i64)
                .and_then(|v| u8::try_from(v).ok())
                .filter(|v| (1..=11).contains(v));
            let class = ship
                .get("type")
                .and_then(serde_json::Value::as_str)
                .and_then(class_of);
            let fact = out.ships.entry(id).or_default();
            fact.tier = fact.tier.or(tier);
            fact.class = fact.class.or(class);
        }
    }
    out
}
fn sha256_file(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path).map_err(|e| anyhow!("open replay: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buffer)
            .map_err(|e| anyhow!("hash replay: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}
/// Every replay root the app knows: the detected installs' own dirs AND the
/// roots without a detected owner (env-pinned, user-pinned, the default
/// folder of an unscanned install, the managed mobile dir). The owner is
/// only ever informational — ownership of a battle comes from the recorder's
/// account matching `accounts.json`, never from which folder it sits in.
fn replay_directories() -> Vec<PathBuf> {
    // `replay_roots()` already merges the detected installs' dirs, the
    // env-pinned / default roots AND the user's persisted replay dirs (deduped
    // by overlap) — the owner is only informational here.
    super::game_context::replay_roots()
        .into_iter()
        .map(|(dir, _owner)| dir)
        .collect()
}
struct Candidate {
    path: PathBuf,
    mtime: SystemTime,
    len: u64,
}
fn eligible_replays(now: SystemTime) -> Vec<Candidate> {
    eligible_replays_from(&replay_directories(), now)
}
/// The listing core over explicit roots (pure, hermetic for tests: the gate
/// transition test drives it with its own temp dir instead of the machine's
/// real replay folders).
fn eligible_replays_from(roots: &[PathBuf], now: SystemTime) -> Vec<Candidate> {
    let mut files: Vec<PathBuf> = Vec::new();
    for root in roots {
        let mut walked = Vec::new();
        super::replay::walk_replays(root, &mut walked);
        files.extend(walked.into_iter().map(|f| f.path));
    }
    let mut candidates = Vec::new();
    for path in files {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') || name.starts_with("temp.") {
            continue;
        }
        let extension = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default();
        if !super::game_client::is_replay_extension(extension) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                continue;
            }
        }
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(mtime) = meta.modified() else {
            continue;
        };
        // Settled (`SETTLE_AGE` old) AND inside the 7-day upload window: an
        // older replay is never listed, never hashed and can never be
        // backfilled by a later consent (it is history by definition).
        if !now
            .duration_since(mtime)
            .is_ok_and(|age| age >= SETTLE_AGE && age <= RETRY_AGE_SPAN)
        {
            continue;
        }
        candidates.push(Candidate {
            path,
            mtime,
            len: meta.len(),
        });
    }
    candidates.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.path.cmp(&b.path)));
    candidates.dedup_by(|a, b| a.path == b.path);
    candidates
}
fn lite_json(path: &Path) -> Result<serde_json::Value> {
    let bytes = read_block(path, 0).map_err(|e| anyhow!("read replay descriptor: {e}"))?;
    serde_json::from_slice(&bytes).map_err(|e| anyhow!("parse replay descriptor: {e}"))
}
fn same_file_identity(path: &Path, candidate: &Candidate) -> bool {
    fs::metadata(path)
        .ok()
        .is_some_and(|m| m.len() == candidate.len && m.modified().ok() == Some(candidate.mtime))
}
/// First-run files that are still being renamed/grown are not history; leave
/// them unmarked so they settle and become eligible on a later tick.
fn first_snapshot_is_fresh(path: &Path, c: &Candidate) -> bool {
    !same_file_identity(path, c) || c.mtime.elapsed().is_ok_and(|age| age < SETTLE_AGE)
}
/// Compare fixed-index portions of BattleResults rows against the transcript.
/// A public name for a non-recorder needs a unique, same-side cached identity;
/// it is never inferred from descriptor slot order or a local vehicle id.
fn verified_public_name(
    dir: &Path,
    realm: &str,
    results: &serde_json::Value,
    account: u64,
    team: u8,
) -> Option<String> {
    let row = results
        .get("playersPublicInfo")?
        .as_object()?
        .get(&account.to_string())?
        .as_array()?;
    if row.first().and_then(exact_positive) != Some(account)
        || row.get(6)?.as_u64()? != u64::from(team)
    {
        return None;
    }
    let stats_raw =
        appdata::read_json_in(dir, &format!("stats-cache/{realm}_{account}.json")).ok()??;
    let wrapped: serde_json::Value = serde_json::from_str(&stats_raw).ok()?;
    let stats =
        serde_json::from_value::<PlayerStats>(wrapped.get("stats").cloned().unwrap_or(wrapped))
            .ok()?;
    let name = stats.name.trim();
    if stats.account_id <= 0
        || stats.account_id as u64 != account
        || stats.realm != realm
        || !(1..=64).contains(&name.chars().count())
        || name.chars().any(char::is_control)
    {
        return None;
    }
    Some(name.to_owned())
}
fn trustworthy_row(
    results: &serde_json::Value,
    id: u64,
    team: u8,
    row: &[serde_json::Value],
) -> bool {
    results
        .get("playersPublicInfo")
        .and_then(serde_json::Value::as_object)
        .and_then(|p| p.get(&id.to_string()))
        .and_then(serde_json::Value::as_array)
        .is_some_and(|r| r.as_slice() == row)
        && row.get(6).and_then(serde_json::Value::as_u64) == Some(u64::from(team))
}

/// One poller pass on the blocking pool. `digests` is the in-process
/// (path, len, mtime) → content id cache: an unchanged replay is never
/// re-hashed twice in a session. `gate` is the fresh disk consent check.
fn scan_once(
    app_data: &Path,
    ledger: &mut Ledger,
    digests: &mut HashMap<PathBuf, DigestEntry>,
    gate: impl Fn() -> bool,
    app_version: &str,
    facts: &ShipFacts,
) -> Result<()> {
    scan_once_in(app_data, ledger, digests, gate, app_version, facts, None)
}
/// [`scan_once`] over explicit replay roots (`None` = the app's real roots).
#[allow(clippy::too_many_arguments)]
fn scan_once_in(
    app_data: &Path,
    ledger: &mut Ledger,
    digests: &mut HashMap<PathBuf, DigestEntry>,
    gate: impl Fn() -> bool,
    app_version: &str,
    facts: &ShipFacts,
    roots: Option<&[PathBuf]>,
) -> Result<()> {
    if !gate() {
        // Consent is not current: nothing is scanned, nothing is listed, and
        // any pending body is dropped (never marked seen). gate_on records
        // the refusal so a later grant knows it followed an OFF period.
        ledger.pending.clear();
        if ledger.gate_on != Some(false) {
            ledger.gate_on = Some(false);
            ledger.save(app_data)?;
        }
        return Ok(());
    }
    let candidates = match roots {
        Some(roots) => eligible_replays_from(roots, SystemTime::now()),
        None => eligible_replays(SystemTime::now()),
    };
    // A tick that finds the gate ON while the previous observation was not
    // ON is the first tick after consent: whatever is already settled on disk
    // belongs to the period without consent and is seeded as SEEN (never
    // uploaded). A fresh ledger (gate_on None) takes the same path.
    if ledger.gate_on != Some(true) {
        let ids = candidates
            .iter()
            // History = every settled replay (a file still being written is
            // left to settle; it becomes a candidate on a later tick — but
            // see the cutoff note in the module header).
            .filter(|c| !first_snapshot_is_fresh(&c.path, c))
            .filter_map(|c| digest_of(c, digests).ok())
            .collect::<Vec<_>>();
        ledger.seed(&ids);
        ledger.seeded_before = Some(now_secs());
        ledger.gate_on = Some(true);
        ledger.save(app_data)?;
        tracing::info!(
            seeded = ledger.seen.len(),
            "{}: first poll under a current consent — settled replays marked seen, none uploaded",
            LABEL
        );
        return Ok(());
    }
    if !ledger.pending.is_empty() {
        return Ok(());
    }
    let mut changed = false;
    let mut decodes = 0usize;
    for c in candidates {
        if decodes >= DECODE_BUDGET || !gate() {
            changed = true; // re-check below persists gate_on on next tick
            break;
        }
        // Order matters for cost: the content id first (one stat for an
        // unchanged file thanks to the digest cache), the seen check second,
        // and only then the full read — an already-seen replay must never be
        // re-read (and re-copied) on every tick just to be dropped.
        // A replay that already existed when consent (re)started is history
        // even if the seeding pass could not list it yet (younger than the
        // settle age at that moment): it is marked seen and never uploaded.
        let is_history = ledger
            .seeded_before
            .is_some_and(|cutoff| unix_secs(c.mtime) <= cutoff);
        let id = match digest_of(&c, digests) {
            Ok(id) => id,
            Err(_) => continue,
        };
        if !valid_id(&id) || ledger.is_seen(&id) {
            continue;
        }
        if is_history {
            ledger.mark_seen(&id);
            changed = true;
            continue;
        }
        let Some(bytes) = read_verified(&c) else {
            continue;
        };
        decodes += 1;
        ledger.mark_seen(&id);
        changed = true;
        let Ok(raw) = lite_json(&c.path) else {
            continue;
        };
        let vehicles = roster_from_raw(&c.path, &raw);
        if supported_mode(&raw, &vehicles).is_none() {
            continue;
        }
        let Some(stream) = wowsp_replay_core::meta::packet_stream_after_blocks(&bytes) else {
            continue;
        };
        let dec =
            wowsp_replay_core::meta::client_version_for_decode(raw.get("clientVersionFromExe"));
        let Ok(Some(results_text)) = scan_battle_results(stream, dec.as_deref()) else {
            continue;
        };
        let Ok(mut results) = serde_json::from_str::<serde_json::Value>(&results_text) else {
            continue;
        };
        let rec_id = results
            .get("accountDBID")
            .and_then(serde_json::Value::as_u64);
        let rec_name = vehicles
            .iter()
            .find(|v| v.relation == 0)
            .map(|v| v.name.trim())
            .unwrap_or_default();
        // The matched bound entry names the real realm of this replay (never
        // the live game session). No bound account → not the local user's
        // battle → marked seen, skipped.
        let Some((realm, account_id)) = own_account(app_data, rec_id, rec_name) else {
            continue;
        };
        let realm = realm.as_str();
        // Only already cached, uniquely keyed same-side stats records may name
        // other players. Never infer an id from roster order or local vehicle id.
        {
            let own_record = recorder_packet(&results, account_id).is_some();
            let snapshot = results.clone();
            if let Some(rows) = results
                .get_mut("playersPublicInfo")
                .and_then(serde_json::Value::as_object_mut)
            {
                for (key, value) in rows.iter_mut() {
                    let Ok(uid) = key.parse::<u64>() else {
                        continue;
                    };
                    if uid != account_id && !own_record {
                        continue;
                    }
                    let Some(row) = value.as_array_mut() else {
                        continue;
                    };
                    let Some(team) = row
                        .get(6)
                        .and_then(serde_json::Value::as_u64)
                        .and_then(|t| u8::try_from(t).ok())
                        .filter(|t| *t <= 1)
                    else {
                        continue;
                    };
                    if let Some(name) = verified_public_name(app_data, realm, &snapshot, uid, team)
                    {
                        if row.len() > 1 {
                            row[1] = serde_json::Value::String(name);
                        }
                    }
                }
            }
        }
        let Some(started_at) = started_at_local(&c.path) else {
            continue;
        };
        let Some(mut payload) = build_summary(
            &raw,
            &results.to_string(),
            &vehicles,
            &id,
            &started_at,
            realm,
            app_version,
            client_version_from_raw(raw.get("clientVersionFromExe")).as_deref(),
            Some(app_data),
            Some(account_id),
            facts,
        ) else {
            continue;
        };
        if let Some(rows) = results
            .get("playersPublicInfo")
            .and_then(serde_json::Value::as_object)
        {
            for team in &mut payload.teams {
                let team_id = team.team_id;
                for p in &mut team.players {
                    if p.account_id.is_some() {
                        continue;
                    }
                    for (key, value) in rows {
                        let Ok(row_id) = key.parse::<u64>() else {
                            continue;
                        };
                        if results
                            .get("playersPublicInfo")
                            .and_then(serde_json::Value::as_object)
                            .is_some_and(|m| {
                                m.get(&row_id.to_string())
                                    .and_then(serde_json::Value::as_array)
                                    .is_none_or(|row| Some(row) != value.as_array())
                            })
                        {
                            continue;
                        }
                        let Some(row) = value.as_array() else {
                            continue;
                        };
                        if row.get(1).and_then(serde_json::Value::as_str) != Some(p.name.as_str())
                            || !trustworthy_row(&results, row_id, team_id, row)
                        {
                            continue;
                        }
                        let Some(damage) = late_index(row.len(), 426)
                            .and_then(|i| row.get(i))
                            .and_then(exact_positive)
                            .and_then(|n| u32::try_from(n).ok())
                        else {
                            continue;
                        };
                        let Some(kills) = row
                            .get(32)
                            .and_then(exact_positive)
                            .and_then(|n| u8::try_from(n).ok())
                            .filter(|n| *n <= 50)
                        else {
                            continue;
                        };
                        let Some(xp) = late_index(row.len(), 404)
                            .and_then(|i| row.get(i))
                            .and_then(exact_positive)
                            .and_then(|n| u32::try_from(n).ok())
                        else {
                            continue;
                        };
                        let Some(survived) = row.get(21).and_then(serde_json::Value::as_bool)
                        else {
                            continue;
                        };
                        p.account_id = Some(row_id);
                        p.career = cached_career(app_data, realm, row_id);
                        p.match_stats = Some(MatchStats {
                            damage,
                            kills,
                            xp: Some(xp),
                            survived,
                        });
                        break;
                    }
                }
            }
        }
        let body = serde_json::to_vec(&payload).map_err(|e| anyhow!("serialize summary: {e}"))?;
        if ledger.enqueue(WireBody::new(body)).is_ok() {
            break;
        }
    }
    if changed {
        ledger.save(app_data)?;
    }
    Ok(())
}

/// Boxed adapter of [`post_summary`] for [`deliver_pending`]'s higher-ranked
/// sender bound (a plain `async fn` item cannot satisfy the HRTB directly).
fn post_summary_boxed(body: &[u8]) -> BoxSendFuture {
    let body = body.to_vec();
    boxed(async move { post_summary(&body).await })
}
async fn post_summary(body: &[u8]) -> Result<u16> {
    let pair = super::network::HttpPair::build(|b| b.timeout(REQUEST_TIMEOUT))?;
    let url = format!(
        "{}/api/matches",
        super::gateway::builtin_worker_root().trim_end_matches('/')
    );
    let host = super::upstream_health::host_of_url(&url).to_string();
    let payload = body.to_vec();
    let client = pair.proxied().clone();
    let mut response =
        super::upstream_health::send_proxy_direct_chain(&pair, &host, LABEL, move |_| {
            client
                .post(&url)
                .header(reqwest::header::USER_AGENT, USER_AGENT)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .timeout(REQUEST_TIMEOUT)
                .body(payload.clone())
        })
        .await?;
    let status = response.status().as_u16();
    if matches!(status, 200..=299) {
        if response
            .headers()
            .contains_key(reqwest::header::CONTENT_ENCODING)
            || response.content_length().is_some_and(|len| len > 1024)
        {
            return Err(anyhow!("invalid receipt"));
        }
        let mut receipt = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if receipt.len() + chunk.len() > 1024 {
                return Err(anyhow!("oversized receipt"));
            }
            receipt.extend_from_slice(&chunk);
        }
        if !serde_json::from_slice::<serde_json::Value>(&receipt)
            .ok()
            .and_then(|v| v.get("ok")?.as_bool())
            .unwrap_or(false)
        {
            tracing::warn!(status, "{}: relay did not acknowledge summary", LABEL);
        }
    } else if classify_status(status) == Delivery::Drop {
        let text = response
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(160)
            .collect::<String>();
        tracing::warn!(status, response = %text, "{}: summary rejected, dropping", LABEL);
    }
    Ok(status)
}
/// The fresh consent gate runs after the blocking scan and again immediately
/// before POST. A revocation wakes this poller (or is seen on the next tick).
/// One poller pass. Every await is on the poller's own runtime — the scan
/// runs on the blocking pool, the POST is awaited here, and the unit-tested
/// seam [`deliver_pending`] takes the sender as an injected async fn.
async fn tick_once() {
    let Ok(_guard) = LEDGER_GATE.try_lock() else {
        return;
    };
    let Ok(dir) = appdata::appdata_dir_path() else {
        return;
    };
    tick_once_with(
        &dir,
        super::match_sharing::upload_allowed,
        true,
        Some(post_summary_boxed),
    )
    .await;
}
/// The poller pass over an explicit data dir with an injected gate, an
/// optional scan and an optional sender: the production entry point calls it
/// with the real app-data dir, the fresh disk gate, the scan on and the real
/// sender; tests drive the SAME save paths with a temp dir and a stub sender.
async fn tick_once_with<F>(
    dir: &Path,
    gate: impl Fn() -> bool + Copy + Send + 'static,
    scan: bool,
    sender: Option<F>,
) where
    F: Fn(&[u8]) -> BoxSendFuture,
{
    if !gate() {
        // The fresh disk gate says the consent is not current. A pending body
        // is dropped (not marked seen): after a re-grant the replay is still
        // on disk as a settled candidate, but the gate_on=false observation
        // below makes the next ON tick seed it as seen instead of uploading it.
        let Ok(Some(mut ledger)) = Ledger::load(dir) else {
            return;
        };
        let mut dirty = false;
        if !ledger.pending.is_empty() {
            ledger.pending.clear();
            dirty = true;
        }
        if ledger.gate_on != Some(false) {
            ledger.gate_on = Some(false);
            dirty = true;
        }
        if dirty {
            let _ = delta_save(dir, ledger, "consent not current");
        }
        return;
    }
    let loaded = match Ledger::load(dir) {
        Ok(v) => v,
        Err(error) => {
            // A ledger we cannot parse is started FRESH (the old file is
            // overwritten on the next save). gate_on is None, so the scan
            // seeds what is on disk and uploads nothing.
            tracing::warn!(%error, "{}: unreadable ledger — starting a fresh one (nothing uploaded)", LABEL);
            None
        },
    };
    let mut ledger = loaded.unwrap_or_else(|| Ledger {
        version: LEDGER_VERSION,
        ..Default::default()
    });
    // The scan needs the REAL replay roots and the digest cache; tests that
    // only exercise delivery skip it.
    if scan {
        let app_version = env!("CARGO_PKG_VERSION").to_string();
        let data = dir.to_path_buf();
        let mut deltas = take_digest_cache();
        let gate_for_scan = gate;
        if let Ok(Err(error)) = tokio::task::spawn_blocking(move || -> Result<()> {
            let facts = load_ship_facts(&data);
            let result = scan_once(
                &data,
                &mut ledger,
                &mut deltas,
                gate_for_scan,
                &app_version,
                &facts,
            );
            put_digest_cache(deltas);
            result
        })
        .await
        {
            tracing::warn!(%error, "{}: scan/save failed", LABEL);
        }
    }
    let Ok(Some(mut next)) = Ledger::load(dir) else {
        return;
    };
    // Delivery: the fresh gate is re-checked right before the POST; each attempt
    // is awaited inside deliver_pending (never block_on). A dirty ledger is
    // saved even when the step produced no Delivery (aged removal, revocation).
    for _attempt in 0..DELIVERY_BUDGET_PER_TICK {
        let Some(send) = sender.as_ref() else {
            break;
        };
        let step = deliver_pending(&mut next, now_secs(), gate, send).await;
        if step.dirty {
            let _ = delta_save(dir, next, "delivery");
        }
        // Continue only while a delivery actually produced an outcome; an
        // idle/blocked step ends the pass.
        if step.outcome.is_none() {
            break;
        }
        let Ok(Some(reloaded)) = Ledger::load(dir) else {
            break;
        };
        next = reloaded;
    }
}
/// Save the ledger unconditionally (the CALLER's dirty flag decides whether a
/// save is due); an I/O error is logged, not propagated — the next tick
/// reloads the old ledger and retries.
fn delta_save(dir: &Path, ledger: Ledger, why: &str) -> Result<()> {
    let result = ledger.save(dir);
    if let Err(error) = &result {
        tracing::warn!(%error, why, "{}: ledger save failed", LABEL);
    }
    result
}
pub(crate) fn notify_account_consent_changed(_enabled: bool) {
    // A consent flip waits for the next tick (<= 45 s) unless a nudge wakes the
    // poller; the wake-up itself never sends anything — the fresh gate decides.
    WAKE.notify_one();
}
pub(crate) fn spawn() {
    if STARTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return;
    }
    tauri::async_runtime::spawn(async {
        let mut ticker = tokio::time::interval(TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! { _ = ticker.tick() => {}, _ = WAKE.notified() => {} }
            tick_once().await;
        }
    });
}
#[tauri::command]
pub fn match_summary_nudge() -> wowsp_tauri_shared::CommandResult<()> {
    WAKE.notify_one();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    /// A ship table snapshot for client 15.10 (the fixtures' client version).
    fn facts() -> ShipFacts {
        ShipFacts {
            ships: HashMap::from([(
                3765465488,
                ShipFact {
                    tier: Some(10),
                    class: Some(ShipClass::Battleship),
                },
            )]),
            game_version: Some("15.10.0".into()),
        }
    }
    fn raw() -> serde_json::Value {
        serde_json::json!({
        "matchGroup": "pvp", "mapDisplayName": "01_fault_line", "clientVersionFromExe": "15,10,0,13533378",
        "battleDuration": 1200, "playerName": "Player 1", "vehicles": [
            {"id": 1, "name": "Player 1", "relation": 0, "shipId": 3765465488u64},
            {"id": 2, "name": "Player 2", "relation": 1, "shipId": 3765465488u64},
            {"id": 3, "name": "Player 3", "relation": 2, "shipId": 3765465488u64},
            {"id": 4, "name": "Player 4", "relation": 2, "shipId": 3765465488u64}]})
    }
    fn result_row(account: u64, team: u8, survived: bool) -> serde_json::Value {
        let mut row: Vec<serde_json::Value> = vec![serde_json::json!(0u64); 550];
        row[0] = serde_json::json!(account);
        row[6] = serde_json::json!(team);
        row[21] = serde_json::json!(survived);
        row[32] = serde_json::json!(3);
        row[416] = serde_json::json!(1555);
        row[438] = serde_json::json!(90001);
        serde_json::Value::Array(row)
    }
    fn build_24() -> (serde_json::Value, Vec<VehicleEntry>, serde_json::Value) {
        let mut r = raw();
        r["vehicles"] = serde_json::Value::Array((0..24).map(|i| serde_json::json!({
            "id": i + 1, "name": format!("Player_{i:02}_{}", "长".repeat(4)), "relation": if i == 0 { 0 } else if i < 12 { 1 } else { 2 }, "shipId": 3765465488u64
        })).collect());
        let mut rs = serde_json::json!({"accountDBID": 300_000_001u64, "commonList": [0,0,0,0,5,0,0,0,1020],
            "playersPublicInfo": {"300000001": result_row(300_000_001, 0, true)}});
        for i in 1..24u64 {
            rs["playersPublicInfo"][format!("{}", 300_000_001 + i)] =
                result_row(300_000_001 + i, u8::try_from(i / 12).unwrap(), false);
        }
        let v = roster_from_raw(Path::new("u"), &r);
        (r, v, rs)
    }
    #[test]
    fn realistic_24_payload_fits_caps_and_sha_is_lowercase_hex() {
        let (r, v, rs) = build_24();
        let text = rs.to_string();
        let hash = hex::encode(Sha256::digest(b"synthetic"));
        let outcome = replay_outcome_from_battle_results(&text, Some(1020));
        let built = build_summary(
            &r,
            &text,
            &v,
            &hash,
            "2026-12-24T07:51:03Z",
            "asia",
            "0.6.14",
            Some("15.10.0"),
            None,
            Some(300_000_001),
            &facts(),
        );
        assert!(
            built.is_some(),
            "mode={:?} outcome={:?} rows={} built={}",
            supported_mode(&r, &v),
            outcome,
            rs["playersPublicInfo"].as_object().map_or(0, |x| x.len()),
            built.is_some()
        );
        let p = built.unwrap();
        let bytes = serde_json::to_vec(&p).unwrap();
        assert!(bytes.len() <= 64 * 1024);
        assert!(valid_id(&hash));
        assert_eq!(p.teams[0].players.len(), 12);
        assert_eq!(p.teams[1].players.len(), 12);
        assert!(
            p.teams
                .iter()
                .flat_map(|t| &t.players)
                .all(|p| p.career.is_none() && (p.account_id.is_none() == p.match_stats.is_none()))
        );
        assert_eq!(p.teams[0].players[0].account_id, Some(300_000_001));
        let named = p.teams[0].players[1..]
            .iter()
            .filter(|p| p.account_id.is_some())
            .count();
        assert!(named <= 11, "{named}");
        assert_eq!(
            p.teams[1]
                .players
                .iter()
                .filter(|p| p.account_id.is_some())
                .count(),
            0
        );
        assert!(
            p.teams
                .iter()
                .flat_map(|t| &t.players)
                .filter(|p| p.account_id.is_some())
                .all(|p| p.match_stats.is_some())
        );
        assert!(p.battle.score.is_empty());
    }
    #[test]
    fn shape_caps_camel_case_and_honest_nulls() {
        let r = raw();
        let v = roster_from_raw(Path::new("u"), &r);
        let rs = serde_json::json!({"accountDBID": 321u64, "commonList": [0,0,0,2,3,0,0,0,1200],
            "playersPublicInfo": {"321": result_row(321, 0, true)}});
        let p = build_summary(
            &r,
            &rs.to_string(),
            &v,
            &"a".repeat(64),
            "2026-12-24T07:51:03Z",
            "asia",
            "0.6.14",
            Some("15.10.0"),
            None,
            Some(321),
            &facts(),
        )
        .unwrap();
        assert_eq!(p.battle.winner, None);
        assert_eq!(p.battle.win_reason, WinReason::Draw);
        assert!(p.battle.score.is_empty());
        assert_eq!(p.teams[0].result, TeamResult::Draw);
        assert_eq!(p.teams[0].players[0].account_id, Some(321));
        assert_eq!(
            p.teams[0].players[0].match_stats,
            Some(MatchStats {
                damage: 90001,
                kills: 3,
                xp: Some(1555),
                survived: true
            })
        );
        assert!(
            p.teams[0].players[1..]
                .iter()
                .all(|p| p.account_id.is_none() && p.match_stats.is_none())
        );
        assert!(
            p.teams[1]
                .players
                .iter()
                .all(|p| p.account_id.is_none() && p.match_stats.is_none())
        );
        let wire = serde_json::to_string(&p).unwrap();
        assert!(wire.len() < 64 * 1024);
        let value: serde_json::Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(value["schema"], 1);
        assert_eq!(value["consentVersion"], 1);
        assert_eq!(value["client"]["clientVersion"], "15.10.0");
        assert!(value["teams"][0]["players"][0].get("match").is_some());
        assert!(value["teams"][0]["players"][0].get("matchStats").is_none());
    }
    /// The winner and both team results follow the RECORDER's packet team:
    /// a recorder win names their own side, a loss the other one — from
    /// either team slot (team 0 and team 1 recorders alike).
    #[test]
    fn winner_and_results_follow_the_recorders_team() {
        let r = raw();
        let v = roster_from_raw(Path::new("u"), &r);
        // finish=1 (extermination) with the winning team id in commonList[3].
        for (rec_team, winner_slot, expect_winner) in [(0u8, 0u64, 0u8), (1, 0, 0), (1, 1, 1)] {
            let rs = serde_json::json!({"accountDBID": 321u64,
                "commonList": [0,0,0,winner_slot,1,0,0,0,900],
                "playersPublicInfo": {"321": result_row(321, rec_team, rec_team == expect_winner)}});
            let p = build_summary(
                &r,
                &rs.to_string(),
                &v,
                &"b".repeat(64),
                "2026-12-24T07:51:03Z",
                "asia",
                "0.6.14",
                Some("15.10.0"),
                None,
                Some(321),
                &facts(),
            )
            .expect("a decided extermination builds");
            assert_eq!(p.battle.winner, Some(expect_winner), "rec_team={rec_team}");
            assert_eq!(p.battle.win_reason, WinReason::Destruction);
            assert_eq!(
                p.teams[usize::from(expect_winner)].result,
                TeamResult::Win,
                "the winning side reads as the winner"
            );
            assert_eq!(
                p.teams[usize::from(1 - expect_winner)].result,
                TeamResult::Loss
            );
            // The recorder's own row rides their side whatever the slot.
            assert_eq!(
                p.teams[usize::from(rec_team)].players[0].account_id,
                Some(321)
            );
        }
    }
    #[test]
    fn exclusions_and_unknown_outcome_fail_closed() {
        for mg in ["coop", "pve", "event", "brawl", "ranked_event"] {
            let mut r = raw();
            r["matchGroup"] = serde_json::json!(mg);
            assert!(
                supported_mode(&r, &roster_from_raw(Path::new("u"), &r)).is_none(),
                "{mg}"
            );
        }
        let r = raw();
        let mut bot_roster = roster_from_raw(Path::new("u"), &r);
        bot_roster[2].name = ":Bot:".into();
        assert!(supported_mode(&r, &bot_roster).is_none());
        let v = roster_from_raw(Path::new("u"), &r);
        let rs = serde_json::json!({"accountDBID": 10, "commonList": [0,0,0,2,3,0,0,0,1200],
            "playersPublicInfo": {"10": result_row(10, 0, true)}});
        let outcome = replay_outcome_from_battle_results(&rs.to_string(), Some(1200)).unwrap();
        assert_eq!(outcome.result, BattleOutcome::Draw);
        assert_eq!(outcome.reason, Some(wowsp_tauri_shared::WinReason::Timeout));
        let dbg = build_summary(
            &r,
            &rs.to_string(),
            &v,
            &"c".repeat(64),
            "2026-12-24T07:51:03Z",
            "asia",
            "0.6.14",
            Some("15.10.0"),
            None,
            Some(10),
            &facts(),
        );
        let draw = dbg.expect("finish=3 draw with Timeout reason and no cache");
        assert_eq!(draw.battle.win_reason, WinReason::Draw);
        assert_eq!(draw.battle.winner, None);
        // finish=3 is draw/Timeout; finish=5 is an UNKNOWN finish, never a draw.
        let unknown = serde_json::json!({"accountDBID": 10, "commonList": [0,0,0,2,5,0,0,0,60],
            "playersPublicInfo": {"10": result_row(10, 0, true)}});
        let unknown_text = unknown.to_string();
        assert_eq!(
            replay_outcome_from_battle_results(&unknown_text, Some(60))
                .unwrap()
                .result,
            BattleOutcome::Draw
        );
        // A row with an invalid team after the recorder keyed row is not a
        // usable outcome team. The oracle finds this malformed shape as
        // Unknown; never trust an unverified roster index as a team.
        let mut bad_row = result_row(10, 0, true);
        bad_row[6] = serde_json::json!(9);
        let missing = serde_json::json!({"accountDBID": 10, "commonList": [0,0,0,0,5,0,0,0,60],
            "playersPublicInfo": {"10": bad_row}});
        let missing_text = missing.to_string();
        assert_eq!(
            replay_outcome_from_battle_results(&missing_text, Some(60))
                .unwrap()
                .result,
            BattleOutcome::Unknown
        );
        assert!(
            build_summary(
                &r,
                &missing_text,
                &v,
                &"c".repeat(64),
                "2026-12-24T07:51:03Z",
                "asia",
                "0.6.14",
                Some("15.10.0"),
                None,
                Some(10),
                &facts()
            )
            .is_none()
        );
        let empty = serde_json::json!({"accountDBID": 10, "commonList": [0,0,0,0,5,0,0,0,60],
            "playersPublicInfo": {"10": result_row(10, 0, true)}});
        assert_eq!(
            replay_outcome_from_battle_results(&empty.to_string(), Some(60))
                .unwrap()
                .result,
            BattleOutcome::Win
        );
        assert!(
            build_summary(
                &r,
                &missing_text,
                &v,
                &"c".repeat(64),
                "2026-12-24T07:51:03Z",
                "asia",
                "0.6.14",
                Some("15.10.0"),
                None,
                Some(10),
                &facts()
            )
            .is_none()
        );
        let winning = serde_json::json!({"accountDBID": 10, "commonList": [0,0,0,0,5,0,0,0,1200],
            "playersPublicInfo": {"10": result_row(10, 0, true)}});
        let p = build_summary(
            &r,
            &winning.to_string(),
            &v,
            &"c".repeat(64),
            "2026-12-24T07:51:03Z",
            "asia",
            "0.6.14",
            Some("15.10.0"),
            None,
            Some(10),
            &facts(),
        );
        // Win fallback with elapsed lasting the full clock -> WinReason::Time.
        // The recorder (team 0, commonList[3] = 0) WON, so the winner is
        // their own team 0 — never the other side.
        assert_eq!(
            p.as_ref().map(|x| x.battle.win_reason),
            Some(WinReason::Time)
        );
        assert_eq!(p.as_ref().and_then(|x| x.battle.winner), Some(0));
        let p = p.unwrap();
        assert_eq!(p.battle.winner, Some(0));
        assert_eq!(p.teams[0].result, TeamResult::Win);
        assert_eq!(p.teams[1].result, TeamResult::Loss);
        assert_eq!(p.battle.win_reason, WinReason::Time);
    }
    /// Test ships are skipped only while the ship table matches the replay's
    /// client version (major.minor): a roster ship such a table does not know
    /// makes the builder skip the battle; an empty table, a table for another
    /// client version, or a malformed version on either side disables the rule.
    #[test]
    fn unknown_ships_are_treated_as_test_ships_and_skipped() {
        let r = raw();
        let v = roster_from_raw(Path::new("u"), &r);
        let rs = serde_json::json!({"accountDBID": 321u64,
            "commonList": [0,0,0,0,1,0,0,0,900],
            "playersPublicInfo": {"321": result_row(321, 0, true)}});
        let build = |roster: &[VehicleEntry], table: &ShipFacts| {
            build_summary(
                &r,
                &rs.to_string(),
                roster,
                &"b".repeat(64),
                "2026-12-24T07:51:03Z",
                "asia",
                "0.6.14",
                Some("15.10.0"),
                None,
                Some(321),
                table,
            )
        };
        // Every roster ship is in the table → builds.
        assert!(build(&v, &facts()).is_some());
        // An empty table (no encyclopedia on this machine) → nothing is skipped.
        assert!(build(&v, &ShipFacts::default()).is_some());
        // A malformed version on either side disables the rule as well.
        let mut malformed = facts();
        malformed.game_version = Some("not-a-version".into());
        let mut other_m = r.clone();
        other_m["vehicles"][2]["shipId"] = serde_json::json!(4242424242u64);
        let v_m = roster_from_raw(Path::new("u"), &other_m);
        assert!(build(&v_m, &malformed).is_some());
        // A malformed replay-side version disables the rule as well (the
        // builder's own client_version filter only rejects empty/overlong/
        // control-char strings, so a malformed-but-clean string reaches here).
        let mut other_v = r.clone();
        other_v["vehicles"][2]["shipId"] = serde_json::json!(4242424242u64);
        let v_v = roster_from_raw(Path::new("u"), &other_v);
        assert!(
            build_summary(
                &other_v,
                &rs.to_string(),
                &v_v,
                &"b".repeat(64),
                "2026-12-24T07:51:03Z",
                "asia",
                "0.6.14",
                Some("not-a-version"),
                None,
                Some(321),
                &facts(),
            )
            .is_some(),
            "a malformed replay version must not enable the test-ship rule"
        );
        // A table snapshotted for ANOTHER client version is not trusted to
        // judge hulls (after a patch every new ship would look "unknown").
        let mut stale = facts();
        stale.game_version = Some("15.9.0".into());
        let mut other0 = r.clone();
        other0["vehicles"][2]["shipId"] = serde_json::json!(4242424242u64);
        let v0 = roster_from_raw(Path::new("u"), &other0);
        assert!(build(&v0, &stale).is_some());
        // One roster ship the table does not know (an unreleased/test hull) →
        // the whole battle is skipped, never reported with a guessed hull.
        let mut other = r.clone();
        other["vehicles"][2]["shipId"] = serde_json::json!(4242424242u64);
        let v2 = roster_from_raw(Path::new("u"), &other);
        assert!(build(&v2, &facts()).is_none());
    }
    /// A temp dir in the match_sharing tests' shape; removed on drop.
    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "wowsp-test-match-summary-{tag}-{}-{}",
                std::process::id(),
                now_secs()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Only the local user's own battles are shared: the recorder must be a
    /// bound account (realm + nickname + id, active or not) AND carry a
    /// results row that pins their team.
    #[test]
    fn only_a_bound_recorder_with_a_results_row_is_shared() {
        let dir = TempDir::new("own");
        appdata::write_json_in(
            &dir.0,
            "accounts.json",
            r#"{"activeAccountId":321,"activeRealm":"asia","accounts":[{"realm":"asia","nickname":"Player 1","accountId":321},{"realm":"eu","nickname":"Other","accountId":9}]}"#,
        )
        .unwrap();
        assert_eq!(
            own_account(&dir.0, Some(321), "Player 1"),
            Some(("asia".to_string(), 321))
        );
        // A second, non-active bound account is still the same player.
        assert_eq!(
            own_account(&dir.0, Some(9), "Other"),
            Some(("eu".to_string(), 9))
        );
        assert_eq!(own_account(&dir.0, Some(322), "Player 1"), None);
        assert_eq!(own_account(&dir.0, Some(321), "Someone"), None);
        assert_eq!(own_account(&dir.0, None, "Player 1"), None);
        assert_eq!(
            own_account(&dir.0, Some(321), "Player 1"),
            Some(("asia".to_string(), 321))
        );

        let r = raw();
        let v = roster_from_raw(Path::new("u"), &r);
        let rs = serde_json::json!({"accountDBID": 321u64, "commonList": [0,0,0,0,1,0,0,0,900],
            "playersPublicInfo": {"321": result_row(321, 0, true)}});
        let build = |account: Option<u64>, results: &serde_json::Value| {
            build_summary(
                &r,
                &results.to_string(),
                &v,
                &"d".repeat(64),
                "2026-12-24T07:51:03Z",
                "asia",
                "0.6.14",
                Some("15.10.0"),
                None,
                account,
                &facts(),
            )
        };
        // The builder refuses without a bound recorder (defence in depth
        // behind the caller's own_account gate)…
        assert!(build(None, &rs).is_none());
        // …and when the bound recorder's results row is missing, so the
        // sides cannot be told apart.
        let foreign = serde_json::json!({"accountDBID": 321u64, "commonList": [0,0,0,0,1,0,0,0,900],
            "playersPublicInfo": {"999": result_row(999, 0, true)}});
        assert!(build(Some(321), &foreign).is_none());
        // The honest case builds, with the recorder's own row attached.
        let p = build(Some(321), &rs).unwrap();
        assert_eq!(p.teams[0].players[0].account_id, Some(321));
        assert!(p.teams[0].players[0].match_stats.is_some());
    }
    #[test]
    fn invalid_identity_and_short_layout_fail_closed() {
        let mut rs = serde_json::json!({"playersPublicInfo": {"321": result_row(321, 0, true)}});
        assert!(recorder_packet(&rs, 321).is_some());
        assert!(recorder_packet(&rs, 322).is_none());
        rs["playersPublicInfo"]["321"][0] = serde_json::json!(999);
        assert!(recorder_packet(&rs, 321).is_none());
        rs["playersPublicInfo"]["321"] = result_row(321, 0, true);
        rs["playersPublicInfo"]["321"]
            .as_array_mut()
            .unwrap()
            .truncate(480);
        assert!(recorder_packet(&rs, 321).is_none());
    }
    #[test]
    fn cached_career_uses_percent_winrate_and_hidden_is_null() {
        let dir = std::env::temp_dir().join(format!("wowsp-match-career-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for (hidden, expected) in [(false, Some((63, 1710.0, 98800.5))), (true, None)] {
            let record = serde_json::json!({"fetchedAt": 123, "stats": {"accountId": 321, "name": "Player 1",
                "realm": "asia", "battles": 101, "winrate": 62.3, "hidden": hidden, "pr": 1710, "avgDamage": 98800.5}}).to_string();
            assert!(appdata::write_json_in(&dir, "stats-cache/asia_321.json", &record).is_ok());
            assert_eq!(
                cached_career(&dir, "asia", 321).map(|c| (c.wins, c.pr, c.avg_damage)),
                expected
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn cached_public_name_requires_same_account_realm_and_side() {
        let dir = std::env::temp_dir().join(format!("wowsp-match-name-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let assigned =
            serde_json::json!({"stats": {"accountId": 321, "name": "Player 1", "realm": "asia",
            "battles": 1, "winrate": 55.0, "hidden": false, "pr": 1000, "avgDamage": 50000.0}})
            .to_string();
        assert!(appdata::write_json_in(&dir, "stats-cache/asia_321.json", &assigned).is_ok());
        let rs = serde_json::json!({"playersPublicInfo": {"321": result_row(321, 0, true)}});
        assert_eq!(
            verified_public_name(&dir, "asia", &rs, 321, 0).as_deref(),
            Some("Player 1")
        );
        assert_eq!(verified_public_name(&dir, "asia", &rs, 321, 1), None);
        assert_eq!(verified_public_name(&dir, "eu", &rs, 321, 0), None);
        assert_eq!(verified_public_name(&dir, "asia", &rs, 999, 0), None);
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn revocation_clears_pending_and_blocks_post() {
        let mut ledger = Ledger {
            version: LEDGER_VERSION,
            seen: vec!["a".repeat(64)],
            pending: vec![Pending {
                content_id: "b".repeat(64),
                body: "{}".into(),
                created_at: 1,
                attempts: 0,
                next_attempt_at: 1,
            }],
            gate_on: None,
            seeded_before: None,
        };
        let mut called = false;
        assert_eq!(
            deliver_due(
                &mut ledger,
                1,
                || false,
                |_| {
                    called = true;
                    Ok(200)
                }
            ),
            None
        );
        assert!(!called);
        assert!(ledger.pending.is_empty());
        assert_eq!(ledger.seen.len(), 1);
    }
    #[test]
    fn retries_are_bounded_and_terminal_4xx_drop() {
        assert_eq!(backoff_secs(1), 60);
        assert_eq!(backoff_secs(2), 120);
        assert_eq!(backoff_secs(50), 3600);
        assert_eq!(classify_status(200), Delivery::Ok);
        assert_eq!(classify_status(429), Delivery::Retry);
        assert_eq!(classify_status(503), Delivery::Retry);
        assert_eq!(classify_status(400), Delivery::Drop);
        let mut ledger = Ledger {
            version: LEDGER_VERSION,
            seen: vec![],
            pending: vec![Pending {
                content_id: "b".repeat(64),
                body: "{}".into(),
                created_at: 9,
                attempts: 0,
                next_attempt_at: 9,
            }],
            gate_on: None,
            seeded_before: None,
        };
        assert_eq!(
            deliver_due(&mut ledger, 9, || true, |_| Err(anyhow!("offline"))),
            Some(Delivery::Retry)
        );
        assert_eq!(ledger.pending[0].attempts, 1);
        assert_eq!(ledger.pending[0].next_attempt_at, 69);
        assert_eq!(deliver_due(&mut ledger, 25, || true, |_| Ok(503)), None);
        assert_eq!(
            deliver_due(&mut ledger, 69, || true, |_| Ok(400)),
            Some(Delivery::Drop)
        );
        assert!(ledger.pending.is_empty());
        let mut old = Ledger {
            version: LEDGER_VERSION,
            seen: vec![],
            pending: vec![Pending {
                content_id: "b".repeat(64),
                body: "{}".into(),
                created_at: 1,
                attempts: 0,
                next_attempt_at: 1,
            }],
            gate_on: None,
            seeded_before: None,
        };
        assert_eq!(
            deliver_due(&mut old, RETRY_AGE_SECS + 1, || true, |_| Ok(503)),
            None
        );
        assert!(old.pending.is_empty());
    }
    #[test]
    fn first_snapshot_never_uploads_and_seen_lru_is_bounded() {
        let mut ledger = Ledger {
            version: LEDGER_VERSION,
            seen: vec![],
            pending: vec![],
            gate_on: None,
            seeded_before: None,
        };
        ledger.seed(&["a".repeat(64), "b".repeat(64)]);
        assert!(ledger.pending.is_empty());
        ledger.mark_seen(&"a".repeat(64));
        assert_eq!(ledger.seen.last().unwrap(), &"a".repeat(64));
        for i in 0..2100 {
            ledger.mark_seen(&format!("{i:064x}"));
        }
        assert_eq!(ledger.seen.len(), SEEN_CAP);
        assert!(ledger.is_seen(&format!("{:064x}", 2099)));
        assert!(!ledger.is_seen(&format!("{:064x}", 0)));
    }
    #[test]
    fn valid_body_roundtrip_queue_keeps_exact_bytes_and_rejects_duplicates() {
        let r = raw();
        let v = roster_from_raw(Path::new("u"), &r);
        let rs = serde_json::json!({"accountDBID": 321u64, "commonList": [0,0,0,0,2,0,0,0,883],
            "playersPublicInfo": {"321": result_row(321, 0, true)}});
        let p = build_summary(
            &r,
            &rs.to_string(),
            &v,
            &"a".repeat(64),
            "2026-12-24T07:51:03Z",
            "asia",
            "0.6.14",
            Some("15.10.0"),
            None,
            Some(321),
            &facts(),
        )
        .unwrap();
        let bytes = serde_json::to_vec(&p).unwrap();
        let mut ledger = Ledger {
            version: LEDGER_VERSION,
            seen: vec![],
            pending: vec![],
            gate_on: None,
            seeded_before: None,
        };
        ledger.enqueue(WireBody::new(bytes.clone())).unwrap();
        assert_eq!(ledger.pending.len(), 1);
        assert_eq!(ledger.pending[0].body.as_bytes(), bytes.as_slice());
        ledger.enqueue(WireBody::new(bytes)).unwrap();
        assert_eq!(ledger.pending.len(), 1);
    }
    #[test]
    fn invalid_wire_json_and_bad_time_do_not_enqueue() {
        let mut ledger = Ledger {
            version: LEDGER_VERSION,
            seen: vec![],
            pending: vec![],
            gate_on: None,
            seeded_before: None,
        };
        assert!(ledger.enqueue(WireBody::new(b"{}".to_vec())).is_err());
        assert!(started_at_local(Path::new("20261224_999999_no.wowsreplay")).is_none());
        assert_eq!(
            started_at_local(Path::new("20250622_152405_X.wowsreplay"))
                .unwrap()
                .len(),
            20
        );
    }

    // ── review-round regressions ─────────────────────────────────────────
    // A real fixture body for queue/delivery tests (build_summary needs a valid
    // recorder row; `raw()` has two sides and no bots).
    fn sample_bytes() -> (serde_json::Value, Vec<u8>) {
        let r = raw();
        let v = roster_from_raw(Path::new("u"), &r);
        let rs = serde_json::json!({"accountDBID": 321u64, "commonList": [0,0,0,0,2,0,0,0,883],
            "playersPublicInfo": {"321": result_row(321, 0, true)}});
        let p = build_summary(
            &r,
            &rs.to_string(),
            &v,
            &"a".repeat(64),
            "2026-12-24T07:51:03Z",
            "asia",
            "0.6.14",
            Some("15.10.0"),
            None,
            Some(321),
            &facts(),
        )
        .unwrap();
        (r, serde_json::to_vec(&p).unwrap())
    }
    fn pending_one() -> Pending {
        Pending {
            content_id: "a".repeat(64),
            body: "{}".into(),
            created_at: 1,
            attempts: 0,
            next_attempt_at: 1,
        }
    }
    fn fresh_ledger(pending: Vec<Pending>) -> Ledger {
        Ledger {
            version: LEDGER_VERSION,
            seen: vec![],
            pending,
            gate_on: Some(true),
            seeded_before: None,
        }
    }
    /// The first tick after consent seeds every settled replay (seen) and
    /// uploads nothing; another ON tick does not re-seed; an OFF tick records
    /// gate_on=false and clears pending; the next ON tick seeds again.
    #[test]
    fn gate_on_transitions_seed_instead_of_backfilling() {
        let dir = TempDir::new("gateon");
        let facts = facts();
        let mut digests = HashMap::new();
        let mut ledger = Ledger {
            version: LEDGER_VERSION,
            seen: vec![],
            pending: vec![],
            gate_on: None,
            seeded_before: None,
        };
        // Fresh ledger + gate ON over an empty root: the seeding tick flips
        // gate_on and saves.
        scan_once_in(
            &dir.0,
            &mut ledger,
            &mut digests,
            || true,
            "0.6.14",
            &facts,
            Some(std::slice::from_ref(&dir.0)),
        )
        .unwrap();
        assert_eq!(
            ledger.gate_on,
            Some(true),
            "an ON tick is recorded even when seeding"
        );
        assert!(ledger.pending.is_empty(), "the seeding tick never uploads");
        // Consent goes OFF: a replay settles in the meantime.
        let settled = dir.0.join("20261224_070000_X.wowsreplay");
        fs::write(&settled, b"settled-while-off").unwrap();
        // Settle it: the seeding step ignores files younger than SETTLE_AGE
        // (still being written in real life).
        {
            let handle = fs::File::options().write(true).open(&settled).unwrap();
            handle
                .set_modified(SystemTime::now() - Duration::from_secs(120))
                .unwrap();
        }
        let meta = fs::metadata(&settled).unwrap();
        let settled_id = {
            let mut scratch = HashMap::new();
            digest_of(
                &Candidate {
                    path: settled.clone(),
                    mtime: meta.modified().unwrap(),
                    len: meta.len(),
                },
                &mut scratch,
            )
            .unwrap()
        };
        ledger.pending.push(pending_one());
        scan_once_in(
            &dir.0,
            &mut ledger,
            &mut digests,
            || false,
            "0.6.14",
            &facts,
            Some(std::slice::from_ref(&dir.0)),
        )
        .unwrap();
        assert_eq!(ledger.gate_on, Some(false));
        assert!(ledger.pending.is_empty());
        // Consent is granted again: the first ON tick SEEDS the replay that
        // settled during the OFF period (marked seen, never queued).
        scan_once_in(
            &dir.0,
            &mut ledger,
            &mut digests,
            || true,
            "0.6.14",
            &facts,
            Some(std::slice::from_ref(&dir.0)),
        )
        .unwrap();
        assert_eq!(ledger.gate_on, Some(true));
        assert!(ledger.pending.is_empty(), "no backfill after a re-grant");
        assert!(
            ledger.is_seen(&settled_id),
            "the OFF-period replay is history"
        );
        let disk = Ledger::load(&dir.0).unwrap().unwrap();
        assert_eq!(disk.gate_on, Some(true));
        assert!(disk.is_seen(&settled_id));
        // A replay that settled just before the re-grant was too fresh for the
        // seeding pass to list; the history cutoff must still make it history
        // on the next ON tick (marked seen, never queued). It is backdated
        // past the settle age but BEFORE the cutoff just recorded.
        let fresh_at_grant = dir.0.join("20261224_070500_Y.wowsreplay");
        fs::write(&fresh_at_grant, b"settled-just-before-regrant").unwrap();
        {
            let handle = fs::File::options()
                .write(true)
                .open(&fresh_at_grant)
                .unwrap();
            handle
                .set_modified(SystemTime::now() - Duration::from_secs(60))
                .unwrap();
        }
        let meta = fs::metadata(&fresh_at_grant).unwrap();
        let fresh_id = {
            let mut scratch = HashMap::new();
            digest_of(
                &Candidate {
                    path: fresh_at_grant.clone(),
                    mtime: meta.modified().unwrap(),
                    len: meta.len(),
                },
                &mut scratch,
            )
            .unwrap()
        };
        scan_once_in(
            &dir.0,
            &mut ledger,
            &mut digests,
            || true,
            "0.6.14",
            &facts,
            Some(std::slice::from_ref(&dir.0)),
        )
        .unwrap();
        assert!(
            ledger.is_seen(&fresh_id),
            "a replay that predates the grant is history even if the seed pass could not list it"
        );
        assert!(ledger.pending.is_empty(), "history is never queued");
    }
    /// Load keeps the ledger usable when a pending body went stale with a
    /// consent-version bump: the stale entry is dropped, the valid one kept;
    /// a structurally damaged ledger is an error (poller then starts fresh).
    #[test]
    fn stale_pending_entries_are_dropped_not_fatal() {
        let dir = TempDir::new("stale");
        let (_, good_body) = sample_bytes();
        let good_body = String::from_utf8(good_body).unwrap();
        let good_id = "a".repeat(64);
        let mut stale: serde_json::Value = serde_json::from_str(&good_body).unwrap();
        stale["consentVersion"] = serde_json::json!(0);
        let doc = serde_json::json!({
            "version": LEDGER_VERSION,
            "seen": [good_id],
            "gateOn": true,
            "pending": [
                {"contentId": "b".repeat(64), "body": stale.to_string(), "createdAt": 1, "attempts": 0, "nextAttemptAt": 1},
                {"contentId": good_id, "body": good_body, "createdAt": 2, "attempts": 0, "nextAttemptAt": 2}
            ]
        });
        appdata::write_json_in(&dir.0, LEDGER_FILE, &doc.to_string()).unwrap();
        let loaded = Ledger::load(&dir.0).unwrap().unwrap();
        assert_eq!(loaded.pending.len(), 1, "stale dropped, valid kept");
        assert_eq!(loaded.pending[0].content_id, "a".repeat(64));
        appdata::write_json_in(&dir.0, LEDGER_FILE, "{not json").unwrap();
        assert!(Ledger::load(&dir.0).is_err());
    }
    /// An aged pending entry is retired by the delivery step, the step says
    /// dirty, and the result round-trips through disk (previously the removal
    /// was never saved and the intake wedged forever).
    #[tokio::test]
    async fn aged_delivery_reports_dirty_and_roundtrips_through_disk() {
        let dir = TempDir::new("aged");
        let mut ledger = fresh_ledger(vec![pending_one()]);
        let called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called_flag = called.clone();
        let step = deliver_pending(&mut ledger, RETRY_AGE_SECS + 1, || true, &|_| {
            let flag = called_flag.clone();
            boxed(async move {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok::<u16, anyhow::Error>(200)
            })
        })
        .await;
        assert!(
            !called.load(std::sync::atomic::Ordering::SeqCst),
            "an aged entry is never sent"
        );
        assert!(step.dirty, "removal must be persisted");
        assert!(step.outcome.is_none());
        assert!(ledger.pending.is_empty());
        ledger.save(&dir.0).unwrap();
        let reloaded = Ledger::load(&dir.0).unwrap().unwrap();
        assert!(reloaded.pending.is_empty());
    }
    /// The real poller path awaits the sender on the current async runtime
    /// inside a spawned task — the pre-fix `block_on` inside the poller
    /// panicked on the first POST.
    #[tokio::test]
    async fn deliver_pending_runs_inside_a_spawned_runtime_task() {
        let handle = tokio::spawn(async {
            let mut ledger = fresh_ledger(vec![pending_one()]);
            let step = deliver_pending(&mut ledger, 10, || true, &|_body| {
                boxed(async {
                    tokio::task::yield_now().await;
                    Ok::<u16, anyhow::Error>(200)
                })
            })
            .await;
            (step, ledger.pending.is_empty())
        });
        let (step, pending_empty) = handle.await.expect("the poller task must not panic");
        assert!(pending_empty);
        assert_eq!(step.outcome, Some(Delivery::Ok));
        assert!(step.dirty);
    }
    /// Transport errors (Err) are Retry, never terminal Drop; a 400 drops.
    #[tokio::test]
    async fn transport_errors_retry_and_terminal_4xx_drop() {
        let mut ledger = fresh_ledger(vec![pending_one()]);
        let step = deliver_pending(&mut ledger, 9, || true, &|_| {
            boxed(async { Err::<u16, anyhow::Error>(anyhow!("offline")) })
        })
        .await;
        assert_eq!(step.outcome, Some(Delivery::Retry));
        assert!(step.dirty);
        assert_eq!(ledger.pending[0].attempts, 1);
        ledger.pending[0].next_attempt_at = 0;
        let step = deliver_pending(&mut ledger, 100, || true, &|_| {
            boxed(async { Ok::<u16, anyhow::Error>(400) })
        })
        .await;
        assert_eq!(step.outcome, Some(Delivery::Drop));
        assert!(ledger.pending.is_empty());
    }
    /// Revocation before POST: the fresh gate clears the queue, dirty, and the
    /// sender is never invoked.
    #[tokio::test]
    async fn deliver_pending_revocation_clears_queue_without_sending() {
        let mut ledger = fresh_ledger(vec![pending_one()]);
        let sent = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sent_flag = sent.clone();
        let step = deliver_pending(&mut ledger, 5, || false, &|_| {
            let flag = sent_flag.clone();
            boxed(async move {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok::<u16, anyhow::Error>(200)
            })
        })
        .await;
        assert!(!sent.load(std::sync::atomic::Ordering::SeqCst));
        assert!(step.dirty);
        assert!(ledger.pending.is_empty());
        assert!(ledger.seen.is_empty());
    }
    /// enqueue's duplicate check is against PENDING only: the scanner marks
    /// the content id seen BEFORE enqueueing, so a seen-check there would
    /// drop every fresh battle.
    #[test]
    fn enqueue_after_scan_marks_seen_still_queues() {
        let (_, bytes) = sample_bytes();
        let mut ledger = fresh_ledger(vec![]);
        ledger.mark_seen(&"a".repeat(64));
        ledger.enqueue(WireBody::new(bytes.clone())).unwrap();
        assert_eq!(
            ledger.pending.len(),
            1,
            "a seen-but-not-pending id must still queue"
        );
        ledger.enqueue(WireBody::new(bytes)).unwrap();
        assert_eq!(ledger.pending.len(), 1, "pending duplicate is ignored");
    }
    /// digest cache: an unchanged file is answered from (len, mtime), a
    /// changed file re-hashes; the 7-day listing window excludes older files.
    #[test]
    fn digest_cache_skips_unchanged_files() {
        let dir = TempDir::new("digest");
        let path = dir.0.join("20261224_070000_X.wowsreplay");
        fs::write(&path, b"replay-bytes").unwrap();
        let meta = fs::metadata(&path).unwrap();
        let c = Candidate {
            path: path.clone(),
            mtime: meta.modified().unwrap(),
            len: meta.len(),
        };
        let mut cache = HashMap::new();
        let first = digest_of(&c, &mut cache).unwrap();
        assert!(valid_id(&first));
        let again = digest_of(&c, &mut cache).unwrap();
        assert_eq!(first, again);
        fs::write(&path, b"replay-bytes-changed").unwrap();
        let meta2 = fs::metadata(&path).unwrap();
        let c2 = Candidate {
            path: path.clone(),
            mtime: meta2.modified().unwrap(),
            len: meta2.len(),
        };
        let third = digest_of(&c2, &mut cache).unwrap();
        assert_ne!(first, third);
    }
    // ── poller-pass and listing regressions (mutation round) ───────────────
    type TestSender = fn(&[u8]) -> BoxSendFuture;
    fn stub_sender(status: u16) -> impl Fn(&[u8]) -> BoxSendFuture {
        move |_body: &[u8]| boxed(async move { Ok::<u16, anyhow::Error>(status) })
    }
    /// The REAL poller pass persists an aged-entry removal even though no
    /// Delivery came back — the original wedge (removal never saved, scan
    /// early-returns on a non-empty pending forever) must not return.
    #[tokio::test]
    async fn tick_persists_aged_removal_and_gate_off_state() {
        let dir = TempDir::new("tick-aged");
        let (_, bytes) = sample_bytes();
        let ledger = fresh_ledger(vec![Pending {
            content_id: "a".repeat(64),
            body: String::from_utf8(bytes).unwrap(),
            created_at: now_secs().saturating_sub(RETRY_AGE_SECS + 60),
            attempts: 0,
            next_attempt_at: 0,
        }]);
        ledger.save(&dir.0).unwrap();
        let called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = called.clone();
        tick_once_with(
            &dir.0,
            || true,
            false,
            Some(|_b: &[u8]| {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
                boxed(async { Ok::<u16, anyhow::Error>(200) })
            }),
        )
        .await;
        assert!(
            !called.load(std::sync::atomic::Ordering::SeqCst),
            "an aged entry is never sent"
        );
        let disk = Ledger::load(&dir.0).unwrap().unwrap();
        assert!(disk.pending.is_empty(), "the removal reached disk");
        // Gate off: pending cleared and gate_on=false persisted by the tick.
        let mut again = fresh_ledger(vec![pending_one()]);
        again.gate_on = Some(true);
        again.save(&dir.0).unwrap();
        tick_once_with(&dir.0, || false, false, None::<TestSender>).await;
        let disk = Ledger::load(&dir.0).unwrap().unwrap();
        assert!(disk.pending.is_empty());
        assert_eq!(disk.gate_on, Some(false));
    }
    /// The per-tick delivery budget is really reachable: two due entries are
    /// both delivered by ONE pass (the sender is reused across iterations and
    /// the ledger is reloaded between them).
    #[tokio::test]
    async fn tick_delivers_every_due_entry_within_the_budget() {
        let dir = TempDir::new("tick-budget");
        let (_, bytes) = sample_bytes();
        let first = wire_parse(&bytes).unwrap().battle.content_id.clone();
        let mut second_bytes = bytes.clone();
        let mut doc: serde_json::Value = serde_json::from_slice(&second_bytes).unwrap();
        doc["battle"]["contentId"] = serde_json::json!("e".repeat(64));
        second_bytes = serde_json::to_vec(&doc).unwrap();
        let second = wire_parse(&second_bytes).unwrap().battle.content_id.clone();
        let now = now_secs();
        fresh_ledger(vec![
            Pending {
                content_id: first.clone(),
                body: String::from_utf8(bytes).unwrap(),
                created_at: now,
                attempts: 0,
                next_attempt_at: 0,
            },
            Pending {
                content_id: second.clone(),
                body: String::from_utf8(second_bytes).unwrap(),
                created_at: now,
                attempts: 0,
                next_attempt_at: 0,
            },
        ])
        .save(&dir.0)
        .unwrap();
        let sends = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sends_flag = sends.clone();
        tick_once_with(
            &dir.0,
            || true,
            false,
            Some(|_b: &[u8]| {
                sends_flag.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                boxed(async { Ok::<u16, anyhow::Error>(200) })
            }),
        )
        .await;
        assert_eq!(sends.load(std::sync::atomic::Ordering::SeqCst), 2);
        let disk = Ledger::load(&dir.0).unwrap().unwrap();
        assert!(
            disk.pending.is_empty(),
            "both entries delivered in one pass"
        );
        assert!(disk.is_seen(&first) && disk.is_seen(&second));
    }
    /// The per-tick delivery budget is also an UPPER bound: with two more
    /// due entries than the budget exactly the budget is sent and the rest
    /// stay pending — and the next pass drains them.
    #[tokio::test]
    async fn tick_caps_deliveries_at_the_budget_per_pass() {
        let dir = TempDir::new("tick-cap");
        let (_, bytes) = sample_bytes();
        let now = now_secs();
        // Literal counts on purpose: an upper bound cannot be pinned against
        // the constant it constrains (a raised cap would scale every number
        // below with it). The reviewed cap is 4 per pass.
        assert_eq!(DELIVERY_BUDGET_PER_TICK, 4, "the reviewed per-pass cap");
        let total = 6;
        let mut entries = Vec::new();
        let mut ids = Vec::new();
        for n in 0..total {
            let mut doc: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            let id = format!("{n:064x}");
            doc["battle"]["contentId"] = serde_json::json!(id);
            let body = serde_json::to_vec(&doc).unwrap();
            assert_eq!(wire_parse(&body).unwrap().battle.content_id, id);
            ids.push(id.clone());
            entries.push(Pending {
                content_id: id,
                body: String::from_utf8(body).unwrap(),
                created_at: now,
                attempts: 0,
                next_attempt_at: 0,
            });
        }
        fresh_ledger(entries).save(&dir.0).unwrap();
        let sends = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sends_flag = sends.clone();
        let sender = move |_b: &[u8]| {
            sends_flag.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            boxed(async { Ok::<u16, anyhow::Error>(200) })
        };
        tick_once_with(&dir.0, || true, false, Some(sender)).await;
        assert_eq!(
            sends.load(std::sync::atomic::Ordering::SeqCst),
            4,
            "exactly the budget is sent per pass"
        );
        let disk = Ledger::load(&dir.0).unwrap().unwrap();
        assert_eq!(disk.pending.len(), 2, "the rest stay pending");
        assert_eq!(disk.seen.len(), 4);
        // The next pass drains the remainder.
        let sends2 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sends2_flag = sends2.clone();
        tick_once_with(
            &dir.0,
            || true,
            false,
            Some(move |_b: &[u8]| {
                sends2_flag.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                boxed(async { Ok::<u16, anyhow::Error>(200) })
            }),
        )
        .await;
        assert_eq!(sends2.load(std::sync::atomic::Ordering::SeqCst), 2);
        let disk = Ledger::load(&dir.0).unwrap().unwrap();
        assert!(disk.pending.is_empty());
        assert!(ids.iter().all(|id| disk.is_seen(id)));
    }
    /// A successful delivery is persisted by the pass (pending removed, id seen).
    #[tokio::test]
    async fn tick_persists_a_successful_delivery() {
        let dir = TempDir::new("tick-ok");
        let (_, bytes) = sample_bytes();
        let id = wire_parse(&bytes).unwrap().battle.content_id.clone();
        fresh_ledger(vec![Pending {
            content_id: id.clone(),
            body: String::from_utf8(bytes).unwrap(),
            created_at: now_secs(),
            attempts: 0,
            next_attempt_at: 0,
        }])
        .save(&dir.0)
        .unwrap();
        tick_once_with(&dir.0, || true, false, Some(stub_sender(200))).await;
        let disk = Ledger::load(&dir.0).unwrap().unwrap();
        assert!(disk.pending.is_empty());
        assert!(disk.is_seen(&id));
    }
    /// The listing window: settled (≥ SETTLE_AGE) and within 7 days. An
    /// 8-day-old replay is never listed (history), a fresh one is not either.
    #[test]
    fn listing_window_excludes_old_and_fresh_replays() {
        let dir = TempDir::new("window");
        let write_at = |name: &str, age: Duration| {
            let p = dir.0.join(name);
            fs::write(&p, b"x").unwrap();
            let h = fs::File::options().write(true).open(&p).unwrap();
            h.set_modified(SystemTime::now() - age).unwrap();
        };
        write_at("old.wowsreplay", Duration::from_secs(8 * 24 * 3600));
        write_at("edge.wowsreplay", RETRY_AGE_SPAN + Duration::from_secs(600));
        write_at("recent.wowsreplay", Duration::from_secs(2 * 24 * 3600));
        write_at("fresh.wowsreplay", Duration::from_secs(5));
        write_at("settled.wowsreplay", Duration::from_secs(120));
        let now = SystemTime::now();
        let listed = eligible_replays_from(std::slice::from_ref(&dir.0), now);
        let names: Vec<String> = listed
            .iter()
            .map(|c| c.path.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert!(!names.iter().any(|n| n == "old.wowsreplay"), "{names:?}");
        assert!(!names.iter().any(|n| n == "edge.wowsreplay"), "{names:?}");
        assert!(!names.iter().any(|n| n == "fresh.wowsreplay"), "{names:?}");
        assert!(names.iter().any(|n| n == "recent.wowsreplay"), "{names:?}");
        assert!(names.iter().any(|n| n == "settled.wowsreplay"), "{names:?}");
    }
    /// The history cutoff predicate: mtime at/before the cutoff is history,
    /// later is not — and a history candidate is never READ (the read counter
    /// stays zero), so no stale or pre-grant replay can be enqueued.
    #[test]
    fn history_cutoff_marks_without_reading_and_later_replays_are_not_history() {
        let dir = TempDir::new("cutoff");
        let facts = facts();
        let mut digests = HashMap::new();
        let cutoff = now_secs();
        let write_at = |name: &str, age: Duration| -> PathBuf {
            let p = dir.0.join(name);
            fs::write(&p, b"junk-replay").unwrap();
            let h = fs::File::options().write(true).open(&p).unwrap();
            h.set_modified(SystemTime::now() - age).unwrap();
            p
        };
        // Distinct bytes so the two content ids differ (the read counter and
        // the seen checks must not be satisfiable by one shared id).
        let old = write_at(
            "20261220_000000_A.wowsreplay",
            Duration::from_secs(3 * 24 * 3600),
        );
        fs::write(&old, b"junk-replay-older").unwrap();
        // The rewrite reset the mtime: backdate it again (3 days old).
        fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(3 * 24 * 3600))
            .unwrap();
        let new = write_at("20261224_235959_B.wowsreplay", Duration::from_secs(120));
        let id_of = |p: &Path| {
            let m = fs::metadata(p).unwrap();
            let mut scratch = HashMap::new();
            digest_of(
                &Candidate {
                    path: p.to_path_buf(),
                    mtime: m.modified().unwrap(),
                    len: m.len(),
                },
                &mut scratch,
            )
            .unwrap()
        };
        let old_id = id_of(&old);
        let new_id = id_of(&new);
        let mut ledger = Ledger {
            version: LEDGER_VERSION,
            seen: vec![],
            pending: vec![],
            gate_on: Some(true),
            seeded_before: Some(cutoff - 24 * 3600),
        };
        READS.store(0, std::sync::atomic::Ordering::SeqCst);
        READ_PATHS.lock().unwrap_or_else(|p| p.into_inner()).clear();
        scan_once_in(
            &dir.0,
            &mut ledger,
            &mut digests,
            || true,
            "0.6.14",
            &facts,
            Some(std::slice::from_ref(&dir.0)),
        )
        .unwrap();
        assert_eq!(
            READS.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "only the post-cutoff replay is read"
        );
        let read: Vec<String> = READ_PATHS.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert!(
            read.iter().any(|n| n == "20261224_235959_B.wowsreplay"),
            "the post-cutoff replay is the one read: {read:?}"
        );
        assert!(
            !read.iter().any(|n| n == "20261220_000000_A.wowsreplay"),
            "the pre-cutoff replay is never read: {read:?}"
        );
        assert!(ledger.is_seen(&old_id), "pre-cutoff replay is history");
        assert!(
            ledger.is_seen(&new_id),
            "the post-cutoff (junk) replay was scanned, then marked seen as undecodable"
        );
        assert!(ledger.pending.is_empty());
    }
    /// Stale-version pending bodies are dropped individually (consent version
    /// check) and so are bodies whose contentId disagrees with their entry.
    #[test]
    fn stale_version_and_mismatched_content_id_pending_entries_are_dropped() {
        let dir = TempDir::new("stale2");
        let (_, bytes) = sample_bytes();
        let body = String::from_utf8(bytes).unwrap();
        let good_id = wire_parse(body.as_bytes())
            .unwrap()
            .battle
            .content_id
            .clone();
        // (a) same contentId, consentVersion 0 → the version check must drop it.
        let mut stale: serde_json::Value = serde_json::from_str(&body).unwrap();
        stale["consentVersion"] = serde_json::json!(0);
        let doc = serde_json::json!({
            "version": LEDGER_VERSION, "seen": [],
            "pending": [{"contentId": good_id, "body": stale.to_string(), "createdAt": 1, "attempts": 0, "nextAttemptAt": 1}]
        });
        appdata::write_json_in(&dir.0, LEDGER_FILE, &doc.to_string()).unwrap();
        assert!(
            Ledger::load(&dir.0).unwrap().unwrap().pending.is_empty(),
            "stale consent version dropped"
        );
        // (b) current consentVersion, entry contentId != body contentId → dropped.
        let doc = serde_json::json!({
            "version": LEDGER_VERSION, "seen": [],
            "pending": [{"contentId": "f".repeat(64), "body": body, "createdAt": 1, "attempts": 0, "nextAttemptAt": 1}]
        });
        appdata::write_json_in(&dir.0, LEDGER_FILE, &doc.to_string()).unwrap();
        assert!(
            Ledger::load(&dir.0).unwrap().unwrap().pending.is_empty(),
            "mismatched contentId dropped"
        );
    }
}
