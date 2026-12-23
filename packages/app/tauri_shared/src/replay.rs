use serde::{Deserialize, Serialize};

use crate::game::GameInstallKind;

/// Top-level metadata extracted from a `.wowsreplay` header.
///
/// A replay file is laid out as:
///   4 bytes  magic        = `{0x12, 0x32, 0x34, 0x11}`
///   4 bytes  block_count  = little-endian u32, number of data blocks
///   ...      blocks       = `block_count` × (4-byte length + payload)
///   ...      packets      = encrypted/zlib packet stream (Phase 2 decode)
///
/// The FIRST data block is the match-descriptor JSON. Subsequent blocks are
/// extra metadata (usually empty for live replays). Phase 1 reads only the
/// first JSON block; the packet stream decode is milestone M3 in PLAN.md.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayMeta {
    pub path: String,
    /// e.g. `"pvp"`, `"ranked"`, `"clan"`, `"event"`.
    pub match_group: Option<String>,
    /// Parsed from the replay filename (the JSON descriptor has no timestamp),
    /// e.g. `"20250622_152405"`.
    pub date_time: Option<String>,
    /// Internal numeric map id (the client JSON sends `mapId` as a number).
    pub map_id: Option<i64>,
    /// Client display name, e.g. `"15_NE_north"`.
    pub map_name: Option<String>,
    /// Scenario name, e.g. "domination_3point" or "asymm_3point_coop".
    pub scenario: Option<String>,
    /// Battle-script id, e.g. "PCVE027" (EV27AsymCoop = asymmetric).
    pub event_type: Option<String>,
    /// Roster entries whose nickname is the client's bot style (`:Name:`
    /// bots, `IDS_*` / `#Name` scripted units).
    /// Factual count only — official co-op / asymmetric / random fills carry
    /// bots the same way, so deciding "custom room with bots" from it (the
    /// tournament scenario, or a pvp-family match group with no scenario) is
    /// the frontend classifier's job.
    #[serde(default)]
    pub bot_count: u32,
    /// Roster entries whose nickname is a scripted-unit key (`IDS_*`) or the
    /// `#Name` scenario style — the operation (行动) half of `bot_count`.
    /// Plain co-op / random fills carry `:Name:` bots only, so a non-zero
    /// count inside a pve-family match group marks an operation even when the
    /// descriptor carries no operation fingerprint (the low-level escort op
    /// arrives as `matchGroup: "pve"` with a mixed `IDS_*` + `:Name:`
    /// roster). Factual count only — the frontend mode classifier turns it
    /// into the operation label.
    #[serde(default)]
    pub scripted_unit_count: u32,
    /// Roster entries on the ENEMY side (`relation >= 2`).
    /// Factual count only — a pve-family roster with listed players but ZERO
    /// enemy-side entries is the single-team story/operation shape (WW2
    /// operations list only the player's own team), which is how the frontend
    /// mode classifier tells a real operation (行动) from plain co-op
    /// (user report 2026-10-26: a WW2 operation replay was listed as
    /// co-op 联合作战).
    #[serde(default)]
    pub enemy_count: u32,
    /// Per-player roster.
    pub vehicles: Vec<VehicleEntry>,
    /// Raw JSON block preserved for the frontend to render arbitrary fields.
    pub raw: serde_json::Value,
}

/// One player slot in a replay roster. Field names follow the client JSON.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VehicleEntry {
    pub id: i64,
    pub name: String,
    /// `0`/`1` = ally (self + division); `2`+ = enemy. Numeric in the client.
    pub relation: i64,
    /// Client ship id (numeric, sent as JSON number).
    pub ship_id: i64,
    /// Pre-resolved ship display name (looked up from the ships DB), if known.
    pub ship_name: Option<String>,
}

