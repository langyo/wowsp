//! Replay container framing + header parsing: the magic/block layout, the
//! descriptor JSON extraction, the WG/Lesta roster projections behind
//! [`ReplayMeta`]/[`ReplayMetaLite`], and the nickname classifiers the arena
//! surfaces share. Split from the former single-file `commands/replay.rs`,
//! then lifted into the reusable decoding core (wave 4a) — the Tauri
//! command wrapper (`read_replay_header`) stayed behind in the app crate
//! (`wowsp_tauri::commands::replay::wire`).

use std::fs;

use wowsp_tauri_shared::{ReplayMeta, ReplayMetaLite, VehicleEntry};

/// Replay magic — first 4 bytes of every `.wowsreplay`.
pub const REPLAY_MAGIC: [u8; 4] = [0x12, 0x32, 0x34, 0x11];

/// Generous upper bound on any one metadata block: real descriptors run a
/// few hundred KB (roster-heavy), so a length prefix beyond this is a corrupt
/// or malicious header, not a block worth buffering.
const MAX_FIRST_BLOCK_BYTES: usize = 16 * 1024 * 1024;

/// Read one metadata block of a replay file by index (0 = the descriptor
/// JSON, 1 = the Lesta roster JSON, ...): the 8-byte prologue (magic + block
/// count), then the 4-byte little-endian length prefixes of every block
/// before `index` — their payloads are SEEKED past, never buffered — and
/// finally `index`'s length + payload. Same framing
/// [`extract_descriptor_json`] parses on an in-memory slice, minus the
/// multi-MB packet stream that follows. Lengths above
/// [`MAX_FIRST_BLOCK_BYTES`] are rejected so a corrupt prefix can never
/// drive a huge allocation or read.
pub fn read_block(path: &std::path::Path, index: usize) -> std::io::Result<Vec<u8>> {
    use std::io::{Read as _, Seek as _, SeekFrom};
    let mut f = fs::File::open(path)?;
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic)?;
    if magic != REPLAY_MAGIC {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "not a wowsreplay container (magic mismatch)",
        ));
    }
    let mut count = [0u8; 4];
    f.read_exact(&mut count)?;
    let block_count = u32::from_le_bytes(count) as usize;
    if block_count == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "wowsreplay container has no blocks",
        ));
    }
    if index >= block_count {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            format!("wowsreplay container has {block_count} blocks, block {index} missing"),
        ));
    }
    let mut len = [0u8; 4];
    for _ in 0..index {
        f.read_exact(&mut len)?;
        let skip = u32::from_le_bytes(len);
        f.seek(SeekFrom::Current(i64::from(skip)))?;
    }
    f.read_exact(&mut len)?;
    let block_len = u32::from_le_bytes(len) as usize;
    if block_len > MAX_FIRST_BLOCK_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("block {index} length {block_len} exceeds {MAX_FIRST_BLOCK_BYTES}"),
        ));
    }
    let mut payload = vec![0u8; block_len];
    f.read_exact(&mut payload)?;
    Ok(payload)
}

/// Build a [`ReplayMetaLite`] for one replay file by reading just its
/// descriptor-JSON block. On any read/parse failure, returns a lite entry with
/// only the path + filename-derived datetime populated, so the file is still
/// listed.
///
/// Shared by the app's playtime battle ledger and the replay-corpus scanner —
/// never duplicate the header parse.
pub fn lite_from_path(path: &std::path::Path) -> ReplayMetaLite {
    lite_and_client_version(path).0
}

