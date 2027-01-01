//! Team-score timeline decoded from the BattleLogic entity's
//! `state.missions.teamsScore` / `state.missions.teamWinScore` streams.
//!
//! Wire layout pinned to the 15.11.0 (build 13699633) entity defs:
//! `BATTLE_LOGIC_STATE.missions` is key 7; `MISSIONS_STATE` has 10 fields
//! (15.11 inserted `armsRace` before `teamsScore`, so `teamsScore` is field 7
//! and `teamWinScore` is field 8); each `TEAM_SCORE` is `{teamId: INT8,
//! score: UINT16}`. The nested-property blob uses BigWorld MSB-first path
//! bits, with values byte-aligned after the path (trailing path pad bits
//! discarded).
//!
//! The server sends the initial scores in the BattleLogic EntityCreate state
//! (the `state` exposed property), then updates individual array slots with
//! `0x23` nested field updates. The create-state walk is required to learn
//! each slot's `teamId` and the initial array shape; a per-slot update seen
//! before any seeded state is rejected rather than guessed.
//!
//! Malformed paths, unsupported fields, truncated payloads, and trailing
//! garbage drop the single update without mutating accumulated state.

use super::payloads::bits_required;
use crate::layout_tables::BattleLogicStateRow;
use wowsp_tauri_shared::ScoreTimelineEvent;

/// Hostile-input cap: real battles carry one score per team (two teams).
const MAX_TEAM_SCORE_ELEMENTS: usize = 16;

/// MSB-first bit reader over one nested-property blob.
struct BitReader<'a> {
    data: &'a [u8],
    bit_offset: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            bit_offset: 0,
        }
    }

    fn read_bits(&mut self, count: u32) -> Option<u32> {
        if count > 32 {
            return None;
        }
        let end = self.bit_offset.checked_add(count as usize)?;
        if end > self.data.len().checked_mul(8)? {
            return None;
        }
        let mut value = 0u32;
        for _ in 0..count {
            let byte = self.data[self.bit_offset / 8];
            let bit = (byte >> (7 - (self.bit_offset % 8))) & 1;
            value = (value << 1) | u32::from(bit);
            self.bit_offset += 1;
        }
        Some(value)
    }

    fn read_bit(&mut self) -> Option<u8> {
        self.read_bits(1).map(|b| b as u8)
    }

    /// Byte-align the value block after the bit path (`BitReader.get_rest`).
    fn align_and_rest(&mut self) -> Option<&'a [u8]> {
        let start = self.bit_offset.div_ceil(8);
        if start > self.data.len() {
            return None;
        }
        self.bit_offset = self.data.len() * 8;
        Some(&self.data[start..])
    }
}

/// Bounds-checked little-endian reader for create-state/body bytes.
struct ByteReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_fixed<const N: usize>(&mut self) -> Option<[u8; N]> {
        let end = self.pos.checked_add(N)?;
        let bytes = self.data.get(self.pos..end)?;
        self.pos = end;
        bytes.try_into().ok()
    }

    fn read_u8(&mut self) -> Option<u8> {
        self.read_fixed::<1>().map(|b| b[0])
    }

    fn read_i8(&mut self) -> Option<i8> {
        self.read_u8().map(|b| b as i8)
    }

    fn read_u16(&mut self) -> Option<u16> {
        self.read_fixed::<2>().map(u16::from_le_bytes)
    }

    fn read_i16(&mut self) -> Option<i16> {
        self.read_fixed::<2>().map(i16::from_le_bytes)
    }

    fn skip(&mut self, len: usize) -> Option<()> {
        let end = self.pos.checked_add(len)?;
        if end > self.data.len() {
            return None;
        }
        self.pos = end;
        Some(())
    }

    fn read_count(&mut self, max: usize) -> Option<usize> {
        let count = usize::from(self.read_u8()?);
        (count <= max).then_some(count)
    }

    /// BigWorld STRING: one-byte length followed by that many bytes.
    fn skip_string(&mut self) -> Option<()> {
        let len = usize::from(self.read_u8()?);
        self.skip(len)
    }
}

