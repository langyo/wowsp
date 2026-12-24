//! Opt-in post-battle summary wire model (relay `POST /api/matches`, schema 1).
//! This is NOT the replay container: only roster identities, public career
//! figures and settlement result panels cross this boundary.

use serde::{Deserialize, Serialize};

pub const MATCH_SUMMARY_SCHEMA: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MatchPayload {
    pub schema: u32,
    pub consent_version: u32,
    pub client: ClientInfo,
    pub battle: BattleInfo,
    pub teams: Vec<TeamSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClientInfo {
    pub app_version: String,
    pub realm: String,
    pub client_version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BattleInfo {
    pub content_id: String,
    pub started_at: String,
    pub map: String,
    pub mode: String,
    pub duration_secs: u32,
    pub winner: Option<u8>,
    pub win_reason: RelayWinReason,
    pub score: Vec<Option<u32>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelayWinReason {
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
    pub account_id: Option<u64>,
    pub name: String,
    pub ship_id: u64,
    pub tier: Option<u8>,
    pub class: Option<ShipClass>,
    pub career: Option<CareerStats>,
    #[serde(rename = "match")]
    pub match_stats: Option<RelayMatchStats>,
}

/// WG game-equipment spelling (not a lowercase English class name).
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RelayMatchStats {
    pub damage: u32,
    pub kills: u8,
    pub xp: Option<u32>,
    pub survived: bool,
}

/// One result row before the roster join. `account_id` is the PUBLIC result
/// row id, not the descriptor local vehicle id.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BattleResultRow {
    pub account_id: Option<u64>,
    pub team: Option<u8>,
    pub damage: Option<u32>,
    pub kills: Option<u8>,
    pub xp: Option<u32>,
    pub survived: Option<bool>,
}

/// Validated JSON bytes; never an unchecked upload request.
#[derive(Debug, Clone)]
pub struct WireBody {
    body: Vec<u8>,
}

impl WireBody {
    pub fn new(body: Vec<u8>) -> Self {
        Self { body }
    }
    pub fn as_bytes(&self) -> &[u8] {
        &self.body
    }
    pub fn into_bytes(self) -> Vec<u8> {
        self.body
    }
}

impl std::fmt::Display for WireBody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "validated match summary ({} bytes)", self.body.len())
    }
}

impl std::error::Error for WireBody {}
