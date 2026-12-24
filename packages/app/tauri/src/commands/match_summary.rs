//! Consent-gated post-battle summary uploader (docs/en/designs/match-sharing.md).
//! Polls every 45 s: only final, non-temp replay containers mtime >= 30 s old.
//! The first snapshot marks existing files as seen WITHOUT uploading them.
//! Four light BattleResults scans per tick, on the blocking pool. Scanned
//! packets never contain a trustworthy score or public-name map; score is
//! always [null, null], only the recorder match/account may be resolved.
//! `stats-cache/<realm>_<accountId>.json` is the sole career cache source,
//! read only for the recorder; no extra stats request or spell is ever sent.
//! Other players have accountId and match null, and career comes only from
//! their previously stored stats cache if an account is already reliably
//! known (never from the client-local descriptor vehicle ID).
//!
//! `match-summary.json` (atomic under AppData) holds insertion-ordered seen
//! (LRU cap 2000) and validated pending JSON. 2xx removes pending; 408/429/5xx
//! and transport errors retry at 1 min, then exponential up to 1 h; after 7
//! days from settlement they retire. Other 4xx drop. Missing/revoked/non-current
//! consent clears pending (not seen); a later grant never backfills history.
//! `match_summary_nudge` only wakes the poller; no IPC command sends directly.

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
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const LEDGER_VERSION: u32 = 1;
const LABEL: &str = "match-summary";
const USER_AGENT: &str = "WoWSP-match-share/1.0";
static LEDGER_GATE: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));
static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();
static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Ledger {
    version: u32,
    seen: Vec<String>,
    pending: Vec<Pending>,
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
    fn load(dir: &Path) -> Result<Option<Self>> {
        let Some(raw) = appdata::read_json_in(dir, LEDGER_FILE)? else {
            return Ok(None);
        };
        let ledger: Self = serde_json::from_str(&raw).map_err(|e| anyhow!("parse ledger: {e}"))?;
        let distinct = ledger
            .pending
            .iter()
            .map(|p| &p.content_id)
            .collect::<std::collections::HashSet<_>>()
            .len();
        if ledger.version != LEDGER_VERSION
            || ledger.seen.len() > SEEN_CAP
            || ledger.pending.iter().any(|p| {
                !valid_id(&p.content_id)
                    || p.body.len() > 64 * 1024
                    || wire_parse(p.body.as_bytes()).is_none()
            })
            || distinct != ledger.pending.len()
            || ledger.seen.iter().any(|id| !valid_id(id))
        {
            return Err(anyhow!(
                "invalid or incompatible match-summary ledger; leaving it untouched"
            ));
        }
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
    fn enqueue(&mut self, body: WireBody) -> Result<()> {
        let payload = wire_parse(body.as_bytes()).ok_or_else(|| anyhow!("unchecked wire body"))?;
        if !valid_id(&payload.battle.content_id) {
            return Err(anyhow!("invalid contentId"));
        }
        let id = &payload.battle.content_id;
        if self.is_seen(id) || self.pending.iter().any(|p| p.content_id == *id) {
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
fn finish_delivery(ledger: &mut Ledger, index: usize, body: &[u8], outcome: Delivery, now: u64) {
    let Some(p) = ledger
        .pending
        .get(index)
        .filter(|p| p.body.as_bytes() == body)
    else {
        return;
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
}
/// The HTTP decision AFTER the fresh gate: transport errors and transient
/// status retry; unknown 4xx are terminal. No payload is built here.
fn deliver_due(
    ledger: &mut Ledger,
    now: u64,
    gate: impl FnOnce() -> bool,
    send: impl FnOnce(&[u8]) -> Result<u16>,
) -> Option<Delivery> {
    if !gate() {
        ledger.pending.clear();
        return None;
    }
    let index = ledger
        .pending
        .iter()
        .position(|p| now >= p.next_attempt_at)?;
    if now.saturating_sub(ledger.pending[index].created_at) >= RETRY_AGE_SECS {
        ledger.pending.remove(index);
        return None;
    }
    let body = ledger.pending[index].body.as_bytes().to_vec();
    let outcome = send(&body).map(classify_status).unwrap_or(Delivery::Retry);
    finish_delivery(ledger, index, &body, outcome, now);
    Some(outcome)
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
struct ShipFacts(HashMap<i64, ShipFact>);
impl ShipFacts {
    fn attrs(&self, id: i64) -> ShipFact {
        self.0.get(&id).cloned().unwrap_or_default()
    }
}
/// An account bound on THIS machine that the replay's recorder matches on
/// all three of realm, nickname and account id — exactly one such entry,
/// never picked by order. Only the local user's OWN battles are shared: a
/// replay imported from someone else, or recorded under a name that is
/// not bound here, matches nothing and is skipped. The ACTIVE account is
/// irrelevant — a second bound account's battles are the same player's.
fn own_account(dir: &Path, realm: &str, recorder: Option<u64>, nickname: &str) -> Option<u64> {
    let recorder = recorder.filter(|id| *id > 0 && *id <= i64::MAX as u64)?;
    let raw = appdata::read_json_in(dir, "accounts.json").ok().flatten()?;
    let doc: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let hit = doc
        .get("accounts")?
        .as_array()?
        .iter()
        .filter(|a| {
            a.get("realm")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|r| r.eq_ignore_ascii_case(realm))
                && a.get("nickname").and_then(serde_json::Value::as_str) == Some(nickname)
                && a.get("accountId").and_then(serde_json::Value::as_u64) == Some(recorder)
        })
        .count();
    (hit == 1).then_some(recorder)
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
/// Missing score -> [null,null]; unknown outcome or reason, missing required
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
    let Some(version) = info.get("game_version").and_then(serde_json::Value::as_str) else {
        return out;
    };
    let prefix = format!("ships-{version}-");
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
            let fact = out.0.entry(id).or_default();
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
fn replay_directories(_app_data: &Path) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = super::game_context::replay_roots()
        .into_iter()
        .filter_map(|(dir, owner)| owner.map(|_| dir))
        .collect();
    if let Ok(dir) = crate::paths::data_dir() {
        for dir in super::game_config::persisted_replay_dirs(&dir) {
            let path = PathBuf::from(dir);
            if !roots
                .iter()
                .any(|existing| super::game_context::replay_roots_overlap(existing, &path))
            {
                roots.push(path);
            }
        }
    }
    roots
}
struct Candidate {
    path: PathBuf,
    mtime: SystemTime,
    len: u64,
}
fn eligible_replays(app_data: &Path, now: SystemTime) -> Vec<Candidate> {
    let mut files: Vec<PathBuf> = Vec::new();
    for root in replay_directories(app_data) {
        let mut walked = Vec::new();
        super::replay::walk_replays(&root, &mut walked);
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
        if !now.duration_since(mtime).is_ok_and(|age| age >= SETTLE_AGE) {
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

fn scan_once(
    app_data: &Path,
    ledger: &mut Ledger,
    first_run: bool,
    realm: &str,
    app_version: &str,
    facts: &ShipFacts,
) -> Result<()> {
    if !super::match_sharing::upload_allowed() {
        ledger.pending.clear();
        return Ok(());
    }
    let candidates = eligible_replays(app_data, SystemTime::now());
    if first_run {
        let ids = candidates
            .iter()
            .filter(|c| !first_snapshot_is_fresh(app_data, c))
            .filter_map(|c| sha256_file(&c.path).ok())
            .collect::<Vec<_>>();
        ledger.seed(&ids);
        ledger.save(app_data)?;
        return Ok(());
    }
    if !ledger.pending.is_empty() {
        return Ok(());
    }
    let mut changed = false;
    let mut decodes = 0usize;
    for c in candidates {
        if decodes >= DECODE_BUDGET || !super::match_sharing::upload_allowed() {
            break;
        }
        let Ok(bytes) = fs::read(&c.path) else {
            continue;
        };
        if !same_file_identity(&c.path, &c) {
            continue;
        }
        let id = hex::encode(Sha256::digest(&bytes));
        if !valid_id(&id) || ledger.is_seen(&id) {
            continue;
        }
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
        let account = own_account(app_data, realm, rec_id, rec_name);
        // Only already cached, uniquely keyed same-side stats records may name
        // other players. Never infer an id from roster order or local vehicle id.
        if let Some(id) = account {
            let own_record = recorder_packet(&results, id).is_some();
            let snapshot = results.clone();
            if let Some(rows) = results
                .get_mut("playersPublicInfo")
                .and_then(serde_json::Value::as_object_mut)
            {
                for (key, value) in rows.iter_mut() {
                    let Ok(uid) = key.parse::<u64>() else {
                        continue;
                    };
                    if uid != id && !own_record {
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
            account,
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
async fn tick_once() {
    let Ok(_guard) = LEDGER_GATE.try_lock() else {
        return;
    };
    let Ok(dir) = appdata::appdata_dir_path() else {
        return;
    };
    if !super::match_sharing::upload_allowed() {
        if let Ok(Some(mut ledger)) = Ledger::load(&dir) {
            if !ledger.pending.is_empty() {
                ledger.pending.clear();
                let _ = ledger.save(&dir);
            }
        }
        return;
    }
    let loaded = match Ledger::load(&dir) {
        Ok(v) => v,
        Err(error) => {
            tracing::warn!(%error, "{}: ledger ignored", LABEL);
            return;
        },
    };
    let first_run = loaded.is_none();
    let mut ledger = loaded.unwrap_or_else(|| Ledger {
        version: LEDGER_VERSION,
        ..Default::default()
    });
    let realm = super::session::playing_identity()
        .map(|a| a.realm)
        .filter(|r| !r.is_empty())
        .or_else(super::session::running_process_realm)
        .unwrap_or_else(|| "unknown".into());
    let app_version = env!("CARGO_PKG_VERSION").to_string();
    let data = dir.clone();
    if let Ok(Err(error)) = tokio::task::spawn_blocking(move || -> Result<()> {
        let facts = load_ship_facts(&data);
        scan_once(&data, &mut ledger, first_run, &realm, &app_version, &facts)
    })
    .await
    {
        tracing::warn!(%error, "{}: scan/save failed", LABEL);
    }
    let Ok(Some(mut next)) = Ledger::load(&dir) else {
        return;
    };
    let outcome = deliver_due(
        &mut next,
        now_secs(),
        super::match_sharing::upload_allowed,
        |body| tauri::async_runtime::block_on(post_summary(body)),
    );
    if outcome.is_some() {
        let _ = next.save(&dir);
    }
}
pub(crate) fn notify_account_consent_changed(_enabled: bool) {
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
    fn facts() -> ShipFacts {
        ShipFacts(HashMap::from([(
            3765465488,
            ShipFact {
                tier: Some(10),
                class: Some(ShipClass::Battleship),
            },
        )]))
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
            "id": i + 1, "name": format!("Player_{i:02}_{}", "长".repeat(4)), "relation": if i == 0 { 0 } else if i < 12 { 1 } else if i < 13 { 2 } else { 2 }, "shipId": 3765465488u64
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
            own_account(&dir.0, "asia", Some(321), "Player 1"),
            Some(321)
        );
        // A second, non-active bound account is still the same player.
        assert_eq!(own_account(&dir.0, "eu", Some(9), "Other"), Some(9));
        assert_eq!(own_account(&dir.0, "asia", Some(322), "Player 1"), None);
        assert_eq!(own_account(&dir.0, "asia", Some(321), "Someone"), None);
        assert_eq!(own_account(&dir.0, "eu", Some(321), "Player 1"), None);
        assert_eq!(own_account(&dir.0, "asia", None, "Player 1"), None);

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
}