fn read_presence(reader: &mut ByteReader<'_>) -> Option<bool> {
    match reader.read_u8()? {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TeamScore {
    team_id: i8,
    score: u16,
}

impl TeamScore {
    fn event(self, time: f32) -> ScoreTimelineEvent {
        ScoreTimelineEvent {
            time,
            team_id: self.team_id,
            score: self.score,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TeamScoreField {
    TeamId,
    Score,
}

fn team_score_field(layout: BattleLogicStateRow, index: usize) -> Option<TeamScoreField> {
    if index == layout.team_id_field {
        Some(TeamScoreField::TeamId)
    } else if index == layout.score_field {
        Some(TeamScoreField::Score)
    } else {
        None
    }
}

/// Initial score state decoded from a BattleLogic EntityCreate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct InitialScores {
    teams: Vec<TeamScore>,
    win_score: Option<i64>,
}

/// Stateful score-timeline decoder: feed initial state and every BattleLogic
/// nested update in stream order, then [`finish`](Self::finish).
pub(super) struct MissionTimelineDecoder {
    layout: BattleLogicStateRow,
    teams_score: Vec<Option<TeamScore>>,
    events: Vec<ScoreTimelineEvent>,
    win_score: Option<i64>,
}

/// One decoded BattleLogic mission result.
pub(super) struct MissionTimeline {
    pub(super) events: Vec<ScoreTimelineEvent>,
    pub(super) win_score: Option<i64>,
}

fn layout_usable(layout: BattleLogicStateRow) -> bool {
    layout.entity_property_count > 0
        && usize::from(layout.state_property_index) < layout.entity_property_count
        && layout.state_key_count > 0
        && layout.missions_key < layout.state_key_count
        && layout.mission_field_count > 0
        && layout.teams_score_key < layout.mission_field_count
        && layout.team_win_score_key < layout.mission_field_count
        && layout.team_score_field_count > 0
        && layout.team_id_field < layout.team_score_field_count
        && layout.score_field < layout.team_score_field_count
}

fn parse_team_score(reader: &mut ByteReader<'_>) -> Option<TeamScore> {
    Some(TeamScore {
        team_id: reader.read_i8()?,
        score: reader.read_u16()?,
    })
}

fn parse_team_score_exact(rest: &[u8]) -> Option<TeamScore> {
    if rest.len() != 3 {
        return None;
    }
    parse_team_score(&mut ByteReader::new(rest))
}

fn parse_team_score_list(rest: &[u8]) -> Option<Vec<TeamScore>> {
    if rest.len() % 3 != 0 {
        return None;
    }
    let count = rest.len() / 3;
    if count > MAX_TEAM_SCORE_ELEMENTS {
        return None;
    }
    let mut reader = ByteReader::new(rest);
    let mut teams = Vec::with_capacity(count);
    for _ in 0..count {
        teams.push(parse_team_score(&mut reader)?);
    }
    Some(teams)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ScoreFieldValue {
    TeamId(i8),
    Score(u16),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ScoreUpdate {
    ReplaceAll(Vec<TeamScore>),
    Range {
        start: usize,
        stop: usize,
        elements: Vec<TeamScore>,
    },
    Element {
        index: usize,
        element: Option<TeamScore>,
    },
    ElementField {
        index: usize,
        value: ScoreFieldValue,
    },
    WinScore(i64),
}

impl MissionTimelineDecoder {
    pub(super) fn new(layout: BattleLogicStateRow) -> Self {
        Self {
            layout,
            teams_score: Vec::new(),
            events: Vec::new(),
            win_score: None,
        }
    }

    /// Seed the initial score snapshots from the BattleLogic create state.
    pub(super) fn seed(&mut self, time: f32, initial: InitialScores) {
        self.teams_score = initial.teams.iter().copied().map(Some).collect();
        self.win_score = initial.win_score;
        for team in initial.teams {
            self.events.push(team.event(time));
        }
    }

    /// Apply one nested-property blob. Non-score paths and malformed payloads
    /// are ignored without touching accumulated state.
    pub(super) fn apply(&mut self, time: f32, is_slice: bool, payload: &[u8]) {
        if let Some(update) = self.parse_update(is_slice, payload) {
            self.commit(time, update);
        }
    }

    /// Return time-ordered events (stable at equal packet times) and the latest
    /// team-win score.
    pub(super) fn finish(mut self) -> MissionTimeline {
        self.events.sort_by(|a, b| {
            a.time
                .partial_cmp(&b.time)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        MissionTimeline {
            events: self.events,
            win_score: self.win_score,
        }
    }

    fn parse_update(&self, is_slice: bool, payload: &[u8]) -> Option<ScoreUpdate> {
        let layout = self.layout;
        if !layout_usable(layout) {
            return None;
        }
        let mut reader = BitReader::new(payload);
        if reader.read_bit()? != 1 {
            return None;
        }
        let state_index = reader.read_bits(bits_required(layout.entity_property_count))?;
        if state_index != u32::from(layout.state_property_index) {
            return None;
        }
        if reader.read_bit()? != 1 {
            return None;
        }
        let state_key = reader.read_bits(bits_required(layout.state_key_count))? as usize;
        if state_key != layout.missions_key {
            return None;
        }
        match reader.read_bit()? {
            0 => {
                // Stop at MISSIONS_STATE: the dict handler selects a field.
                let field = reader.read_bits(bits_required(layout.mission_field_count))? as usize;
                let rest = reader.align_and_rest()?;
                if field == layout.team_win_score_key {
                    if is_slice || rest.len() != 2 {
                        return None;
                    }
                    Some(ScoreUpdate::WinScore(i64::from(i16::from_le_bytes([
                        rest[0], rest[1],
                    ]))))
                } else if field == layout.teams_score_key {
                    if is_slice {
                        return None;
                    }
                    let count = usize::from(*rest.first()?);
                    if count > MAX_TEAM_SCORE_ELEMENTS
                        || rest.len() != 1usize.checked_add(count.checked_mul(3)?)?
                    {
                        return None;
                    }
                    Some(ScoreUpdate::ReplaceAll(parse_team_score_list(&rest[1..])?))
                } else {
                    None
                }
            },
            1 => {
                // Descend into MISSIONS_STATE; only teamsScore is a score path.
                let field = reader.read_bits(bits_required(layout.mission_field_count))? as usize;
                if field != layout.teams_score_key {
                    return None;
                }
                let len = self.teams_score.len();
                if reader.read_bit()? == 0 {
                    if is_slice {
                        let idx_bits = bits_required(len.checked_add(1)?);
                        let start = reader.read_bits(idx_bits)? as usize;
                        let stop = reader.read_bits(idx_bits)? as usize;
                        if start > len || stop > len || start > stop {
                            return None;
                        }
                        let rest = reader.align_and_rest()?;
                        let elements = parse_team_score_list(rest)?;
                        let new_len = len - (stop - start) + elements.len();
                        if new_len > MAX_TEAM_SCORE_ELEMENTS {
                            return None;
                        }
                        Some(ScoreUpdate::Range {
                            start,
                            stop,
                            elements,
                        })
                    } else {
                        let idx_bits = bits_required(len);
                        let index = reader.read_bits(idx_bits)? as usize;
                        if index >= len {
                            return None;
                        }
                        let rest = reader.align_and_rest()?;
                        let element = if rest.is_empty() {
                            None
                        } else {
                            Some(parse_team_score_exact(rest)?)
                        };
                        Some(ScoreUpdate::Element { index, element })
                    }
                } else {
                    if is_slice {
                        return None;
                    }
                    let idx_bits = bits_required(len);
                    let index = reader.read_bits(idx_bits)? as usize;
                    if index >= len || reader.read_bit()? != 0 {
                        return None;
                    }
                    let field_index =
                        reader.read_bits(bits_required(layout.team_score_field_count))? as usize;
                    let rest = reader.align_and_rest()?;
                    let value = match team_score_field(layout, field_index)? {
                        TeamScoreField::TeamId => {
                            if rest.len() != 1 {
                                return None;
                            }
                            ScoreFieldValue::TeamId(rest[0] as i8)
                        },
                        TeamScoreField::Score => {
                            if rest.len() != 2 {
                                return None;
                            }
                            ScoreFieldValue::Score(u16::from_le_bytes([rest[0], rest[1]]))
                        },
                    };
                    Some(ScoreUpdate::ElementField { index, value })
                }
            },
            _ => None,
        }
    }

    fn commit(&mut self, time: f32, update: ScoreUpdate) {
        match update {
            ScoreUpdate::ReplaceAll(teams) => {
                self.teams_score = teams.iter().copied().map(Some).collect();
                for team in teams {
                    self.events.push(team.event(time));
                }
            },
            ScoreUpdate::Range {
                start,
                stop,
                elements,
            } => {
                self.teams_score
                    .splice(start..stop, elements.iter().copied().map(Some));
                for team in elements {
                    self.events.push(team.event(time));
                }
            },
            ScoreUpdate::Element { index, element } => {
                if index >= self.teams_score.len() {
                    return;
                }
                self.teams_score[index] = element;
                if let Some(team) = element {
                    self.events.push(team.event(time));
                }
            },
            ScoreUpdate::ElementField { index, value } => {
                let changed = match self.teams_score.get_mut(index) {
                    Some(Some(team)) => match value {
                        ScoreFieldValue::TeamId(v) => {
                            let changed = team.team_id != v;
                            team.team_id = v;
                            changed
                        },
                        ScoreFieldValue::Score(v) => {
                            let changed = team.score != v;
                            team.score = v;
                            changed
                        },
                    },
                    _ => false,
                };
                if changed {
                    if let Some(Some(team)) = self.teams_score.get(index) {
                        self.events.push(team.event(time));
                    }
                }
            },
            ScoreUpdate::WinScore(value) => self.win_score = Some(value),
        }
    }
}

fn skip_attention_markers(reader: &mut ByteReader<'_>) -> Option<()> {
    let count = reader.read_count(64)?;
    for _ in 0..count {
        reader.skip_string()?; // name
        reader.skip(2)?; // markerType, subType
        reader.skip_string()?; // caption
        reader.skip(8)?; // VECTOR2
        reader.skip(9)?; // ownerType, ownerId, ownerTeam
        reader.skip_string()?; // linkedTaskName
        reader.skip(4)?; // duration (f32)
    }
    Some(())
}

fn skip_entity_id_array(reader: &mut ByteReader<'_>) -> Option<()> {
    let count = reader.read_count(64)?;
    reader.skip(count.checked_mul(4)?)
}

fn skip_client_animations(reader: &mut ByteReader<'_>) -> Option<()> {
    reader.skip(1)?; // targetType
    skip_entity_id_array(reader)
}

fn skip_entity_states(reader: &mut ByteReader<'_>) -> Option<()> {
    let count = reader.read_count(64)?;
    for _ in 0..count {
        if read_presence(reader)? {
            reader.skip(4 + 1 + 1)?; // ownerId, name, status
            reader.skip_string()?; // info
        }
    }
    Some(())
}

fn skip_expected_actions(reader: &mut ByteReader<'_>) -> Option<()> {
    if read_presence(reader)? {
        reader.skip_string()?;
    }
    Some(())
}

fn skip_weather(reader: &mut ByteReader<'_>) -> Option<()> {
    reader.skip(4)?; // mainWeather
    reader.skip(4)?; // globalWeather.param
    if read_presence(reader)? {
        reader.skip(12)?; // GLOBAL_WEATHER_ITEM (u32 x2, i16 x2)
    }
    if read_presence(reader)? {
        reader.skip(6)?; // GLOBAL_WEATHER_NOTIFICATION (u32, i16)
    }
    let count = reader.read_count(32)?;
    for _ in 0..count {
        reader.skip_string()?; // name
        reader.skip(8 + 4 + 4)?; // VECTOR2, radius, paramsId
    }
    Some(())
}

fn skip_key_objects(reader: &mut ByteReader<'_>) -> Option<()> {
    let count = reader.read_count(64)?;
    for _ in 0..count {
        if read_presence(reader)? {
            reader.skip_string()?; // name
            reader.skip(1 + 4 + 4)?; // type, ownerId, maxValue
            let thresholds = reader.read_count(64)?;
            reader.skip(thresholds)?;
            reader.skip(4)?; // curValue
        }
    }
    Some(())
}

fn skip_hold_missions(reader: &mut ByteReader<'_>) -> Option<()> {
    let count = reader.read_count(64)?;
    for _ in 0..count {
        reader.skip(4)?; // reward, penalty
        let cp_indices = reader.read_count(64)?;
        reader.skip(cp_indices)?;
        reader.skip(2)?; // period
    }
    Some(())
}

fn skip_capture_missions(reader: &mut ByteReader<'_>) -> Option<()> {
    let count = reader.read_count(64)?;
    for _ in 0..count {
        reader.skip(4)?; // reward, penalty
        let cp_indices = reader.read_count(64)?;
        reader.skip(cp_indices)?;
    }
    Some(())
}

fn skip_kill_missions(reader: &mut ByteReader<'_>) -> Option<()> {
    let count = reader.read_count(64)?;
    for _ in 0..count {
        reader.skip(4)?; // reward, penalty
        reader.skip_string()?; // shipType
    }
    Some(())
}

fn skip_arms_race_missions(reader: &mut ByteReader<'_>) -> Option<()> {
    let count = reader.read_count(64)?;
    reader.skip(count.checked_mul(4)?)
}

fn parse_missions(
    reader: &mut ByteReader<'_>,
    layout: BattleLogicStateRow,
) -> Option<InitialScores> {
    if !read_presence(reader)? {
        return None;
    }
    skip_hold_missions(reader)?;
    skip_capture_missions(reader)?;
    skip_kill_missions(reader)?;
    // `reachDestination` / `pullTargets` carry USER_TYPE/FLAT_VECTOR payloads
    // whose create-state framing is not pinned; non-empty variants abort the
    // initial seed rather than risk desynchronising the walk.
    if reader.read_count(16)? != 0 || reader.read_count(16)? != 0 {
        return None;
    }
    let protect_count = reader.read_count(16)?;
    for _ in 0..protect_count {
        skip_entity_id_array(reader)?;
        reader.skip(1)?; // defendersTeamId
    }
    skip_arms_race_missions(reader)?;
    let team_count = reader.read_count(MAX_TEAM_SCORE_ELEMENTS)?;
    let mut teams = Vec::with_capacity(team_count);
    for _ in 0..team_count {
        teams.push(parse_team_score(reader)?);
    }
    let win_score = i64::from(reader.read_i16()?);
    reader.skip(2)?; // teamLoseScore
    let _ = layout;
    Some(InitialScores {
        teams,
        win_score: Some(win_score),
    })
}

/// Decode the initial team-score snapshots from a BattleLogic EntityCreate
/// state (`payload[38..]`: `u32 declared_len | u8 count | properties`).
///
/// The walk follows the pinned 15.11 `BattleLogic` property list (state is
/// exposed index 7) and the `BATTLE_LOGIC_STATE` fields before `missions`.
/// Unknown shapes return `None`, which leaves the timeline unseeded instead of
/// inventing team ids or scores.
pub(super) fn decode_battle_logic_create_scores(
    state: &[u8],
    layout: BattleLogicStateRow,
) -> Option<InitialScores> {
    if layout.entity_property_count != 12
        || layout.state_property_index != 7
        || layout.missions_key != 7
        || layout.mission_field_count != 10
        || layout.teams_score_key != 7
        || layout.team_win_score_key != 8
        || layout.team_score_field_count != 2
        || layout.team_id_field != 0
        || layout.score_field != 1
    {
        return None;
    }
    if state.len() < 5 {
        return None;
    }
    let declared_len = u32::from_le_bytes(state[0..4].try_into().ok()?) as usize;
    if declared_len != state.len().checked_sub(4)? {
        return None;
    }
    if usize::from(state[4]) != layout.entity_property_count {
        return None;
    }
    let mut reader = ByteReader::new(&state[5..]);
    for index in 0..usize::from(layout.state_property_index) {
        if usize::from(reader.read_u8()?) != index {
            return None;
        }
        // Exposed order before `state`: battleStage/battleGroup (1),
        // battleType/duration/timeLeft/battleResult (2), foam VECTOR3 (12).
        let width = match index {
            0 | 1 => 1,
            2..=5 => 2,
            6 => 12,
            _ => return None,
        };
        reader.skip(width)?;
    }
    if usize::from(reader.read_u8()?) != usize::from(layout.state_property_index) {
        return None;
    }
    for key in 0..layout.missions_key {
        match key {
            0 => skip_attention_markers(&mut reader)?,
            1 => skip_client_animations(&mut reader)?,
            2 => skip_entity_id_array(&mut reader)?,
            3 => skip_entity_states(&mut reader)?,
            4 => skip_expected_actions(&mut reader)?,
            5 => skip_weather(&mut reader)?,
            6 => skip_key_objects(&mut reader)?,
            _ => return None,
        }
    }
    parse_missions(&mut reader, layout)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout() -> BattleLogicStateRow {
        crate::layout_tables::battle_logic_state_for(Some((15, 11, 0))).expect("15.11 row")
    }

    fn initial(teams: &[(i8, u16)], win: i64) -> InitialScores {
        InitialScores {
            teams: teams
                .iter()
                .map(|&(team_id, score)| TeamScore { team_id, score })
                .collect(),
            win_score: Some(win),
        }
    }

    fn score(team_id: i8, score: u16, time: f32) -> ScoreTimelineEvent {
        ScoreTimelineEvent {
            time,
            team_id,
            score,
        }
    }

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("valid hex"))
            .collect()
    }

    struct BitWriter {
        bytes: Vec<u8>,
        len: usize,
    }

    impl BitWriter {
        fn new() -> Self {
            Self {
                bytes: Vec::new(),
                len: 0,
            }
        }

        fn bits(&mut self, value: u32, count: u32) {
            if count == 0 {
                assert_eq!(value, 0);
                return;
            }
            assert!(count == 32 || value < (1u32 << count), "value does not fit");
            for shift in (0..count).rev() {
                if self.len % 8 == 0 {
                    self.bytes.push(0);
                }
                if (value >> shift) & 1 != 0 {
                    let byte = self.len / 8;
                    self.bytes[byte] |= 1 << (7 - (self.len % 8));
                }
                self.len += 1;
            }
        }

        fn align(&mut self) {
            while self.len % 8 != 0 {
                self.bits(0, 1);
            }
        }
    }

    fn path_prefix(writer: &mut BitWriter, layout: BattleLogicStateRow) {
        writer.bits(1, 1);
        writer.bits(
            u32::from(layout.state_property_index),
            bits_required(layout.entity_property_count),
        );
        writer.bits(1, 1);
        writer.bits(
            layout.missions_key as u32,
            bits_required(layout.state_key_count),
        );
    }

    fn team_bytes(team_id: i8, score: u16) -> [u8; 3] {
        [team_id as u8, score as u8, (score >> 8) as u8]
    }

    fn array_op_blob(
        layout: BattleLogicStateRow,
        len: usize,
        is_slice: bool,
        start: usize,
        stop: usize,
        index: usize,
        elements: &[u8],
    ) -> Vec<u8> {
        let mut writer = BitWriter::new();
        path_prefix(&mut writer, layout);
        writer.bits(1, 1);
        writer.bits(
            layout.teams_score_key as u32,
            bits_required(layout.mission_field_count),
        );
        writer.bits(0, 1);
        if is_slice {
            let index_bits = bits_required(len + 1);
            writer.bits(start as u32, index_bits);
            writer.bits(stop as u32, index_bits);
        } else {
            writer.bits(index as u32, bits_required(len));
        }
        writer.align();
        writer.bytes.extend_from_slice(elements);
        writer.bytes
    }

    fn element_field_blob(
        layout: BattleLogicStateRow,
        len: usize,
        index: usize,
        field: usize,
        value: &[u8],
    ) -> Vec<u8> {
        let mut writer = BitWriter::new();
        path_prefix(&mut writer, layout);
        writer.bits(1, 1);
        writer.bits(
            layout.teams_score_key as u32,
            bits_required(layout.mission_field_count),
        );
        writer.bits(1, 1);
        writer.bits(index as u32, bits_required(len));
        writer.bits(0, 1);
        writer.bits(field as u32, bits_required(layout.team_score_field_count));
        writer.align();
        writer.bytes.extend_from_slice(value);
        writer.bytes
    }

    fn win_score_blob(layout: BattleLogicStateRow, value: i16) -> Vec<u8> {
        let mut writer = BitWriter::new();
        path_prefix(&mut writer, layout);
        writer.bits(0, 1);
        writer.bits(
            layout.team_win_score_key as u32,
            bits_required(layout.mission_field_count),
        );
        writer.align();
        writer.bytes.extend_from_slice(&value.to_le_bytes());
        writer.bytes
    }

    fn whole_array_blob(layout: BattleLogicStateRow, teams: &[(i8, u16)]) -> Vec<u8> {
        let mut writer = BitWriter::new();
        path_prefix(&mut writer, layout);
        writer.bits(0, 1);
        writer.bits(
            layout.teams_score_key as u32,
            bits_required(layout.mission_field_count),
        );
        writer.align();
        writer.bytes.push(teams.len() as u8);
        for &(team_id, score) in teams {
            writer.bytes.extend_from_slice(&team_bytes(team_id, score));
        }
        writer.bytes
    }

    fn push_str(out: &mut Vec<u8>, value: &str) {
        out.push(value.len() as u8);
        out.extend_from_slice(value.as_bytes());
    }

    /// Synthetic 15.11 create state with realistic BATTLE_LOGIC_STATE fields
    /// before `missions` and the initial team scores.
    fn create_state(layout: BattleLogicStateRow, teams: &[(i8, u16)], win: i16) -> Vec<u8> {
        let mut body = Vec::new();
        body.extend_from_slice(&[0, 7]); // battleStage
        body.extend_from_slice(&[1, 1]); // battleGroup
        for (index, value) in [(2u8, 909u16), (3, 1200), (4, 900), (5, 254)] {
            body.push(index);
            body.extend_from_slice(&value.to_le_bytes());
        }
        body.push(6);
        body.extend_from_slice(&[0u8; 12]); // playerShipFoamEmission
        body.push(7);
        // BATTLE_LOGIC_STATE: attentionMarkers, clientAnimations,
        // controlPoints, entityStates, expectedActions, weather, keyObjects.
        body.push(0);
        body.extend_from_slice(&[0, 0]);
        body.push(0);
        body.push(0);
        body.push(0);
        body.extend_from_slice(&0u32.to_le_bytes());
        body.extend_from_slice(&0xffc4_c7b0u32.to_le_bytes());
        body.extend_from_slice(&[0, 0, 0]);
        body.push(0);
        // MISSIONS_STATE present.
        body.push(1);
        // hold: reward 2, penalty 0, cpIndices [0, 1], period 6.
        body.push(1);
        body.extend_from_slice(&2i16.to_le_bytes());
        body.extend_from_slice(&0i16.to_le_bytes());
        body.extend_from_slice(&[2, 0, 1]);
        body.extend_from_slice(&6i16.to_le_bytes());
        // capture: reward 1000, penalty 0, cpIndices [0, 1].
        body.push(1);
        body.extend_from_slice(&1000i16.to_le_bytes());
        body.extend_from_slice(&0i16.to_le_bytes());
        body.extend_from_slice(&[2, 0, 1]);
        // kill: one Destroyer entry.
        body.push(1);
        body.extend_from_slice(&30i16.to_le_bytes());
        body.extend_from_slice(&45i16.to_le_bytes());
        push_str(&mut body, "Destroyer");
        // reachDestination, pullTargets, protect, armsRace = empty.
        body.extend_from_slice(&[0, 0, 0, 0]);
        body.push(teams.len() as u8);
        for &(team_id, score) in teams {
            body.extend_from_slice(&team_bytes(team_id, score));
        }
        body.extend_from_slice(&win.to_le_bytes());
        body.extend_from_slice(&0i16.to_le_bytes());
        let mut state = Vec::new();
        state.extend_from_slice(&((body.len() + 1) as u32).to_le_bytes());
        state.push(layout.entity_property_count as u8);
        state.extend_from_slice(&body);
        state
    }

    #[test]
    fn create_state_seeds_team_ids_scores_and_win_score() {
        let layout = layout();
        let state = create_state(layout, &[(0, 300), (1, 300)], 1000);
        let initial = decode_battle_logic_create_scores(&state, layout).expect("initial scores");
        assert_eq!(
            initial,
            InitialScores {
                teams: vec![
                    TeamScore {
                        team_id: 0,
                        score: 300,
                    },
                    TeamScore {
                        team_id: 1,
                        score: 300,
                    },
                ],
                win_score: Some(1000),
            }
        );

        let mut decoder = MissionTimelineDecoder::new(layout);
        decoder.seed(0.0, initial);
        let timeline = decoder.finish();
        assert_eq!(
            timeline.events,
            vec![score(0, 300, 0.0), score(1, 300, 0.0)]
        );
        assert_eq!(timeline.win_score, Some(1000));

        // Truncated or misdeclared create state is rejected as a whole.
        assert!(decode_battle_logic_create_scores(&state[..state.len() - 1], layout).is_none());
        let mut wrong_count = state.clone();
        wrong_count[4] = 11;
        assert!(decode_battle_logic_create_scores(&wrong_count, layout).is_none());
    }

    /// Real 15.11.0 score blobs from the `Agami / 42 Neighbors` capture:
    /// `teamsScore[0].score`, `teamsScore[1].score`, then team 0 again.
    #[test]
    fn real_15_11_field_update_blobs_decode() {
        let layout = layout();
        let state = create_state(layout, &[(0, 300), (1, 300)], 1000);
        let initial = decode_battle_logic_create_scores(&state, layout).unwrap();
        let mut decoder = MissionTimelineDecoder::new(layout);
        decoder.seed(0.0, initial);
        decoder.apply(30.532, false, &hex("bcf7902e01"));
        decoder.apply(30.532, false, &hex("bcf7d02e01"));
        decoder.apply(36.366, false, &hex("bcf7903001"));
        let timeline = decoder.finish();
        assert_eq!(
            timeline.events,
            vec![
                score(0, 300, 0.0),
                score(1, 300, 0.0),
                score(0, 302, 30.532),
                score(1, 302, 30.532),
                score(0, 304, 36.366),
            ]
        );
        assert_eq!(timeline.win_score, Some(1000));
    }

    #[test]
    fn field_updates_need_seeded_array_shape() {
        let layout = layout();
        let mut decoder = MissionTimelineDecoder::new(layout);
        let real_team0 = hex("bcf7902e01");
        decoder.apply(30.532, false, &real_team0);
        assert!(decoder.finish().events.is_empty(), "must not invent team 0");

        let mut decoder = MissionTimelineDecoder::new(layout);
        let seed = array_op_blob(
            layout,
            0,
            true,
            0,
            0,
            0,
            &[team_bytes(0, 10), team_bytes(1, 20)].concat(),
        );
        decoder.apply(1.0, true, &seed);
        decoder.apply(30.532, false, &real_team0);
        let timeline = decoder.finish();
        assert_eq!(
            timeline.events,
            vec![score(0, 10, 1.0), score(1, 20, 1.0), score(0, 302, 30.532)]
        );
    }

    #[test]
    fn synthetic_slice_element_fields_and_win_score_decode() {
        let layout = layout();
        let mut decoder = MissionTimelineDecoder::new(layout);
        decoder.seed(0.0, initial(&[(0, 300), (1, 300)], 1000));
        let slice = array_op_blob(
            layout,
            2,
            true,
            0,
            2,
            0,
            &[team_bytes(0, 10), team_bytes(1, 20)].concat(),
        );
        decoder.apply(10.0, true, &slice);
        decoder.apply(
            20.0,
            false,
            &array_op_blob(layout, 2, false, 0, 0, 1, &team_bytes(1, 35)),
        );
        decoder.apply(
            30.0,
            false,
            &element_field_blob(layout, 2, 0, layout.score_field, &99u16.to_le_bytes()),
        );
        // Same value again: consumed without a duplicate event.
        decoder.apply(
            31.0,
            false,
            &element_field_blob(layout, 2, 0, layout.score_field, &99u16.to_le_bytes()),
        );
        decoder.apply(
            35.0,
            false,
            &element_field_blob(layout, 2, 1, layout.team_id_field, &[0u8]),
        );
        decoder.apply(40.0, false, &win_score_blob(layout, 1200));
        decoder.apply(50.0, false, &whole_array_blob(layout, &[(1, 7), (0, 8)]));

        // Malformed/unknown updates are dropped atomically.
        let mut trailing =
            element_field_blob(layout, 2, 0, layout.score_field, &1u16.to_le_bytes());
        trailing.push(0xff);
        decoder.apply(60.0, false, &trailing);
        let bad_range = array_op_blob(layout, 2, true, 1, 0, 0, &[]);
        decoder.apply(61.0, true, &bad_range);
        decoder.apply(62.0, false, &win_score_blob(layout, 1200)[..2]);
        decoder.apply(63.0, true, &[0xff; 12]);
        decoder.apply(64.0, true, &[]);

        let timeline = decoder.finish();
        assert_eq!(
            timeline.events,
            vec![
                score(0, 300, 0.0),
                score(1, 300, 0.0),
                score(0, 10, 10.0),
                score(1, 20, 10.0),
                score(1, 35, 20.0),
                score(0, 99, 30.0),
                score(0, 35, 35.0),
                score(1, 7, 50.0),
                score(0, 8, 50.0),
            ]
        );
        assert_eq!(timeline.win_score, Some(1200));
    }
}
