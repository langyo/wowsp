//! Post-battle match-summary intake (`POST /api/matches`) — the policy half of
//! the desktop app's OPT-IN "share match summaries in exchange for
//! cache-mesh acceleration" feature (the consent itself is the client's
//! gate; a node that wants no part of it simply disables the route, and
//! the health document says so through `capabilities.matches`). One request is one
//! finished PvP battle: the roster with career summaries, this match's
//! per-player results, the map / mode / outcome. Nothing in it is a
//! replay file, and nothing is ever served back — the store is a
//! write-only collection the maintainer drains offline.
//!
//! Pure like the rest of relay-core: the wire model + its STRICT
//! validation into a [`ValidatedMatch`], the response documents, the
//! pre-body request [`gate`] (so "413 before parsing" is a tested
//! decision, not a transport's habit), the bounded body collector, and
//! the [`MatchStore`] seam both transports implement — the Worker stores
//! into the `MATCHES_R2` bucket, the native server into a SQLite table.
//! Both are idempotent on `battle.contentId`: a stored id is never
//! rewritten.
//!
//! Wire contract (schema 1; the client sends
//! `content-type: application/json` and `user-agent: WoWSP-match-share/1.0`):
//!
//! ```text
//! POST /api/matches            body <= 64 KiB
//!   200 {"ok":true,"dedup":false}                 first store of this contentId
//!   200 {"ok":true,"dedup":true}                  contentId already stored
//!   400 {"error":"invalid","detail":"<short>"}   shape / cap violation
//!   404 {"error":"not_found"}                     the node does not serve the feature
//!   405 {"error":"method_not_allowed"}            anything but POST
//!   413 {"error":"too_large"}                     body over the cap
//!   415 {"error":"unsupported_media_type"}        not application/json
//!   429 {"error":"rate_limited"}                  per-IP hourly budget (+ Retry-After)
//!   503 {"error":"store_unavailable"}             the storage seam failed
//! ```
//!
//! Strictness is deliberate: every object is `deny_unknown_fields`, so the
//! store can never hold a field outside this contract (a client that adds
//! one is refused with the field's name, not silently persisted). A schema
//! bump therefore starts here.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

// ── caps ───────────────────────────────────────────────────────────────

/// The only schema number this intake understands.
pub const SCHEMA: u32 = 1;
/// Lowest accepted `consentVersion` (the consent text revision the user
/// agreed to; 0 means none was recorded).
pub const CONSENT_VERSION_MIN: u32 = 1;
/// Request body cap in bytes — 413 above it, enforced before parsing.
pub const BODY_MAX: usize = 64 * 1024;
/// Per-IP hourly budget — 429 above it.
pub const RATE_PER_HOUR: u64 = 60;
/// The user agent the contract's client sends (informational: never
/// enforced — proxies rewrite the header, and nothing gates on it).
pub const USER_AGENT: &str = "WoWSP-match-share/1.0";
/// Length of `battle.contentId` (lowercase hex).
pub const CONTENT_ID_LEN: usize = 64;
/// Teams per match: EXACTLY the two sides of a PvP battle. The intake is
/// strict — a client that cannot shape a two-sided roster skips the
/// battle instead of sending a reduced one (docs/en/designs/
/// match-sharing.md section 4).
pub const TEAMS_MIN: usize = 2;
pub const TEAMS_MAX: usize = 2;
/// Highest team id: the two ids are distinct and below [`TEAMS_MAX`], so
/// they are exactly 0 and 1 and a `winner` can only name one of them.
pub const TEAM_ID_MAX: u8 = 1;
/// Players per team (a 12 v 12 battle is the game's largest format).
pub const PLAYERS_PER_TEAM_MAX: usize = 12;
/// Character caps of the free-text members (chars, not bytes).
pub const NAME_MAX_CHARS: usize = 64;
pub const MAP_MAX_CHARS: usize = 64;
pub const MODE_MAX_CHARS: usize = 32;
pub const VERSION_MAX_CHARS: usize = 32;
/// Unknown realms are accepted (the game gains realms; a summary is not
/// the place to refuse them) — only the length is capped.
pub const REALM_MAX_CHARS: usize = 16;
pub const STARTED_AT_MAX_LEN: usize = 40;
/// Team score entries per match.
pub const SCORE_MAX: usize = 2;
pub const SCORE_ENTRY_MAX: u32 = 100_000;
/// A battle never runs a day; the bound only refuses nonsense.
pub const DURATION_SECS_MAX: u32 = 86_400;
/// Tiers are I–XI today (superships are XI); the headroom absorbs a
/// future tier without a client/server lockstep.
pub const TIER_MAX: u8 = 15;
pub const KILLS_MAX: u8 = 50;
pub const PR_MAX: f64 = 10_000.0;
pub const AVG_DAMAGE_MAX: f64 = 1_000_000.0;

// ── error + response documents ─────────────────────────────────────────

/// The 400 detail: a short machine code naming the offending member
/// (`teams[0].players[3].name`, `missing:map`, `unknown:foo`, `schema`,
/// `json`) — never a serde message verbatim.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invalid {
    pub detail: String,
}

impl Invalid {
    pub fn new(detail: impl Into<String>) -> Self {
        Self {
            detail: detail.into(),
        }
    }

    /// The short detail for a serde failure: field names survive, the
    /// long "expected one of ..." lists do not.
    fn parse(error: &serde_json::Error) -> Self {
        let message = error.to_string();
        let field = |marker: &str| {
            message.strip_prefix(marker).and_then(|rest| {
                rest.strip_prefix('`')
                    .and_then(|rest| rest.split('`').next())
            })
        };
        if let Some(name) = field("missing field ") {
            return Self::new(format!("missing:{name}"));
        }
        if let Some(name) = field("unknown field ") {
            return Self::new(format!("unknown:{name}"));
        }
        if message.starts_with("invalid value") {
            // A typed number outside its type (negative, overflow).
            return Self::new("number");
        }
        if message.starts_with("invalid type") || message.starts_with("invalid length") {
            return Self::new("type");
        }
        // Syntax, EOF, depth, out-of-range literals: not a document.
        Self::new("json")
    }
}