/// Lightweight replay summary for the list view. `list_replays_meta` parses
/// only the descriptor-JSON block (no packet stream) of each file so a few
/// hundred replays can be listed fast. The full `ReplayMeta` (with roster +
/// raw JSON) is returned later by `read_replay_header` when one is opened.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayMetaLite {
    pub path: String,
    /// Parsed from the replay filename (`YYYYMMDD_HHMMSS`).
    pub date_time: Option<String>,
    /// e.g. `"pvp"`, `"ranked"`, `"clan"`, `"event"`.
    pub match_group: Option<String>,
    /// Client display name, e.g. `"15_NE_north"`.
    pub map_name: Option<String>,
    /// Numeric map id (the client JSON sends `mapId` as a number).
    pub map_id: Option<i64>,
    /// Scenario name, e.g. "domination_3point" or "asymm_3point_coop".
    pub scenario: Option<String>,
    /// Battle-script id, e.g. "PCVE027" (EV27AsymCoop = asymmetric).
    pub event_type: Option<String>,
    /// Roster entries whose nickname is the client's bot style (`:Name:`) —
    /// see [`ReplayMeta::bot_count`].
    #[serde(default)]
    pub bot_count: u32,
    /// Scripted-unit roster entries (`IDS_*` / `#Name`) — see
    /// [`ReplayMeta::scripted_unit_count`]. The list view needs it because a
    /// lite entry carries no roster to scan.
    #[serde(default)]
    pub scripted_unit_count: u32,
    /// Enemy-side roster entries (`relation >= 2`) — see
    /// [`ReplayMeta::enemy_count`]. The list view carries no roster to scan,
    /// so a pve-family row with listed players but zero enemy-side entries is
    /// how the single-team operation (WW2 operations list the own team only)
    /// is told from plain co-op, whose enemy bots fill relation >= 2.
    #[serde(default)]
    pub enemy_count: u32,
    /// The recording player's ship id — the roster entry with `relation == 0`.
    /// Used to render the per-replay holographic ship preview.
    pub own_ship_id: Option<i64>,
    /// The RECORDING PLAYER's nickname — the descriptor's `playerName`, or
    /// the relation-0 roster entry's `name` when the descriptor omits it
    /// (both clients name roster slots after the player, never the ship, so
    /// this is an identity, not a hull). The list card titles each replay
    /// with it and the rail's player filter groups by it, which is what
    /// keeps a client shared by several accounts tellable apart.
    #[serde(default)]
    pub player_name: Option<String>,
    /// Every HUMAN roster nickname — bots (`:Name:` co-op fills) and
    /// scripted scenario units (`IDS_*` / `#Name`) excluded — in roster
    /// order, duplicates kept (two slots with the same nickname are two
    /// slots). This is the rail's player-search vocabulary: the list view
    /// carries no roster to scan, so the player filter matches against
    /// this list.
    #[serde(default)]
    pub player_names: Vec<String>,
    /// Number of LISTED players in the roster — everyone except the scripted
    /// scenario NPCs (`IDS_*` / `#Name`); the `:Name:` co-op bot fills count.
    /// Matches the frontend's player lists (utils/rosterSides): story-mode
    /// ally flagships are scenario NPCs, not roster players.
    pub player_count: usize,
    /// The install the file was found under — its root path, kind and realm
    /// — when the scan root belongs to a detected client. This is the
    /// replay's SERVER identity: an all-clients scan tags every row with it
    /// so the rail can label each card (ASIA / CN / RU) and filter by
    /// client, while a single-dir scan leaves them as the root allows.
    /// All `None` for files under an unowned root (the mobile managed dir,
    /// an env-pinned folder).
    #[serde(default)]
    pub install_path: Option<String>,
    #[serde(default)]
    pub install_kind: Option<GameInstallKind>,
    #[serde(default)]
    pub install_realm: Option<String>,
    /// How the battle ended for the recording player ([`ReplayOutcome`]) —
    /// present ONLY when the on-disk outcome cache (`replay-outcomes.json`,
    /// see `commands/replay/outcome.rs`) already knows it; `None` while the
    /// replay list has not resolved it yet. The header-only listing never
    /// decodes a packet stream for it: the webui calls
    /// `resolve_replay_outcomes` (budgeted, cached) and the next listing
    /// attaches the cached verdicts.
    #[serde(default)]
    pub outcome: Option<ReplayOutcome>,
}

/// How a replayed battle ended for the RECORDING player — the per-replay
/// verdict the replay list shows on each card. Derived from the server's
/// BattleResults (0x22) payload by [`replay_outcome_from_battle_results`].
/// A file whose stream carries no results packet — the recording stopped
/// before settlement, or the container is torn / corrupt — is
/// [`BattleOutcome::Truncated`], never a guessed verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BattleOutcome {
    Win,
    Loss,
    /// Neither side won (a timeout with no score decision, or the client's
    /// `BATTLE_RESULT` draw marker in `commonList[3]`).
    Draw,
    /// A results packet exists but does not say which side won or which
    /// side the recorder was on.
    Unknown,
    /// No results packet in the stream: the recording stopped before
    /// settlement, or the container is torn / corrupt.
    Truncated,
}