/// [`lite_from_path`] plus the descriptor's `clientVersionFromExe`
/// (normalized to dot-numeric), sharing ONE bounded block-0 read — the
/// contribution planner (the app's commands/contribution/) wants both
/// projections per file, so the header bytes are parsed exactly once.
pub fn lite_and_client_version(path: &std::path::Path) -> (ReplayMetaLite, Option<String>) {
    let path_str = path.to_string_lossy().into_owned();
    let date_time = parse_datetime_from_filename(&path_str);
    // The walk only surfaces replay containers (`*.wowsreplay` and the Lesta
    // `*.korablireplay`, same framing), never the bare-JSON tempArenaInfo
    // variant, so the bounded block read is the only input path needed — the
    // multi-MB packet stream behind the header is never touched. A Lesta
    // descriptor (no `vehicles`) additionally pulls its roster from blocks 1
    // and 2 through the same bounded reads. Any read/parse failure falls back
    // to the path + filename-datetime entry below.
    let raw: Option<serde_json::Value> = read_block(path, 0)
        .ok()
        .and_then(|payload| serde_json::from_str(&String::from_utf8_lossy(&payload)).ok());
    let client_version = raw
        .as_ref()
        .and_then(|r| client_version_from_raw(r.get("clientVersionFromExe")));
    let lite = match raw {
        Some(raw) => lite_from_raw(path_str, date_time, raw),
        None => ReplayMetaLite {
            path: path_str,
            date_time,
            match_group: None,
            map_name: None,
            map_id: None,
            scenario: None,
            event_type: None,
            bot_count: 0,
            scripted_unit_count: 0,
            // Header unreadable — no roster, so no enemy-side entries and
            // no player vocabulary either.
            enemy_count: 0,
            own_ship_id: None,
            player_name: None,
            player_names: Vec::new(),
            player_count: 0,
            install_path: None,
            install_kind: None,
            install_realm: None,
            outcome: None,
        },
    };
    (lite, client_version)
}

/// Normalize the descriptor's `clientVersionFromExe` into the dot-numeric
/// form the replay-share contract compares (`14.5.0` ≥ `14.0`): clients
/// write comma-separated 4-tuples (`26,10,0,8867689`), so keep at most the
/// first three NUMERIC segments and join them with dots. Anything without a
/// leading numeric segment (or absent entirely) answers `None`.
pub fn client_version_from_raw(value: Option<&serde_json::Value>) -> Option<String> {
    let raw = value?.as_str()?;
    let numeric: Vec<&str> = raw
        .split([',', '.'])
        .map(str::trim)
        .take_while(|part| part.parse::<u64>().is_ok())
        .take(3)
        .collect();
    if numeric.is_empty() {
        None
    } else {
        Some(numeric.join("."))
    }
}

/// The descriptor's `clientVersionFromExe` in the RAW form the packet
/// decoder's version tables parse (`"15,10,0,13533378"`, comma-separated).
/// Every `decode_replay` / `decode_replay_partial` call takes THIS projection.
///
/// [`client_version_from_raw`] is a different projection — the dot-numeric
/// form the replay-share contract compares — and must never reach the decoder:
/// its selector splits on commas only, so a dot form parses to no version key
/// and every version-gated choice falls back to the no-version default (the
/// newest method table; the arena roster, vehicle builds, gun/heat and state
/// streams switched off). That exact mix-up reached the replay-corpus tool and,
/// before it, the live chat path; a value the decoder cannot parse is still
/// passed through so the decoder's own "unparseable clientVersionFromExe"
/// warning keeps firing.
pub fn client_version_for_decode(value: Option<&serde_json::Value>) -> Option<String> {
    value?.as_str().map(str::to_string)
}