impl fmt::Display for Invalid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.detail)
    }
}

/// The stable error codes of the intake (the `error` member).
pub const ERR_INVALID: &str = "invalid";
pub const ERR_NOT_FOUND: &str = "not_found";
pub const ERR_METHOD_NOT_ALLOWED: &str = "method_not_allowed";
pub const ERR_TOO_LARGE: &str = "too_large";
pub const ERR_UNSUPPORTED_MEDIA_TYPE: &str = "unsupported_media_type";
pub const ERR_RATE_LIMITED: &str = "rate_limited";
pub const ERR_STORE_UNAVAILABLE: &str = "store_unavailable";

/// The JSON body of a refusal: `{"error":"<code>"}`.
pub fn error_body(code: &str) -> String {
    serde_json::to_string(&serde_json::json!({ "error": code }))
        .unwrap_or_else(|_| "{\"error\":\"invalid\"}".to_string())
}

// ── wire model ─────────────────────────────────────────────────────────

/// The request document (schema 1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MatchPayload {
    pub schema: u32,
    pub consent_version: u32,
    pub client: ClientInfo,
    pub battle: BattleInfo,
    pub teams: Vec<TeamSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClientInfo {
    pub app_version: String,
    pub realm: String,
    pub client_version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BattleInfo {
    /// 64 lowercase hex — the sha256 of the replay container, and the
    /// storage key of the summary.
    pub content_id: String,
    /// RFC 3339-ish timestamp (see [`valid_rfc3339`]).
    pub started_at: String,
    pub map: String,
    pub mode: String,
    pub duration_secs: u32,
    /// Winning team id; `None` = a draw.
    pub winner: Option<u8>,
    pub win_reason: WinReason,
    /// One entry per team, each optional (an unscorable mode).
    pub score: Vec<Option<u32>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WinReason {
    Captures,
    Destruction,
    Points,
    Time,
    Draw,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamSummary {
    pub team_id: u8,
    pub result: TeamResult,
    pub players: Vec<PlayerSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TeamResult {
    Win,
    Loss,
    Draw,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlayerSummary {
    /// `None` for a bot, or an account the replay does not name.
    pub account_id: Option<u64>,
    pub name: String,
    pub ship_id: u64,
    pub tier: Option<u8>,
    pub class: Option<ShipClass>,
    pub career: Option<CareerStats>,
    /// JSON key `match`: this battle's results.
    #[serde(rename = "match")]
    pub match_stats: Option<MatchStats>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ShipClass {
    Destroyer,
    Cruiser,
    Battleship,
    AirCarrier,
    Submarine,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CareerStats {
    pub battles: u32,
    pub wins: u32,
    pub pr: f64,
    pub avg_damage: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MatchStats {
    pub damage: u32,
    pub kills: u8,
    pub xp: Option<u32>,
    pub survived: bool,
}

// ── validation ─────────────────────────────────────────────────────────

/// A summary that passed every cap, with the bytes to store.
///
/// The stored [`body`](Self::body) is the payload re-serialized
/// canonically — the same document the types above describe, compact,
/// stable key order — so two clients posting one `contentId` with
/// different formatting produce byte-identical objects, and the store
/// never holds anything the validator did not type-check.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedMatch {
    payload: MatchPayload,
    body: Vec<u8>,
}

impl ValidatedMatch {
    pub fn payload(&self) -> &MatchPayload {
        &self.payload
    }

    /// `battle.contentId` — the storage key of the summary.
    pub fn content_id(&self) -> &str {
        &self.payload.battle.content_id
    }

    /// The canonical JSON bytes to store (never larger than the request).
    pub fn body(&self) -> &[u8] {
        &self.body
    }

    /// The storage key both transports use: `matches/<contentId>.json`
    /// (the R2 object key; informational on the SQLite side, where the
    /// id is the primary key).
    pub fn object_key(&self) -> String {
        object_key(self.content_id())
    }
}

/// `matches/<contentId>.json` — the key layout of the store.
pub fn object_key(content_id: &str) -> String {
    format!("matches/{content_id}.json")
}

/// Parse + validate one request body. The caps are applied in wire
/// order; the first violation is the one reported.
pub fn validate(body: &[u8]) -> Result<ValidatedMatch, Invalid> {
    let raw: Value = serde_json::from_slice(body).map_err(|e| Invalid::parse(&e))?;
    if !raw.is_object() {
        return Err(Invalid::new("json"));
    }
    // The schema gate runs BEFORE the typed parse so a future schema
    // answers "schema", not "unknown:<its new fields>".
    if raw.get("schema").and_then(Value::as_u64) != Some(SCHEMA as u64) {
        return Err(Invalid::new("schema"));
    }
    // Enum members are checked by path first: serde would refuse an
    // unknown variant with the whole expected list and no field name.
    if let Some(invalid) = enum_slips(&raw) {
        return Err(invalid);
    }
    let payload: MatchPayload =
        serde_json::from_value(raw).map_err(|e| Invalid::parse(&e))?;
    check_caps(&payload)?;
    let canonical = serde_json::to_vec(&payload).unwrap_or_else(|_| body.to_vec());
    Ok(ValidatedMatch {
        payload,
        body: canonical,
    })
}

/// The three enum members, by path (see [`validate`]).
fn enum_slips(raw: &Value) -> Option<Invalid> {
    let battle = raw.get("battle")?;
    let text = |v: Option<&Value>| match v {
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    };
    if let Some(s) = text(battle.get("winReason")) {
        if serde_json::from_value::<WinReason>(Value::String(s)).is_err() {
            return Some(Invalid::new("battle.winReason"));
        }
    }
    for (t, team) in raw
        .get("teams")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if let Some(s) = text(team.get("result")) {
            if serde_json::from_value::<TeamResult>(Value::String(s)).is_err() {
                return Some(Invalid::new(format!("teams[{t}].result")));
            }
        }
        for (p, player) in team
            .get("players")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            if let Some(s) = text(player.get("class")) {
                if serde_json::from_value::<ShipClass>(Value::String(s)).is_err() {
                    return Some(Invalid::new(format!("teams[{t}].players[{p}].class")));
                }
            }
        }
    }
    None
}

/// Every cap on a typed payload (serde already refused wrong JSON types,
/// negative integers and unknown / missing members).
fn check_caps(p: &MatchPayload) -> Result<(), Invalid> {
    if p.consent_version < CONSENT_VERSION_MIN {
        return Err(Invalid::new("consentVersion"));
    }
    let c = &p.client;
    check_text(&c.app_version, VERSION_MAX_CHARS, "client.appVersion")?;
    check_text(&c.realm, REALM_MAX_CHARS, "client.realm")?;
    check_text(&c.client_version, VERSION_MAX_CHARS, "client.clientVersion")?;

    let b = &p.battle;
    if b.content_id.len() != CONTENT_ID_LEN
        || !b
            .content_id
            .bytes()
            .all(|x| x.is_ascii_digit() || (b'a'..=b'f').contains(&x))
    {
        return Err(Invalid::new("battle.contentId"));
    }
    if b.started_at.len() > STARTED_AT_MAX_LEN || !valid_rfc3339(&b.started_at) {
        return Err(Invalid::new("battle.startedAt"));
    }
    check_text(&b.map, MAP_MAX_CHARS, "battle.map")?;
    check_text(&b.mode, MODE_MAX_CHARS, "battle.mode")?;
    if b.duration_secs > DURATION_SECS_MAX {
        return Err(Invalid::new("battle.durationSecs"));
    }
    if b.winner.is_some_and(|w| w > TEAM_ID_MAX) {
        return Err(Invalid::new("battle.winner"));
    }
    if b.score.len() > SCORE_MAX {
        return Err(Invalid::new("battle.score"));
    }
    for (i, entry) in b.score.iter().enumerate() {
        if entry.is_some_and(|n| n > SCORE_ENTRY_MAX) {
            return Err(Invalid::new(format!("battle.score[{i}]")));
        }
    }

    if !(TEAMS_MIN..=TEAMS_MAX).contains(&p.teams.len()) {
        return Err(Invalid::new("teams"));
    }
    let mut seen_teams = [false; TEAMS_MAX];
    for (t, team) in p.teams.iter().enumerate() {
        if team.team_id > TEAM_ID_MAX {
            return Err(Invalid::new(format!("teams[{t}].teamId")));
        }
        if std::mem::replace(&mut seen_teams[team.team_id as usize], true) {
            return Err(Invalid::new(format!("teams[{t}].teamId")));
        }
        // A side with no players is not a roster: both sides are non-empty
        // and neither exceeds the game's largest format.
        if team.players.is_empty() || team.players.len() > PLAYERS_PER_TEAM_MAX {
            return Err(Invalid::new(format!("teams[{t}].players")));
        }
        for (j, player) in team.players.iter().enumerate() {
            let path = |member: &str| format!("teams[{t}].players[{j}].{member}");
            if player.name.chars().count() > NAME_MAX_CHARS || !clean_text(&player.name) {
                return Err(Invalid::new(path("name")));
            }
            if player.tier.is_some_and(|tier| tier == 0 || tier > TIER_MAX) {
                return Err(Invalid::new(path("tier")));
            }
            if let Some(career) = &player.career {
                if career.wins > career.battles {
                    return Err(Invalid::new(path("career.wins")));
                }
                if !sane_float(career.pr, PR_MAX) {
                    return Err(Invalid::new(path("career.pr")));
                }
                if !sane_float(career.avg_damage, AVG_DAMAGE_MAX) {
                    return Err(Invalid::new(path("career.avgDamage")));
                }
            }
            if player
                .match_stats
                .as_ref()
                .is_some_and(|m| m.kills > KILLS_MAX)
            {
                return Err(Invalid::new(path("match.kills")));
            }
        }
    }
    // A decided battle names one of the two sides present (the id cap above
    // already confines it to 0 / 1; this ties it to the roster as well).
    if b.winner.is_some_and(|w| !seen_teams[w as usize]) {
        return Err(Invalid::new("battle.winner"));
    }
    Ok(())
}

/// A short free-text member: non-empty, within its cap, no control
/// characters (a nickname may carry any printable Unicode).
fn check_text(s: &str, max_chars: usize, member: &str) -> Result<(), Invalid> {
    if s.is_empty() || s.chars().count() > max_chars || !clean_text(s) {
        return Err(Invalid::new(member));
    }
    Ok(())
}

fn clean_text(s: &str) -> bool {
    !s.chars().any(char::is_control)
}

/// Finite, non-negative and under the cap (JSON itself cannot carry
/// NaN / inf — serde_json refuses the literals — but the type can, so
/// the validator does not rely on the parser).
fn sane_float(n: f64, max: f64) -> bool {
    n.is_finite() && n >= 0.0 && n <= max
}

/// RFC 3339-ish timestamp: `YYYY-MM-DD[T ]HH:MM:SS[.frac][Z|±HH:MM]`
/// (the fraction is any number of digits; the second may be 60 for a
/// leap second; there is no offset-less form).
pub fn valid_rfc3339(s: &str) -> bool {
    let b = s.as_bytes();
    let (Some(_year), Some(month), Some(day)) = (digits(b, 0, 4), digits(b, 5, 2), digits(b, 8, 2))
    else {
        return false;
    };
    if b[4] != b'-' || b[7] != b'-' || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return false;
    }
    if !matches!(b.get(10), Some(b'T' | b't' | b' ')) {
        return false;
    }
    let (Some(hour), Some(minute), Some(second)) =
        (digits(b, 11, 2), digits(b, 14, 2), digits(b, 17, 2))
    else {
        return false;
    };
    if b[13] != b':' || b[16] != b':' || hour > 23 || minute > 59 || second > 60 {
        return false;
    }
    let mut rest = &b[19..];
    if rest.first() == Some(&b'.') {
        let frac = rest[1..]
            .iter()
            .take_while(|x| x.is_ascii_digit())
            .count();
        if frac == 0 {
            return false;
        }
        rest = &rest[1 + frac..];
    }
    match rest {
        b"Z" | b"z" => true,
        [sign, h1, h2, b':', m1, m2] if matches!(sign, b'+' | b'-') => {
            let (Some(hh), Some(mm)) = (two(*h1, *h2), two(*m1, *m2)) else {
                return false;
            };
            hh <= 23 && mm <= 59
        },
        _ => false,
    }
}

/// `n` ASCII digits at `at`, as a number.
fn digits(b: &[u8], at: usize, n: usize) -> Option<u32> {
    let slice = b.get(at..at + n)?;
    if !slice.iter().all(u8::is_ascii_digit) {
        return None;
    }
    slice
        .iter()
        .try_fold(0u32, |acc, d| acc.checked_mul(10)?.checked_add((d - b'0') as u32))
}

fn two(a: u8, b: u8) -> Option<u32> {
    if a.is_ascii_digit() && b.is_ascii_digit() {
        Some((a - b'0') as u32 * 10 + (b - b'0') as u32)
    } else {
        None
    }
}

// ── the pre-body gate ──────────────────────────────────────────────────

/// What a transport reads off the request line + headers — nothing of
/// the body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestFacts<'a> {
    /// The node serves the feature (worker: the `MATCHES_R2` binding is
    /// present; server: `matches_enabled`).
    pub enabled: bool,
    pub post: bool,
    pub content_type: Option<&'a str>,
    pub content_length: Option<u64>,
}

/// A refusal to answer before the body is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
}

/// The order of the early answers, decided here for BOTH transports: a
/// disabled node answers 404 for every method (exactly like an absent
/// route — no capability is served while the health document says it
/// is off), then 405, then the content type, then the advertised
/// length (413 BEFORE any byte is read or parsed).
pub fn gate(facts: &RequestFacts) -> Result<(), Refusal> {
    let refuse = |status: u16, code: &'static str| Err(Refusal { status, code });
    if !facts.enabled {
        return refuse(404, ERR_NOT_FOUND);
    }
    if !facts.post {
        return refuse(405, ERR_METHOD_NOT_ALLOWED);
    }
    if !facts.content_type.is_some_and(is_json_content_type) {
        return refuse(415, ERR_UNSUPPORTED_MEDIA_TYPE);
    }
    if facts.content_length.is_some_and(|n| n > BODY_MAX as u64) {
        return refuse(413, ERR_TOO_LARGE);
    }
    Ok(())
}

/// `application/json`, optionally parameterized (`; charset=utf-8`).
pub fn is_json_content_type(content_type: &str) -> bool {
    content_type
        .split(';')
        .next()
        .is_some_and(|essence| essence.trim().eq_ignore_ascii_case("application/json"))
}

// ── the bounded body ───────────────────────────────────────────────────

/// A body collector that stops at [`BODY_MAX`]: a chunked or lying
/// sender is cut off at the cap instead of buffered whole.
#[derive(Debug, Default)]
pub struct BodyCap {
    buf: Vec<u8>,
    over: bool,
}

impl BodyCap {
    /// Add a chunk. `false` once the cap is passed (the buffer then
    /// holds only the first `BODY_MAX` bytes; later chunks are dropped).
    pub fn push(&mut self, chunk: &[u8]) -> bool {
        if self.over {
            return false;
        }
        let room = BODY_MAX.saturating_sub(self.buf.len());
        let take = room.min(chunk.len());
        self.buf.extend_from_slice(&chunk[..take]);
        self.over = take < chunk.len();
        !self.over
    }

    /// The buffered bytes; `None` when the body passed the cap.
    pub fn finish(self) -> Option<Vec<u8>> {
        (!self.over).then_some(self.buf)
    }
}

// ── storage seam + receipt ─────────────────────────────────────────────

/// The storage seam of the intake. `put` is IDEMPOTENT: it answers
/// `Ok(true)` when the content id is already stored and writes nothing
/// in that case (a stored document is never rewritten).
pub trait MatchStore {
    fn put(
        &self,
        summary: &ValidatedMatch,
    ) -> impl std::future::Future<Output = Result<bool, StoreError>>;
}

/// Why a [`MatchStore`] could not answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreError {
    /// The backing store errored (R2 / SQLite failure).
    Unavailable,
}

/// The 200 document: the dedup decision in wire form.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Receipt {
    pub ok: bool,
    /// `true` = the content id was already stored.
    pub dedup: bool,
}