/// How the battle was decided — the client's `FINISH_TYPE`
/// (`commonList[4]`) collapsed onto the reasons the list distinguishes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WinReason {
    /// A score decision: `SCORE` / `SCORE_ZERO` / `SCORE_EXCESS` (8 / 12 /
    /// 13 — the latter two are ordinary "reached the points cap" wins on
    /// recent clients).
    Points,
    /// The enemy base was captured (`BASE`, 2).
    Base,
    /// Every ship of one side was destroyed (`EXTERMINATION`, 1).
    Extermination,
    /// The clock ran out: `TIMEOUT` (3) with no score decision, or
    /// `SCORE_ON_TIMEOUT` (9) where the score decides.
    Timeout,
    /// The operation's main task succeeded (`PVE_MAIN_TASK_SUCCEEDED`, 10).
    MissionSuccess,
    /// The operation's main task failed (`PVE_MAIN_TASK_FAILED`, 11).
    MissionFailed,
}

/// One replay's battle verdict: the result for the recording player plus
/// how the battle was decided (`None` when the decision is not understood —
/// an [`BattleOutcome::Unknown`] result never carries a reason).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayOutcome {
    pub result: BattleOutcome,
    pub reason: Option<WinReason>,
}

impl ReplayOutcome {
    /// The verdict of a stream that carries no BattleResults packet (or
    /// failed to decode) — the negative outcome-cache entry.
    pub fn truncated() -> Self {
        Self {
            result: BattleOutcome::Truncated,
            reason: None,
        }
    }

    /// The verdict of a results payload that names no decidable side.
    pub fn unknown() -> Self {
        Self {
            result: BattleOutcome::Unknown,
            reason: None,
        }
    }
}

/// One resolved replay of [`ReplayOutcomeResolution`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayOutcomeResolved {
    pub path: String,
    pub outcome: ReplayOutcome,
}

/// The answer of the `resolve_replay_outcomes` command: every path that
/// was answered this call (from the cache or a fresh decode) with its
/// verdict, plus the paths the per-call decode budget did not reach — the
/// caller re-asks with those and a later round finishes them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayOutcomeResolution {
    pub resolved: Vec<ReplayOutcomeResolved>,
    pub pending: Vec<String>,
}

/// A JSON number as an integer. The client writes integers, but a float or
/// a string-encoded id must not silently drop the verdict.
fn json_i64(value: &serde_json::Value) -> Option<i64> {
    if let Some(int) = value.as_i64() {
        return Some(int);
    }
    if let Some(float) = value.as_f64() {
        return float.is_finite().then(|| float.round() as i64);
    }
    value.as_str().and_then(|text| text.trim().parse().ok())
}

// Positional slots of the BattleResults payload the verdict reads (validated
// against 132 real replays on clients 13.0 → 15.11; the late statistic
// slots move between client generations but these early ones never did —
// see `commands/local_battles.rs` for the same early-slot pins).
/// `commonList` slot of the WINNING team id (0 / 1; 2 = the draw marker).
const COMMON_WINNER: usize = 3;
/// `commonList` slot of the client's `FINISH_TYPE`.
const COMMON_FINISH_TYPE: usize = 4;
/// `commonList` slot of the battle seconds elapsed (== the descriptor's
/// `battleDuration`, e.g. 1200, exactly on a timeout).
const COMMON_ELAPSED: usize = 8;
/// `playersPublicInfo` row slot of the player's team id (0 / 1).
const PLAYER_TEAM: usize = 6;
/// `playersPublicInfo` row slot of "the ship was not destroyed".
const PLAYER_SURVIVED: usize = 21;

