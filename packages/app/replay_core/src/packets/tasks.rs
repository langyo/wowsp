//! Operation/scenario battle tasks decoded from the BattleLogic entity's
//! `state.tasks` nested-property stream (`NestedPropertyUpdate` 0x23).
//!
//! The wire layout is the client's `TASKS_STATE` FIXED_DICT (15.11 build
//! 13699633 `scripts/entity_defs/alias.xml`), stored as
//! `BATTLE_LOGIC_STATE.tasks: ARRAY<TASKS_STATE>` on the BattleLogic entity
//! (type 11). The nested-property blob is a BigWorld bit walk: MSB-first path
//! bits, values byte-aligned after the path (`BitReader.get_rest` semantics —
//! trailing path bits are discarded). For `state.tasks` the path is:
//!
//! ```text
//! 1                         descend entity property list
//! bits(12) = 7              BattleLogic `state` exposed index
//! 1                         descend BATTLE_LOGIC_STATE
//! bits(19) = 10             `tasks` dict key
//! 0 | 1                     SetRange/SetElement on the array | descend into element
//! bits(len (+1) for slice)  array index (start/stop for a slice)
//! ...                       zero or more nullable TASKS_STATE values
//! ```
//!
//! Task field updates descend into the element dict and select the field with
//! `bits(15) = 4`; the value follows byte-aligned. Every other nested property
//! on the BattleLogic entity (weather, key objects, attention markers,
//! entities, ...) fails the path checks and is ignored — the task state never
//! advances on a rejected blob.
//!
//! The decoder is intentionally conservative: an unknown layout, out-of-range
//! index, truncated payload, bad string/blob length or trailing garbage drops
//! that single update (no partial mutation, no panic); a version without a
//! pinned [`BattleLogicStateRow`] emits an empty task list.

use super::payloads::bits_required;
use crate::layout_tables::BattleLogicStateRow;
use wowsp_tauri_shared::BattleTaskEvent;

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

    /// Discard the trailing bits of the last path byte and return the
    /// remaining byte-aligned payload.
    fn align_and_rest(&mut self) -> Option<&'a [u8]> {
        let start = self.bit_offset.div_ceil(8);
        if start > self.data.len() {
            return None;
        }
        self.bit_offset = self.data.len() * 8;
        Some(&self.data[start..])
    }
}

/// Little-endian byte reader for the value block after the bit path.
struct ByteReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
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

    fn read_u32(&mut self) -> Option<u32> {
        self.read_fixed::<4>().map(u32::from_le_bytes)
    }

    fn read_bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        let bytes = self.data.get(self.pos..end)?;
        self.pos = end;
        Some(bytes)
    }

    fn read_string(&mut self) -> Option<String> {
        let len = usize::from(self.read_u8()?);
        let bytes = self.read_bytes(len)?;
        Some(String::from_utf8_lossy(bytes).into_owned())
    }

    /// `ZIPPED_BLOB`: one-byte length prefix + payload bytes (the game sends a
    /// small zlib blob; the decoder consumes and discards it).
    fn skip_blob(&mut self) -> Option<()> {
        let len = usize::from(self.read_u8()?);
        self.read_bytes(len).map(|_| ())
    }
}

/// The `TASKS_STATE` fields the DTO carries (declaration order in alias.xml:
/// category, id, status, startTime, currentValue, targetValue, type,
/// targetValueAchieved, closeTime, taskPool, showOnHUD, teamId, name, icon,
/// messageData).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct TaskState {
    category: u8,
    id: String,
    status: u8,
    start_time: u32,
    current_value: u16,
    target_value: u16,
    task_type: u8,
    target_value_achieved: u8,
    close_time: u8,
    name: String,
    icon: String,
}