impl Receipt {
    /// The receipt for a store that answered `existed` (see
    /// [`MatchStore::put`]).
    pub fn for_put(existed: bool) -> Self {
        Self {
            ok: true,
            dedup: existed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HEX: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    /// The contract's example player.
    fn player() -> Value {
        json!({
            "accountId": 2023207669,
            "name": "nickname",
            "shipId": 3765465488u64,
            "tier": 10,
            "class": "Battleship",
            "career": { "battles": 12000, "wins": 6120, "pr": 1850.4, "avgDamage": 98000.5 },
            "match": { "damage": 87210, "kills": 1, "xp": 1530, "survived": false }
        })
    }

    fn team(id: u64, players: usize) -> Value {
        json!({ "teamId": id, "result": "win", "players": vec![player(); players] })
    }

    /// The contract's example document (both sides; the second shows the
    /// minimal one-player roster).
    fn example() -> Value {
        json!({
            "schema": 1,
            "consentVersion": 1,
            "client": { "appVersion": "0.6.14", "realm": "asia", "clientVersion": "15.10.0" },
            "battle": {
                "contentId": HEX,
                "startedAt": "2026-12-24T07:51:03Z",
                "map": "01_fault_line",
                "mode": "pvp",
                "durationSecs": 1120,
                "winner": 0,
                "winReason": "captures",
                "score": [1000, 540]
            },
            "teams": [team(0, 1), team(1, 1)]
        })
    }

    fn bytes(v: &Value) -> Vec<u8> {
        serde_json::to_vec(v).unwrap()
    }

    /// The example with one edit applied, serialized.
    fn edited(f: impl FnOnce(&mut Value)) -> Vec<u8> {
        let mut v = example();
        f(&mut v);
        bytes(&v)
    }

    /// The 400 detail `validate` answers for `body`.
    fn detail(body: &[u8]) -> String {
        validate(body).unwrap_err().detail
    }

    fn remove(v: &mut Value, key: &str) {
        v.as_object_mut().unwrap().remove(key);
    }

    #[test]
    fn contract_example_validates_and_round_trips() {
        let doc = example();
        let got = validate(&bytes(&doc)).unwrap();
        assert_eq!(got.content_id(), HEX);
        assert_eq!(got.object_key(), format!("matches/{HEX}.json"));
        assert_eq!(object_key("ab"), "matches/ab.json");
        // The stored bytes are the SAME document, canonically spelled.
        assert_eq!(serde_json::from_slice::<Value>(got.body()).unwrap(), doc);
        assert_eq!(got.payload().battle.win_reason, WinReason::Captures);
        assert_eq!(got.payload().teams[0].players[0].match_stats.as_ref().unwrap().xp, Some(1530));
    }

    #[test]
    fn stored_body_is_canonical_regardless_of_request_formatting() {
        let compact = bytes(&example());
        let pretty = serde_json::to_string_pretty(&example()).unwrap();
        let spaced = format!("  {pretty}\n\n");
        let a = validate(spaced.as_bytes()).unwrap();
        let b = validate(&compact).unwrap();
        // Same document in, same canonical bytes out — whatever the
        // request's key order or whitespace; struct order, no padding.
        assert_eq!(a.body(), b.body());
        assert!(!a.body().contains(&b'\n'));
        assert_eq!(a.body().len(), compact.len());
        assert!(a.body().len() < spaced.len());
    }

    #[test]
    fn nullable_members_accept_null_and_absence() {
        for absent in [false, true] {
            let body = edited(|v| {
                {
                    let battle = &mut v["battle"];
                    if absent {
                        battle.as_object_mut().unwrap().remove("winner");
                        battle["score"] = json!([]);
                    } else {
                        battle["winner"] = Value::Null;
                        battle["score"] = json!([null, null]);
                        battle["winReason"] = json!("draw");
                    }
                }
                let p = &mut v["teams"][0]["players"][0];
                for key in ["accountId", "tier", "class", "career", "match"] {
                    if absent {
                        p.as_object_mut().unwrap().remove(key);
                    } else {
                        p[key] = Value::Null;
                    }
                }
            });
            let got = validate(&body).unwrap();
            assert_eq!(got.payload().battle.winner, None);
            assert!(got.payload().teams[0].players[0].career.is_none());
        }
        // xp is nullable inside a present match block.
        let body = edited(|v| v["teams"][0]["players"][0]["match"]["xp"] = Value::Null);
        assert!(validate(&body).is_ok());
    }

    #[test]
    fn schema_gate_is_first() {
        assert_eq!(detail(&edited(|v| v["schema"] = json!(2))), "schema");
        assert_eq!(detail(&edited(|v| v["schema"] = json!(0))), "schema");
        assert_eq!(detail(&edited(|v| v["schema"] = json!("1"))), "schema");
        assert_eq!(detail(&edited(|v| v["schema"] = json!(1.0))), "schema");
        assert_eq!(detail(&edited(|v| remove(v, "schema"))), "schema");
    }

    #[test]
    fn consent_version_must_be_recorded() {
        assert_eq!(detail(&edited(|v| v["consentVersion"] = json!(0))), "consentVersion");
        assert_eq!(detail(&edited(|v| v["consentVersion"] = json!(-1))), "number");
        assert!(validate(&edited(|v| v["consentVersion"] = json!(7))).is_ok());
    }

    #[test]
    fn not_a_document() {
        for body in ["", "{", "[]", "null", "42", "\"x\""] {
            assert_eq!(detail(body.as_bytes()), "json", "{body:?}");
        }
        // JSON has no infinity: the literal is a syntax error to serde_json.
        let mut text = String::from_utf8(edited(|v| v["schema"] = json!(2))).unwrap();
        text = text.replace("\"schema\":2", "\"schema\":1e999");
        assert_eq!(detail(text.as_bytes()), "json", "{text}");
    }

    #[test]
    fn missing_members_are_named() {
        assert_eq!(detail(&edited(|v| remove(v, "client"))), "missing:client");
        assert_eq!(detail(&edited(|v| remove(v, "teams"))), "missing:teams");
        assert_eq!(detail(&edited(|v| remove(&mut v["battle"], "map"))), "missing:map");
        assert_eq!(detail(&edited(|v| remove(&mut v["battle"], "winReason"))), "missing:winReason");
        assert_eq!(detail(&edited(|v| remove(&mut v["client"], "realm"))), "missing:realm");
        let body = edited(|v| remove(&mut v["teams"][0]["players"][0], "name"));
        assert_eq!(detail(&body), "missing:name");
        let body = edited(|v| remove(&mut v["teams"][0]["players"][0]["match"], "survived"));
        assert_eq!(detail(&body), "missing:survived");
    }

    #[test]
    fn unknown_members_are_refused_by_name() {
        assert_eq!(detail(&edited(|v| v["foo"] = json!(1))), "unknown:foo");
        let body = edited(|v| v["battle"]["replay"] = json!("nope"));
        assert_eq!(detail(&body), "unknown:replay");
        let body = edited(|v| v["teams"][0]["players"][0]["token"] = json!("x"));
        assert_eq!(detail(&body), "unknown:token");
    }

    #[test]
    fn wrong_json_types() {
        assert_eq!(detail(&edited(|v| v["battle"]["map"] = json!(5))), "type");
        assert_eq!(detail(&edited(|v| v["battle"]["map"] = Value::Null)), "type");
        let body = edited(|v| v["teams"][0]["players"][0]["tier"] = json!("10"));
        assert_eq!(detail(&body), "type");
        let body = edited(|v| v["teams"][0]["players"][0]["tier"] = json!(10.0));
        assert_eq!(detail(&body), "type");
        let body = edited(|v| v["teams"][0]["players"][0]["accountId"] = json!(1.5));
        assert_eq!(detail(&body), "type");
        assert_eq!(detail(&edited(|v| v["teams"] = json!({}))), "type");
        assert_eq!(detail(&edited(|v| v["battle"]["score"] = json!("1000"))), "type");
    }

    #[test]
    fn negative_integers_are_numbers_out_of_type() {
        let body = edited(|v| v["teams"][0]["players"][0]["accountId"] = json!(-1));
        assert_eq!(detail(&body), "number");
        let body = edited(|v| {
            v["teams"][0]["players"][0]["match"]["damage"] = json!(-5);
        });
        assert_eq!(detail(&body), "number");
        // Overflow of the integer type reads the same way.
        let body = edited(|v| v["battle"]["durationSecs"] = json!(u64::MAX));
        assert_eq!(detail(&body), "number");
    }

    #[test]
    fn negative_floats_and_non_finite_values_are_capped_by_path() {
        let body = edited(|v| v["teams"][0]["players"][0]["career"]["pr"] = json!(-0.5));
        assert_eq!(detail(&body), "teams[0].players[0].career.pr");
        let body = edited(|v| {
            v["teams"][0]["players"][0]["career"]["avgDamage"] = json!(-1.0);
        });
        assert_eq!(detail(&body), "teams[0].players[0].career.avgDamage");
        // NaN / inf cannot ride JSON, but the validator does not trust
        // the parser for them.
        let mut payload = validate(&bytes(&example())).unwrap().payload.clone();
        payload.teams[0].players[0].career.as_mut().unwrap().pr = f64::NAN;
        assert_eq!(check_caps(&payload).unwrap_err().detail, "teams[0].players[0].career.pr");
        payload.teams[0].players[0].career.as_mut().unwrap().pr = f64::INFINITY;
        assert_eq!(check_caps(&payload).unwrap_err().detail, "teams[0].players[0].career.pr");
        payload.teams[0].players[0].career.as_mut().unwrap().pr = PR_MAX;
        assert!(check_caps(&payload).is_ok());
    }

    #[test]
    fn teams_are_exactly_the_two_sides() {
        assert_eq!(detail(&edited(|v| v["teams"] = json!([]))), "teams");
        // One side, three sides, five sides: never a two-sided battle.
        assert_eq!(detail(&edited(|v| v["teams"] = json!([team(0, 1)]))), "teams");
        let three = json!([team(0, 1), team(1, 1), team(0, 1)]);
        assert_eq!(detail(&edited(|v| v["teams"] = three)), "teams");
        let five = json!([team(0, 1), team(1, 1), team(2, 1), team(3, 1), team(0, 1)]);
        assert_eq!(detail(&edited(|v| v["teams"] = five)), "teams");
        // Ids are 0 and 1, distinct.
        let body = edited(|v| v["teams"] = json!([team(2, 1), team(1, 1)]));
        assert_eq!(detail(&body), "teams[0].teamId");
        let body = edited(|v| v["teams"] = json!([team(1, 1), team(1, 1)]));
        assert_eq!(detail(&body), "teams[1].teamId");
        // A decided battle names a side that is present.
        let body = edited(|v| v["battle"]["winner"] = json!(2));
        assert_eq!(detail(&body), "battle.winner");
    }

    #[test]
    fn twelve_players_per_team_at_most() {
        assert!(validate(&edited(|v| v["teams"] = json!([team(0, 12), team(1, 12)]))).is_ok());
        let body = edited(|v| v["teams"] = json!([team(0, 12), team(1, 13)]));
        assert_eq!(detail(&body), "teams[1].players");
        // A side with no players is not a roster.
        assert_eq!(
            detail(&edited(|v| v["teams"] = json!([team(0, 0), team(1, 1)]))),
            "teams[0].players"
        );
    }

    #[test]
    fn names_are_capped_in_chars_not_bytes() {
        let name = |v: &mut Value, s: String| v["teams"][0]["players"][0]["name"] = json!(s);
        let body = edited(|v| name(v, "a".repeat(64)));
        assert!(validate(&body).is_ok());
        let body = edited(|v| name(v, "a".repeat(65)));
        assert_eq!(detail(&body), "teams[0].players[0].name");
        let body = edited(|v| name(v, "舰".repeat(64)));
        assert!(validate(&body).is_ok(), "64 chars in three bytes each");
        let body = edited(|v| name(v, "舰".repeat(65)));
        assert_eq!(detail(&body), "teams[0].players[0].name");
        // Control characters never ride a free-text member.
        for bad in ["a\nb", "\u{7f}", "\u{1f}"] {
            let body = edited(|v| name(v, bad.to_string()));
            assert_eq!(detail(&body), "teams[0].players[0].name", "{bad:?}");
        }
        // An empty nickname is a roster fact (a hidden profile), not a slip.
        assert!(validate(&edited(|v| name(v, String::new()))).is_ok());
    }

    #[test]
    fn content_id_is_64_lowercase_hex() {
        let set = |v: &mut Value, s: String| v["battle"]["contentId"] = json!(s);
        for bad in [
            "a".repeat(63),
            "a".repeat(65),
            "A".repeat(64),
            "g".repeat(64),
            format!("{}", HEX.trim_end_matches('f')),
            String::new(),
        ] {
            let body = edited(|v| set(v, bad.clone()));
            assert_eq!(detail(&body), "battle.contentId", "{bad:?}");
        }
        assert!(validate(&edited(|v| set(v, "f".repeat(64)))).is_ok());
    }

    #[test]
    fn enums_are_capped_by_path() {
        let body = edited(|v| v["battle"]["winReason"] = json!("nuclear"));
        assert_eq!(detail(&body), "battle.winReason");
        let body = edited(|v| v["battle"]["winReason"] = json!(""));
        assert_eq!(detail(&body), "battle.winReason");
        let body = edited(|v| v["battle"]["winReason"] = json!(3));
        assert_eq!(detail(&body), "type");
        let body = edited(|v| v["teams"][0]["result"] = json!("Win"));
        assert_eq!(detail(&body), "teams[0].result");
        let body = edited(|v| v["teams"][0]["players"][0]["class"] = json!("destroyer"));
        assert_eq!(detail(&body), "teams[0].players[0].class");
        // Every contracted spelling passes.
        for reason in ["captures", "destruction", "points", "time", "draw"] {
            assert!(validate(&edited(|v| v["battle"]["winReason"] = json!(reason))).is_ok());
        }
        for result in ["win", "loss", "draw"] {
            assert!(validate(&edited(|v| v["teams"][0]["result"] = json!(result))).is_ok());
        }
        for class in ["Destroyer", "Cruiser", "Battleship", "AirCarrier", "Submarine"] {
            let body = edited(|v| v["teams"][0]["players"][0]["class"] = json!(class));
            assert!(validate(&body).is_ok(), "{class}");
        }
    }

    #[test]
    fn short_strings_are_capped() {
        type Edit = Box<dyn Fn(&mut Value, String)>;
        let cases: [(&str, Edit, usize); 6] = [
            ("client.realm", Box::new(|v, s| v["client"]["realm"] = json!(s)), REALM_MAX_CHARS),
            ("client.appVersion", Box::new(|v, s| v["client"]["appVersion"] = json!(s)), VERSION_MAX_CHARS),
            ("client.clientVersion", Box::new(|v, s| v["client"]["clientVersion"] = json!(s)), VERSION_MAX_CHARS),
            ("battle.map", Box::new(|v, s| v["battle"]["map"] = json!(s)), MAP_MAX_CHARS),
            ("battle.mode", Box::new(|v, s| v["battle"]["mode"] = json!(s)), MODE_MAX_CHARS),
            ("battle.startedAt", Box::new(|v, s| v["battle"]["startedAt"] = json!(s)), 20),
        ];
        for (member, set, max) in cases {
            let body = edited(|v| set(v, String::new()));
            assert_eq!(detail(&body), member, "empty {member}");
            let body = edited(|v| set(v, " ".repeat(max + 1)));
            assert_eq!(detail(&body), member, "over {member}");
        }
        // An unknown but short realm is accepted.
        assert!(validate(&edited(|v| v["client"]["realm"] = json!("kr"))).is_ok());
        assert!(validate(&edited(|v| v["client"]["realm"] = json!("r".repeat(16)))).is_ok());
    }

    #[test]
    fn timestamps_are_rfc3339_ish() {
        for good in [
            "2026-12-24T07:51:03Z",
            "2026-12-24T07:51:03.123456Z",
            "2026-12-24t07:51:03z",
            "2026-12-24 07:51:03Z",
            "2026-12-24T07:51:03+08:00",
            "2026-12-24T07:51:03-05:30",
            "1990-12-31T23:59:60Z",
            "2026-01-01T00:00:00.5+00:00",
        ] {
            assert!(valid_rfc3339(good), "{good}");
        }
        for bad in [
            "",
            "2026-12-24T07:51:03",
            "2026-12-24",
            "2026-12-24T07:51",
            "2026-12-24T07:51:03+0800",
            "2026-12-24T07:51:03+8:00",
            "2026-12-24T07:51:03+24:00",
            "2026-12-24T07:51:03+08:60",
            "2026-12-24T07:51:03.",
            "2026-12-24T07:51:03.Z",
            "2026-13-01T00:00:00Z",
            "2026-00-01T00:00:00Z",
            "2026-12-32T00:00:00Z",
            "2026-12-00T00:00:00Z",
            "2026-12-24T24:00:00Z",
            "2026-12-24T07:60:00Z",
            "2026-12-24T07:51:61Z",
            "2026-12-24X07:51:03Z",
            "20261224T075103Z",
            "２０２６-12-24T07:51:03Z",
            "2026-12-24T07:51:03ZZ",
            "2026-12-24T07:51:03 Z",
        ] {
            assert!(!valid_rfc3339(bad), "{bad:?}");
        }
        // A long but well-formed prefix is still over the length cap.
        let long = format!("2026-12-24T07:51:03.{}Z", "1".repeat(20));
        assert_eq!(long.len(), STARTED_AT_MAX_LEN + 1);
        assert!(valid_rfc3339(&long));
        assert_eq!(detail(&edited(|v| v["battle"]["startedAt"] = json!(long))), "battle.startedAt");
    }

    #[test]
    fn numeric_caps_report_their_member() {
        type Edit = Box<dyn Fn(&mut Value)>;
        let cases: Vec<(&str, Edit)> = vec![
            ("battle.durationSecs", Box::new(|v| v["battle"]["durationSecs"] = json!(86_401))),
            ("battle.winner", Box::new(|v| v["battle"]["winner"] = json!(4))),
            ("battle.score", Box::new(|v| v["battle"]["score"] = json!([1, 2, 3]))),
            ("battle.score[1]", Box::new(|v| v["battle"]["score"] = json!([1, 100_001]))),
            ("teams[0].players[1].tier", Box::new(|v| {
                v["teams"] = json!([team(0, 2), team(1, 1)]);
                v["teams"][0]["players"][1]["tier"] = json!(16);
            })),
            ("teams[0].players[0].match.kills", Box::new(|v| {
                v["teams"][0]["players"][0]["match"]["kills"] = json!(51);
            })),
            ("teams[0].players[0].career.wins", Box::new(|v| {
                v["teams"][0]["players"][0]["career"]["wins"] = json!(12001);
            })),
            ("teams[0].players[0].career.pr", Box::new(|v| {
                v["teams"][0]["players"][0]["career"]["pr"] = json!(10_000.5);
            })),
            ("teams[0].players[0].career.avgDamage", Box::new(|v| {
                v["teams"][0]["players"][0]["career"]["avgDamage"] = json!(2_000_000.0);
            })),
        ];
        for (member, edit) in cases {
            let mut v = example();
            edit(&mut v);
            assert_eq!(detail(&bytes(&v)), member);
        }
        // The boundary values pass.
        let edge = edited(|v| {
            v["battle"]["durationSecs"] = json!(86_400);
            v["battle"]["winner"] = json!(1);
            v["battle"]["score"] = json!([100_000, null]);
            let p = &mut v["teams"][0]["players"][0];
            p["tier"] = json!(1);
            p["match"]["kills"] = json!(50);
            p["career"] = json!({ "battles": 10, "wins": 10, "pr": PR_MAX, "avgDamage": AVG_DAMAGE_MAX });
        });
        assert!(validate(&edge).is_ok());
        let edge = edited(|v| v["teams"][0]["players"][0]["tier"] = json!(TIER_MAX));
        assert!(validate(&edge).is_ok());
        let edge = edited(|v| v["teams"][0]["players"][0]["tier"] = json!(0));
        assert_eq!(detail(&edge), "teams[0].players[0].tier");
    }

    #[test]
    fn the_receipt_is_the_dedup_decision() {
        let fresh = serde_json::to_string(&Receipt::for_put(false)).unwrap();
        let again = serde_json::to_string(&Receipt::for_put(true)).unwrap();
        assert_eq!(fresh, "{\"ok\":true,\"dedup\":false}");
        assert_eq!(again, "{\"ok\":true,\"dedup\":true}");
        assert_eq!(error_body(ERR_TOO_LARGE), "{\"error\":\"too_large\"}");
        assert_eq!(error_body(ERR_INVALID), "{\"error\":\"invalid\"}");
    }

    #[test]
    fn gate_orders_the_early_answers() {
        fn facts<'a>(
            enabled: bool,
            post: bool,
            content_type: Option<&'a str>,
            len: Option<u64>,
        ) -> RequestFacts<'a> {
            RequestFacts {
                enabled,
                post,
                content_type,
                content_length: len,
            }
        }
        let json_ct = Some("application/json");
        // A disabled node answers 404 for EVERY method, like an absent route.
        for post in [true, false] {
            let refusal = gate(&facts(false, post, json_ct, Some(10))).unwrap_err();
            assert_eq!((refusal.status, refusal.code), (404, ERR_NOT_FOUND));
        }
        let refusal = gate(&facts(true, false, json_ct, Some(10))).unwrap_err();
        assert_eq!((refusal.status, refusal.code), (405, ERR_METHOD_NOT_ALLOWED));
        for ct in [None, Some("text/plain"), Some("application/x-www-form-urlencoded"), Some("")] {
            let refusal = gate(&facts(true, true, ct, Some(10))).unwrap_err();
            assert_eq!((refusal.status, refusal.code), (415, ERR_UNSUPPORTED_MEDIA_TYPE), "{ct:?}");
        }
        let over = BODY_MAX as u64 + 1;
        let refusal = gate(&facts(true, true, json_ct, Some(over))).unwrap_err();
        assert_eq!((refusal.status, refusal.code), (413, ERR_TOO_LARGE));
        assert!(gate(&facts(true, true, json_ct, Some(BODY_MAX as u64))).is_ok());
        assert!(gate(&facts(true, true, json_ct, None)).is_ok(), "chunked: the cap rides the read");
        for ct in ["application/json; charset=utf-8", "APPLICATION/JSON", " application/json "] {
            assert!(is_json_content_type(ct), "{ct}");
            assert!(gate(&facts(true, true, Some(ct), Some(10))).is_ok());
        }
        assert!(!is_json_content_type("application/jsonx"));
        assert!(!is_json_content_type("text/json"));
    }