/// Project the parsed descriptor JSON onto a [`ReplayMetaLite`]. Shares the
/// defensive field-pulling style of [`meta_from_raw`] and the same roster
/// source ([`roster_from_raw`] — WG `vehicles`, or the synthesized Lesta
/// roster), resolving the recording player's ship (relation == 0).
pub fn lite_from_raw(
    path: String,
    date_time: Option<String>,
    raw: serde_json::Value,
) -> ReplayMetaLite {
    let obj = raw.as_object();
    let match_group = obj
        .and_then(|o| o.get("matchGroup"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let map_id = obj.and_then(|o| o.get("mapId")).and_then(|v| v.as_i64());
    let map_name = obj
        .and_then(|o| o.get("mapDisplayName"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let scenario = obj
        .and_then(|o| o.get("scenario"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let event_type = obj
        .and_then(|o| o.get("eventType"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    // Pull the roster just enough to count players + find the recorder
    // (relation 0). For a Lesta descriptor this synthesizes the roster from
    // block[1]/block[2] — the path is only re-opened when the descriptor
    // carries no `vehicles` array.
    let vehicles = roster_from_raw(std::path::Path::new(&path), &raw);
    // Listed players only: scripted scenario NPCs (`IDS_*` text keys, `#Name`
    // — story-mode ally flagships riding relation-1 slots) are not players
    // and sit out the count, matching the frontend's roster filtering
    // (utils/rosterSides). The `:Name:` co-op bot fills stay counted — they
    // really are team slots.
    let player_count = vehicles
        .iter()
        .filter(|v| !is_scripted_unit_nickname(&v.name))
        .count();
    let (bot_count, scripted_unit_count) =
        vehicles.iter().fold((0u32, 0u32), |(bots, scripted), v| {
            (
                bots + u32::from(is_bot_nickname(&v.name)),
                scripted + u32::from(is_scripted_unit_nickname(&v.name)),
            )
        });
    // Enemy-side roster entries — the single-team signal the frontend mode
    // classifier keys on: a pve-family roster that lists its own team only
    // (no relation >= 2 entry) is an operation (行动), not plain co-op
    // (user report 2026-10-26, WW2 operation replay listed as co-op).
    let enemy_count = vehicles.iter().filter(|v| v.relation >= 2).count() as u32;
    let own = vehicles.iter().find(|v| v.relation == 0);
    let own_ship_id = own.map(|v| v.ship_id);
    // The recorder's identity: the descriptor's own `playerName` (the
    // client writes it verbatim, Lesta included) with the relation-0 roster
    // entry's `name` as the fallback for headers that omit it. Roster names
    // are player nicknames on both clients — the descriptor carries no ship
    // name, which is why the list card titles a replay with this.
    let player_name = obj
        .and_then(|o| o.get("playerName"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            own.map(|v| v.name.trim().to_owned())
                .filter(|name| !name.is_empty())
        });
    // The rail's player-search vocabulary: every roster nickname that is
    // neither a `:Name:` bot nor a scripted unit (`IDS_*` / `#Name` —
    // `is_bot_nickname` covers both), in roster order, duplicates kept
    // (two slots with the same nickname really are two slots). Names are
    // trimmed and empty slots dropped first, so a defensive-heal row never
    // enters the search space nor trips the classifiers on stray
    // whitespace.
    let player_names = vehicles
        .iter()
        .map(|v| v.name.trim())
        .filter(|name| !name.is_empty() && !is_bot_nickname(name))
        .map(str::to_owned)
        .collect();

    ReplayMetaLite {
        path,
        date_time,
        match_group,
        map_name,
        map_id,
        scenario,
        event_type,
        bot_count,
        scripted_unit_count,
        enemy_count,
        own_ship_id,
        player_name,
        player_names,
        player_count,
        // Filled by the scan that owns the root — see `scan_all_replays_meta`.
        install_path: None,
        install_kind: None,
        install_realm: None,
        // Filled by the scan from the on-disk outcome cache (the header
        // path never decodes the packet stream).
        outcome: None,
    }
}
/// Pull the descriptor JSON out of a replay byte slice. Handles both the
/// binary-prefixed replay format and the bare-JSON `tempArenaInfo.json`
/// variant — the same dual-format logic ApeRadar ships.
///
/// Replay layout: `magic(4) + block_count(4) + [len(4)+payload]×block_count`.
/// The first payload is the match-descriptor JSON.
pub fn extract_descriptor_json(bytes: &[u8]) -> Option<String> {
    if bytes.len() < 8 {
        if bytes.first().copied() == Some(b'{') {
            return Some(String::from_utf8_lossy(bytes).into_owned());
        }
        return None;
    }
    if !bytes.starts_with(&REPLAY_MAGIC) {
        if bytes.first().copied() == Some(b'{') {
            return Some(String::from_utf8_lossy(bytes).into_owned());
        }
        return None;
    }
    // magic(4) + block_count(4); first block = len(4) + JSON payload.
    let mut cur = 4;
    let block_count = u32::from_le_bytes(bytes[cur..cur + 4].try_into().ok()?) as usize;
    cur += 4;
    if block_count == 0 {
        return None;
    }
    // First block length.
    if cur + 4 > bytes.len() {
        return None;
    }
    let json_len = u32::from_le_bytes(bytes[cur..cur + 4].try_into().ok()?) as usize;
    cur += 4;
    let end = cur + json_len;
    if end > bytes.len() {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes[cur..end]).into_owned())
}

/// Skip the magic + JSON header blocks and return a slice over the encrypted
/// packet stream. Shared by header parsing and position decoding (the app's
/// replay-stream command and the replay-corpus decoder both enter the packet
/// stage through this).
pub fn packet_stream_after_blocks(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 8 || !bytes.starts_with(&REPLAY_MAGIC) {
        return None;
    }
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().ok()?) as usize;
    let mut cur = 8;
    for _ in 0..block_count {
        if cur + 4 > bytes.len() {
            return None;
        }
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().ok()?) as usize;
        cur += 4 + bl;
        if cur > bytes.len() {
            return None;
        }
    }
    Some(&bytes[cur..])
}

/// Build a [`ReplayMeta`] from the raw descriptor JSON, pulling the common
/// fields defensively. `dateTime` is parsed from the replay filename (the
/// descriptor has no timestamp).
pub fn meta_from_raw(path: String, raw: serde_json::Value) -> ReplayMeta {
    let obj = raw.as_object();
    let match_group = obj
        .and_then(|o| o.get("matchGroup"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let map_id = obj.and_then(|o| o.get("mapId")).and_then(|v| v.as_i64());
    let map_name = obj
        .and_then(|o| o.get("mapDisplayName"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let scenario = obj
        .and_then(|o| o.get("scenario"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let event_type = obj
        .and_then(|o| o.get("eventType"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    let vehicles = roster_from_raw(std::path::Path::new(&path), &raw);
    let bot_count = vehicles.iter().filter(|v| is_bot_nickname(&v.name)).count() as u32;
    let scripted_unit_count = vehicles
        .iter()
        .filter(|v| is_scripted_unit_nickname(&v.name))
        .count() as u32;
    // Enemy-side roster entries — see `ReplayMeta::enemy_count`: ZERO with a
    // non-empty roster is the single-team story/operation shape.
    let enemy_count = vehicles.iter().filter(|v| v.relation >= 2).count() as u32;

    ReplayMeta {
        // Replay files carry no timestamp in the descriptor (filename wins);
        // the live tempArenaInfo.json HAS a "dateTime" field and no date in
        // its name, so the descriptor is the fallback there.
        date_time: parse_datetime_from_filename(&path).or_else(|| {
            obj.and_then(|o| o.get("dateTime"))
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        }),
        path,
        match_group,
        map_id,
        map_name,
        scenario,
        event_type,
        bot_count,
        scripted_unit_count,
        enemy_count,
        vehicles,
        raw,
    }
}

/// The client fills bot rosters with colon-wrapped nicknames (`:Sturdee:`)
/// and scripted scenario units with their text-key / scenario-style nickname
/// (see [`is_scripted_unit_nickname`]) — the same markers the frontend's
/// `isAiName` uses to skip WG API lookups. Mirrors that
/// `^(?::.*:|IDS_.*|#.+)$` rule.
pub fn is_bot_nickname(name: &str) -> bool {
    is_scripted_unit_nickname(name)
        || (name.len() >= 2 && name.starts_with(':') && name.ends_with(':'))
}

/// Scripted scenario units — operation (行动) fleets whose nickname is the
/// client text key (`IDS_OP_15_DUMMY_01`, `IDS_SCENARIO_...`, the tutorial
/// `IDS_AL_01`/`IDS_EN_01`) or the `#Name` scenario style. Unlike the
/// `:Name:` bots that official co-op / random battles fill, these field only
/// in scripted scenarios (operations and the intro/tutorial battles), so
/// their count doubles as an operation fingerprint for the frontend mode
/// classifier (see `ReplayMeta::scripted_unit_count`).
pub fn is_scripted_unit_nickname(name: &str) -> bool {
    name.starts_with("IDS_") || (name.len() >= 2 && name.starts_with('#'))
}

/// Whether this battle is a REAL operation (行动) — the PCVO*/`_op_`/
/// `_hl_`/`operation` descriptor fingerprints, the single-team roster rule
/// inside the pve/coop family, plus the roster scan for arena files whose
/// descriptor carries no scenario (a `pve` matchGroup with `IDS_OP_*`
/// nicknames), EXCLUDING the tutorial family (`low_lvl_operation`,
/// `first_battle`, the `IDS_OP_15_*` escort op) whose scripted units field
/// as real team rows. Exact mirror of the frontend's `isOperationBattle`
/// (utils/modeColors.ts): the live surfaces' scripted-unit filtering
/// (arena_info's `note_arena_seen` in the app, the webui's
/// `splitLiveRosterSides`) keys on the same rule on both sides of the IPC
/// boundary, so the sink solver's ally block and the frontend's ally order
/// stay index-aligned.
///
/// The single-team rule exists because the WW2 operation family
/// (`WW2_OPERATION_1_1011LVL`, matchGroup `pve`) lists the player's own team
/// only: real co-op fills the roster with its enemy bot side (relation >= 2),
/// so a pve-family roster with listed players but NO enemy-side entry can only
/// be an operation. User report 2026-10-26: such a replay was labelled co-op
/// (联合作战) on the list card and in the viewer header instead of 行动.
pub fn is_operation_battle(
    match_group: Option<&str>,
    scenario: Option<&str>,
    event_type: Option<&str>,
    vehicles: &[wowsp_tauri_shared::VehicleEntry],
) -> bool {
    let mg = match_group.unwrap_or("").to_lowercase();
    let sc = scenario.unwrap_or("").to_lowercase();
    let et = event_type.unwrap_or("").to_lowercase();
    if sc.starts_with("low_lvl_operation") || sc == "first_battle" {
        return false;
    }
    if et.starts_with("low_lvl_operation") || et == "first_battle" {
        return false;
    }
    if vehicles
        .iter()
        .any(|v| v.name.to_uppercase().starts_with("IDS_OP_15_"))
    {
        return false;
    }
    if et.starts_with("pcvo") || sc.starts_with("pcvo") {
        return true;
    }
    if et.contains("_op_") || sc.contains("_op_") || sc.contains("_hl_") {
        return true;
    }
    // Battle-script / scenario ids that spell "operation" outright — the WW2
    // operation family (`WW2_OPERATION_*`) carries no PCVO / `_op_`
    // fingerprint, so this is its strong descriptor-level signal. The tutorial
    // family never reaches here (its exclusions return above, and
    // `low_lvl_operation` starts with the same word but is matched first).
    if sc.contains("operation") || et.contains("operation") {
        return true;
    }
    if mg == "pve"
        && vehicles
            .iter()
            .any(|v| v.name.to_uppercase().starts_with("IDS_OP_"))
    {
        return true;
    }
    // Single-team roster rule — the mirror of the frontend's
    // `hasSingleTeamRoster` argument: inside the pve / coop family a
    // non-empty roster with NO enemy-side entry (relation >= 2) is an
    // operation, never plain co-op (co-op always lists its enemy bot side).
    // The pvp family, the Lesta tutorial (`intro`) and an empty roster never
    // qualify.
    let pvp_family = mg == "pvp"
        || mg.contains("random")
        || mg.starts_with("ranked")
        || mg.contains("clan")
        || mg.contains("brawl")
        || mg.contains("squad");
    let coop_family = !pvp_family && mg != "intro" && (mg == "pve" || mg.contains("coop"));
    coop_family && !vehicles.is_empty() && !vehicles.iter().any(|v| v.relation >= 2)
}

/// Whether this battle reads PvE-class: [`is_operation_battle`] (an
/// operation is one by construction), a roster with no human enemy, and a
/// descriptor from the co-op / PvE families the frontend's `modeKey` /
/// `isCoopBattle` (utils/modeColors.ts) know — `pve*` / coop match groups,
/// coop scenarios, the `PCVE*` battle scripts and the Lesta `intro`
/// tutorial (`modeKey`'s coop family carries `intro`; `isCoopBattle`
/// itself does not).
///
/// Two roster rules make the class safe for the aim card:
///
/// * A mixed event PvEvP roster (an enemy row that is NOT clearly AI —
///   normal nickname and a non-negative id) vetoes the class, whatever the
///   descriptor says: those human enemies keep the card's window up, and
///   the page-side per-aim bot gate filters the bots by name.
/// * The event PvE modes do not always carry their battle script: the
///   Bermuda family already produced replays with an EMPTY `eventType`
///   (`20261105_184622 …e15_Bermuda_Triangle`, scenario `BER_1_CP_attack_SP_2`),
///   and their rosters list the human team only (the AI opposition spawns
///   outside the roster). A non-empty roster with NO enemy-side entry under
///   an event-family match group is therefore the same PvE shape.
///
/// The `PCVE*` / Bermuda half is the 2026-11-10 report: the live Bermuda
/// event arrives with `matchGroup: "event"`, `gameType: "EventBattle"`,
/// `eventType: "PCVE054"` and `scenario: "BER_1_CP_attack_SP_3"`, and its
/// arena roster lists the seven humans only (no relation >= 2 row at all —
/// verified against the live arena log and both `20261110_14*` replays). Its
/// AI opposition spawns outside the roster, so neither the exact-match rule
/// (`match_group == "pve"`) nor the enemy-roster scan (which needs an enemy
/// row) could see it: the crosshair stats card stayed up for the battle's
/// whole duration and hung raw AI monster names under the crosshair.
///
/// Consumers: the aim card's whole-battle suppression (see `arena_info`'s
/// `LAST_BATTLE_PVE_DESCRIPTOR` and `overlay::watch`). Deliberately NOT the
/// anchor calibration's `LAST_BATTLE_PVE`: that flag keys the single-team Tab
/// layout slot, while an asymmetric battle is PvE-class by this rule yet
/// renders a two-team Tab table.
pub fn is_pve_battle(
    match_group: Option<&str>,
    scenario: Option<&str>,
    event_type: Option<&str>,
    vehicles: &[wowsp_tauri_shared::VehicleEntry],
) -> bool {
    if is_operation_battle(match_group, scenario, event_type, vehicles) {
        return true;
    }
    // The mixed-roster veto (see the doc): a human enemy keeps this a
    // two-sided battle regardless of what the descriptor family says.
    let human_enemy = vehicles
        .iter()
        .filter(|v| v.relation >= 2)
        .any(|v| !is_bot_nickname(&v.name) && v.id >= 0);
    if human_enemy {
        return false;
    }
    let mg = match_group.unwrap_or("").to_lowercase();
    let sc = scenario.unwrap_or("").to_lowercase();
    let et = event_type.unwrap_or("").to_lowercase();
    // The frontend coop-family spellings: `pve` (co-op on WG clients),
    // `pve_*` (event PvE groups), `coop*` / `cooperative` (Lesta), the
    // `intro` tutorial, a coop scenario id, and the PCVE event scripts.
    if mg.starts_with("pve")
        || mg.contains("coop")
        || mg == "intro"
        || sc.contains("coop")
        || et.starts_with("pcve")
    {
        return true;
    }
    // The event-family single-team shape (the empty-`eventType` Bermuda
    // replays): no enemy-side roster entry at all means no human enemy to
    // show, whatever the matchGroup spelling.
    mg.contains("event") && !vehicles.is_empty() && !vehicles.iter().any(|v| v.relation >= 2)
}

/// Filenames look like `20250622_152405_PJSB719-Hotaka_15_NE_north.wowsreplay`;
/// the leading `YYYYMMDD_HHMMSS` is the only timestamp source. Both segments
/// are 8/6 pure digits; we return them joined by `_` when both are present,
/// falling back to the date alone if only the first matches.
pub fn parse_datetime_from_filename(path: &str) -> Option<String> {
    let name = std::path::Path::new(path).file_name()?.to_str()?;
    let mut parts = name.split('_');
    let date = parts.next()?;
    let is_digits = |s: &str, n: usize| s.len() == n && s.chars().all(|c| c.is_ascii_digit());
    if !is_digits(date, 8) {
        return None;
    }
    match parts.next() {
        Some(t) if is_digits(t, 6) => Some(format!("{date}_{t}")),
        _ => Some(date.to_owned()),
    }
}

fn parse_vehicle_entry(v: &serde_json::Value) -> Option<VehicleEntry> {
    let obj = v.as_object()?;
    Some(VehicleEntry {
        id: obj.get("id").and_then(|x| x.as_i64()).unwrap_or(0),
        name: obj
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_owned(),
        relation: obj.get("relation").and_then(|x| x.as_i64()).unwrap_or(0),
        ship_id: obj.get("shipId").and_then(|x| x.as_i64()).unwrap_or(0),
        ship_name: None,
    })
}

/// The roster behind a parsed descriptor — the single source shared by the
/// full ([`meta_from_raw`]) and lite ([`lite_from_raw`]) projections, never
/// duplicated. WG descriptors carry the roster inline (`vehicles`); a
/// descriptor without one is the Lesta container, whose roster is
/// synthesized from block[1]/block[2] ([`lesta_roster`]).
pub fn roster_from_raw(path: &std::path::Path, raw: &serde_json::Value) -> Vec<VehicleEntry> {
    if let Some(arr) = raw.get("vehicles").and_then(|v| v.as_array()) {
        return arr.iter().filter_map(parse_vehicle_entry).collect();
    }
    lesta_roster(path, raw)
}

/// One positional `playersPublicInfo` entry (see the module docs for the
/// layout). Every slot is pulled defensively: an entry without its identity
/// slots is dropped, missing optional slots heal to WG-neutral defaults.
struct LestaPlayer {
    id: i64,
    name: String,
    team: i64,
    ship_id: i64,
}

/// Parse one `playersPublicInfo` positional array: `[0]` account id, `[1]`
/// name, `[6]` team (0/1), `[7]` shipId.
fn parse_lesta_player(entry: &serde_json::Value) -> Option<LestaPlayer> {
    let arr = entry.as_array()?;
    let get_i64 = |i: usize| arr.get(i).and_then(|v| v.as_i64());
    let get_str = |i: usize| arr.get(i).and_then(|v| v.as_str());
    Some(LestaPlayer {
        id: get_i64(0)?,
        name: get_str(1)?.to_owned(),
        team: get_i64(6).unwrap_or(0),
        ship_id: get_i64(7).unwrap_or(0),
    })
}

/// Synthesize a WG-shaped roster for a Lesta descriptor (no `vehicles`):
/// block[1] carries the roster as `playersPublicInfo` positional arrays,
/// block[2] pins the recorder. Relations follow the WG rule once the
/// recorder is known — 0 for the recorder, 1 for its team, 2 for the other.
///
/// Defensive throughout: a block[1]/block[2] that is missing, unparseable
/// or roster-less degrades to an empty list (the descriptor's own fields
/// still parse) — a Lesta header read must never fail the whole parse.
fn lesta_roster(path: &std::path::Path, descriptor: &serde_json::Value) -> Vec<VehicleEntry> {
    let players: Vec<LestaPlayer> = read_block(path, 1)
        .ok()
        .and_then(|payload| {
            serde_json::from_str::<serde_json::Value>(&String::from_utf8_lossy(&payload)).ok()
        })
        .and_then(|raw| {
            raw.get("playersPublicInfo")
                .and_then(|v| v.as_object())
                .map(|entries| entries.values().filter_map(parse_lesta_player).collect())
        })
        .unwrap_or_default();
    if players.is_empty() {
        return Vec::new();
    }
    // The recorder: block[2]'s leading integer (`"<accountDBID>.<arenaID>"`)
    // when it lands on a roster entry, else the descriptor's `playerName`
    // matched against the names, else the first positive-id (human) entry.
    let recorder_from_marker = read_block(path, 2).ok().and_then(|payload| {
        let text = String::from_utf8_lossy(&payload);
        text.trim()
            .split('.')
            .next()
            .and_then(|head| head.trim().parse::<i64>().ok())
    });
    let self_idx = recorder_from_marker
        .and_then(|id| players.iter().position(|p| p.id == id))
        .or_else(|| {
            descriptor
                .get("playerName")
                .and_then(|v| v.as_str())
                .and_then(|name| players.iter().position(|p| p.name == name))
        })
        .or_else(|| players.iter().position(|p| p.id > 0));
    let Some(self_idx) = self_idx else {
        return Vec::new();
    };
    let self_team = players[self_idx].team;
    players
        .into_iter()
        .enumerate()
        .map(|(i, p)| VehicleEntry {
            relation: if i == self_idx {
                0
            } else if p.team == self_team {
                1
            } else {
                2
            },
            id: p.id,
            name: p.name,
            ship_id: p.ship_id,
            ship_name: None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two `clientVersionFromExe` projections serve different consumers
    /// and must never be swapped: the decoder splits on commas, the share
    /// contract compares dot-numeric strings.
    #[test]
    fn client_version_projections_keep_their_wire_forms() {
        let raw = serde_json::json!({ "clientVersionFromExe": "15,10,0,13533378" });
        let value = raw.get("clientVersionFromExe");
        assert_eq!(
            client_version_for_decode(value).as_deref(),
            Some("15,10,0,13533378")
        );
        assert_eq!(client_version_from_raw(value).as_deref(), Some("15.10.0"));

        // The decode projection must parse under the decoder's comma key.
        let key = client_version_for_decode(value).unwrap();
        let mut parts = key.split(',');
        let num = |p: Option<&str>| p.and_then(|s| s.trim().parse::<u32>().ok());
        assert_eq!(
            (num(parts.next()), num(parts.next()), num(parts.next())),
            (Some(15), Some(10), Some(0))
        );
        // ...and the share-contract form is not mistakable for it.
        assert!(!client_version_from_raw(value).unwrap().contains(','));
    }

    #[test]
    fn client_version_projections_handle_missing_and_malformed_values() {
        assert_eq!(client_version_for_decode(None), None);
        assert_eq!(
            client_version_for_decode(Some(&serde_json::json!(null))),
            None
        );
        assert_eq!(client_version_from_raw(None), None);
        // An unparseable value still reaches the decoder so ITS warning fires.
        let raw = serde_json::json!({ "clientVersionFromExe": "not-a-version" });
        assert_eq!(
            client_version_for_decode(raw.get("clientVersionFromExe")).as_deref(),
            Some("not-a-version")
        );
        assert_eq!(
            client_version_from_raw(raw.get("clientVersionFromExe")),
            None
        );
    }
}