impl TaskState {
    fn snapshot(&self, time: f32, index: u32) -> BattleTaskEvent {
        BattleTaskEvent {
            time,
            index,
            category: self.category,
            id: self.id.clone(),
            name: self.name.clone(),
            icon: self.icon.clone(),
            status: self.status,
            task_type: self.task_type,
            start_time: self.start_time,
            current_value: self.current_value,
            target_value: self.target_value,
            target_value_achieved: self.target_value_achieved,
            close_time: self.close_time,
        }
    }
}

/// `TASKS_STATE` field selector (0..14) for a nested SetKey update.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TaskField {
    Category,
    Id,
    Status,
    StartTime,
    CurrentValue,
    TargetValue,
    TaskType,
    TargetValueAchieved,
    CloseTime,
    TaskPool,
    ShowOnHud,
    TeamId,
    Name,
    Icon,
    MessageData,
}

fn task_field(index: usize) -> Option<TaskField> {
    Some(match index {
        0 => TaskField::Category,
        1 => TaskField::Id,
        2 => TaskField::Status,
        3 => TaskField::StartTime,
        4 => TaskField::CurrentValue,
        5 => TaskField::TargetValue,
        6 => TaskField::TaskType,
        7 => TaskField::TargetValueAchieved,
        8 => TaskField::CloseTime,
        9 => TaskField::TaskPool,
        10 => TaskField::ShowOnHud,
        11 => TaskField::TeamId,
        12 => TaskField::Name,
        13 => TaskField::Icon,
        14 => TaskField::MessageData,
        _ => return None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FieldValue {
    U8(u8),
    I8(i8),
    U16(u16),
    U32(u32),
    Str(String),
}

fn parse_field_value(field: TaskField, rest: &[u8]) -> Option<FieldValue> {
    let mut reader = ByteReader::new(rest);
    let value = match field {
        TaskField::Category
        | TaskField::Status
        | TaskField::TaskType
        | TaskField::TargetValueAchieved
        | TaskField::CloseTime
        | TaskField::ShowOnHud => FieldValue::U8(reader.read_u8()?),
        TaskField::TeamId => FieldValue::I8(reader.read_i8()?),
        TaskField::CurrentValue | TaskField::TargetValue => FieldValue::U16(reader.read_u16()?),
        TaskField::StartTime => FieldValue::U32(reader.read_u32()?),
        TaskField::Id | TaskField::TaskPool | TaskField::Name | TaskField::Icon => {
            FieldValue::Str(reader.read_string()?)
        },
        TaskField::MessageData => {
            reader.skip_blob()?;
            FieldValue::U8(0) // not part of the DTO; consumed only
        },
    };
    if reader.remaining() != 0 {
        return None;
    }
    Some(value)
}

fn parse_task_element(reader: &mut ByteReader<'_>) -> Option<Option<TaskState>> {
    // TASKS_STATE has AllowNone=true: a leading presence byte.
    let present = reader.read_u8()?;
    if present == 0 {
        return Some(None);
    }
    if present != 1 {
        return None;
    }
    let category = reader.read_u8()?;
    let id = reader.read_string()?;
    let status = reader.read_u8()?;
    let start_time = reader.read_u32()?;
    let current_value = reader.read_u16()?;
    let target_value = reader.read_u16()?;
    let task_type = reader.read_u8()?;
    let target_value_achieved = reader.read_u8()?;
    let close_time = reader.read_u8()?;
    let _task_pool = reader.read_string()?;
    let _show_on_hud = reader.read_u8()?;
    let _team_id = reader.read_i8()?;
    let name = reader.read_string()?;
    let icon = reader.read_string()?;
    reader.skip_blob()?; // messageData
    Some(Some(TaskState {
        category,
        id,
        status,
        start_time,
        current_value,
        target_value,
        task_type,
        target_value_achieved,
        close_time,
        name,
        icon,
    }))
}

fn parse_task_range(rest: &[u8]) -> Option<Vec<Option<TaskState>>> {
    let mut reader = ByteReader::new(rest);
    let mut elements = Vec::new();
    while reader.remaining() > 0 {
        elements.push(parse_task_element(&mut reader)?);
    }
    Some(elements)
}

fn parse_single_task(rest: &[u8]) -> Option<Option<TaskState>> {
    let mut reader = ByteReader::new(rest);
    let element = parse_task_element(&mut reader)?;
    (reader.remaining() == 0).then_some(element)
}

/// One raw path-decoded update before it touches the task state.
enum TaskUpdate {
    Range {
        start: usize,
        stop: usize,
        elements: Vec<Option<TaskState>>,
    },
    Element {
        index: usize,
        element: Option<TaskState>,
    },
    Field {
        index: usize,
        field: TaskField,
        value: FieldValue,
    },
}

/// Stateful task-timeline decoder: feed every BattleLogic nested update in
/// stream order, then [`finish`](Self::finish) the event list.
pub(crate) struct TaskTimelineDecoder {
    layout: BattleLogicStateRow,
    tasks: Vec<Option<TaskState>>,
    events: Vec<BattleTaskEvent>,
}

impl TaskTimelineDecoder {
    pub(crate) fn new(layout: BattleLogicStateRow) -> Self {
        Self {
            layout,
            tasks: Vec::new(),
            events: Vec::new(),
        }
    }

    /// Apply one nested-property blob. Non-task paths and malformed payloads
    /// are ignored without touching the accumulated state.
    pub(crate) fn apply(&mut self, time: f32, is_slice: bool, payload: &[u8]) {
        if let Some(update) = self.parse_update(is_slice, payload) {
            self.commit(time, update);
        }
    }

    /// Stable time-order the snapshots (multiple BattleLogic entities, if one
    /// ever existed, merge in packet order at equal times).
    pub(crate) fn finish(mut self) -> Vec<BattleTaskEvent> {
        self.events.sort_by(|a, b| {
            a.time
                .partial_cmp(&b.time)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        self.events
    }

    fn parse_update(&self, is_slice: bool, payload: &[u8]) -> Option<TaskUpdate> {
        let layout = self.layout;
        if layout.entity_property_count == 0
            || usize::from(layout.state_property_index) >= layout.entity_property_count
            || layout.state_key_count == 0
            || layout.tasks_key >= layout.state_key_count
            || layout.task_field_count == 0
        {
            return None;
        }
        let mut reader = BitReader::new(payload);
        // Entity property list → `state` exposed index.
        if reader.read_bit()? != 1 {
            return None;
        }
        let state_index = reader.read_bits(bits_required(layout.entity_property_count))?;
        if state_index != u32::from(layout.state_property_index) {
            return None;
        }
        // Descend into BATTLE_LOGIC_STATE and select the `tasks` dict key.
        if reader.read_bit()? != 1 {
            return None;
        }
        let state_key = reader.read_bits(bits_required(layout.state_key_count))?;
        if state_key != layout.tasks_key as u32 {
            return None;
        }
        let len = self.tasks.len();
        match reader.read_bit()? {
            0 => {
                // nested_update_command on the tasks array.
                if is_slice {
                    let idx_bits = bits_required(len.checked_add(1)?);
                    let start = reader.read_bits(idx_bits)? as usize;
                    let stop = reader.read_bits(idx_bits)? as usize;
                    if start > len || stop > len || start > stop {
                        return None;
                    }
                    let rest = reader.align_and_rest()?;
                    let elements = parse_task_range(rest)?;
                    Some(TaskUpdate::Range {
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
                    let element = parse_single_task(rest)?;
                    Some(TaskUpdate::Element { index, element })
                }
            },
            _ => {
                // Descend into tasks[index], then the TASKS_STATE field.
                let idx_bits = bits_required(len);
                let index = reader.read_bits(idx_bits)? as usize;
                if index >= len {
                    return None;
                }
                // The element dict's descend/stop bit: both branches end in
                // a leaf field (all TASKS_STATE fields are scalar/string/blob),
                // so the field selector + aligned value follow either way.
                let _element_descend = reader.read_bit()?;
                let field_bits = bits_required(layout.task_field_count);
                let field_index = reader.read_bits(field_bits)? as usize;
                let field = task_field(field_index)?;
                let rest = reader.align_and_rest()?;
                let value = parse_field_value(field, rest)?;
                Some(TaskUpdate::Field {
                    index,
                    field,
                    value,
                })
            },
        }
    }

    fn commit(&mut self, time: f32, update: TaskUpdate) {
        match update {
            TaskUpdate::Range {
                start,
                stop,
                elements,
            } => {
                let start = start.min(self.tasks.len());
                let stop = stop.min(self.tasks.len()).max(start);
                for _ in start..stop {
                    if self.tasks.len() <= start {
                        break;
                    }
                    self.tasks.remove(start);
                }
                for (i, element) in elements.into_iter().enumerate() {
                    let at = (start + i).min(self.tasks.len());
                    if let Some(task) = &element {
                        self.events.push(task.snapshot(time, at as u32));
                    }
                    self.tasks.insert(at, element);
                }
            },
            TaskUpdate::Element { index, element } => {
                if index >= self.tasks.len() {
                    return;
                }
                if let Some(task) = &element {
                    self.events.push(task.snapshot(time, index as u32));
                }
                self.tasks[index] = element;
            },
            TaskUpdate::Field {
                index,
                field,
                value,
            } => {
                let Some(Some(task)) = self.tasks.get_mut(index) else {
                    return;
                };
                let changed = apply_field(task, field, value);
                if changed {
                    self.events.push(task.snapshot(time, index as u32));
                }
            },
        }
    }
}

/// Apply one field value; returns whether the DTO snapshot changed.
fn apply_field(task: &mut TaskState, field: TaskField, value: FieldValue) -> bool {
    match (field, value) {
        (TaskField::Category, FieldValue::U8(v)) => task.category = v,
        (TaskField::Id, FieldValue::Str(v)) => task.id = v,
        (TaskField::Status, FieldValue::U8(v)) => task.status = v,
        (TaskField::StartTime, FieldValue::U32(v)) => task.start_time = v,
        (TaskField::CurrentValue, FieldValue::U16(v)) => task.current_value = v,
        (TaskField::TargetValue, FieldValue::U16(v)) => task.target_value = v,
        (TaskField::TaskType, FieldValue::U8(v)) => task.task_type = v,
        (TaskField::TargetValueAchieved, FieldValue::U8(v)) => task.target_value_achieved = v,
        (TaskField::CloseTime, FieldValue::U8(v)) => task.close_time = v,
        (TaskField::Name, FieldValue::Str(v)) => task.name = v,
        (TaskField::Icon, FieldValue::Str(v)) => task.icon = v,
        // taskPool / showOnHUD / teamId / messageData are not on the DTO;
        // their updates are consumed without emitting a snapshot.
        _ => return false,
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout() -> BattleLogicStateRow {
        crate::layout_tables::battle_logic_state_for(Some((15, 11, 0))).expect("15.11 row")
    }

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("valid hex"))
            .collect()
    }

    /// Real 15.11.0 s12 WW2_OP1 task blobs (verified against the capture):
    /// five task additions (array slice index bits 0, 1, 2, 2, 3), then the
    /// real `tasks[4].currentValue = 1` and `= 5` field updates.
    const REAL_ADD: [&str; 5] = [
        "bd400101154f505f31325f5757325f4d41494e5f5441534b5f31010200000000000000000200000100001569636f6e5f7461736b5f646566656e645f616c6c790c78016b60f2d3030002d400ff",
        "bd4c0102264f505f31325f5757325f5345434f4e444152595f5441534b5f47554152445f494e5f54494d4501060000006c0200000303000001001f5345434f4e444152595f5441534b5f315f4553434f52545f494e5f54494d451169636f6e5f7461736b5f6d6f76655f746f0c78016b60f2d3030002d400ff",
        "bd4a01022a4f505f31325f5757325f5345434f4e444152595f5441534b5f534156455f41545f4c454153545f54574f010a00000003000100050300000100175345434f4e444152595f5441534b5f325f534156455f321569636f6e5f7461736b5f646566656e645f616c6c790c78016b60f2d3030002d400ff",
        "bd4f0102254f505f31325f5757325f5345434f4e444152595f5441534b5f434150545552455f5a4f4e450116000000fa000000030300000100215345434f4e444152595f5441534b5f335f434150545552455f4641525f5a4f4e451169636f6e5f7461736b5f6578706c6f72650c78016b60f2d3030002d400ff",
        "bd49000102224f505f31325f5757325f5345434f4e444152595f5441534b5f414c4c5f4755415244014b00000000000500010200000100225345434f4e444152595f5441534b5f34425f4556455259424f44595f4553434f52541569636f6e5f7461736b5f646566656e645f7a6f6e650c78016b60f2d3030002d400ff",
    ];
    const REAL_ALL_GUARD_CURRENT_1: &str = "bd58400100";
    const REAL_ALL_GUARD_CURRENT_5: &str = "bd58400500";
    const REAL_WEATHER: &str = "bcb48001b0c7c4ffb0c7c4ff0000b004";
    const REAL_KEY_OBJECT: &str =
        "bcc001104b65795f4f626a6563745f48505f334201ab64110000d09d460000d09d46";

    #[test]
    fn real_task_add_and_field_update_blobs_decode() {
        let mut decoder = TaskTimelineDecoder::new(layout());
        let times = [32.056, 36.244, 40.330, 52.626, 105.498];
        for (time, blob) in times.iter().zip(REAL_ADD) {
            decoder.apply(*time, true, &hex(blob));
        }
        // Real `tasks[4].currentValue` updates: the array length is 5, so the
        // element index rides 3 path bits; the value is a full snapshot.
        decoder.apply(106.072, false, &hex(REAL_ALL_GUARD_CURRENT_1));
        decoder.apply(206.066, false, &hex(REAL_ALL_GUARD_CURRENT_5));
        // Other BattleLogic nested properties (weather, key-object HP) ride the
        // same 0x23 stream and must be ignored without corrupting the state.
        let events_before = decoder.events.len();
        decoder.apply(210.0, false, &hex(REAL_WEATHER));
        decoder.apply(211.0, true, &hex(REAL_KEY_OBJECT));
        // Truncated / garbage / fake-path payloads are dropped, never panicked.
        decoder.apply(212.0, true, &[0xbd, 0x40]);
        decoder.apply(213.0, false, &[0xff; 24]);
        decoder.apply(214.0, true, &[]);
        // A status update on the same element: path is index 4 of 5, field 2
        // (status). Build it with the test bit writer to cover the second
        // field kind on the real 5-task state.
        let update = field_update_blob(&layout(), 5, 4, 2, &[2]);
        decoder.apply(206.066, false, &update);
        let events = decoder.finish();
        assert_eq!(events.len(), 8, "5 adds + 2 currentValue + 1 status");

        // Snapshot 0: primary task, no counter, stage type.
        assert_eq!(events[0].index, 0);
        assert_eq!(events[0].category, 1);
        assert_eq!(events[0].id, "OP_12_WW2_MAIN_TASK_1");
        assert_eq!(events[0].name, "");
        assert_eq!(events[0].icon, "icon_task_defend_ally");
        assert_eq!(events[0].status, 1);
        assert_eq!(events[0].task_type, 0);
        assert_eq!(events[0].start_time, 2);
        assert_eq!(events[0].current_value, 0);
        assert_eq!(events[0].target_value, 0);
        assert_eq!(events[0].target_value_achieved, 2);
        assert_eq!(events[0].close_time, 0);

        // Snapshot 1: the countdown timer task (type 3): duration 620 s in
        // currentValue, targetValue 0, fallback key in name.
        assert_eq!(events[1].index, 1);
        assert_eq!(events[1].category, 2);
        assert_eq!(events[1].id, "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME");
        assert_eq!(events[1].name, "SECONDARY_TASK_1_ESCORT_IN_TIME");
        assert_eq!(events[1].icon, "icon_task_move_to");
        assert_eq!(events[1].status, 1);
        assert_eq!(events[1].task_type, 3);
        assert_eq!(events[1].start_time, 6);
        assert_eq!(events[1].current_value, 620);
        assert_eq!(events[1].target_value, 0);
        assert_eq!(events[1].target_value_achieved, 3);

        // Snapshot 2: single-digit/target counter (3 / 1, type 5).
        assert_eq!(events[2].index, 2);
        assert_eq!(events[2].id, "OP_12_WW2_SECONDARY_TASK_SAVE_AT_LEAST_TWO");
        assert_eq!(events[2].name, "SECONDARY_TASK_2_SAVE_2");
        assert_eq!(events[2].current_value, 3);
        assert_eq!(events[2].target_value, 1);
        assert_eq!(events[2].task_type, 5);

        // Snapshot 3: second timer task (duration 250, type 3).
        assert_eq!(events[3].index, 3);
        assert_eq!(events[3].current_value, 250);
        assert_eq!(events[3].task_type, 3);
        assert_eq!(events[3].name, "SECONDARY_TASK_3_CAPTURE_FAR_ZONE");

        // Snapshot 4: counter task target 5 (type 1).
        assert_eq!(events[4].index, 4);
        assert_eq!(events[4].id, "OP_12_WW2_SECONDARY_TASK_ALL_GUARD");
        assert_eq!(events[4].name, "SECONDARY_TASK_4B_EVERYBODY_ESCORT");
        assert_eq!(events[4].icon, "icon_task_defend_zone");
        assert_eq!(events[4].task_type, 1);
        assert_eq!(events[4].current_value, 0);
        assert_eq!(events[4].target_value, 5);
        assert_eq!(events[4].target_value_achieved, 2);

        // Field snapshots keep every other field (FULL snapshot) and carry the
        // update's packet time; same-time events preserve packet order.
        assert_eq!(events[5].index, 4);
        assert_eq!(events[5].id, "OP_12_WW2_SECONDARY_TASK_ALL_GUARD");
        assert_eq!(events[5].status, 1);
        assert_eq!(events[5].current_value, 1);
        assert_eq!(events[5].target_value, 5);
        assert_eq!(events[5].start_time, 75);
        assert_eq!(events[5].icon, "icon_task_defend_zone");
        assert_eq!(events[6].current_value, 5);
        assert_eq!(events[6].status, 1);
        // The synthetic status update landed at the same 206.066 time after
        // the currentValue update, so stable sorting keeps it last.
        assert_eq!(events[7].time, 206.066);
        assert_eq!(events[7].status, 2);
        assert_eq!(events[7].current_value, 5);
        assert_eq!(events[7].target_value, 5);
        assert_eq!(
            events_before, 7,
            "5 adds + 2 currentValue updates; unrelated/malformed blobs emit nothing"
        );
    }

    // ── synthetic path encoder for the remaining path shapes ────────────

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

    fn push_str(out: &mut Vec<u8>, value: &str) {
        assert!(value.len() <= 255);
        out.push(value.len() as u8);
        out.extend_from_slice(value.as_bytes());
    }

    #[allow(clippy::too_many_arguments)]
    fn task_bytes(
        category: u8,
        id: &str,
        status: u8,
        start: u32,
        current: u16,
        target: u16,
        task_type: u8,
        achieved: u8,
        name: &str,
        icon: &str,
    ) -> Vec<u8> {
        let mut out = vec![1u8, category]; // presence + category
        push_str(&mut out, id);
        out.push(status);
        out.extend_from_slice(&start.to_le_bytes());
        out.extend_from_slice(&current.to_le_bytes());
        out.extend_from_slice(&target.to_le_bytes());
        out.push(task_type);
        out.push(achieved);
        out.push(0); // closeTime
        push_str(&mut out, ""); // taskPool
        out.push(1); // showOnHUD
        out.push(0); // teamId
        push_str(&mut out, name);
        push_str(&mut out, icon);
        out.push(0); // messageData: empty ZIPPED_BLOB
        out
    }

    fn path_prefix(writer: &mut BitWriter, layout: &BattleLogicStateRow) {
        writer.bits(1, 1);
        writer.bits(
            u32::from(layout.state_property_index),
            bits_required(layout.entity_property_count),
        );
        writer.bits(1, 1);
        writer.bits(
            layout.tasks_key as u32,
            bits_required(layout.state_key_count),
        );
    }

    /// Array slice insert (`is_slice = true`, path stop bit 0).
    fn slice_blob(
        layout: &BattleLogicStateRow,
        tasks_len: usize,
        start: usize,
        stop: usize,
        elements: &[Vec<u8>],
    ) -> Vec<u8> {
        let mut writer = BitWriter::new();
        path_prefix(&mut writer, layout);
        writer.bits(0, 1);
        let idx_bits = bits_required(tasks_len + 1);
        writer.bits(start as u32, idx_bits);
        writer.bits(stop as u32, idx_bits);
        writer.align();
        for element in elements {
            writer.bytes.extend_from_slice(element);
        }
        writer.bytes
    }

    /// Array element replacement (`is_slice = false`, path stop bit 0).
    fn element_blob(
        layout: &BattleLogicStateRow,
        tasks_len: usize,
        index: usize,
        element: &[u8],
    ) -> Vec<u8> {
        let mut writer = BitWriter::new();
        path_prefix(&mut writer, layout);
        writer.bits(0, 1);
        let idx_bits = bits_required(tasks_len);
        writer.bits(index as u32, idx_bits);
        writer.align();
        writer.bytes.extend_from_slice(element);
        writer.bytes
    }

    /// `tasks[index].<field>` SetKey update (array descend bit 1).
    fn field_update_blob(
        layout: &BattleLogicStateRow,
        tasks_len: usize,
        index: usize,
        field_index: usize,
        value: &[u8],
    ) -> Vec<u8> {
        let mut writer = BitWriter::new();
        path_prefix(&mut writer, layout);
        writer.bits(1, 1);
        writer.bits(index as u32, bits_required(tasks_len));
        writer.bits(0, 1); // element dict stop
        writer.bits(field_index as u32, bits_required(layout.task_field_count));
        writer.align();
        writer.bytes.extend_from_slice(value);
        writer.bytes
    }

    fn string_value(value: &str) -> Vec<u8> {
        let mut out = Vec::new();
        push_str(&mut out, value);
        out
    }

    #[test]
    fn synthetic_slice_element_and_field_shapes() {
        let layout = layout();
        let mut decoder = TaskTimelineDecoder::new(layout);
        let task_a = task_bytes(1, "TASK_A", 1, 5, 0, 2, 1, 2, "", "icon_a");
        let task_b = task_bytes(2, "TASK_B", 1, 7, 3, 5, 1, 2, "ALT_B", "icon_b");
        decoder.apply(10.0, true, &slice_blob(&layout, 0, 0, 0, &[task_a, task_b]));
        // currentValue on task B (index 1) → 4
        decoder.apply(
            20.0,
            false,
            &field_update_blob(&layout, 2, 1, 4, &4u16.to_le_bytes()),
        );
        // status on task A (index 0) → 2 (success)
        decoder.apply(30.0, false, &field_update_blob(&layout, 2, 0, 2, &[2]));
        // icon string on task B
        decoder.apply(
            40.0,
            false,
            &field_update_blob(&layout, 2, 1, 13, &string_value("icon_b2")),
        );
        // index 2 append task C
        let task_c = task_bytes(2, "TASK_C", 1, 9, 0, 1, 1, 2, "ALT_C", "icon_c");
        decoder.apply(50.0, true, &slice_blob(&layout, 2, 2, 2, &[task_c]));
        // Ignored fields (teamId / messageData) consume without an event.
        decoder.apply(55.0, false, &field_update_blob(&layout, 3, 0, 11, &[1]));
        decoder.apply(56.0, false, &field_update_blob(&layout, 3, 0, 14, &[0]));
        // Replace task B (index 1) through a SetElement update with task C2.
        let task_c2 = task_bytes(2, "TASK_C2", 1, 11, 7, 7, 1, 2, "ALT_C2", "icon_c2");
        decoder.apply(60.0, false, &element_blob(&layout, 3, 1, &task_c2));
        // Trailing garbage on a valid prefix is dropped, not partially applied.
        let mut bad = field_update_blob(&layout, 3, 0, 4, &9u16.to_le_bytes());
        bad.push(0xff);
        decoder.apply(70.0, false, &bad);
        // Out-of-range index / unknown field index are dropped.
        decoder.apply(71.0, false, &field_update_blob(&layout, 3, 3, 2, &[2]));
        decoder.apply(72.0, false, &field_update_blob(&layout, 3, 0, 15, &[2]));

        let events = decoder.finish();
        assert_eq!(events.len(), 7, "2 adds + 3 fields + 1 add + 1 replace");
        // Slice insert of 2 elements at once yields indices 0 and 1 in order.
        assert_eq!((events[0].index, events[0].id.as_str()), (0, "TASK_A"));
        assert_eq!((events[1].index, events[1].id.as_str()), (1, "TASK_B"));
        assert_eq!(events[1].current_value, 3);
        // Full snapshots preserve unrelated fields.
        assert_eq!(events[2].id, "TASK_B");
        assert_eq!(events[2].current_value, 4);
        assert_eq!(events[2].target_value, 5);
        assert_eq!(events[2].name, "ALT_B");
        assert_eq!(events[3].id, "TASK_A");
        assert_eq!(events[3].status, 2);
        assert_eq!(events[3].target_value, 2);
        assert_eq!(events[4].id, "TASK_B");
        assert_eq!(events[4].icon, "icon_b2");
        assert_eq!(events[4].current_value, 4);
        assert_eq!(events[5].index, 2);
        assert_eq!(events[5].id, "TASK_C");
        assert_eq!(events[6].index, 1);
        assert_eq!(events[6].id, "TASK_C2");
        assert_eq!(events[6].current_value, 7);
        assert_eq!(events[6].target_value, 7);
    }

    #[test]
    fn parse_nested_property_keeps_is_slice_and_bounds() {
        let mut payload = Vec::new();
        payload.extend_from_slice(&1139863i32.to_le_bytes());
        payload.push(1); // is_slice
        payload.extend_from_slice(&3u32.to_le_bytes());
        payload.extend_from_slice(&[0xbd, 0x40, 0x01]);
        let nested = super::super::parse_nested_property(&payload, 1.5).expect("parses");
        assert!(nested.is_slice);
        assert_eq!(nested.entity_id, 1139863);
        assert_eq!(nested.payload, vec![0xbd, 0x40, 0x01]);
        assert!((nested.time - 1.5).abs() < 1e-6);

        payload[4] = 0;
        let nested = super::super::parse_nested_property(&payload, 2.0).expect("parses");
        assert!(!nested.is_slice);
        // Short / truncated payloads stay rejected.
        assert!(super::super::parse_nested_property(&payload[..8], 0.0).is_none());
    }
}