    #[test]
    fn body_cap_stops_at_the_limit() {
        let mut cap = BodyCap::default();
        let chunk = vec![7u8; 16 * 1024];
        for _ in 0..4 {
            assert!(cap.push(&chunk), "64 KiB in four chunks fits");
        }
        assert_eq!(cap.finish().unwrap().len(), BODY_MAX);
        // One byte more: refused, and the buffer never exceeds the cap.
        let mut cap = BodyCap::default();
        assert!(cap.push(&vec![7u8; BODY_MAX]));
        assert!(!cap.push(&[1, 2, 3]));
        assert_eq!(cap.buf.len(), BODY_MAX);
        assert!(cap.finish().is_none());
        // Once over, later chunks are dropped without growing the buffer.
        let mut cap = BodyCap::default();
        assert!(!cap.push(&vec![7u8; BODY_MAX + 1]));
        assert!(!cap.push(&chunk));
        assert_eq!(cap.buf.len(), BODY_MAX);
        assert!(cap.finish().is_none());
        // Small bodies pass through byte for byte; an empty one is a body.
        let mut cap = BodyCap::default();
        assert!(cap.push(b"{}"));
        assert_eq!(cap.finish().unwrap(), b"{}");
        assert_eq!(BodyCap::default().finish().unwrap().len(), 0);
    }
}