/// Derive the recording player's battle outcome from a BattleResults
/// (0x22) JSON payload. `None` when the payload is unparseable or carries
/// no `commonList` — nothing is guessed from a results packet that says
/// nothing.
///
/// Rules, in order (`finish` = `commonList[4]`, `winner` = `commonList[3]`,
/// `team` = the recorder's `playersPublicInfo[accountDBID][6]`, resolved
/// like the local battle log's `self_result_row` — keyed by the account id,
/// else the row whose index 0 repeats it; only 0 / 1 are real teams):
///
/// * reason = `finish` 1 → extermination, 2 → base, 3 → timeout,
///   8 | 12 | 13 → points, 9 → timeout, 10 → mission success,
///   11 → mission failed; anything else (absent, `UNKNOWN` 0, FAILURE 4,
///   TECHNICAL 5, a future value) is an unknown finish → the fallback below;
/// * result = `finish` 10 → win, `finish` 11 → loss (operations always
///   report `winner == team`, so the mission verdict must come from the
///   finish type); else when `winner` and `team` are both a real team,
///   win iff `winner == team`; else a draw when `finish` is 3 or
///   `winner` is the draw marker 2; else unknown;
/// * an [`BattleOutcome::Unknown`] result never carries a reason,
///   whatever the finish type said — the list shows "unknown" plain;
/// * fallback reason, only for an unknown finish on a win / loss: when
///   every listed row of the losing team is a non-survivor (at least one
///   such row), extermination; else when `commonList[8]` (elapsed) and
///   `battle_duration_secs` are both known and `elapsed ≥ duration − 5`,
///   timeout; else `None`.
pub fn replay_outcome_from_battle_results(
    results_json: &str,
    battle_duration_secs: Option<i64>,
) -> Option<ReplayOutcome> {
    let document: serde_json::Value = serde_json::from_str(results_json).ok()?;
    let object = document.as_object()?;
    let common = object.get("commonList")?.as_array()?;
    let common_i64 = |slot: usize| common.get(slot).and_then(json_i64);
    let finish = common_i64(COMMON_FINISH_TYPE);
    let winner = common_i64(COMMON_WINNER);
    let elapsed = common_i64(COMMON_ELAPSED);
    let real_team = |side: Option<i64>| side.filter(|side| matches!(side, 0 | 1));
    let result = match finish {
        Some(10) => BattleOutcome::Win,
        Some(11) => BattleOutcome::Loss,
        _ => match (real_team(winner), real_team(recorder_team(object))) {
            (Some(winner), Some(team)) if winner == team => BattleOutcome::Win,
            (Some(_), Some(_)) => BattleOutcome::Loss,
            _ if finish == Some(3) || winner == Some(2) => BattleOutcome::Draw,
            _ => BattleOutcome::Unknown,
        },
    };
    if result == BattleOutcome::Unknown {
        return Some(ReplayOutcome::unknown());
    }
    let reason = match finish {
        Some(1) => Some(WinReason::Extermination),
        Some(2) => Some(WinReason::Base),
        Some(3 | 9) => Some(WinReason::Timeout),
        Some(8 | 12 | 13) => Some(WinReason::Points),
        Some(10) => Some(WinReason::MissionSuccess),
        Some(11) => Some(WinReason::MissionFailed),
        // Every other finish value is unknown to the mapping.
        _ => fallback_reason(object, result, winner, elapsed, battle_duration_secs),
    };
    Some(ReplayOutcome { result, reason })
}

/// The recorder's team slot: `playersPublicInfo[accountDBID][6]`, else the
/// row whose index 0 repeats `accountDBID` (the form `self_result_row` in
/// `commands/local_battles.rs` accepts too). `None` without a usable row.
fn recorder_team(object: &serde_json::Map<String, serde_json::Value>) -> Option<i64> {
    let recorder = object.get("accountDBID").and_then(json_i64)?;
    let players = object.get("playersPublicInfo")?.as_object()?;
    let row = players
        .get(&recorder.to_string())
        .and_then(serde_json::Value::as_array)
        .or_else(|| {
            players.values().find_map(|value| {
                value
                    .as_array()
                    .filter(|row| row.first().and_then(json_i64) == Some(recorder))
            })
        })?;
    row.get(PLAYER_TEAM).and_then(json_i64)
}

/// The reason behind a win / loss whose finish type is unknown: an
/// extermination when the losing side's listed rows are all non-survivors,
/// a timeout when the battle ran to the clock, else nothing.
fn fallback_reason(
    object: &serde_json::Map<String, serde_json::Value>,
    result: BattleOutcome,
    winner: Option<i64>,
    elapsed: Option<i64>,
    battle_duration_secs: Option<i64>,
) -> Option<WinReason> {
    if !matches!(result, BattleOutcome::Win | BattleOutcome::Loss) {
        return None;
    }
    // Every listed row of the losing team is a non-survivor — with no such
    // row at all there is nothing to attribute the win to, so it is not an
    // extermination by vacuous truth.
    if let Some(losing) = winner
        .filter(|side| matches!(side, 0 | 1))
        .map(|side| 1 - side)
    {
        let losing_rows = object
            .get("playersPublicInfo")
            .and_then(serde_json::Value::as_object)
            .into_iter()
            .flat_map(|players| players.values())
            .filter_map(serde_json::Value::as_array)
            .filter(|row| row.get(PLAYER_TEAM).and_then(json_i64) == Some(losing));
        let mut losing_rows = losing_rows.peekable();
        if losing_rows.peek().is_some()
            && losing_rows
                .all(|row| row.get(PLAYER_SURVIVED) == Some(&serde_json::Value::Bool(false)))
        {
            return Some(WinReason::Extermination);
        }
    }
    match (elapsed, battle_duration_secs) {
        (Some(elapsed), Some(duration)) if elapsed >= duration - 5 => Some(WinReason::Timeout),
        _ => None,
    }
}
