// ── corpus gating ───────────────────────────────────────────────────────────
//
// Integration tests that need a real `.wowsreplay` read `WOWSP_TEST_REPLAY`.
// The remaining corpus-bound tests are diagnostics over a live capture (frame
// dumps, per-capture method-table coverage, vision/consumable/engine-stream
// checks): with the variable unset they print
// `skipped: set WOWSP_TEST_REPLAY ...` and return — never silently. Set
// `WOWSP_TEST_REQUIRE_CORPUS=1` to turn every skip into a failure (use it in
// the corpus/nightly job so a missing fixture is loud instead of green).
//
// The behavioural end-to-end test (`decodes_real_replay_positions_and_entities`)
// no longer needs a corpus: it decodes the synthetic container built further
// down and asserts its KNOWN content, switching to the real file only when the
// variable is set.

use super::*;

/// Decode a hex string into bytes — sample payloads below are pasted
/// straight from the capture dumps they document.
fn hex_literal(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).expect("valid hex"))
        .collect()
}

/// PlayerPosition (0x2c) parses the 32-byte layout into a position sample.
#[test]
fn parses_player_position_payload() {
    let mut payload = Vec::new();
    payload.extend_from_slice(&962015i32.to_le_bytes());
    payload.extend_from_slice(&962014i32.to_le_bytes());
    payload.extend_from_slice(&(-516.4f32).to_le_bytes());
    payload.extend_from_slice(&0.0f32.to_le_bytes());
    payload.extend_from_slice(&500.0f32.to_le_bytes());
    payload.extend_from_slice(&3.5f32.to_le_bytes());
    payload.extend_from_slice(&0.0f32.to_le_bytes());
    payload.extend_from_slice(&0.0f32.to_le_bytes());
    let s = parse_player_position(&payload, 1.5).expect("must parse");
    assert_eq!(s.entity_id, 962015);
    assert_eq!(s.vehicle_id, 962014);
    assert!((s.x - -516.4).abs() < 0.01);
    assert!((s.z - 500.0).abs() < 0.01);
    assert!((s.yaw - 3.5).abs() < 0.01);
    assert!((s.time - 1.5).abs() < 0.001);
    // Short payload is rejected.
    assert!(parse_player_position(&payload[..20], 0.0).is_none());
}

/// Build one wire frame `[u32 size][u32 type][f32 time][payload]`.
fn wire_frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(12 + payload.len());
    f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    f.extend_from_slice(&ptype.to_le_bytes());
    f.extend_from_slice(&time.to_le_bytes());
    f.extend_from_slice(payload);
    f
}

/// A 32-byte PlayerPosition-layout payload, as the Lesta 26.10 0x2e stream
/// carries it (entity 7, linked ship 8, at (-100, 0, 250) heading 1.25).
fn lesta_self_position_payload() -> Vec<u8> {
    let mut p = Vec::with_capacity(32);
    p.extend_from_slice(&7i32.to_le_bytes());
    p.extend_from_slice(&8i32.to_le_bytes());
    p.extend_from_slice(&(-100.0f32).to_le_bytes());
    p.extend_from_slice(&0.0f32.to_le_bytes());
    p.extend_from_slice(&250.0f32.to_le_bytes());
    p.extend_from_slice(&1.25f32.to_le_bytes());
    p.extend_from_slice(&0.0f32.to_le_bytes());
    p.extend_from_slice(&0.0f32.to_le_bytes());
    p
}

fn profile_for(lesta: bool) -> LayoutProfile {
    LayoutProfile {
        methods: None,
        zone_entity_type: 14,
        ward_has_type: true,
        shotkill_has_ballistics: true,
        arena_state_method: None,
        e11: None,
        damage_stat_method: None,
        builds: false,
        gun_state: None,
        state_property_index: None,
        battle_logic_state: None,
        lesta,
    }
}

/// Report a corpus-gated test as skipped (or fail when the corpus is required).
fn corpus_skip(test_name: &str) {
    eprintln!("skipped: set WOWSP_TEST_REPLAY (corpus-bound test: {test_name})");
    if std::env::var_os("WOWSP_TEST_REQUIRE_CORPUS").is_some() {
        panic!(
            "WOWSP_TEST_REQUIRE_CORPUS is set but WOWSP_TEST_REPLAY is unset: \
             cannot run corpus-bound test {test_name}"
        );
    }
}

// ── synthetic replay fixture (corpus-free end-to-end coverage) ─────────────
//
// A complete container: the real framing (magic + block count + descriptor
// JSON block + encrypted packet stream) around a frame stream the decoder's
// wire path reads byte-for-byte. Content is deliberately tiny and KNOWN so
// every assertion below is against a value this file chose, not against a
// capture whose shape can drift.

/// 15.8.0 is the version the shipped method/CreateState pins target, so the
/// decode path resolves every version gate exactly as it does for the
/// reference capture.
const SYNTH_CLIENT_VERSION: &str = "15,8,0,13187581";
const SYNTH_SHIP_A: i32 = 1001;
const SYNTH_SHIP_B: i32 = 1002;
const SYNTH_AVATAR: i32 = 900;
const SYNTH_SHIP_ID_A: u32 = 3_542_005_040;
const SYNTH_SHIP_ID_B: u32 = 3_542_005_041;
const SYNTH_MAX_HP_A: f32 = 74_200.0;
const SYNTH_MAX_HP_B: f32 = 55_000.0;
/// Property index carrying the int HP series in the fixture (the decoder
/// detects the index from the series, it is not hardcoded there).
const SYNTH_HP_PROPERTY: u32 = 20;

/// Two teams plus the same-config mirror pair (A and an enemy share
/// `SYNTH_SHIP_ID_A`) — the live shape that used to break the shipId join.
fn synthetic_descriptor() -> serde_json::Value {
    serde_json::json!({
        "clientVersionFromExe": SYNTH_CLIENT_VERSION,
        "matchGroup": "synthetic",
        "mapDisplayName": "Synthetic Basin",
        "vehicles": [
            {"id": 1, "shipId": SYNTH_SHIP_ID_A, "relation": 0, "name": "synthetic_self"},
            {"id": 2, "shipId": SYNTH_SHIP_ID_B, "relation": 1, "name": "synthetic_ally"},
            {"id": 3, "shipId": SYNTH_SHIP_ID_A, "relation": 2, "name": "synthetic_mirror"},
        ],
    })
}

/// One EntityCreate state stream: `u32 length` + the BigWorld property blob.
/// `scan_state_for_ship_id` finds the roster shipId at offset 40, and
/// `scan_state_for_max_health` finds the duplicated full-HP pair (current ==
/// max at spawn) at the WG-shaped offsets 73/88.
fn synthetic_create_state(ship_id: u32, max_hp: f32) -> Vec<u8> {
    let mut state = vec![0u8; 200];
    state[40..44].copy_from_slice(&ship_id.to_le_bytes());
    state[73..77].copy_from_slice(&max_hp.to_le_bytes());
    state[88..92].copy_from_slice(&max_hp.to_le_bytes());
    let mut out = Vec::with_capacity(4 + state.len());
    out.extend_from_slice(&(state.len() as u32).to_le_bytes());
    out.extend_from_slice(&state);
    out
}

/// EntityCreate (0x05) for a type-2 ship: the 38-byte fixed header the
/// parser reads (eid, type, header vehicleId, spaceId, x/y/z, direction)
/// followed by the create state.
fn synthetic_ship_create(
    entity_id: i32,
    x: f32,
    z: f32,
    ship_id: u32,
    max_hp: f32,
    yaw: f32,
) -> Vec<u8> {
    let mut p = Vec::with_capacity(38 + 204);
    p.extend_from_slice(&entity_id.to_le_bytes());
    p.extend_from_slice(&ENTITY_TYPE_VEHICLE.to_le_bytes());
    p.extend_from_slice(&0i32.to_le_bytes()); // header vehicleId (per-version constant)
    p.extend_from_slice(&0i32.to_le_bytes()); // spaceId
    p.extend_from_slice(&x.to_le_bytes());
    p.extend_from_slice(&0f32.to_le_bytes());
    p.extend_from_slice(&z.to_le_bytes());
    p.extend_from_slice(&yaw.to_le_bytes());
    p.extend_from_slice(&[0u8; 8]); // pitch + roll
    p.extend_from_slice(&synthetic_create_state(ship_id, max_hp));
    p
}

/// CellPlayerCreate (0x01) for the recorder's avatar: same 38-byte header,
/// with the occupied vehicle in the vehicleId slot.
fn synthetic_avatar_create() -> Vec<u8> {
    let mut p = vec![0u8; 38];
    p[0..4].copy_from_slice(&SYNTH_AVATAR.to_le_bytes());
    p[8..12].copy_from_slice(&SYNTH_SHIP_A.to_le_bytes());
    p[12..16].copy_from_slice(&(-100.0f32).to_le_bytes());
    p[20..24].copy_from_slice(&250.0f32.to_le_bytes());
    p
}

/// Position (0x0a) payload: 36-byte fixed layout; only eid/x/z/yaw carry
/// meaning for this fixture.
fn synthetic_position_payload(entity_id: i32, x: f32, z: f32, yaw: f32) -> Vec<u8> {
    let mut p = vec![0u8; 36];
    p[0..4].copy_from_slice(&entity_id.to_le_bytes());
    p[8..12].copy_from_slice(&x.to_le_bytes());
    p[16..20].copy_from_slice(&z.to_le_bytes());
    p[32..36].copy_from_slice(&yaw.to_le_bytes());
    p
}

/// PlayerPosition (0x2c) payload: the 32-byte self-stream layout.
fn synthetic_self_position_payload(
    entity_id: i32,
    linked_vehicle: i32,
    x: f32,
    z: f32,
    yaw: f32,
) -> Vec<u8> {
    let mut p = vec![0u8; 32];
    p[0..4].copy_from_slice(&entity_id.to_le_bytes());
    p[4..8].copy_from_slice(&linked_vehicle.to_le_bytes());
    p[8..12].copy_from_slice(&x.to_le_bytes());
    p[16..20].copy_from_slice(&z.to_le_bytes());
    p[20..24].copy_from_slice(&yaw.to_le_bytes());
    p
}

/// EntityProperty (0x07) payload: one size-4 int change for `entity_id`.
fn synthetic_property_payload(entity_id: i32, index: u32, value: u32) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&entity_id.to_le_bytes());
    p.extend_from_slice(&index.to_le_bytes());
    p.extend_from_slice(&4u32.to_le_bytes());
    p.extend_from_slice(&value.to_le_bytes());
    p
}

/// The frame stream: two ships (create + 3 positions each), the avatar with
/// its self-stream link, HP changes for both ships (B ends on an explicit
/// EntityDestroy instead of an HP-0 inference), and the Version packet.
fn synthetic_frames() -> Vec<u8> {
    let mut frames = Vec::new();
    frames.extend(wire_frame(
        PACKET_ENTITY_CREATE,
        0.5,
        &synthetic_ship_create(
            SYNTH_SHIP_A,
            -100.0,
            250.0,
            SYNTH_SHIP_ID_A,
            SYNTH_MAX_HP_A,
            1.25,
        ),
    ));
    frames.extend(wire_frame(
        PACKET_ENTITY_CREATE,
        0.5,
        &synthetic_ship_create(
            SYNTH_SHIP_B,
            -50.0,
            250.0,
            SYNTH_SHIP_ID_B,
            SYNTH_MAX_HP_B,
            0.0,
        ),
    ));
    frames.extend(wire_frame(
        PACKET_CELL_PLAYER_CREATE,
        0.6,
        &synthetic_avatar_create(),
    ));
    frames.extend(wire_frame(
        PACKET_PLAYER_POSITION,
        1.0,
        &synthetic_self_position_payload(SYNTH_AVATAR, SYNTH_SHIP_A, -100.0, 250.0, 1.25),
    ));
    for (time, x) in [(1.0f32, -100.0f32), (2.0, -95.0), (3.0, -90.0)] {
        frames.extend(wire_frame(
            PACKET_POSITION,
            time,
            &synthetic_position_payload(SYNTH_SHIP_A, x, 250.0, 1.25),
        ));
        frames.extend(wire_frame(
            PACKET_POSITION,
            time,
            &synthetic_position_payload(SYNTH_SHIP_B, x + 50.0, 250.0, 0.0),
        ));
    }
    // A's HP falls to exactly 0 at 40 s (the sink-inference path); B keeps a
    // positive series and is destroyed explicitly at 60 s.
    for (time, hp) in [
        (10.0f32, 74_200u32),
        (20.0, 50_000),
        (30.0, 20_000),
        (40.0, 0),
    ] {
        frames.extend(wire_frame(
            PACKET_ENTITY_PROPERTY,
            time,
            &synthetic_property_payload(SYNTH_SHIP_A, SYNTH_HP_PROPERTY, hp),
        ));
    }
    for (time, hp) in [(10.0f32, 55_000u32), (20.0, 40_000), (30.0, 25_000)] {
        frames.extend(wire_frame(
            PACKET_ENTITY_PROPERTY,
            time,
            &synthetic_property_payload(SYNTH_SHIP_B, SYNTH_HP_PROPERTY, hp),
        ));
    }
    frames.extend(wire_frame(
        PACKET_ENTITY_DESTROY,
        60.0,
        &SYNTH_SHIP_B.to_le_bytes(),
    ));
    let mut version = (SYNTH_CLIENT_VERSION.len() as u32).to_le_bytes().to_vec();
    version.extend_from_slice(SYNTH_CLIENT_VERSION.as_bytes());
    frames.extend(wire_frame(PACKET_VERSION, 0.0, &version));
    frames
}

/// Encrypt+compress the frame stream exactly like the game writes it:
/// zlib-deflate, then the inverse Blowfish/XOR chain with the 8-byte marker
/// prefix (see `encrypt_stream_for_test`).
fn synthetic_packet_stream() -> Vec<u8> {
    use std::io::Write as _;
    let mut plain = Vec::new();
    let mut encoder = flate2::write::ZlibEncoder::new(&mut plain, flate2::Compression::default());
    encoder
        .write_all(&synthetic_frames())
        .expect("deflate synthetic frames");
    // finish() writes the zlib trailer; dropping the encoder alone would
    // leave a truncated stream the strict inflater rejects.
    encoder.finish().expect("finish synthetic zlib stream");
    encrypt_stream_for_test(&plain)
}

/// The complete container the app reads: magic + block count (1) + descriptor
/// JSON block + encrypted packet stream.
fn synthetic_container() -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&crate::meta::REPLAY_MAGIC);
    out.extend_from_slice(&1u32.to_le_bytes());
    let descriptor = synthetic_descriptor().to_string().into_bytes();
    out.extend_from_slice(&(descriptor.len() as u32).to_le_bytes());
    out.extend_from_slice(&descriptor);
    out.extend_from_slice(&synthetic_packet_stream());
    out
}

fn synthetic_ship_id_candidates() -> std::collections::HashSet<u32> {
    [SYNTH_SHIP_ID_A, SYNTH_SHIP_ID_B].into_iter().collect()
}

/// Decode the synthetic container through the SAME two entry points the app
/// uses: the container header path (`meta`) then the packet decoder.
fn decode_synthetic_replay() -> DecodedReplay {
    let bytes = synthetic_container();
    let descriptor = crate::meta::extract_descriptor_json(&bytes).expect("descriptor block");
    let raw: serde_json::Value =
        serde_json::from_str(&descriptor).expect("descriptor block must be JSON");
    assert_eq!(
        raw,
        synthetic_descriptor(),
        "header path must return the descriptor verbatim"
    );
    let version = raw
        .get("clientVersionFromExe")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let stream =
        crate::meta::packet_stream_after_blocks(&bytes).expect("packet stream after blocks");
    decode_replay(
        stream,
        &synthetic_ship_id_candidates(),
        version.as_deref(),
        false,
    )
    .expect("synthetic replay must decode")
}

/// Lesta 26.10's 0x2e self-position stream decodes into position samples
/// only for Lesta-family containers — a WG replay must keep ignoring the
/// id (it sits in WG's undefined tail gap), and a non-32-byte payload is
/// never a position (the shape gate inside the parser).
#[test]
fn lesta_tail_position_stream_is_family_and_shape_gated() {
    let empty: std::collections::HashSet<u32> = std::collections::HashSet::new();
    let frames = wire_frame(0x2e, 12.5, &lesta_self_position_payload());
    let lesta = super::frames::walk_frames(&frames, &empty, false, &profile_for(true), None);
    let samples = lesta
        .positions
        .get(&7)
        .expect("the 0x2e sample must decode on a Lesta container");
    assert_eq!(samples.len(), 1);
    assert_eq!(samples[0].entity_id, 7);
    assert_eq!(samples[0].vehicle_id, 8);
    assert!((samples[0].x - -100.0).abs() < 0.01);
    assert!((samples[0].z - 250.0).abs() < 0.01);
    assert!((samples[0].yaw - 1.25).abs() < 0.001);

    // Same wire bytes, WG family: the id stays in the ignored tail gap.
    let wg = super::frames::walk_frames(&frames, &empty, false, &profile_for(false), None);
    assert!(
        wg.positions.is_empty(),
        "WG containers must not decode 0x2e"
    );

    // Lesta family but a payload that is not the 32-byte layout: skipped.
    let short = wire_frame(0x2e, 13.0, &[1, 2, 3, 4, 5, 6, 7, 8]);
    let malformed = super::frames::walk_frames(&short, &empty, false, &profile_for(true), None);
    assert!(
        malformed.positions.is_empty(),
        "shape gate must reject non-positions"
    );
}

/// A 60-byte camera payload in the Lesta 26.10 0x26 layout: the WG camera
/// prefix (identity quaternion, position, fov) followed by 28 bytes of
/// auxiliary floats the decoder ignores.
fn lesta_camera_payload() -> Vec<u8> {
    let mut p = vec![0u8; 60];
    p[12..16].copy_from_slice(&1.0f32.to_le_bytes()); // quat.w
    p[16..20].copy_from_slice(&(-100.5f32).to_le_bytes()); // pos.x
    p[20..24].copy_from_slice(&7.0f32.to_le_bytes()); // pos.y
    p[24..28].copy_from_slice(&250.5f32.to_le_bytes()); // pos.z
    p[28..32].copy_from_slice(&0.8727f32.to_le_bytes()); // fov
    p
}

/// Lesta 26.10's 0x26 camera stream decodes into camera samples only for
/// Lesta-family containers — WG uses the id for the tiny
/// BasePlayerCreateStub, which the parser's ≥56-byte gate also rejects.
#[test]
fn lesta_camera_stream_is_family_and_shape_gated() {
    let empty: std::collections::HashSet<u32> = std::collections::HashSet::new();
    let frames = wire_frame(0x26, 42.0, &lesta_camera_payload());
    let lesta = super::frames::walk_frames(&frames, &empty, false, &profile_for(true), None);
    let [sample] = lesta.camera.as_slice() else {
        panic!("the 0x26 camera sample must decode on a Lesta container");
    };
    assert!((sample.time - 42.0).abs() < 0.001);
    assert!((sample.rot_w - 1.0).abs() < 0.001);
    assert!((sample.x - -100.5).abs() < 0.01);
    assert!((sample.y - 7.0).abs() < 0.01);
    assert!((sample.z - 250.5).abs() < 0.01);
    assert!((sample.fov - 0.8727).abs() < 0.001);

    // Same wire bytes, WG family: 0x26 is the BasePlayerCreateStub slot and
    // must never feed the camera timeline.
    let wg = super::frames::walk_frames(&frames, &empty, false, &profile_for(false), None);
    assert!(wg.camera.is_empty(), "WG containers must not decode 0x26");

    // Lesta family but a payload below the 56-byte camera layout: skipped.
    let short = wire_frame(0x26, 43.0, &lesta_camera_payload()[..40]);
    let malformed = super::frames::walk_frames(&short, &empty, false, &profile_for(true), None);
    assert!(
        malformed.camera.is_empty(),
        "shape gate must reject non-camera payloads"
    );
}

/// The state-stream scanner finds a roster shipId at an arbitrary offset
/// and ignores everything else.
#[test]
fn scans_state_for_ship_id() {
    let mut state = vec![0u8; 200];
    state[168..172].copy_from_slice(&3540989648u32.to_le_bytes());
    let candidates: std::collections::HashSet<u32> =
        [3550394352, 3540989648, 4181702352].into_iter().collect();
    assert_eq!(
        scan_state_for_ship_id(&state, &candidates),
        Some(3540989648)
    );
    // Unknown ids are not reported.
    let other: std::collections::HashSet<u32> = [111, 222].into_iter().collect();
    assert_eq!(scan_state_for_ship_id(&state, &other), None);
    // Empty candidate set never matches.
    assert_eq!(
        scan_state_for_ship_id(&state, &std::collections::HashSet::new()),
        None
    );
}

/// The 12.6.0 layout boundary + InteractiveZone index flip at 14.5.0:
/// `parse_version_key` drives both (legacy packet ids / zone type 13 vs 14).
#[test]
fn version_key_boundaries() {
    assert_eq!(parse_version_key("12,5,0,12345"), Some((12, 5, 0)));
    assert_eq!(parse_version_key("0,11,4,1"), Some((0, 11, 4)));
    assert_eq!(parse_version_key("15,0,0,11791718"), Some((15, 0, 0)));
    // Malformed versions yield None (callers fall back to modern layouts).
    assert_eq!(parse_version_key(""), None);
    assert_eq!(parse_version_key("garbage"), None);
    assert_eq!(parse_version_key("12"), None);
}

/// Legacy packet ids remap onto their modern equivalents so the frame loop
/// keeps matching the modern constants.
#[test]
fn remaps_legacy_packet_ids() {
    assert_eq!(remap_legacy_packet_id(0x22), PACKET_NESTED_PROPERTY);
    assert_eq!(remap_legacy_packet_id(0x24), PACKET_CAMERA);
    assert_eq!(remap_legacy_packet_id(0x27), PACKET_MAP);
    assert_eq!(remap_legacy_packet_id(0x29), PACKET_POSITION_AUX);
    assert_eq!(remap_legacy_packet_id(0x2b), PACKET_PLAYER_POSITION);
    assert_eq!(remap_legacy_packet_id(0x2e), PACKET_CAMERA_FREELOOK);
    assert_eq!(remap_legacy_packet_id(0x2f), PACKET_SET_WEAPON_LOCK);
    assert_eq!(remap_legacy_packet_id(0x30), PACKET_SUB_CONTROLLER);
    assert_eq!(remap_legacy_packet_id(0x31), PACKET_CRUISE_STATE);
    assert_eq!(remap_legacy_packet_id(0x32), PACKET_SHOT_TRACKING);
    // Stable ids pass through untouched.
    assert_eq!(remap_legacy_packet_id(PACKET_POSITION), PACKET_POSITION);
    assert_eq!(remap_legacy_packet_id(PACKET_VERSION), PACKET_VERSION);
    assert_eq!(
        remap_legacy_packet_id(PACKET_BASE_PLAYER_CREATE_STUB),
        PACKET_BASE_PLAYER_CREATE_STUB
    );
}

/// The create-state max-health scan takes the largest integral f32 in the
/// full-HP band that occurs at least TWICE (the current/max health property
/// pair, equal at spawn), ignoring one-off straddle artifacts, sub-band
/// floats and the per-version damage-cap constant above the band.
#[test]
fn scans_state_for_max_health_by_duplicated_value() {
    let mk = |health: f32, hp_off_a: usize, hp_off_b: usize, artifact: Option<(f32, usize)>| {
        let mut state = vec![0u8; 200];
        state[4..8].copy_from_slice(&123.45f32.to_le_bytes()); // sub-band noise
        state[40..44].copy_from_slice(&200_000.0f32.to_le_bytes()); // damage-cap constant
        for off in [hp_off_a, hp_off_b] {
            state[off..off + 4].copy_from_slice(&health.to_le_bytes());
        }
        if let Some((v, off)) = artifact {
            state[off..off + 4].copy_from_slice(&v.to_le_bytes());
        }
        state
    };
    // WG-shaped placement (73/88) and Lesta-shaped (117/132), each with a
    // one-off straddle artifact that used to win a naive max-scan.
    assert_eq!(
        scan_state_for_max_health(&mk(31_200.0, 73, 88, Some((131_196.0, 10)))),
        Some(31_200)
    );
    assert_eq!(
        scan_state_for_max_health(&mk(42_500.0, 117, 132, Some((10_816.0, 80)))),
        Some(42_500)
    );
    // An in-band value seen only once never qualifies.
    let mut single = vec![0u8; 200];
    single[50..54].copy_from_slice(&52_400.0f32.to_le_bytes());
    assert_eq!(scan_state_for_max_health(&single), None);
    // Nothing in band -> None; short states never panic.
    assert_eq!(scan_state_for_max_health(&[0u8; 64]), None);
    assert_eq!(scan_state_for_max_health(&[0u8; 3]), None);
}

/// End-to-end coverage of the container → packet → assembly path.
///
/// Default (no corpus): decode the synthetic container and assert its KNOWN
/// content exactly — position timelines, EntityCreate metadata (entity type /
/// roster shipId / create-state max health), the avatar's self-stream
/// recorder-vehicle join, EntityDestroy, and the HP-detect → sink-inference →
/// trajectory-grouping pipeline.
///
/// With `WOWSP_TEST_REPLAY=path/to/replay.wowsreplay`: run the historical
/// real-capture assertions instead (sane positions, version-selected method
/// table yielding battle effects, plausible wards/shells).
#[test]
fn decodes_real_replay_positions_and_entities() {
    let Ok(path) = std::env::var("WOWSP_TEST_REPLAY") else {
        let decoded = decode_synthetic_replay();
        // ── position timelines ─────────────────────────────────────────────
        let total_samples: usize = decoded.positions.values().map(|v| v.len()).sum();
        assert_eq!(
            total_samples, 7,
            "3 + 3 ship samples + 1 self-stream sample"
        );
        assert_eq!(decoded.positions.len(), 3, "two ships + the avatar");
        assert_eq!(decoded.positions[&SYNTH_SHIP_A].len(), 3);
        assert_eq!(decoded.positions[&SYNTH_SHIP_B].len(), 3);
        assert_eq!(decoded.positions[&SYNTH_SHIP_A][2].x, -90.0);
        assert_eq!(decoded.positions[&SYNTH_SHIP_B][2].x, -40.0);
        let self_track = &decoded.positions[&SYNTH_AVATAR];
        assert_eq!(self_track.len(), 1);
        assert_eq!(
            self_track[0].vehicle_id, SYNTH_SHIP_A,
            "self stream links the recorder's vehicle"
        );
        assert_eq!(decoded.recorder_vehicle, Some(SYNTH_SHIP_A));
        assert_eq!(decoded.recorder_ship, None, "both ships stream 0x0a");
        // ── EntityCreate metadata: kind, roster join, create-state max HP ──
        let ship_a = decoded.kinds.get(&SYNTH_SHIP_A).expect("ship A created");
        assert_eq!(ship_a.entity_type, ENTITY_TYPE_VEHICLE);
        assert_eq!((ship_a.initial_x, ship_a.initial_z), (-100.0, 250.0));
        assert_eq!(ship_a.ship_id, Some(i64::from(SYNTH_SHIP_ID_A)));
        assert_eq!(ship_a.max_health, Some(SYNTH_MAX_HP_A as u32));
        let ship_b = decoded.kinds.get(&SYNTH_SHIP_B).expect("ship B created");
        assert_eq!(ship_b.ship_id, Some(i64::from(SYNTH_SHIP_ID_B)));
        assert_eq!(ship_b.max_health, Some(SYNTH_MAX_HP_B as u32));
        assert_eq!(
            decoded.kinds.get(&SYNTH_AVATAR).map(|k| k.entity_type),
            Some(ENTITY_TYPE_AVATAR)
        );
        // ── destroy + property streams ─────────────────────────────────────
        assert_eq!(decoded.destroys.get(&SYNTH_SHIP_B).copied(), Some(60.0));
        assert!(!decoded.destroys.contains_key(&SYNTH_SHIP_A));
        assert_eq!(decoded.properties.get(&SYNTH_SHIP_A).map(Vec::len), Some(4));
        assert_eq!(decoded.version.as_deref(), Some(SYNTH_CLIENT_VERSION));
        // ── assembly: HP detection, sink inference, grouping ───────────────
        let stream = crate::assemble::group_by_entity(decoded);
        assert_eq!(stream.recorder_vehicle_id, Some(SYNTH_SHIP_A));
        let trajectory = |eid: i32| {
            stream
                .trajectories
                .iter()
                .find(|t| t.entity_id == eid)
                .unwrap_or_else(|| panic!("trajectory {eid}"))
        };
        let a = trajectory(SYNTH_SHIP_A);
        assert_eq!(a.samples.len(), 3);
        assert_eq!(a.hp_samples.len(), 4);
        assert_eq!(a.hp_samples.last().map(|s| s.value), Some(0));
        assert_eq!(a.death_time, Some(40.0), "HP 0 at 40 s infers the sink");
        let b = trajectory(SYNTH_SHIP_B);
        assert_eq!(b.hp_samples.len(), 3);
        assert_eq!(b.death_time, Some(60.0), "explicit EntityDestroy wins");
        return;
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let descriptor = crate::meta::extract_descriptor_json(&bytes).expect("descriptor block");
    let client_version = serde_json::from_str::<serde_json::Value>(&descriptor)
        .ok()
        .and_then(|raw| {
            raw.get("clientVersionFromExe")
                .and_then(|x| x.as_str())
                .map(str::to_string)
        });
    let packet_stream = crate::meta::packet_stream_after_blocks(&bytes).expect("packet stream");
    let decoded = decode_replay(
        packet_stream,
        &std::collections::HashSet::new(),
        client_version.as_deref(),
        false,
    )
    .expect("decode must succeed");
    let total_samples: usize = decoded.positions.values().map(|v| v.len()).sum();
    assert!(total_samples > 0, "must extract position samples");
    // Ships are entity_type 2; a real match has several.
    let ships = decoded
        .kinds
        .iter()
        .filter(|(_, k)| k.entity_type == 2)
        .count();
    // A real match almost always has at least one ship destroyed (someone
    // dies). We don't hard-assert destroys > 0 (a stomps game can have
    // none), but log it so the EntityDestroy path is observable in CI.
    eprintln!(
        "[m3+entity+destroy] version={:?} {} position samples across {} entities; {} EntityCreates ({} type=2 ships); {} destroyed; {} shell launches; {} torpedoes; {} explosions; {} minimap squadron adds; {} wards; {} shot kills",
        client_version,
        total_samples,
        decoded.positions.len(),
        decoded.kinds.len(),
        ships,
        decoded.destroys.len(),
        decoded.shell_launches.len(),
        decoded.torpedoes.len(),
        decoded.explosions.len(),
        decoded.minimap_squadron_adds.len(),
        decoded.wards.len(),
        decoded.shot_kills.len(),
    );
    assert!(ships >= 2, "a real match has at least 2 ships");
    // Global-weather timeline (cyclone/storm) — printed for the empirical
    // replay check; counts vary per match so nothing is asserted.
    for w in &decoded.weather_transitions {
        eprintln!(
            "[weather] transition t={}: {} -> {} over {}..{}",
            w.time, w.from_param, w.to_param, w.start_time, w.end_time
        );
    }
    for n in &decoded.weather_notifications {
        eprintln!(
            "[weather] notification t={}: {} at {}",
            n.time, n.param, n.at_time
        );
    }
    // Artillery fire is universal in a real match — a zero count means the
    // method table misresolved (the bug this layout fixes). Pre-0.11.6
    // replays predate the shipped tables, where decoding is disabled.
    let in_table_range = client_version
        .as_deref()
        .and_then(parse_version_key)
        .map(|k| k >= (0, 11, 6))
        .unwrap_or(true);
    if in_table_range {
        assert!(
            !decoded.shell_launches.is_empty(),
            "receiveArtilleryShots must decode on a real replay"
        );
    }
    // Every shell must have finite coordinates and a positive flight time.
    for s in &decoded.shell_launches {
        assert!(s.x.is_finite() && s.z.is_finite(), "non-finite shot origin");
        assert!(
            s.target_x.is_finite() && s.target_z.is_finite(),
            "non-finite shot target"
        );
        assert!(
            s.server_time_left > 0.0 && s.server_time_left < 150.0,
            "implausible flight time (raw units; seconds = value / 2.75)"
        );
    }
    // Wards must carry plausible patrol rings when present.
    for w in &decoded.wards {
        assert!(w.x.is_finite() && w.z.is_finite(), "non-finite ward centre");
        assert!(
            (10.0..=2_000.0).contains(&w.radius),
            "implausible ward radius {}",
            w.radius
        );
    }
    // Every entity kind must have finite initial coords.
    for k in decoded.kinds.values() {
        assert!(
            k.initial_x.is_finite() && k.initial_z.is_finite(),
            "non-finite spawn"
        );
    }
}

/// A 15.9 PvE operation's BattleResults (0x22) frame is ~293-366 KB — over
/// the former 200 KB frame cap, which made the walk drop the frame (and
/// every frame behind it) and leave `battle_results` empty: no killer
/// attribution in the replay kill feed, no post-battle numbers. The walk
/// must carry a legitimate large frame whole.
#[test]
fn large_battle_results_frame_is_walked_intact() {
    // The wire shape parse_battle_results reads: u32 length + JSON body.
    let json = format!(
        r#"{{"playersPublicInfo":{{"42":[0,"Test",0,0,0,0,0,0]}},"pad":"{}"}}"#,
        "x".repeat(300_000)
    );
    let mut payload = (json.len() as u32).to_le_bytes().to_vec();
    payload.extend_from_slice(json.as_bytes());
    let frames: Vec<u8> = [
        wire_frame(
            PACKET_POSITION,
            1.0,
            &synthetic_position_payload(SYNTH_SHIP_A, 10.0, 20.0, 0.0),
        ),
        wire_frame(PACKET_BATTLE_RESULTS, 735.0, &payload),
        // A frame AFTER the big one must still decode: the walk must not
        // stop at it.
        wire_frame(
            PACKET_POSITION,
            736.0,
            &synthetic_position_payload(SYNTH_SHIP_A, 11.0, 21.0, 0.0),
        ),
    ]
    .concat();
    let empty = std::collections::HashSet::new();
    let decoded = super::frames::walk_frames(&frames, &empty, false, &profile_for(false), None);
    assert_eq!(decoded.battle_results.as_deref(), Some(json.as_str()));
    assert_eq!(
        decoded.positions.get(&SYNTH_SHIP_A).map(Vec::len),
        Some(2),
        "both position frames decode across the large BattleResults frame"
    );
}
/// E27b probe: pair every squadron consumable Used with its closing
/// StopWorking/Interrupted and print the active window per (wire type id,
/// squadron), joined to the squadron's addSquadron paramsId via the REAL
/// decoder (decoded_real_replay) — the evidence that maps wire
/// CONSUMABLE_IDs to GameParams consumables by workTime fingerprinting.
/// Run with WOWSP_TEST_REPLAY=... -- --nocapture.
#[test]
fn dump_squadron_consumable_windows() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("dump_squadron_consumable_windows");
        return;
    };
    if decoded.squadron_consumables.is_empty() {
        eprintln!("[e27b] no squadron consumables decoded - skipping");
        return;
    }
    // Known squadron-variant GameParams ids (name lookup for the evidence
    // table; grown as new carriers get probed).
    let names: &[(u32, &str)] = &[
        (4181688016, "PJAB108_Shokaku_stock_TB"),
        (4181556944, "PJAF108_Shokaku_stock_ATK"),
        (4181622480, "PJAD108_Shokaku_stock_DB"),
        (4066344944, "PAAB218_Yorktown_top_TB"),
        (4066279408, "PAAD218_Yorktown_top_DB"),
        (3961356272, "PAAF218_Yorktown_top_ATK"),
    ];
    let name_of = |params: u32| -> String {
        names
            .iter()
            .find(|(id, _)| *id == params)
            .map(|(_, n)| n.to_string())
            .unwrap_or_else(|| format!("paramsId {params}"))
    };
    // planeId -> (time, paramsId) off the decoded adds — TIME-AWARE: a
    // planeId can be re-used by a later squadron, so every Used joins to
    // the latest add AT OR BEFORE it (the E27b first-add join misattributed
    // re-used ids and produced phantom contradictions).
    let mut adds: std::collections::BTreeMap<u64, Vec<(f32, u32)>> =
        std::collections::BTreeMap::new();
    for a in &decoded.squadron_creates {
        adds.entry(a.plane_id)
            .or_default()
            .push((a.time, a.params_id));
    }
    for v in adds.values_mut() {
        v.sort_by(|x, y| x.0.partial_cmp(&y.0).unwrap());
    }
    let param_at = |plane: u64, t: f32| -> u32 {
        match adds.get(&plane) {
            Some(v) => v
                .iter()
                .rev()
                .find(|(at, _)| *at <= t + 0.5)
                .map(|(_, p)| *p)
                .or_else(|| v.first().map(|(_, p)| *p))
                .unwrap_or(0),
            None => 0,
        }
    };
    eprintln!(
        "[e27b] {} adds, {} consumable events",
        adds.len(),
        decoded.squadron_consumables.len()
    );
    eprintln!("--- consumable windows (used -> next stop/interrupted, same id+plane)");
    let mut by_type: std::collections::BTreeMap<u8, usize> = std::collections::BTreeMap::new();
    let evs = &decoded.squadron_consumables;
    for (i, e0) in evs.iter().enumerate() {
        if !matches!(e0.kind, wowsp_tauri_shared::SquadronConsumableKind::Used) {
            continue;
        }
        *by_type.entry(e0.consumable_type).or_default() += 1;
        let closer = evs[i + 1..].iter().find(|e| {
            !matches!(e.kind, wowsp_tauri_shared::SquadronConsumableKind::Used)
                && e.plane_id == e0.plane_id
                && e.consumable_type == e0.consumable_type
        });
        let params = param_at(e0.plane_id, e0.time);
        let sq = name_of(params);
        match closer {
            Some(e1) => {
                let how = if matches!(
                    e1.kind,
                    wowsp_tauri_shared::SquadronConsumableKind::StopWorking
                ) {
                    "stop"
                } else {
                    "INTERRUPTED"
                };
                eprintln!(
                    "  type {:2}  {}  t={:8.2} -> {:8.2}  window {:6.2}s  by {how}",
                    e0.consumable_type,
                    sq,
                    e0.time,
                    e1.time,
                    e1.time - e0.time
                );
            },
            None => eprintln!(
                "  type {:2}  {}  t={:8.2} -> NEVER CLOSED",
                e0.consumable_type, sq, e0.time
            ),
        }
    }
    let counts: Vec<String> = by_type.iter().map(|(t, n)| format!("{t}x{n}")).collect();
    eprintln!("used counts by wire id: {}", counts.join(" "));
}

/// Diagnostic: walk all frames and report per-type counts, max payload
/// size, and whether the walk terminated early (absurd size guard).
/// Run with `WOWSP_TEST_REPLAY=path/to/replay.wowsreplay`.
#[test]
fn dump_packet_stats() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("dump_packet_stats");
        return;
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    for _ in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4 + bl;
    }
    let decrypted = decrypt_stream(&bytes[cur..]).expect("decrypt");
    let inflated = inflate_zlib(&decrypted).expect("inflate");
    let mut c = 0usize;
    let mut counts: std::collections::BTreeMap<u32, (usize, usize)> =
        std::collections::BTreeMap::new();
    let mut early_break = None;
    while c + 12 <= inflated.len() {
        let size = u32::from_le_bytes(inflated[c..c + 4].try_into().unwrap()) as usize;
        let ptype = u32::from_le_bytes(inflated[c + 4..c + 8].try_into().unwrap());
        let payload_end = c + 12 + size;
        if size > super::frames::MAX_FRAME_BYTES || payload_end > inflated.len() {
            early_break = Some((c, size, ptype, inflated.len()));
            break;
        }
        let e = counts.entry(ptype).or_default();
        e.0 += 1;
        e.1 = e.1.max(size);
        c = payload_end;
    }
    eprintln!("inflated {} bytes, walked to {}", inflated.len(), c);
    for (t, (n, max)) in &counts {
        eprintln!("  type 0x{t:02x}: {n} packets, max size {max}");
    }
    if let Some((at, size, ptype, total)) = early_break {
        eprintln!("  EARLY BREAK at {at}/{total}: declared size {size}, type 0x{ptype:02x}");
    }
}

/// E27 probe: dump every avatar EntityMethod call whose id is one of the
/// squadron-state candidates (health / per-plane health / damage / throttle
/// / consumables / plane death) on a real replay, with the raw args
/// interpreted under the def-derived layouts. Pins the wire semantics
/// (the planesHealth u64 packing, the throttle-mode enum, the planeDeath
/// ARRAY prefix) before the decoders land.
///
/// Ids are version-dependent: pass them via
/// WOWSP_TEST_SQSTATE_IDS=id:name,id:name,... (defaults: the 14.5.0 table
/// from the reference entity defs). Run with
/// WOWSP_TEST_REPLAY=path/to/replay.wowsreplay -- --nocapture.
#[test]
fn dump_squadron_state_methods() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("dump_squadron_state_methods");
        return;
    };
    // 14.5.0 exposed ids (reference entity defs, anchor-validated against
    // the shipped (14, 5, 0) method-table row: updateSquadron=132,
    // addSquadron=107 both match).
    let default_ids = "79:squadronHealth,87:squadronPlanesHealth,81:squadronDamage,57:changeThrottleMode,60:squadronConsumableUsed,74:squadronConsumableSelected,75:squadronConsumableEnabled,61:squadronConsumablePaused,63:squadronConsumableInterrupted,64:squadronConsumableStopWorking,134:planeDeath,56:squadronNotify,54:deactivateSquadron,49:squadronOutOfFuel,50:dropJato,132:updateSquadron";
    let spec = std::env::var("WOWSP_TEST_SQSTATE_IDS").unwrap_or_else(|_| default_ids.to_string());
    let ids: Vec<(i32, &str)> = spec
        .split(',')
        .filter_map(|pair| {
            let (id, name) = pair.split_once(':')?;
            Some((id.trim().parse().ok()?, name.trim()))
        })
        .collect();
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    for _ in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4 + bl;
    }
    let decrypted = decrypt_stream(&bytes[cur..]).expect("decrypt");
    let inflated = inflate_zlib(&decrypted).expect("inflate");
    let mut counts: std::collections::BTreeMap<i32, usize> = std::collections::BTreeMap::new();
    let mut samples: std::collections::BTreeMap<i32, Vec<(f32, Vec<u8>)>> =
        std::collections::BTreeMap::new();
    let mut c = 0usize;
    while c + 12 <= inflated.len() {
        let size = u32::from_le_bytes(inflated[c..c + 4].try_into().unwrap()) as usize;
        let ptype = u32::from_le_bytes(inflated[c + 4..c + 8].try_into().unwrap());
        let time = f32::from_le_bytes(inflated[c + 8..c + 12].try_into().unwrap());
        let end = c + 12 + size;
        if size > super::frames::MAX_FRAME_BYTES || end > inflated.len() {
            break;
        }
        let payload = &inflated[c + 12..end];
        c = end;
        if ptype != 0x08 || payload.len() < 12 {
            continue;
        }
        let mid = i32::from_le_bytes(payload[4..8].try_into().unwrap());
        let alen = u32::from_le_bytes(payload[8..12].try_into().unwrap()) as usize;
        let args = &payload[12..(12 + alen).min(payload.len())];
        if !ids.iter().any(|(id, _)| *id == mid) {
            continue;
        }
        *counts.entry(mid).or_default() += 1;
        let entry = samples.entry(mid).or_default();
        if entry.len() < 24 {
            entry.push((time, args.to_vec()));
        }
    }
    for (id, name) in &ids {
        let n = counts.get(id).copied().unwrap_or(0);
        eprintln!("--- id {id} ({name}): {n} calls");
        for (time, args) in samples.get(id).into_iter().flatten() {
            let hex = args.iter().map(|b| format!("{b:02x}")).collect::<String>();
            let plane_id = if args.len() >= 8 {
                u64::from_le_bytes(args[0..8].try_into().unwrap())
            } else {
                0
            };
            eprintln!("  t={time:9.2} len={} planeId={plane_id} {hex}", args.len());
            // Field interpretations per the def layouts (PLANE_ID i64 first).
            match *name {
                "squadronHealth" if args.len() >= 12 => {
                    let hp = f32::from_le_bytes(args[8..12].try_into().unwrap());
                    eprintln!("      hp={hp:.1}");
                },
                "squadronPlanesHealth" if args.len() >= 16 => {
                    let packed = u64::from_le_bytes(args[8..16].try_into().unwrap());
                    let nibbles: Vec<u8> =
                        (0..16).map(|i| ((packed >> (i * 4)) & 0xf) as u8).collect();
                    eprintln!("      packed={packed:016x} nibbles={nibbles:?}");
                },
                "squadronDamage" if args.len() >= 13 => {
                    let dmg = f32::from_le_bytes(args[8..12].try_into().unwrap());
                    eprintln!("      damage={dmg:.1} type={}", args[12]);
                },
                "changeThrottleMode" if args.len() >= 9 => {
                    eprintln!("      mode={}", args[8] as i8);
                },
                "planeDeath" if args.len() >= 12 => {
                    let pfx16 = u16::from_le_bytes(args[8..10].try_into().unwrap());
                    let pfx32 = u32::from_le_bytes(args[8..12].try_into().unwrap());
                    eprintln!(
                        "      arrayPrefix u16={pfx16} u32={pfx32} remaining_bytes={}",
                        args.len() - 8
                    );
                },
                _ => {},
            }
        }
    }
    // E27 decode assertions (the decoders this probe pins): the same replay
    // through the real decoder must produce the streams. Structural checks
    // always run when the streams decode; the count floors are calibrated on
    // the reference capture's AVATAR-GATED decode (14.5.0.0 Shokaku,
    // 2025-07-08: health 4858, throttle 561, consumables 30, deaths 195) and
    // are gated on that exact version so a different corpus replay only runs
    // the joins. The floors sit below the raw id counts on purpose: the raw
    // streams carry non-avatar calls on the same numeric ids (the len-129/99
    // blobs above), which the decoder's avatar gate correctly excludes
    // (throttle: 699 raw → 561 avatar; health: 4978 → 4858; notify: 104 → 84).
    let Some(decoded) = decoded_real_replay() else {
        eprintln!("skipped: decoded-stream assertions (decode failed)");
        return;
    };
    let health_ids: std::collections::HashSet<u64> =
        decoded.squadron_health.iter().map(|e| e.plane_id).collect();
    for e in &decoded.squadron_planes_health {
        assert!(
            health_ids.contains(&e.plane_id),
            "planesHealth plane {} never appears in the health stream",
            e.plane_id
        );
    }
    eprintln!(
        "[e27] health={} planesHealth={} damage={} throttle={} consumables={} deaths={} notify={} deactivate={}",
        decoded.squadron_health.len(),
        decoded.squadron_planes_health.len(),
        decoded.squadron_damage.len(),
        decoded.squadron_throttle.len(),
        decoded.squadron_consumables.len(),
        decoded.plane_deaths.len(),
        decoded.squadron_notifies.len(),
        decoded.squadron_deactivations.len(),
    );
    if decoded.version.as_deref().and_then(parse_version_key) == Some((14, 5, 0)) {
        assert!(
            decoded.squadron_health.len() >= 4000,
            "reference capture carries 4858 avatar-gated health calls \
             (4978 raw minus non-avatar calls), got {}",
            decoded.squadron_health.len()
        );
        assert!(
            decoded.squadron_throttle.len() >= 500,
            "reference capture carries 561 avatar-gated throttle toggles \
             (699 raw minus non-avatar calls), got {}",
            decoded.squadron_throttle.len()
        );
        assert!(
            decoded.squadron_consumables.len() >= 15,
            "reference capture carries 15+ consumable events, got {}",
            decoded.squadron_consumables.len()
        );
        assert!(
            decoded.plane_deaths.len() >= 150,
            "reference capture carries 150+ planeDeath calls, got {}",
            decoded.plane_deaths.len()
        );
    }
}

/// packed-crack (E27 follow-up): dump the FULL synchronized series of the
/// squadron-state avatar method streams — per planeId: health float, packed
/// per-plane-health u64, plane deaths, throttle, consumables, plus the
/// addSquadron spawn blobs (which carry totalNumPlanes/numPlanes and a
/// trailing u64 planeHealth of their own) — as JSON lines for offline
/// analysis of the receive_squadronPlanesHealth u64 packing.
///
/// Unlike dump_squadron_state_methods (first 24 samples per method id, no
/// entity-type filter) this keeps EVERY call and only accepts calls whose
/// entity is an avatar — the numeric ids collide with other entity types'
/// methods and those payloads are differently shaped (the len-129/99/50
/// blobs seen in the raw id-79/57/56 streams on the reference capture).
///
/// Output: scripts/experiments/out/sq_planes_health_dump.jsonl (one JSON
/// object per call in walk order; the "eid" field keeps the receiving
/// avatar so duplicated per-avatar broadcasts can be de-duplicated
/// offline). Run with WOWSP_TEST_REPLAY=path -- --nocapture.
#[test]
fn dump_sq_planes_health_series() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("dump_sq_planes_health_series");
        return;
    };
    // 14.5.0 avatar exposed ids (see dump_squadron_state_methods for the
    // def-provenance note).
    let ids: &[(&str, i32)] = &[
        ("add", 107),
        ("upd", 132),
        ("hp", 79),
        ("packed", 87),
        ("dmg", 81),
        ("thr", 57),
        ("death", 134),
        ("deact", 54),
        ("notify", 56),
        ("consUsed", 60),
        ("consInt", 63),
        ("consStop", 64),
    ];
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    for _ in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4 + bl;
    }
    let decrypted = decrypt_stream(&bytes[cur..]).expect("decrypt");
    let inflated = inflate_zlib(&decrypted).expect("inflate");
    let mut avatars: std::collections::HashSet<i32> = std::collections::HashSet::new();
    let mut events: Vec<serde_json::Value> = Vec::new();
    let mut c = 0usize;
    while c + 12 <= inflated.len() {
        let size = u32::from_le_bytes(inflated[c..c + 4].try_into().unwrap()) as usize;
        let ptype = u32::from_le_bytes(inflated[c + 4..c + 8].try_into().unwrap());
        let time = f32::from_le_bytes(inflated[c + 8..c + 12].try_into().unwrap());
        let end = c + 12 + size;
        if size > super::frames::MAX_FRAME_BYTES || end > inflated.len() {
            break;
        }
        let payload = &inflated[c + 12..end];
        c = end;
        match ptype {
            // CellPlayerCreate marks avatar entities (type 1); an
            // EntityCreate with type 1 would too.
            0x01 if payload.len() >= 4 => {
                avatars.insert(i32::from_le_bytes(payload[0..4].try_into().unwrap()));
            },
            0x05 if payload.len() >= 6 => {
                if i16::from_le_bytes(payload[4..6].try_into().unwrap()) == 1 {
                    avatars.insert(i32::from_le_bytes(payload[0..4].try_into().unwrap()));
                }
            },
            0x08 if payload.len() >= 12 => {
                let eid = i32::from_le_bytes(payload[0..4].try_into().unwrap());
                let mid = i32::from_le_bytes(payload[4..8].try_into().unwrap());
                let alen = u32::from_le_bytes(payload[8..12].try_into().unwrap()) as usize;
                let args = &payload[12..(12 + alen).min(payload.len())];
                let Some((name, _)) = ids.iter().find(|(_, id)| *id == mid) else {
                    continue;
                };
                if !avatars.contains(&eid) || args.len() < 8 {
                    continue;
                }
                let plane_id = u64::from_le_bytes(args[0..8].try_into().unwrap());
                let mut ev = serde_json::json!({
                    "m": name, "t": time, "eid": eid, "planeId": plane_id,
                });
                match *name {
                    // receive_addSquadron: u32 paramsID, u8 totalNumPlanes,
                    // i64 planeID, ... (see decode_squadron_add).
                    "add" if args.len() >= 31 => {
                        ev["planeId"] = u64::from_le_bytes(args[5..13].try_into().unwrap()).into();
                        ev["paramsId"] = u32::from_le_bytes(args[0..4].try_into().unwrap()).into();
                        ev["totalNumPlanes"] = args[4].into();
                        ev["numPlanes"] = args[18].into();
                        ev["hex"] = args
                            .iter()
                            .map(|b| format!("{b:02x}"))
                            .collect::<String>()
                            .into();
                    },
                    "upd" if args.len() >= 13 => {
                        ev["dt"] = f32::from_le_bytes(args[8..12].try_into().unwrap()).into();
                        ev["count"] = args[12].into();
                    },
                    "hp" if args.len() >= 12 => {
                        ev["hp"] = f32::from_le_bytes(args[8..12].try_into().unwrap()).into();
                    },
                    "packed" if args.len() >= 16 => {
                        ev["packed"] = u64::from_le_bytes(args[8..16].try_into().unwrap()).into();
                    },
                    "dmg" if args.len() >= 13 => {
                        ev["damage"] = f32::from_le_bytes(args[8..12].try_into().unwrap()).into();
                        ev["hitType"] = args[12].into();
                    },
                    "thr" if args.len() >= 9 => {
                        ev["mode"] = (args[8] as i8).into();
                    },
                    "death" if args.len() >= 9 => {
                        let n = args[8] as usize;
                        let idx_end = (9 + n).min(args.len());
                        ev["dead"] = args[9..idx_end].to_vec().into();
                        if args.len() >= 18 + n {
                            ev["reason"] = args[9 + n].into();
                            ev["attacker"] =
                                i64::from_le_bytes(args[10 + n..18 + n].try_into().unwrap()).into();
                        }
                    },
                    "deact" | "notify" if args.len() >= 9 => {
                        ev["v"] = args[8].into();
                    },
                    "consUsed" | "consInt" | "consStop" if args.len() >= 9 => {
                        ev["ctype"] = args[8].into();
                    },
                    _ => {},
                }
                events.push(ev);
            },
            _ => {},
        }
    }
    let out_dir = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../scripts/experiments/out"
    );
    std::fs::create_dir_all(out_dir).expect("create out dir");
    let out_path = format!("{out_dir}/sq_planes_health_dump.jsonl");
    let mut body = String::new();
    for ev in &events {
        body.push_str(&ev.to_string());
        body.push('\n');
    }
    std::fs::write(&out_path, body).expect("write dump");
    let mut counts: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
    let mut squadrons: std::collections::BTreeSet<u64> = std::collections::BTreeSet::new();
    for ev in &events {
        *counts.entry(ev["m"].as_str().unwrap_or("?")).or_default() += 1;
        if ev["m"] == "packed" {
            squadrons.insert(ev["planeId"].as_u64().unwrap_or(0));
        }
    }
    eprintln!("wrote {} events to {out_path}", events.len());
    for (name, n) in &counts {
        eprintln!("  {name}: {n}");
    }
    eprintln!("  distinct planeIds in packed stream: {}", squadrons.len());
}

/// Diagnostic: for each ship EntityCreate, list every roster shipId found
/// in its state stream (offset -> id) to see whether 15.7 state streams
/// still carry the correct unique shipId when the descriptor shares one.
/// Run with `WOWSP_TEST_REPLAY=path/to/replay.wowsreplay`.
#[test]
fn dump_state_ship_ids() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("dump_state_ship_ids");
        return;
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    let mut candidates: std::collections::HashSet<u32> = std::collections::HashSet::new();
    for _ in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4;
        let block = &bytes[cur..cur + bl];
        cur += bl;
        if candidates.is_empty() {
            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(block) {
                if let Some(arr) = json.get("vehicles").and_then(|v| v.as_array()) {
                    for v in arr {
                        if let Some(id) = v.get("shipId").and_then(|x| x.as_u64()) {
                            candidates.insert(id as u32);
                        }
                    }
                }
            }
        }
    }
    eprintln!("roster shipIds: {:?}", candidates);
    let decrypted = decrypt_stream(&bytes[cur..]).expect("decrypt");
    let inflated = inflate_zlib(&decrypted).expect("inflate");
    let mut c = 0usize;
    while c + 12 <= inflated.len() {
        let size = u32::from_le_bytes(inflated[c..c + 4].try_into().unwrap()) as usize;
        let ptype = u32::from_le_bytes(inflated[c + 4..c + 8].try_into().unwrap());
        let payload_end = c + 12 + size;
        if size > super::frames::MAX_FRAME_BYTES || payload_end > inflated.len() {
            break;
        }
        if ptype == PACKET_ENTITY_CREATE {
            let payload = &inflated[c + 12..payload_end];
            if payload.len() >= 38 {
                let eid = i32::from_le_bytes(payload[0..4].try_into().unwrap());
                let etype = i16::from_le_bytes(payload[4..6].try_into().unwrap());
                if etype == 2 {
                    let state = &payload[38..];
                    let mut hits = Vec::new();
                    if state.len() >= 4 {
                        for off in 0..=state.len() - 4 {
                            let val = u32::from_le_bytes(state[off..off + 4].try_into().unwrap());
                            if candidates.contains(&val) {
                                hits.push((off, val));
                            }
                        }
                    }
                    eprintln!("eid {eid}: state len {} hits {:?}", state.len(), hits);
                }
            }
        }
        c = payload_end;
    }
}

/// Diagnostic: dump Position packet payload sizes from a real replay to
/// determine if newer game builds include extra health/speed fields.
/// Run with `WOWSP_TEST_REPLAY=path/to/replay.wowsreplay`.
#[test]
fn dump_position_packet_sizes() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("dump_position_packet_sizes");
        return;
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    for _ in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4 + bl;
    }
    let decrypted = decrypt_stream(&bytes[cur..]).expect("decrypt");
    let inflated = inflate_zlib(&decrypted).expect("inflate");
    let mut sizes: std::collections::BTreeMap<usize, usize> = std::collections::BTreeMap::new();
    let mut pos = 0usize;
    while pos + 12 <= inflated.len() {
        let size = u32::from_le_bytes(inflated[pos..pos + 4].try_into().unwrap()) as usize;
        let ptype = u32::from_le_bytes(inflated[pos + 4..pos + 8].try_into().unwrap());
        let payload_end = pos + 12 + size;
        if size > super::frames::MAX_FRAME_BYTES || payload_end > inflated.len() {
            break;
        }
        if ptype == 0x0a {
            *sizes.entry(size).or_default() += 1;
        }
        pos = payload_end;
    }
    eprintln!("Position packet size distribution:");
    for (size, count) in &sizes {
        eprintln!("  {size:>4} bytes: {count:>6} packets");
    }
    // Also dump a sample of the raw Position payload to see if we can spot
    // health data beyond the known fields.
    pos = 0;
    let mut samples = 0u32;
    while pos + 12 <= inflated.len() && samples < 10 {
        let size = u32::from_le_bytes(inflated[pos..pos + 4].try_into().unwrap()) as usize;
        let ptype = u32::from_le_bytes(inflated[pos + 4..pos + 8].try_into().unwrap());
        let payload_end = pos + 12 + size;
        if size > super::frames::MAX_FRAME_BYTES || payload_end > inflated.len() {
            break;
        }
        if ptype == 0x0a && size >= 45 {
            let payload = &inflated[pos + 12..payload_end];
            let eid = i32::from_le_bytes(payload[0..4].try_into().unwrap());
            // Read first 12 f32 values from the payload as potential
            // entity_id, vehicle_id, x, y, z, yaw, vx?, vy?, vz?, hp?...
            let mut floats = Vec::with_capacity(32);
            let flt_count = (size.min(128) - 8) / 4; // skip entity/vehicle IDs
            for f in 0..flt_count {
                let off = 8 + f * 4;
                if off + 4 <= size {
                    let v = f32::from_le_bytes(payload[off..off + 4].try_into().unwrap());
                    floats.push(v);
                }
            }
            eprintln!("Entity {eid}: size={size} floats={:?}", floats);
            samples += 1;
        }
        pos = payload_end;
    }
}

/// receiveArtilleryShots: a 1-pack, 2-shot salvo decodes muzzle + aim
/// points and flight times per the SHOTS_PACK/SHOT alias layouts.
#[test]
fn decodes_artillery_shots_pack() {
    let mut args = Vec::new();
    args.push(1u8); // 1 pack
    args.extend_from_slice(&4158636752u32.to_le_bytes()); // paramsID
    args.extend_from_slice(&631854i32.to_le_bytes()); // ownerID
    args.extend_from_slice(&7i32.to_le_bytes()); // salvoID
    args.push(2u8); // 2 shots
    for (i, dist) in [100.0f32, 200.0f32].into_iter().enumerate() {
        args.extend_from_slice(&(10.0 + i as f32).to_le_bytes()); // pos.x
        args.extend_from_slice(&5.0f32.to_le_bytes()); // pos.y
        args.extend_from_slice(&20.0f32.to_le_bytes()); // pos.z
        args.extend_from_slice(&0.5f32.to_le_bytes()); // pitch
        args.extend_from_slice(&780.0f32.to_le_bytes()); // speed
        args.extend_from_slice(&dist.to_le_bytes()); // tarPos.x
        args.extend_from_slice(&0.0f32.to_le_bytes()); // tarPos.y
        args.extend_from_slice(&25.0f32.to_le_bytes()); // tarPos.z
        args.extend_from_slice(&(i as u16).to_le_bytes()); // shotID
        args.extend_from_slice(&(3 + i as u16).to_le_bytes()); // gunBarrelID
        args.extend_from_slice(&(4.0 + i as f32).to_le_bytes()); // serverTimeLeft
        args.extend_from_slice(&15.0f32.to_le_bytes()); // shooterHeight
        args.extend_from_slice(&(dist - 10.0).to_le_bytes()); // hitDistance
    }
    let shots = decode_artillery_shots(12.5, &args);
    assert_eq!(shots.len(), 2);
    assert_eq!(shots[0].owner_id, 631854);
    assert_eq!(shots[0].params_id, 4158636752);
    assert_eq!(shots[0].salvo_id, 7);
    assert_eq!(shots[0].shot_id, 0);
    assert!((shots[0].x - 10.0).abs() < 1e-4);
    assert!((shots[0].target_x - 100.0).abs() < 1e-4);
    assert!((shots[0].server_time_left - 4.0).abs() < 1e-4);
    assert!((shots[0].speed - 780.0).abs() < 1e-4);
    assert_eq!(shots[1].shot_id, 1);
    assert!((shots[1].target_x - 200.0).abs() < 1e-4);
}

/// receiveTorpedoes: nullable maneuver/acoustic dumps consume exactly their
/// flag byte when absent (0), letting multi-torpedo packs walk correctly.
#[test]
fn decodes_torpedo_salvo_with_nullable_dumps() {
    let mut args = Vec::new();
    args.push(1u8); // 1 pack
    args.extend_from_slice(&4283843536u32.to_le_bytes()); // paramsID
    args.extend_from_slice(&631866i32.to_le_bytes()); // ownerID
    args.extend_from_slice(&3i32.to_le_bytes()); // salvoID
    args.extend_from_slice(&0u32.to_le_bytes()); // skinID
    args.push(3u8); // 3 torpedoes
    for i in 0..3u16 {
        args.extend_from_slice(&(-254.0 + i as f32).to_le_bytes()); // pos.x
        args.extend_from_slice(&0.0f32.to_le_bytes()); // pos.y
        args.extend_from_slice(&(-28.0f32).to_le_bytes()); // pos.z
        args.extend_from_slice(&0.7f32.to_le_bytes()); // dir.x
        args.extend_from_slice(&0.0f32.to_le_bytes()); // dir.y
        args.extend_from_slice(&5.4f32.to_le_bytes()); // dir.z
        args.extend_from_slice(&i.to_le_bytes()); // shotID
        args.push(1u8); // armed
        args.push(0u8); // maneuverDump = None
        args.push(0u8); // acousticDump = None
    }
    let torps = decode_torpedo_salvos(146.0, &args);
    assert_eq!(torps.len(), 3, "all three fish decode");
    assert_eq!(torps[0].owner_id, 631866);
    assert_eq!(torps[2].shot_id, 2);
    assert!(torps[1].armed);
    assert!((torps[0].dir_z - 5.4).abs() < 1e-4);
    // A present (flag=1) maneuver dump of 44 bytes (5×f32 + 2×VECTOR3)
    // is skipped whole.
    let mut with_dump = args.clone();
    // pack header = 1 count + 4+4+4+4 fixed + 1 count = 18 bytes.
    let t0 = 18;
    with_dump[t0 + 27] = 1; // maneuverDump present
    let mut body = vec![0u8; 44];
    body[..4].copy_from_slice(&1.5f32.to_le_bytes());
    with_dump.splice(t0 + 28..t0 + 28, body);
    let torps2 = decode_torpedo_salvos(146.0, &with_dump);
    assert_eq!(torps2.len(), 3, "dump bytes consumed without desync");
    assert!((torps2[1].x - -253.0).abs() < 1e-4);

    // Unexpected flag (not 0/1): the reference rewinds one byte, so the
    // dict body STARTS at the flag — total consumption is exactly 44.
    let mut odd = args.clone();
    odd[t0 + 27] = 0x7f;
    let mut body2 = vec![0u8; 43];
    body2[..4].copy_from_slice(&2.5f32.to_le_bytes());
    odd.splice(t0 + 28..t0 + 28, body2);
    let torps3 = decode_torpedo_salvos(146.0, &odd);
    assert_eq!(torps3.len(), 3, "recovery path rewinds to the flag byte");
    assert_eq!(torps3[2].shot_id, 2);
}

// ── E29 depth-charge packs (receiveDepthChargesPacks) ────────────────────────
//
// The wire layout mirrors the torpedo pack family minus its two nullable
// homing dicts: a 17-byte pack header (u32 paramsID, i32 ownerID, i32
// salvoID, u32 skinID, u8 count), then per charge a fixed 27-byte element
// (VECTOR3 pos, VECTOR3 dir, u16 shotID, u8 armed). E29 pinned the layout
// from the defs — no 15.8+ ASW capture exists in the corpus yet, so the
// fixtures below also pin the decoder's defensive behaviour: truncation
// keeps the decoded prefix, implausible values reject the whole call.

/// Build one receiveDepthChargesPacks pack: header + per-charge elements.
fn depth_charge_pack(
    params: u32,
    owner: i32,
    salvo: i32,
    charges: &[(f32, f32, f32, u16, bool)],
) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&params.to_le_bytes());
    p.extend_from_slice(&owner.to_le_bytes());
    p.extend_from_slice(&salvo.to_le_bytes());
    p.extend_from_slice(&0u32.to_le_bytes()); // skinID
    p.push(charges.len() as u8);
    for (x, y, z, shot, armed) in charges {
        p.extend_from_slice(&x.to_le_bytes()); // pos
        p.extend_from_slice(&y.to_le_bytes());
        p.extend_from_slice(&z.to_le_bytes());
        p.extend_from_slice(&0.0f32.to_le_bytes()); // dir.x
        p.extend_from_slice(&0.0f32.to_le_bytes()); // dir.y
        p.extend_from_slice(&1.0f32.to_le_bytes()); // dir.z
        p.extend_from_slice(&shot.to_le_bytes()); // shotID
        p.push(*armed as u8); // armed
    }
    p
}

/// Two packs decode field-for-field: each pack keeps its own header
/// (params/owner/salvo) and each charge its own position, direction,
/// shot id and armed flag.
#[test]
fn decodes_depth_charge_packs() {
    let mut args = Vec::new();
    args.push(2u8); // 2 packs
    args.extend(depth_charge_pack(
        4158636752,
        631854,
        9,
        &[(102.5, 0.0, -2048.25, 0, true)],
    ));
    args.extend(depth_charge_pack(
        4158636752,
        631866,
        10,
        &[
            (-100.0, 0.0, -500.0, 0, true),
            (-101.5, 0.0, -500.0, 1, false),
        ],
    ));
    let charges = decode_depth_charges(38.5, &args);
    assert_eq!(charges.len(), 3, "both packs decode");
    let c = &charges[0];
    assert!((c.time - 38.5).abs() < 1e-6);
    assert_eq!(c.owner_id, 631854);
    assert_eq!(c.params_id, 4158636752);
    assert_eq!(c.salvo_id, 9);
    assert_eq!(c.shot_id, 0);
    assert!((c.x - 102.5).abs() < 1e-4);
    assert!((c.y - 0.0).abs() < 1e-6);
    assert!((c.z - -2048.25).abs() < 1e-4);
    assert!((c.dir_x - 0.0).abs() < 1e-6);
    assert!((c.dir_z - 1.0).abs() < 1e-6);
    assert!(c.armed);
    // The second pack keeps its own header and shot ids.
    assert_eq!(charges[1].owner_id, 631866);
    assert_eq!(charges[1].salvo_id, 10);
    assert_eq!(charges[1].shot_id, 0);
    assert!(charges[1].armed);
    assert_eq!(charges[2].shot_id, 1);
    assert!(!charges[2].armed);

    // The bounds are inclusive: a charge at the exact 50 000 x / -200 y
    // edges stays decodable.
    let mut edge = Vec::new();
    edge.push(1u8);
    edge.extend(depth_charge_pack(
        1,
        2,
        3,
        &[(50_000.0, -200.0, -50_000.0, 7, false)],
    ));
    let edge_charges = decode_depth_charges(0.0, &edge);
    assert_eq!(edge_charges.len(), 1, "inclusive bounds stay decodable");
    assert_eq!(edge_charges[0].shot_id, 7);
}

/// The decoder degrades instead of panicking: empty args, a count byte
/// with no header behind it, a torn element tail and a count promising
/// more than the buffer carries all keep the decoded prefix (or nothing).
#[test]
fn depth_charge_truncation_yields_prefix_without_panicking() {
    assert!(decode_depth_charges(0.0, &[]).is_empty());
    assert!(decode_depth_charges(0.0, &[3u8]).is_empty());
    // One full element promised by the count but the buffer stops mid-way
    // through the SECOND: the first decodes, the torn tail is dropped.
    let mut args = Vec::new();
    args.push(1u8);
    args.extend(depth_charge_pack(
        4158636752,
        631854,
        9,
        &[(10.0, 0.0, -20.0, 0, true), (-30.0, 0.0, -40.0, 1, true)],
    ));
    args.truncate(args.len() - 10); // tear the second element
    let charges = decode_depth_charges(1.0, &args);
    assert_eq!(charges.len(), 1, "torn tail keeps the decoded prefix");
    assert_eq!(charges[0].shot_id, 0);
    // A count promising more than the buffer carries behaves the same.
    let mut overpromise = Vec::new();
    overpromise.push(1u8);
    overpromise.extend(depth_charge_pack(1, 2, 3, &[(5.0, 0.0, -5.0, 2, false)]));
    overpromise[17] = 5; // header declares 5 charges, 1 present (index 17 = pack count)
    let over = decode_depth_charges(2.0, &overpromise);
    assert_eq!(over.len(), 1, "over-promising count keeps the prefix");
    assert_eq!(over[0].shot_id, 2);
}

/// The E29 element layout is def-derived, NOT wire-verified: every
/// implausible value class rejects the WHOLE call ("no depth charges
/// decoded") instead of surfacing garbage — non-finite floats, |x|/|z|
/// beyond 50 000, y outside [-200, 200], and packs claiming more than 64
/// charges.
#[test]
fn depth_charge_implausible_values_reject_the_whole_call() {
    let head = || {
        let mut a = vec![1u8]; // 1 pack
        a.extend(depth_charge_pack(4158636752, 631854, 9, &[]));
        a.pop(); // drop the 0 count — caller patches it below
        a
    };
    let with_element = |x: f32, y: f32, z: f32| {
        let mut a = head();
        a.push(1); // pack count byte sits right behind the 16-byte fixed header
        a.extend_from_slice(&x.to_le_bytes());
        a.extend_from_slice(&y.to_le_bytes());
        a.extend_from_slice(&z.to_le_bytes());
        a.extend_from_slice(&0.0f32.to_le_bytes());
        a.extend_from_slice(&0.0f32.to_le_bytes());
        a.extend_from_slice(&1.0f32.to_le_bytes());
        a.extend_from_slice(&0u16.to_le_bytes());
        a.push(1u8);
        a
    };
    // Non-finite position.
    assert!(decode_depth_charges(0.0, &with_element(f32::NAN, 0.0, 0.0)).is_empty());
    assert!(
        decode_depth_charges(0.0, &with_element(f32::INFINITY, 0.0, 0.0)).is_empty(),
        "infinite |x| rejects"
    );
    // Positional magnitude bounds.
    assert!(decode_depth_charges(0.0, &with_element(60_000.0, 0.0, 0.0)).is_empty());
    assert!(decode_depth_charges(0.0, &with_element(0.0, 0.0, -60_000.0)).is_empty());
    // Altitude window.
    assert!(decode_depth_charges(0.0, &with_element(0.0, 300.0, 0.0)).is_empty());
    assert!(decode_depth_charges(0.0, &with_element(0.0, -250.0, 0.0)).is_empty());
    // Non-finite direction components reject too.
    let mut bad_dir = with_element(0.0, 0.0, 0.0);
    let dir_off = 1 + 17 + 12; // pack count + 17-byte header + dir.x offset
    bad_dir[dir_off..dir_off + 4].copy_from_slice(&f32::NAN.to_le_bytes());
    assert!(decode_depth_charges(0.0, &bad_dir).is_empty());

    // A pack claiming 65 charges cannot be a real ASW salvo.
    let mut many = head();
    many.push(65);
    many.extend(vec![0u8; 27]);
    assert!(decode_depth_charges(0.0, &many).is_empty());

    // The whole CALL is rejected, not just the bad charge: a valid pack
    // followed by an implausible one decodes nothing.
    let mut two_packs = vec![2u8];
    two_packs.extend(depth_charge_pack(1, 2, 3, &[(5.0, 0.0, -5.0, 0, true)]));
    two_packs.extend(depth_charge_pack(
        1,
        2,
        4,
        &[(90_000.0, 0.0, -5.0, 1, true)],
    ));
    assert!(decode_depth_charges(0.0, &two_packs).is_empty());
}

/// End-to-end dispatch: the frame walk lifts depth-charge packs off an
/// AVATAR EntityMethod call under the pinned 15.8.0 id (135), ignores the
/// same numeric id fired on other entity types (def-derived id, unverified
/// wire — collisions must not decode), and decodes nothing when the
/// version resolves no method table (the Option gate).
#[test]
fn walk_frames_collects_depth_charge_packs() {
    fn frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&time.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    fn entity_create(eid: i32, etype: i16) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&etype.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&[0u8; 24]);
        p
    }
    fn method_call(eid: i32, mid: i32, args: &[u8]) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&mid.to_le_bytes());
        p.extend_from_slice(&(args.len() as u32).to_le_bytes());
        p.extend_from_slice(args);
        p
    }
    const AVATAR: i32 = 700;
    const VEHICLE: i32 = 701;
    let mut args = Vec::new();
    args.push(1u8);
    args.extend(depth_charge_pack(
        4158636752,
        631854,
        9,
        &[(102.5, 0.0, -2048.25, 3, true)],
    ));
    let mut stream = Vec::new();
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(AVATAR, ENTITY_TYPE_AVATAR),
    ));
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(VEHICLE, ENTITY_TYPE_VEHICLE),
    ));
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        30.0,
        &method_call(AVATAR, 135, &args),
    ));
    // The scope guard: the SAME numeric id fired on a VEHICLE entity must
    // not decode (other entity types carry the id with other payloads).
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        31.0,
        &method_call(VEHICLE, 135, &args),
    ));

    let profile = LayoutProfile {
        methods: Some(method_ids_for_version(Some("15,8,0,13187581"))),
        ..profile_for(false)
    };
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        None,
    );
    assert_eq!(decoded.depth_charges.len(), 1);
    assert_eq!(decoded.depth_charges[0].owner_id, 631854);
    assert_eq!(decoded.depth_charges[0].salvo_id, 9);
    assert_eq!(decoded.depth_charges[0].shot_id, 3);
    assert!((decoded.depth_charges[0].x - 102.5).abs() < 1e-4);
    assert!((decoded.depth_charges[0].time - 30.0).abs() < 1e-6);

    // No method table (pre-0.11.6 replays): the stream stays empty even
    // though the raw call flowed through the histogram.
    let off = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile_for(false),
        None,
    );
    assert!(off.depth_charges.is_empty());
    assert_eq!(off.method_histogram.len(), decoded.method_histogram.len());
}

// ── E29 plane-projectile bomb packs (receivePlaneProjectilePack) ─────────────
//
// The wire layout is the area-bombing sibling of the depth-charge packs: a
// 29-byte pack header (u32 bombParamsID, i32 squadronID, VECTOR3
// squadronToTarget, f32 fallTime, f32 timeLeft, u8 count), then per bomb a
// fixed 15-byte element (u16 shotID, VECTOR3 impactPoint, u8 planeIndex) —
// no nullable dicts. E29 pinned the layout from the defs — no 15.8+ CV /
// operation capture exists in the corpus yet, so the fixtures below also
// pin the decoder's defensive behaviour: truncation keeps the decoded
// prefix, implausible values reject the whole call.

/// Build one receivePlaneProjectilePack pack: header + per-bomb elements.
fn plane_bomb_pack(
    bomb_params: u32,
    squadron: i32,
    target: (f32, f32, f32),
    fall: f32,
    left: f32,
    bombs: &[(f32, f32, f32, u16, u8)],
) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&bomb_params.to_le_bytes());
    p.extend_from_slice(&squadron.to_le_bytes());
    p.extend_from_slice(&target.0.to_le_bytes()); // squadronToTarget
    p.extend_from_slice(&target.1.to_le_bytes());
    p.extend_from_slice(&target.2.to_le_bytes());
    p.extend_from_slice(&fall.to_le_bytes()); // fallTime
    p.extend_from_slice(&left.to_le_bytes()); // timeLeft
    p.push(bombs.len() as u8);
    for (x, y, z, shot, plane) in bombs {
        p.extend_from_slice(&shot.to_le_bytes()); // shotID
        p.extend_from_slice(&x.to_le_bytes()); // impactPoint
        p.extend_from_slice(&y.to_le_bytes());
        p.extend_from_slice(&z.to_le_bytes());
        p.push(*plane); // planeIndex
    }
    p
}

/// Two packs decode field-for-field: each pack keeps its own header
/// (params/squadron/target/timers) and each bomb its own impact point,
/// shot id and plane index.
#[test]
fn decodes_plane_bomb_packs() {
    let mut args = Vec::new();
    args.push(2u8); // 2 packs
    args.extend(plane_bomb_pack(
        4158636752,
        631854,
        (102.5, 30.0, -2048.25),
        6.5,
        4.0,
        &[(150.0, 5.0, -2100.5, 0, 1)],
    ));
    args.extend(plane_bomb_pack(
        4158636752,
        631866,
        (-100.0, 120.0, -500.0),
        8.25,
        7.75,
        &[(-120.0, 0.0, -520.0, 0, 0), (-121.5, 2.5, -521.0, 1, 2)],
    ));
    let packs = decode_plane_projectile_packs(38.5, &args);
    assert_eq!(packs.len(), 2, "both packs decode");
    let p0 = &packs[0];
    assert!((p0.time - 38.5).abs() < 1e-6);
    assert_eq!(p0.bomb_params_id, 4158636752);
    assert_eq!(p0.squadron_id, 631854);
    assert!((p0.x - 102.5).abs() < 1e-4);
    assert!((p0.y - 30.0).abs() < 1e-4);
    assert!((p0.z - -2048.25).abs() < 1e-4);
    assert!((p0.fall_time - 6.5).abs() < 1e-6);
    assert!((p0.time_left - 4.0).abs() < 1e-6);
    assert_eq!(p0.impacts.len(), 1);
    assert_eq!(p0.impacts[0].shot_id, 0);
    assert!((p0.impacts[0].x - 150.0).abs() < 1e-4);
    assert!((p0.impacts[0].z - -2100.5).abs() < 1e-4);
    assert_eq!(p0.impacts[0].plane_index, 1);
    // The second pack keeps its own header, timers and bomb elements.
    let p1 = &packs[1];
    assert_eq!(p1.squadron_id, 631866);
    assert!((p1.fall_time - 8.25).abs() < 1e-6);
    assert!((p1.time_left - 7.75).abs() < 1e-6);
    assert_eq!(p1.impacts.len(), 2);
    assert_eq!(p1.impacts[1].shot_id, 1);
    assert!((p1.impacts[1].y - 2.5).abs() < 1e-4);
    assert_eq!(p1.impacts[1].plane_index, 2);

    // The bounds are inclusive: a target at the exact 50 000 x / 2000 y
    // edges and a 40.0 fall timer all stay decodable.
    let mut edge = Vec::new();
    edge.push(1u8);
    edge.extend(plane_bomb_pack(
        1,
        2,
        (50_000.0, 2000.0, -50_000.0),
        40.0,
        0.0,
        &[(0.0, 0.0, 0.0, 7, 0)],
    ));
    let edge_packs = decode_plane_projectile_packs(0.0, &edge);
    assert_eq!(edge_packs.len(), 1, "inclusive bounds stay decodable");
    assert_eq!(edge_packs[0].impacts[0].shot_id, 7);
}

/// The decoder degrades instead of panicking: empty args, a count byte
/// with no header behind it, a torn bomb element and a count promising
/// more than the buffer carries all keep the decoded prefix (or nothing).
#[test]
fn plane_bomb_truncation_yields_prefix_without_panicking() {
    assert!(decode_plane_projectile_packs(0.0, &[]).is_empty());
    assert!(decode_plane_projectile_packs(0.0, &[3u8]).is_empty());
    // A pack promising two bombs whose buffer stops mid-way through the
    // SECOND: the pack keeps the first impact, the torn tail is dropped.
    let mut args = Vec::new();
    args.push(1u8);
    args.extend(plane_bomb_pack(
        4158636752,
        631854,
        (10.0, 20.0, -30.0),
        5.0,
        2.0,
        &[(12.0, 0.0, -32.0, 0, 1), (14.0, 0.0, -34.0, 1, 2)],
    ));
    args.truncate(args.len() - 10); // tear the second bomb element
    let packs = decode_plane_projectile_packs(1.0, &args);
    assert_eq!(packs.len(), 1, "torn tail keeps the decoded pack");
    assert_eq!(packs[0].impacts.len(), 1, "torn element keeps the prefix");
    assert_eq!(packs[0].impacts[0].shot_id, 0);
    // A count promising more than the buffer carries behaves the same.
    let mut overpromise = Vec::new();
    overpromise.push(1u8);
    overpromise.extend(plane_bomb_pack(
        1,
        2,
        (5.0, 0.0, -5.0),
        1.0,
        1.0,
        &[(6.0, 0.0, -6.0, 2, 0)],
    ));
    overpromise[29] = 5; // header declares 5 bombs, 1 present (index 29 = pack count)
    let over = decode_plane_projectile_packs(2.0, &overpromise);
    assert_eq!(over.len(), 1, "over-promising count keeps the prefix");
    assert_eq!(over[0].impacts[0].shot_id, 2);
}

/// The E29 element layout is def-derived, NOT wire-verified: every
/// implausible value class rejects the WHOLE call ("no bombs decoded")
/// instead of surfacing garbage — non-finite floats anywhere, |x|/|z|
/// beyond 50 000, the target y outside [-200, 2000], packs claiming more
/// than 24 bombs, and fall/time-left timers outside [0, 40].
#[test]
fn plane_bomb_implausible_values_reject_the_whole_call() {
    // Patch helpers over a one-pack fixture: the pack header starts at
    // args[1]; bomb elements follow the count byte at args[29].
    let one_pack = |target: (f32, f32, f32), fall: f32, left: f32| {
        let mut a = vec![1u8];
        a.extend(plane_bomb_pack(1, 2, target, fall, left, &[]));
        a
    };
    let with_bomb = |ix: f32, iy: f32, iz: f32| {
        let mut a = one_pack((0.0, 10.0, 0.0), 6.0, 3.0);
        a[29] = 1; // the trailing 0 count sits right behind the 28-byte fixed header
        a.extend_from_slice(&0u16.to_le_bytes()); // shotID
        a.extend_from_slice(&ix.to_le_bytes());
        a.extend_from_slice(&iy.to_le_bytes());
        a.extend_from_slice(&iz.to_le_bytes());
        a.push(0u8); // planeIndex
        a
    };
    // Non-finite target position.
    let mut nan_target = one_pack((0.0, 10.0, 0.0), 6.0, 3.0);
    nan_target[9..13].copy_from_slice(&f32::NAN.to_le_bytes());
    assert!(decode_plane_projectile_packs(0.0, &nan_target).is_empty());
    // Positional magnitude bounds (|x|/|z| > 50 000).
    assert!(
        decode_plane_projectile_packs(0.0, &with_bomb(60_000.0, 0.0, 0.0)).is_empty(),
        "infinite-range impact x rejects"
    );
    assert!(decode_plane_projectile_packs(0.0, &with_bomb(0.0, 0.0, -60_000.0)).is_empty());
    let mut wide_target = one_pack((0.0, 10.0, 0.0), 6.0, 3.0);
    wide_target[17..21].copy_from_slice(&90_000.0f32.to_le_bytes());
    assert!(decode_plane_projectile_packs(0.0, &wide_target).is_empty());
    // Altitude window [-200, 2000]: bombs may target points well above sea
    // level, but not into orbit or below the map floor.
    let mut high_target = one_pack((0.0, 10.0, 0.0), 6.0, 3.0);
    high_target[13..17].copy_from_slice(&3000.0f32.to_le_bytes());
    assert!(decode_plane_projectile_packs(0.0, &high_target).is_empty());
    let mut low_target = one_pack((0.0, 10.0, 0.0), 6.0, 3.0);
    low_target[13..17].copy_from_slice(&(-300.0f32).to_le_bytes());
    assert!(decode_plane_projectile_packs(0.0, &low_target).is_empty());
    // Descent timers [0, 40].
    let mut slow_fall = one_pack((0.0, 10.0, 0.0), 6.0, 3.0);
    slow_fall[21..25].copy_from_slice(&50.0f32.to_le_bytes());
    assert!(decode_plane_projectile_packs(0.0, &slow_fall).is_empty());
    let mut negative_left = one_pack((0.0, 10.0, 0.0), 6.0, 3.0);
    negative_left[25..29].copy_from_slice(&(-0.5f32).to_le_bytes());
    assert!(decode_plane_projectile_packs(0.0, &negative_left).is_empty());
    // Non-finite impact coordinates reject too.
    assert!(decode_plane_projectile_packs(0.0, &with_bomb(f32::NAN, 0.0, 0.0)).is_empty());
    assert!(decode_plane_projectile_packs(0.0, &with_bomb(0.0, f32::INFINITY, 0.0)).is_empty());

    // A pack claiming 25 bombs cannot be a real squadron salvo.
    let mut many = one_pack((0.0, 10.0, 0.0), 6.0, 3.0);
    many[29] = 25;
    many.extend(vec![0u8; 15]);
    assert!(decode_plane_projectile_packs(0.0, &many).is_empty());

    // The whole CALL is rejected, not just the bad pack: a valid pack
    // followed by an implausible one decodes nothing.
    let mut two_packs = vec![2u8];
    two_packs.extend(plane_bomb_pack(
        1,
        2,
        (5.0, 10.0, -5.0),
        6.0,
        3.0,
        &[(6.0, 0.0, -6.0, 0, 1)],
    ));
    two_packs.extend(plane_bomb_pack(
        1,
        2,
        (90_000.0, 10.0, -5.0),
        6.0,
        3.0,
        &[(6.0, 0.0, -6.0, 1, 1)],
    ));
    assert!(decode_plane_projectile_packs(0.0, &two_packs).is_empty());
}

/// End-to-end dispatch: the frame walk lifts plane-projectile bomb packs
/// off an AVATAR EntityMethod call under the pinned 15.8.0 id (132),
/// ignores the same numeric id fired on other entity types (def-derived
/// id, unverified wire — collisions must not decode), and decodes nothing
/// when the version resolves no method table (the Option gate).
#[test]
fn walk_frames_collects_plane_bomb_packs() {
    fn frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&time.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    fn entity_create(eid: i32, etype: i16) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&etype.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&[0u8; 24]);
        p
    }
    fn method_call(eid: i32, mid: i32, args: &[u8]) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&mid.to_le_bytes());
        p.extend_from_slice(&(args.len() as u32).to_le_bytes());
        p.extend_from_slice(args);
        p
    }
    const AVATAR: i32 = 700;
    const VEHICLE: i32 = 701;
    let mut args = Vec::new();
    args.push(1u8);
    args.extend(plane_bomb_pack(
        4158636752,
        631854,
        (102.5, 30.0, -2048.25),
        6.5,
        4.0,
        &[(150.0, 5.0, -2100.5, 3, 1)],
    ));
    let mut stream = Vec::new();
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(AVATAR, ENTITY_TYPE_AVATAR),
    ));
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(VEHICLE, ENTITY_TYPE_VEHICLE),
    ));
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        30.0,
        &method_call(AVATAR, 132, &args),
    ));
    // The scope guard: the SAME numeric id fired on a VEHICLE entity must
    // not decode (other entity types carry the id with other payloads).
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        31.0,
        &method_call(VEHICLE, 132, &args),
    ));

    let profile = LayoutProfile {
        methods: Some(method_ids_for_version(Some("15,8,0,13187581"))),
        ..profile_for(false)
    };
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        None,
    );
    assert_eq!(decoded.plane_bombs.len(), 1);
    assert_eq!(decoded.plane_bombs[0].squadron_id, 631854);
    assert_eq!(decoded.plane_bombs[0].bomb_params_id, 4158636752);
    assert!((decoded.plane_bombs[0].fall_time - 6.5).abs() < 1e-6);
    assert_eq!(decoded.plane_bombs[0].impacts[0].shot_id, 3);
    assert!((decoded.plane_bombs[0].impacts[0].x - 150.0).abs() < 1e-4);
    assert!((decoded.plane_bombs[0].time - 30.0).abs() < 1e-6);

    // No method table (pre-0.11.6 replays): the stream stays empty even
    // though the raw call flowed through the histogram.
    let off = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile_for(false),
        None,
    );
    assert!(off.plane_bombs.is_empty());
    assert_eq!(off.method_histogram.len(), decoded.method_histogram.len());
}

/// Minimap squadron add/update/remove: the composite plane id's low 32
/// bits carry the owning carrier's vehicle id.
#[test]
fn decodes_minimap_squadron_stream() {
    // owner 631874 at bits 32.., index 1, purpose 4 — from a real 15.0 CV.
    let plane_id: u64 = 631874 | (1 << 32) | (4 << 35);
    let mut add = Vec::new();
    add.extend_from_slice(&plane_id.to_le_bytes());
    add.push(0i8 as u8); // teamId
    add.extend_from_slice(&4287037136u32.to_le_bytes()); // paramsId
    add.extend_from_slice(&(-58.4f32).to_le_bytes()); // pos.x
    add.extend_from_slice(&321.8f32.to_le_bytes()); // pos.y (== world z)
    add.push(0u8);
    let a = decode_minimap_squadron_add(93.0, &add).expect("must parse");
    assert_eq!(a.plane_id, 141734552642);
    assert_eq!(a.owner_id, 631874);
    assert_eq!(a.team_id, 0);
    assert_eq!(a.params_id, 4287037136);
    assert!((a.x - -58.4).abs() < 1e-3);
    assert!((a.z - 321.8).abs() < 1e-3);

    let mut mv = Vec::new();
    mv.extend_from_slice(&plane_id.to_le_bytes());
    mv.extend_from_slice(&(-83.5f32).to_le_bytes());
    mv.extend_from_slice(&339.2f32.to_le_bytes());
    let m = decode_minimap_squadron_move(97.0, &mv).expect("must parse");
    assert_eq!(m.plane_id, plane_id);
    assert!((m.z - 339.2).abs() < 1e-3);
    // Short payloads are rejected.
    assert!(decode_minimap_squadron_add(0.0, &add[..20]).is_none());
    assert!(decode_minimap_squadron_move(0.0, &mv[..12]).is_none());
    assert!(args_is_plane_id(&mv[..8]));
    assert!(!args_is_plane_id(&mv));
}

// ── E27 squadron-state decoders (synthetic byte-exact fixtures) ──────────────
//
// Wire layouts per the def signatures, confirmed on the 14.5.0.0 Shokaku
// reference capture: PLANE_ID u64 LE at offset 0 in every stream, then the
// method's own fields. Every decoder gates on the exact arg length, so a
// wrong-length payload decodes nothing.

/// receive_squadronHealth: `PLANE_ID u64, hpFraction f32` — 12 bytes. The
/// fraction rides verbatim (0..=1); a wrong length decodes nothing.
#[test]
fn decodes_squadron_health_stream() {
    let plane_id: u64 = 631874 | (2 << 32);
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.extend_from_slice(&0.7275f32.to_le_bytes());
    let e = decode_squadron_health(31.5, &args).expect("must parse");
    assert_eq!(e.plane_id, plane_id);
    assert!((e.hp - 0.7275).abs() < 1e-6);
    assert!((e.time - 31.5).abs() < 1e-6);
    // Launch-fraction and zero-fraction boundaries stay readable.
    let mut full = plane_id.to_le_bytes().to_vec();
    full.extend_from_slice(&1.0f32.to_le_bytes());
    assert!((decode_squadron_health(0.0, &full).unwrap().hp - 1.0).abs() < 1e-6);
    assert!(decode_squadron_health(0.0, &args[..11]).is_none());
    assert!(decode_squadron_health(0.0, &[0u8; 13]).is_none());
}

/// receive_squadronPlanesHealth: `PLANE_ID u64, packed u64` — 16 bytes, the
/// packing kept RAW (the bit layout is under analysis; never guess here).
#[test]
fn decodes_squadron_planes_health_stream() {
    let plane_id: u64 = 631874 | (7 << 32);
    let packed: u64 = 0x11_22_33_44_55_66_77_88;
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.extend_from_slice(&packed.to_le_bytes());
    let e = decode_squadron_planes_health(42.25, &args).expect("must parse");
    assert_eq!(e.plane_id, plane_id);
    assert_eq!(e.packed, packed);
    assert!((e.time - 42.25).abs() < 1e-6);
    assert!(decode_squadron_planes_health(0.0, &args[..15]).is_none());
    assert!(decode_squadron_planes_health(0.0, &[0u8; 17]).is_none());
}

/// receive_squadronDamage: `PLANE_ID u64, damage f32, hitType u8` — 13 bytes.
#[test]
fn decodes_squadron_damage_stream() {
    let plane_id: u64 = 631874 | (1 << 32);
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.extend_from_slice(&1234.5f32.to_le_bytes());
    args.push(0u8); // hit type 0 = the only value observed so far
    let e = decode_squadron_damage(55.0, &args).expect("must parse");
    assert_eq!(e.plane_id, plane_id);
    assert!((e.damage - 1234.5).abs() < 1e-3);
    assert_eq!(e.hit_type, 0);
    assert!(decode_squadron_damage(0.0, &args[..12]).is_none());
    assert!(decode_squadron_damage(0.0, &[0u8; 14]).is_none());
}

/// receive_changeThrottleMode: `PLANE_ID u64, mode i8` — 9 bytes. Observed
/// domain {0, 1} (699 alternating calls on the reference capture); the raw
/// i8 is kept so an unobserved value still rides the wire.
#[test]
fn decodes_squadron_throttle_stream() {
    let plane_id: u64 = 631874 | (3 << 32);
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.push(1u8); // engine boost
    let e = decode_squadron_throttle(61.0, &args).expect("must parse");
    assert_eq!(e.plane_id, plane_id);
    assert_eq!(e.mode, 1);
    args[8] = 0; // cruise
    assert_eq!(decode_squadron_throttle(62.0, &args).unwrap().mode, 0);
    assert!(decode_squadron_throttle(0.0, &args[..8]).is_none());
    assert!(decode_squadron_throttle(0.0, &[0u8; 10]).is_none());
}

/// squadronConsumableUsed / squadronConsumableStopWorking: `PLANE_ID u64,
/// consumableType u8` — 9 bytes each; the kind tag distinguishes the
/// lifecycle halves (the def's CONSUMABLE_USAGE_PARAMS diverges from the
/// one-byte wire). E27d: the branch flag picks the normalization table —
/// the SAME wire byte must decode to the SAME semantic on both branches
/// (the fork's whole point), and a byte legal on only one branch stays
/// honest as Unknown on the other.
#[test]
fn decodes_squadron_consumable_streams() {
    let plane_id: u64 = 631874 | (4 << 32);
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.push(21u8);
    let used = decode_squadron_consumable(
        70.0,
        &args,
        wowsp_tauri_shared::SquadronConsumableKind::Used,
        false,
    )
    .expect("must parse");
    assert_eq!(used.plane_id, plane_id);
    assert_eq!(used.consumable_type, 21);
    // WG wire id 21 = tactical fighters (E27b fingerprint).
    assert_eq!(
        used.semantic,
        wowsp_tauri_shared::SquadronConsumableType::PlaneTacticalFighters
    );
    assert_eq!(used.kind, wowsp_tauri_shared::SquadronConsumableKind::Used);
    // The SAME byte on the Lesta branch is healForsage — the id spaces
    // forked, the semantic vocabulary must not.
    let lesta = decode_squadron_consumable(
        70.0,
        &args,
        wowsp_tauri_shared::SquadronConsumableKind::Used,
        true,
    )
    .expect("must parse");
    assert_eq!(lesta.consumable_type, 21);
    assert_eq!(
        lesta.semantic,
        wowsp_tauri_shared::SquadronConsumableType::HealForsage
    );
    let stop = decode_squadron_consumable(
        88.5,
        &args,
        wowsp_tauri_shared::SquadronConsumableKind::StopWorking,
        false,
    )
    .expect("must parse");
    assert_eq!(stop.consumable_type, 21);
    assert_eq!(
        stop.semantic,
        wowsp_tauri_shared::SquadronConsumableType::PlaneTacticalFighters
    );
    assert_eq!(
        stop.kind,
        wowsp_tauri_shared::SquadronConsumableKind::StopWorking
    );
    assert!((stop.time - 88.5).abs() < 1e-6);
    // Unmapped byte on both branches: raw preserved, semantic Unknown(raw).
    args[8] = 57;
    let unknown = decode_squadron_consumable(
        90.0,
        &args,
        wowsp_tauri_shared::SquadronConsumableKind::Used,
        false,
    )
    .expect("must parse");
    assert_eq!(unknown.consumable_type, 57);
    assert_eq!(
        unknown.semantic,
        wowsp_tauri_shared::SquadronConsumableType::Unknown(57)
    );
    assert!(
        decode_squadron_consumable(
            0.0,
            &args[..8],
            wowsp_tauri_shared::SquadronConsumableKind::Used,
            false
        )
        .is_none()
    );
    assert!(
        decode_squadron_consumable(
            0.0,
            &[0u8; 10],
            wowsp_tauri_shared::SquadronConsumableKind::StopWorking,
            true
        )
        .is_none()
    );
}

/// E27d fork-smoothing fixture: byte 23 is REGENERATE_HEALTH in the Lesta
/// battle.xml enum and NEVER observed on the WG wire — decoding it under
/// both branch tables proves the fork is smoothed at the boundary
/// (RegenerateHealth on Lesta, Unknown(23) — honest, not guessed — on WG).
#[test]
fn squadron_consumable_byte_23_normalizes_per_branch() {
    let plane_id: u64 = 631874 | (7 << 32);
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.push(23u8);
    let lesta = decode_squadron_consumable(
        12.0,
        &args,
        wowsp_tauri_shared::SquadronConsumableKind::Used,
        true,
    )
    .expect("must parse");
    assert_eq!(lesta.consumable_type, 23);
    assert_eq!(
        lesta.semantic,
        wowsp_tauri_shared::SquadronConsumableType::RegenerateHealth
    );
    let wg = decode_squadron_consumable(
        12.0,
        &args,
        wowsp_tauri_shared::SquadronConsumableKind::Used,
        false,
    )
    .expect("must parse");
    assert_eq!(wg.consumable_type, 23);
    assert_eq!(
        wg.semantic,
        wowsp_tauri_shared::SquadronConsumableType::Unknown(23)
    );
}

/// receive_planeDeath: `PLANE_ID u64, ARRAY<u8> (u8 count prefix!), u8
/// reason, i64 attackerId`. The count prefix is ONE byte (empirically
/// pinned — NOT u16/u32): the zero-index case is 18 bytes, and a
/// multi-element call reads count indexes before the reason/attacker tail.
#[test]
fn decodes_plane_death_stream() {
    let plane_id: u64 = 631874 | (5 << 32);
    // count = 0: 8 + 1 + 0 + 1 + 8 = 18 bytes.
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.push(0u8); // array count
    args.push(1u8); // reason
    args.extend_from_slice(&631880i64.to_le_bytes()); // attacker
    let e = decode_plane_death(101.0, &args).expect("must parse");
    assert_eq!(e.plane_id, plane_id);
    assert!(e.dead_indexes.is_empty());
    assert_eq!(e.reason, 1);
    assert_eq!(e.attacker_id, 631880);
    // count = 3 (a flak burst): indexes [0, 2, 5] then reason + attacker.
    let mut multi = Vec::new();
    multi.extend_from_slice(&plane_id.to_le_bytes());
    multi.push(3u8);
    multi.extend_from_slice(&[0u8, 2, 5]);
    multi.push(1u8);
    multi.extend_from_slice(&(-631881i64).to_le_bytes());
    let m = decode_plane_death(102.5, &multi).expect("must parse");
    assert_eq!(m.dead_indexes, vec![0, 2, 5]);
    assert_eq!(m.reason, 1);
    assert_eq!(m.attacker_id, -631881);
    assert!((m.time - 102.5).abs() < 1e-6);
    // A truncated index list (count 3, only 2 present) decodes nothing —
    // break, never panic.
    assert!(decode_plane_death(0.0, &multi[..19]).is_none());
    // Below the 18-byte floor.
    assert!(decode_plane_death(0.0, &args[..17]).is_none());
}

/// receive_squadronNotify: `PLANE_ID u64, notify i8` — 9 bytes, raw enum
/// (1/2/4/5 observed on the reference capture).
#[test]
fn decodes_squadron_notify_stream() {
    let plane_id: u64 = 631874 | (6 << 32);
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.push(4u8);
    let e = decode_squadron_notify(33.0, &args).expect("must parse");
    assert_eq!(e.plane_id, plane_id);
    assert_eq!(e.notify, 4);
    assert!(decode_squadron_notify(0.0, &args[..8]).is_none());
    assert!(decode_squadron_notify(0.0, &[0u8; 10]).is_none());
}

/// receive_deactivateSquadron: `PLANE_ID u64, reason u8` — 9 bytes, raw
/// reason (0..5 observed).
#[test]
fn decodes_squadron_deactivate_stream() {
    let plane_id: u64 = 631874 | (8 << 32);
    let mut args = Vec::new();
    args.extend_from_slice(&plane_id.to_le_bytes());
    args.push(3u8);
    let e = decode_squadron_deactivate(240.0, &args).expect("must parse");
    assert_eq!(e.plane_id, plane_id);
    assert_eq!(e.reason, 3);
    assert!((e.time - 240.0).abs() < 1e-6);
    assert!(decode_squadron_deactivate(0.0, &args[..8]).is_none());
    assert!(decode_squadron_deactivate(0.0, &[0u8; 10]).is_none());
}

/// receive_addSquadron: the two count bytes ride the wire — byte 4 is the
/// hangar TOTAL (totalNumPlanes), byte 18 the planes actually LAUNCHED
/// (numPlanes — the health fraction's denominator; 23/224 reference-capture
/// squadrons launch partial from a depleted hangar, e.g. 6 of 10 →
/// hp 0.6667 = 4/6 exact).
#[test]
fn decodes_squadron_add_plane_counts() {
    let plane_id: u64 = 631874 | (11 << 32);
    let mut args = Vec::new();
    args.extend_from_slice(&4287037136u32.to_le_bytes()); // paramsID
    args.push(10); // totalNumPlanes — the hangar total
    args.extend_from_slice(&plane_id.to_le_bytes()); // planeID
    args.extend_from_slice(&0x1234_5678u32.to_le_bytes()); // skinID
    args.push(1); // isActive
    args.push(6); // numPlanes — partial launch, 6 of 10 flying
    args.extend_from_slice(&(-58.4f32).to_le_bytes()); // pos.x
    args.extend_from_slice(&25.0f32.to_le_bytes()); // pos.y
    args.extend_from_slice(&321.8f32.to_le_bytes()); // pos.z
    assert_eq!(args.len(), 31, "the byte offsets below are exact");
    let s = decode_squadron_add(93.0, &args).expect("must parse");
    assert_eq!(s.params_id, 4287037136);
    assert_eq!(s.plane_id, plane_id);
    assert_eq!(s.total_num_planes, 10);
    assert_eq!(s.num_planes, 6);
    assert!((s.x + 58.4).abs() < 1e-3);
    assert!((s.y - 25.0).abs() < 1e-3);
    assert!((s.z - 321.8).abs() < 1e-3);
    // The 31-byte floor still gates short payloads out.
    assert!(decode_squadron_add(0.0, &args[..30]).is_none());
}

/// End-to-end dispatch: the frame walk lifts all nine E27 streams off
/// AVATAR EntityMethod calls under the pinned 15.8.0 ids, ignores the same
/// numeric ids on other entity types (the probe showed type collisions with
/// differently-shaped payloads), and decodes nothing when the version
/// resolves no table (the Option gate).
#[test]
fn walk_frames_collects_squadron_state_streams() {
    fn frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&time.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    fn entity_create(eid: i32, etype: i16) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&etype.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&[0u8; 24]);
        p
    }
    fn method_call(eid: i32, mid: i32, args: &[u8]) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&mid.to_le_bytes());
        p.extend_from_slice(&(args.len() as u32).to_le_bytes());
        p.extend_from_slice(args);
        p
    }
    const AVATAR: i32 = 700;
    const VEHICLE: i32 = 701;
    let plane_id: u64 = 631874 | (9 << 32);
    let mut stream = Vec::new();
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(AVATAR, ENTITY_TYPE_AVATAR),
    ));
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(VEHICLE, ENTITY_TYPE_VEHICLE),
    ));
    // 15.8.0 pins: health=84, planesHealth=94, damage=87, throttle=62,
    // consumableUsed=149, stopWorking=68, planeDeath=147, notify=61,
    // deactivate=59 (see method_tables).
    let mut health = plane_id.to_le_bytes().to_vec();
    health.extend_from_slice(&0.5f32.to_le_bytes());
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        10.0,
        &method_call(AVATAR, 84, &health),
    ));
    let mut packed = plane_id.to_le_bytes().to_vec();
    packed.extend_from_slice(&0xABCD_EF01_2345_6789u64.to_le_bytes());
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        11.0,
        &method_call(AVATAR, 94, &packed),
    ));
    let mut dmg = plane_id.to_le_bytes().to_vec();
    dmg.extend_from_slice(&99.25f32.to_le_bytes());
    dmg.push(0);
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        12.0,
        &method_call(AVATAR, 87, &dmg),
    ));
    let mut thr = plane_id.to_le_bytes().to_vec();
    thr.push(1);
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        13.0,
        &method_call(AVATAR, 62, &thr),
    ));
    let mut con = plane_id.to_le_bytes().to_vec();
    con.push(20);
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        14.0,
        &method_call(AVATAR, 149, &con),
    ));
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        15.0,
        &method_call(AVATAR, 68, &con),
    ));
    let mut death = plane_id.to_le_bytes().to_vec();
    death.push(2u8); // two dead planes
    death.extend_from_slice(&[1u8, 3]);
    death.push(1); // reason
    death.extend_from_slice(&631880i64.to_le_bytes());
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        16.0,
        &method_call(AVATAR, 147, &death),
    ));
    let mut note = plane_id.to_le_bytes().to_vec();
    note.push(2);
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        17.0,
        &method_call(AVATAR, 61, &note),
    ));
    let mut deact = plane_id.to_le_bytes().to_vec();
    deact.push(5);
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        18.0,
        &method_call(AVATAR, 59, &deact),
    ));
    // The scope guard: the SAME numeric id (84) fired on a VEHICLE entity
    // must not decode — other entity types carry these ids with different
    // payloads (E27 probe evidence).
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        19.0,
        &method_call(VEHICLE, 84, &health),
    ));

    let profile = LayoutProfile {
        methods: Some(method_ids_for_version(Some("15,8,0,13187581"))),
        ..profile_for(false)
    };
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        None,
    );
    assert_eq!(decoded.squadron_health.len(), 1);
    assert_eq!(decoded.squadron_health[0].plane_id, plane_id);
    assert!((decoded.squadron_health[0].hp - 0.5).abs() < 1e-6);
    assert_eq!(decoded.squadron_planes_health.len(), 1);
    assert_eq!(
        decoded.squadron_planes_health[0].packed,
        0xABCD_EF01_2345_6789
    );
    assert_eq!(decoded.squadron_damage.len(), 1);
    assert!((decoded.squadron_damage[0].damage - 99.25).abs() < 1e-3);
    assert_eq!(decoded.squadron_throttle.len(), 1);
    assert_eq!(decoded.squadron_throttle[0].mode, 1);
    assert_eq!(decoded.squadron_consumables.len(), 2);
    assert_eq!(
        decoded.squadron_consumables[0].kind,
        wowsp_tauri_shared::SquadronConsumableKind::Used
    );
    assert_eq!(
        decoded.squadron_consumables[1].kind,
        wowsp_tauri_shared::SquadronConsumableKind::StopWorking
    );
    // E27d: the WG walk normalizes the raw byte 20 (this fixture's payload)
    // through the WG table — healForsage on both lifecycle halves, with the
    // raw byte preserved next to it.
    assert_eq!(decoded.squadron_consumables[0].consumable_type, 20);
    assert_eq!(
        decoded.squadron_consumables[0].semantic,
        wowsp_tauri_shared::SquadronConsumableType::HealForsage
    );
    assert_eq!(decoded.squadron_consumables[1].consumable_type, 20);
    assert_eq!(
        decoded.squadron_consumables[1].semantic,
        wowsp_tauri_shared::SquadronConsumableType::HealForsage
    );
    assert_eq!(decoded.plane_deaths.len(), 1);
    assert_eq!(decoded.plane_deaths[0].dead_indexes, vec![1, 3]);
    assert_eq!(decoded.plane_deaths[0].attacker_id, 631880);
    assert_eq!(decoded.squadron_notifies.len(), 1);
    assert_eq!(decoded.squadron_notifies[0].notify, 2);
    assert_eq!(decoded.squadron_deactivations.len(), 1);
    assert_eq!(decoded.squadron_deactivations[0].reason, 5);

    // No method table (pre-0.11.6 replays): every stream stays empty even
    // though the raw calls flowed through the histogram.
    let off = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile_for(false),
        None,
    );
    assert!(off.squadron_health.is_empty());
    assert!(off.squadron_planes_health.is_empty());
    assert!(off.squadron_damage.is_empty());
    assert!(off.squadron_throttle.is_empty());
    assert!(off.squadron_consumables.is_empty());
    assert!(off.plane_deaths.is_empty());
    assert!(off.squadron_notifies.is_empty());
    assert!(off.squadron_deactivations.is_empty());
    assert_eq!(off.method_histogram.len(), decoded.method_histogram.len());
}

/// E27d walk-level fork fixture: the SAME nine-byte payload dispatched
/// through the LESTA method table (consumableUsed=69 / stopWorking=71, E27c)
/// under a Lesta profile normalizes via the LESTA enum table — byte 23
/// (REGENERATE_HEALTH, a WG-forbidden id) becomes RegenerateHealth while the
/// raw byte survives next to it, proving `LayoutProfile::lesta` threads
/// from the walk into the decoder and the branch tables diverge as intended.
#[test]
fn lesta_walk_normalizes_squadron_consumable_enum() {
    fn frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&time.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    fn entity_create(eid: i32, etype: i16) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&etype.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&[0u8; 24]);
        p
    }
    fn method_call(eid: i32, mid: i32, args: &[u8]) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&mid.to_le_bytes());
        p.extend_from_slice(&(args.len() as u32).to_le_bytes());
        p.extend_from_slice(args);
        p
    }
    const AVATAR: i32 = 710;
    let plane_id: u64 = 631874 | (11 << 32);
    let mut con23 = plane_id.to_le_bytes().to_vec();
    con23.push(23u8); // Lesta CONSUMABLE_REGENERATE_HEALTH; WG never observed
    let mut con21 = plane_id.to_le_bytes().to_vec();
    con21.push(21u8); // Lesta CONSUMABLE_HEAL_FORSAGE
    let mut stream = Vec::new();
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(AVATAR, ENTITY_TYPE_AVATAR),
    ));
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        20.0,
        &method_call(AVATAR, 69, &con23), // Lesta consumableUsed
    ));
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        25.0,
        &method_call(AVATAR, 71, &con21), // Lesta stopWorking
    ));
    let profile = LayoutProfile {
        methods: Some(&crate::method_tables_lesta::LESTA_METHOD_IDS),
        ..profile_for(true)
    };
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        None,
    );
    assert_eq!(decoded.squadron_consumables.len(), 2);
    let (used, stop) = (
        &decoded.squadron_consumables[0],
        &decoded.squadron_consumables[1],
    );
    assert_eq!(used.consumable_type, 23);
    assert_eq!(
        used.semantic,
        wowsp_tauri_shared::SquadronConsumableType::RegenerateHealth
    );
    assert_eq!(used.kind, wowsp_tauri_shared::SquadronConsumableKind::Used);
    assert_eq!(stop.consumable_type, 21);
    assert_eq!(
        stop.semantic,
        wowsp_tauri_shared::SquadronConsumableType::HealForsage
    );
    assert_eq!(
        stop.kind,
        wowsp_tauri_shared::SquadronConsumableKind::StopWorking
    );
    // The same frames under a WG profile decode NOTHING — the Lesta ids 69/71
    // match no WG method pin, so no wrong-table normalization can happen.
    let wg = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &LayoutProfile {
            methods: Some(method_ids_for_version(Some("15,8,0,13187581"))),
            ..profile_for(false)
        },
        None,
    );
    assert!(wg.squadron_consumables.is_empty());
}

/// receive_wardAdded: both arg layouts (37 bytes pre-13.2.0, +wardType
/// after) decode the patrol centre, radius and owner.
#[test]
fn decodes_ward_added_both_layouts() {
    let mut args = Vec::new();
    args.extend_from_slice(&(631874u64 | (5 << 32)).to_le_bytes()); // squadronId
    args.extend_from_slice(&(-320.5f32).to_le_bytes()); // pos.x
    args.extend_from_slice(&25.0f32.to_le_bytes()); // pos.y
    args.extend_from_slice(&480.25f32.to_le_bytes()); // pos.z
    args.extend_from_slice(&3.0f32.to_le_bytes()); // time
    args.extend_from_slice(&420.0f32.to_le_bytes()); // radius
    args.push(1u8); // teamId
    args.extend_from_slice(&631874u64.to_le_bytes()); // ownerId
    // Pre-13.2.0: exactly 37 bytes.
    let w = decode_ward_added(60.0, &args, false).expect("must parse");
    assert_eq!(w.squadron_id, 631874 | (5 << 32));
    assert_eq!(w.owner_id, 631874);
    assert_eq!(w.team_id, 1);
    assert!((w.x + 320.5).abs() < 1e-3);
    assert!((w.z - 480.25).abs() < 1e-3);
    assert!((w.radius - 420.0).abs() < 1e-3);
    assert_eq!(w.ward_type, 0);
    // 13.2.0+: trailing wardType byte.
    let mut with_type = args.clone();
    with_type.push(2u8);
    let w2 = decode_ward_added(61.0, &with_type, true).expect("must parse");
    assert_eq!(w2.ward_type, 2);
    assert!((w2.radius - 420.0).abs() < 1e-3);
    // Short payloads are rejected under both layouts.
    assert!(decode_ward_added(0.0, &args[..30], false).is_none());
    assert!(decode_ward_added(0.0, &with_type[..37], true).is_none());
}

/// receiveShotKills: packs flatten into per-kill events; the nullable
/// ballistics dict (12.7.0+) is skipped whole so multi-kill packs stay in
/// sync.
#[test]
fn decodes_shot_kills_packs() {
    let mut args = Vec::new();
    args.push(1u8); // 1 pack
    args.extend_from_slice(&631854i32.to_le_bytes()); // ownerID
    args.push(3u8); // hitType
    args.push(2u8); // 2 kills
    for (i, shot) in [41u16, 42].into_iter().enumerate() {
        args.extend_from_slice(&(300.0 + i as f32).to_le_bytes()); // pos.x
        args.extend_from_slice(&1.0f32.to_le_bytes()); // pos.y
        args.extend_from_slice(&(-275.0f32).to_le_bytes()); // pos.z
        args.extend_from_slice(&shot.to_le_bytes()); // shotID
        args.push(1u8); // ballistics present
        args.extend_from_slice(&[0u8; 29]); // TERMINAL_BALLISTICS_INFO body
    }
    let kills = decode_shot_kills(101.5, &args, true);
    assert_eq!(kills.len(), 2);
    assert_eq!(kills[0].owner_id, 631854);
    assert_eq!(kills[0].hit_type, 3);
    assert_eq!(kills[0].shot_id, 41);
    assert!((kills[1].x - 301.0).abs() < 1e-3);
    // Pre-12.7.0: no ballistics bytes at all.
    let mut legacy = Vec::new();
    legacy.push(1u8);
    legacy.extend_from_slice(&631854i32.to_le_bytes());
    legacy.push(0u8);
    legacy.push(1u8);
    legacy.extend_from_slice(&10.0f32.to_le_bytes());
    legacy.extend_from_slice(&0.0f32.to_le_bytes());
    legacy.extend_from_slice(&20.0f32.to_le_bytes());
    legacy.extend_from_slice(&7u16.to_le_bytes());
    let legacy_kills = decode_shot_kills(50.0, &legacy, false);
    assert_eq!(legacy_kills.len(), 1);
    assert_eq!(legacy_kills[0].shot_id, 7);
    assert!((legacy_kills[0].z - 20.0).abs() < 1e-3);
}

/// onChatMessage: `i32 playerId, STRING namespace, STRING message, STRING
/// unk`. The samples are byte-for-byte the two 15.8.0 captures the decoder
/// was written against (ASCII and CJK bodies, empty `unk`).
#[test]
fn decodes_chat_message_wire_shape() {
    // 537555508 (roster "Nutthakun_Jiamsri") "battle_team" "SRY" ""
    let ascii = hex_literal(&"34720a200b626174746c655f7465616d03535259 00".replace(' ', ""));
    let msg = decode_chat_message(103.6, &ascii).expect("must parse");
    assert_eq!(msg.player_id, 537555508);
    assert_eq!(msg.namespace, "battle_team");
    assert_eq!(msg.message, "SRY");
    assert!((msg.time - 103.6).abs() < 1e-3);
    // 537685747 (roster "wuheshido") "battle_team" "输了" "" — the u8
    // length prefix counts bytes, so the CJK body is 6 bytes, not 2 chars.
    let cjk = hex_literal(&"f36e0c200b626174746c655f7465616d06e8be93e4ba86 00".replace(' ', ""));
    let msg = decode_chat_message(942.4, &cjk).expect("must parse");
    assert_eq!(msg.player_id, 537685747);
    assert_eq!(msg.message, "输了");
    // Truncated payloads are skipped, never fatal.
    assert!(decode_chat_message(0.0, &[]).is_none());
    assert!(decode_chat_message(0.0, &ascii[..ascii.len() - 1]).is_none());
    assert!(decode_chat_message(0.0, &ascii[..8]).is_none());
    // A declared length running past the payload aborts the parse.
    let mut overrun = ascii.clone();
    overrun[4] = 0xff;
    assert!(decode_chat_message(0.0, &overrun).is_none());
}

/// Wire strings escape past 254 bytes via `0xff` and a 24-bit length; the
/// third length byte is 0 for every body under 64 KiB.
#[test]
fn chat_message_supports_long_escape() {
    let body = vec![b'x'; 300];
    let mut args = Vec::new();
    args.extend_from_slice(&7i32.to_le_bytes()); // playerId
    args.push(0xff);
    args.extend_from_slice(&(body.len() as u16).to_le_bytes());
    args.push(0u8); // the 24-bit length's zero high byte
    args.extend_from_slice(&body);
    args.push(3u8);
    args.extend_from_slice(b"abc");
    args.push(0u8);
    let msg = decode_chat_message(1.0, &args).expect("must parse");
    assert_eq!(msg.namespace.len(), 300);
    assert_eq!(msg.message, "abc");
}

/// A body past 64 KiB carries its length in all three bytes. The wire has
/// never shown one (the corpus tops out at 27 918 bytes), so this pins the
/// shared reader end to end rather than an observation.
#[test]
fn chat_message_escape_length_spans_24_bits() {
    let body = vec![b'y'; 0x1_0002];
    let mut args = Vec::new();
    args.extend_from_slice(&7i32.to_le_bytes()); // playerId
    args.push(0xff);
    args.extend_from_slice(&(body.len() as u32).to_le_bytes()[..3]);
    args.extend_from_slice(&body);
    args.push(3u8);
    args.extend_from_slice(b"abc");
    args.push(0u8);
    let msg = decode_chat_message(1.0, &args).expect("must parse");
    assert_eq!(msg.namespace.len(), 0x1_0002);
    assert_eq!(msg.message, "abc");
}

/// onAchievementEarned: `i32 playerId, u32 achievementId` — sample bytes
/// from the 15.8.0 capture, whose id matches the battle-results
/// achievements list of the same replay.
#[test]
fn decodes_achievement_event() {
    let args = hex_literal("99ea0a20b0e3f2fe");
    let a = decode_achievement(237.3, &args).expect("must parse");
    assert_eq!(a.player_id, 537586329);
    assert_eq!(a.achievement_id, 4277330864);
    assert!((a.time - 237.3).abs() < 1e-3);
    assert!(decode_achievement(0.0, &args[..7]).is_none());
    assert!(decode_achievement(0.0, &[]).is_none());
}

/// receiveTorpedoDirection: fixed 39-byte layout decodes owner/shot/pos.
#[test]
fn decodes_torpedo_direction() {
    let mut args = Vec::new();
    args.extend_from_slice(&631866i32.to_le_bytes());
    args.extend_from_slice(&11u16.to_le_bytes());
    args.extend_from_slice(&(-100.5f32).to_le_bytes());
    args.extend_from_slice(&(-2.0f32).to_le_bytes());
    args.extend_from_slice(&300.0f32.to_le_bytes());
    for v in [0.8f32, 6.0, 1.1, 0.5, 0.2] {
        args.extend_from_slice(&v.to_le_bytes());
    }
    args.push(1u8);
    let steers = decode_torpedo_directions(200.0, &args);
    assert_eq!(steers.len(), 1);
    assert_eq!(steers[0].owner_id, 631866);
    assert_eq!(steers[0].shot_id, 11);
    assert!((steers[0].target_yaw - 0.8).abs() < 1e-4);
    // Truncated payloads (below the decoded head fields) yield nothing.
    assert!(decode_torpedo_directions(0.0, &args[..15]).is_empty());
}

/// receiveDamageStat: the exact wire shape a 15.8 capture sends — BLOB
/// length prefix + pickle-proto-2 dict built as EMPTY_DICT, then per pair
/// TUPLE2(weapon, category) + EMPTY_LIST + MARK + [BININT1 count,
/// BINFLOAT total] + APPENDS + SETITEM. Byte-for-byte the first packet of
/// the reference Lexington replay ({(28, 0): [4, 2640.0]} at t=100.75).
#[test]
fn decodes_damage_stat_pickle() {
    let pickle: Vec<u8> = vec![
        0x80, 0x02, // PROTO 2
        0x7d, // EMPTY_DICT
        0x71, 0x01, // BINPUT 1
        0x4b, 0x1c, // BININT1 28 (RocketHe)
        0x4b, 0x00, // BININT1 0 (enemy)
        0x86, // TUPLE2
        0x71, 0x02, // BINPUT 2
        0x5d, // EMPTY_LIST
        0x71, 0x03, // BINPUT 3
        0x28, // MARK
        0x4b, 0x04, // BININT1 4 (count)
        0x47, 0x40, 0xa4, 0xa0, 0x00, 0x00, 0x00, 0x00, 0x00, // BINFLOAT 2640.0 (BE)
        0x65, // APPENDS
        0x73, // SETITEM
        0x2e, // STOP
    ];
    let mut args = vec![pickle.len() as u8];
    args.extend_from_slice(&pickle);
    let out = decode_damage_stat(100.75, &args);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].weapon, 28);
    assert_eq!(out[0].category, 0);
    assert_eq!(out[0].count, 4);
    assert!((out[0].total - 2640.0).abs() < 1e-9);
    assert!((out[0].time - 100.75).abs() < 1e-6);
}

/// receiveDamageStat variants: multiple pairs per dict (SETITEMS batch
/// form), integer totals (spotting damage arrives as int), BININT/BININT2
/// encodings, and tolerance — truncated blob or non-dict payload yields
/// an empty vec instead of panicking.
#[test]
fn decodes_damage_stat_variants() {
    // {(1, 0): [9, 4321.5], (17, 2): [3, 0]} via the SETITEMS batch form:
    // EMPTY_DICT, MARK, then alternating key/value pairs, SETITEMS.
    let mut pickle = vec![0x80u8, 0x02, 0x7d, 0x71, 0x01, 0x28];
    // Key 1: (weapon 1 via BININT, category 0 via BININT1).
    pickle.extend_from_slice(&[0x4a]);
    pickle.extend_from_slice(&1i32.to_le_bytes());
    pickle.extend_from_slice(&[0x4b, 0x00, 0x86]);
    // Value 1: EMPTY_LIST + MARK + count 9 (BININT2) + total 4321.5.
    pickle.extend_from_slice(&[0x5d, 0x28]);
    pickle.extend_from_slice(&[0x4d]);
    pickle.extend_from_slice(&9u16.to_le_bytes());
    pickle.extend_from_slice(&[0x47]);
    pickle.extend_from_slice(&4321.5f64.to_be_bytes());
    pickle.extend_from_slice(&[0x65]);
    // Key 2: (weapon 17 via BININT1, category 2 via BININT1).
    pickle.extend_from_slice(&[0x4b, 0x11, 0x4b, 0x02, 0x86]);
    // Value 2: total as integer 0 (LONG1) — the spotting-damage shape.
    pickle.extend_from_slice(&[0x5d, 0x28, 0x4b, 0x03, 0x8a, 0x01, 0x00, 0x65]);
    pickle.extend_from_slice(&[0x75, 0x2e]); // SETITEMS + STOP
    let mut args = vec![pickle.len() as u8];
    args.extend_from_slice(&pickle);
    let out = decode_damage_stat(500.0, &args);
    assert_eq!(out.len(), 2);
    assert_eq!(out[0].weapon, 1);
    assert_eq!(out[0].count, 9);
    assert!((out[0].total - 4321.5).abs() < 1e-9);
    assert_eq!(out[1].weapon, 17);
    assert_eq!(out[1].category, 2);
    assert_eq!(out[1].total, 0.0);
    // Tolerance: bad length prefix / non-dict / empty args → empty.
    assert!(decode_damage_stat(0.0, &[64, 0x80]).is_empty());
    assert!(decode_damage_stat(0.0, &[2, 0x4b, 0x01]).is_empty());
    assert!(decode_damage_stat(0.0, &[]).is_empty());
}

/// The radius scan takes the FIRST integral f32 in 20..700. The state
/// stream of a domination zone packs three integral floats at stable
/// offsets on current clients (verified across 30 replays / 6 maps on
/// 15.8): per-zone radius first (~18), a mode-wide 40 constant (~98),
/// a flag 1 (~102) — the old last-candidate rule grabbed the 40 and
/// drew every ring ~2.5× too small. Bytes below mirror that shape.
#[test]
fn scans_state_for_zone_radius() {
    let mut state = vec![0u8; 106];
    state[18..22].copy_from_slice(&120.0f32.to_le_bytes());
    state[98..102].copy_from_slice(&40.0f32.to_le_bytes());
    state[102..106].copy_from_slice(&1.0f32.to_le_bytes());
    let r = scan_state_for_radius(&state).expect("radius present");
    assert!((r - 120.0).abs() < 0.01, "first candidate wins, got {r}");
    // A different zone on the same map carries its own radius.
    state[18..22].copy_from_slice(&100.0f32.to_le_bytes());
    assert!((scan_state_for_radius(&state).unwrap() - 100.0).abs() < 0.01);
    // Out-of-range leading values are skipped; only the flag 1.0 left
    // (below the 20 m floor) yields no radius at all.
    state[18..22].copy_from_slice(&0.5f32.to_le_bytes());
    state[98..102].copy_from_slice(&[0; 4]);
    assert!(scan_state_for_radius(&state).is_none());
}

/// The control-point scan reads the 0-based point index off the
/// `controlPoint` component tail (`<type> 00 <index>`) WITHOUT hard-coding
/// either drifting byte: not the ControlPointType byte, and (since the
/// 37_Ridge defect) not componentsState's exposed property index either.
/// The first two full states are pasted straight from a 15.8 58_RidgeNew
/// domination_2point capture — the mode packs type 5 where the classic
/// layouts pack 1, so the old type-anchored signature matched NOTHING and
/// every 2-cap point vanished from the map (each side's pre-owned home point
/// is the one that goes fully stream-silent). The third state swaps in the
/// verbatim 47_Sleeping_Giant domination_4point tail (type 1, index 2) to
/// pin the classic shape. The 14.5.0 property-index drift has its own
/// regression test below (`scans_state_for_control_point_on_14_5_layout`).
#[test]
fn scans_state_for_control_point() {
    // 58_RidgeNew eid 20040 — enemy home point, index 0 (A).
    let state = hex_literal(
        "690000000c0000010902000301040000000500003443060000000007000000\
         0000000000082346363546303242342e34413136444541442e373831463741\
         39322e364535343136373809000a01b0c7e5ffffffffff050000010000000\
         0ff00000101000034430000803f0b0100",
    );
    assert_eq!(scan_state_for_control_point(&state), Some(0));

    // 58_RidgeNew eid 20039 — our pre-owned home point, index 1 (B).
    let state = hex_literal(
        "690000000c0001010902000301040000000500003443060000000007000000\
         0000000000082342363742424532432e34333845324231462e363743353932\
         38322e413731464543433309000a01b0c7e5ffffffffff050001010000000\
         0ff00000101000034430000803f0b0100",
    );
    assert_eq!(scan_state_for_control_point(&state), Some(1));

    // 47_Sleeping_Giant domination_4point — ControlPointType 1, index 2
    // (leading bytes mirror the RidgeNew capture; the tail from the buoy
    // constant on is verbatim).
    let state = hex_literal(
        "690000000c0000010902000301040000000500003443060000000007000000\
         0000000000082346363546303242342e34413136444541442e373831463741\
         39322e364535343136373809000a01b0c7e5ffffffffff010002010000000\
         0ff00000101000070420000803f0b0100",
    );
    assert_eq!(scan_state_for_control_point(&state), Some(2));

    // A strike/event zone: componentsState stays empty (`0a 00`) and its
    // separate constant (b0 c7 8d ff) must not match — pasted from the
    // same capture's eid 270980 tail.
    let strike = hex_literal("323032332e353909014544594145445941b0c78dff0a00000b0100");
    assert_eq!(scan_state_for_control_point(&strike), None);

    // A buoy-constant lookalike with a NON-ZERO timer-name length yields
    // nothing (the name byte is 0 on every real domination point). The
    // anchor is the invariant `01 b0 c7 e5 ff…` core, so this state starts
    // right at it (no property-index byte in front).
    let mut bogus = vec![0u8; 24];
    bogus[..9].copy_from_slice(&[0x01, 0xb0, 0xc7, 0xe5, 0xff, 0xff, 0xff, 0xff, 0xff]);
    bogus[9] = 0x01; // ControlPointType slot
    bogus[10] = 0x07; // non-zero timer-name length
    bogus[11] = 0x01;
    assert_eq!(scan_state_for_control_point(&bogus), None);
    // An oversized index byte is rejected the same way.
    bogus[10] = 0x00;
    bogus[11] = 0x40;
    assert_eq!(scan_state_for_control_point(&bogus), None);
    // Truncated tail (no room for `<type> 00 <index>`) yields nothing.
    let mut short = bogus;
    short.truncate(11);
    assert_eq!(scan_state_for_control_point(&short), None);
    // A lookalike ahead of the real component must not shadow it: the scan
    // takes the first occurrence that passes BOTH structural gates.
    let mut shadowed = vec![0x01, 0xb0, 0xc7, 0xe5, 0xff, 0xff, 0xff, 0xff, 0xff];
    shadowed.extend_from_slice(&[0x05, 0x07, 0x09]); // bad separator
    shadowed.extend_from_slice(&[0x08, 0x01, 0xb0, 0xc7, 0xe5, 0xff, 0xff, 0xff, 0xff, 0xff]);
    shadowed.extend_from_slice(&[0x05, 0x00, 0x02]);
    assert_eq!(scan_state_for_control_point(&shadowed), Some(2));
}

/// Regression for the user defect: a 14.5.0 37_Ridge (symmetric 2-cap
/// domination) replay rendered ONLY cap A. The 14.5.0 client's
/// InteractiveZone def carries two fewer exposed properties before
/// `componentsState` than the 15.8 one, so the packed component starts with
/// 0x08, not the 0x0a the former signature hard-coded — both zones came
/// back `None`, and zone B (its pre-owned home point is never contested,
/// so it has ZERO ownership/progress traffic) had no other qualifier left.
/// Both states are VERBATIM from that replay's EntityCreate frames:
/// eid 573670 = index 0/A at z=+375 owned by team 0, eid 573669 = index
/// 1/B at z=-375 owned by team 1 (mode layout domination_2point, ring
/// 180 m, ControlPointType 5).
#[test]
fn scans_state_for_control_point_on_14_5_layout() {
    // eid 573670 — index 0 (A).
    let state = hex_literal(
        "650000000a000001090200030000000400003443050000000006000000000000000007\
         2346363546303242342e34413136444541442e37383146374139322e36453534313637\
         380801b0c7e5ffffffffff0500000100000000ff00000101000034430000803f090100",
    );
    assert_eq!(scan_state_for_control_point(&state), Some(0));

    // eid 573669 — index 1 (B). Byte-for-byte identical except the point
    // index and the zone's own team/ID string.
    let state = hex_literal(
        "650000000a000101090200030000000400003443050000000006000000000000000007\
         2342363742424532432e34333845324231462e36374335393238322e41373146454343\
         330801b0c7e5ffffffffff0500010100000000ff00000101000034430000803f090100",
    );
    assert_eq!(scan_state_for_control_point(&state), Some(1));
}

/// End-to-end through the create parser — the exact drop site of the
/// 37_Ridge defect. Both 14.5.0 InteractiveZone creates must surface
/// `control_point_index` + `initial_team`; B has no other qualifier in the
/// whole replay (no capSamples), so a `None` here is precisely what
/// removed it from the map.
#[test]
fn parses_14_5_zone_create_control_point_index() {
    /// 38-byte EntityCreate header + the zone's state stream.
    fn zone_create(entity_id: i32, z: f32, state: &[u8]) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&entity_id.to_le_bytes());
        p.extend_from_slice(&14i16.to_le_bytes()); // InteractiveZone
        p.extend_from_slice(&0i32.to_le_bytes()); // vehicle_id
        p.extend_from_slice(&0i32.to_le_bytes()); // space_id
        p.extend_from_slice(&100.0f32.to_le_bytes()); // x
        p.extend_from_slice(&0.0f32.to_le_bytes()); // y
        p.extend_from_slice(&z.to_le_bytes());
        p.extend_from_slice(&[0u8; 12]); // direction
        p.extend_from_slice(state);
        p
    }
    let a_state = hex_literal(
        "650000000a000001090200030000000400003443050000000006000000000000000007\
         2346363546303242342e34413136444541442e37383146374139322e36453534313637\
         380801b0c7e5ffffffffff0500000100000000ff00000101000034430000803f090100",
    );
    let b_state = hex_literal(
        "650000000a000101090200030000000400003443050000000006000000000000000007\
         2342363742424532432e34333845324231462e36374335393238322e41373146454343\
         330801b0c7e5ffffffffff0500010100000000ff00000101000034430000803f090100",
    );
    let a = parse_entity_create(&zone_create(573670, 375.0, &a_state), 0.0, 14)
        .expect("zone A parses")
        .clone_into_kind();
    assert_eq!(a.entity_type, 14);
    assert_eq!(a.control_point_index, Some(0));
    assert_eq!(a.initial_team, Some(0));
    assert_eq!(a.radius, Some(180.0));
    let b = parse_entity_create(&zone_create(573669, -375.0, &b_state), 0.0, 14)
        .expect("zone B parses")
        .clone_into_kind();
    assert_eq!(b.control_point_index, Some(1));
    assert_eq!(b.initial_team, Some(1));
    // The two caps sit symmetrically about the map centre, one home each.
    assert_eq!((a.initial_x, a.initial_z), (100.0, 375.0));
    assert_eq!((b.initial_x, b.initial_z), (100.0, -375.0));
}

// ── Global weather (NestedPropertyUpdate 0x23) ─────────────────────────────

/// The weather-id shape gate accepts every known GlobalWeather id (all 35
/// entries of a 15.8 dump share it; nine samples here span the 0xFD/0xFE/
/// 0xFF top bytes) and rejects ship ids / off-by-one neighbours.
#[test]
fn global_weather_param_shape_gate() {
    for id in [
        4293183408u32, // PCOW001_Sunny
        4288989104,    // PCOW005_Evening
        4283746224,    // PCOW010_Rain_Logic (cyclone)
        4282697648,    // PCOW011_Night
        4286891952,    // PCOW007_Dull
        4287940528,    // PCOW006_Storm_Logic
        4284794800,    // PCOW009_Snowstorm_Logic
        4269066160,    // PCOW024_Rain_Logic_12km
        4268017584,    // PCOW025_Storm_Logic_12km
    ] {
        assert!(is_global_weather_param(id), "id {id} must pass the gate");
    }
    // A ship GameParams id and a weather id minus one never share the shape.
    assert!(!is_global_weather_param(3660461904));
    assert!(!is_global_weather_param(4283746223));
}

/// "item" SetKey blobs (16 bytes) decode as transitions. Every sample is a
/// byte-for-byte capture from a 15.8 cyclone replay: the battle-start
/// same-weather window, the Evening → Rain_Logic (cyclone) blend, the
/// mid-cyclone re-assertion, the lift blend and the post-battle tail.
#[test]
fn decodes_weather_transition_blobs() {
    let item = hex_literal("bcb48001b0c7a4ffb0c7a4ff0000a401");
    match parse_weather_nested(&item) {
        Some(WeatherSignal::Transition {
            from_param,
            to_param,
            start_time,
            end_time,
        }) => {
            assert_eq!(from_param, 4288989104); // PCOW005_Evening
            assert_eq!(to_param, 4288989104);
            assert!((start_time - 0.0).abs() < 1e-3);
            assert!((end_time - 420.0).abs() < 1e-3);
        },
        other => panic!("expected a transition, got {other:?}"),
    }
    let blend = hex_literal("bcb48001b0c7a4ffb0c754ffa5011d02");
    match parse_weather_nested(&blend) {
        Some(WeatherSignal::Transition {
            from_param,
            to_param,
            start_time,
            end_time,
        }) => {
            assert_eq!(from_param, 4288989104); // PCOW005_Evening
            assert_eq!(to_param, 4283746224); // PCOW010_Rain_Logic
            assert!((start_time - 421.0).abs() < 1e-3);
            assert!((end_time - 541.0).abs() < 1e-3);
        },
        other => panic!("expected a transition, got {other:?}"),
    }
    // The trailing window: Evening→Evening over 972..6972 — the server
    // schedules the post-battle weather past the 1200 s match cap, so the
    // scan horizon is 7200 s, not 3600.
    let tail = hex_literal("bcb48001b0c7a4ffb0c7a4ffcc033c1b");
    match parse_weather_nested(&tail) {
        Some(WeatherSignal::Transition {
            from_param,
            to_param,
            start_time,
            end_time,
        }) => {
            assert_eq!(from_param, 4288989104);
            assert_eq!(to_param, 4288989104);
            assert!((start_time - 972.0).abs() < 1e-3);
            assert!((end_time - 6972.0).abs() < 1e-3);
        },
        other => panic!("expected a transition, got {other:?}"),
    }
    // Mid-cyclone re-assertion (Rain→Rain 542..849) and the lift blend
    // (Rain→Evening 851..971) from the same capture — the re-assertion is
    // what the frontend must treat as "no change" while the cyclone holds.
    let reassert = hex_literal("bcb48001b0c754ffb0c754ff1e025103");
    match parse_weather_nested(&reassert) {
        Some(WeatherSignal::Transition {
            from_param,
            to_param,
            start_time,
            end_time,
        }) => {
            assert_eq!((from_param, to_param), (4283746224, 4283746224));
            assert!((start_time - 542.0).abs() < 1e-3);
            assert!((end_time - 849.0).abs() < 1e-3);
        },
        other => panic!("expected a transition, got {other:?}"),
    }
    let lift = hex_literal("bcb48001b0c754ffb0c7a4ff5303cb03");
    match parse_weather_nested(&lift) {
        Some(WeatherSignal::Transition {
            from_param,
            to_param,
            start_time,
            end_time,
        }) => {
            assert_eq!(from_param, 4283746224); // PCOW010_Rain_Logic
            assert_eq!(to_param, 4288989104); // PCOW005_Evening
            assert!((start_time - 851.0).abs() < 1e-3);
            assert!((end_time - 971.0).abs() < 1e-3);
        },
        other => panic!("expected a transition, got {other:?}"),
    }
}

/// "notification" SetKey blobs (10 bytes) decode as warnings — the two
/// announcements from the same 15.8 replay: the cyclone arrives at 420 s,
/// the lift back to Evening at 849 s.
#[test]
fn decodes_weather_notification_blobs() {
    let rain = hex_literal("bcb50001b0c754ffa401");
    match parse_weather_nested(&rain) {
        Some(WeatherSignal::Notification { param, at_time }) => {
            assert_eq!(param, 4283746224); // PCOW010_Rain_Logic
            assert!((at_time - 420.0).abs() < 1e-3);
        },
        other => panic!("expected a notification, got {other:?}"),
    }
    let evening = hex_literal("bcb50001b0c7a4ff5103");
    match parse_weather_nested(&evening) {
        Some(WeatherSignal::Notification { param, at_time }) => {
            assert_eq!(param, 4288989104); // PCOW005_Evening
            assert!((at_time - 849.0).abs() < 1e-3);
        },
        other => panic!("expected a notification, got {other:?}"),
    }
}

/// Non-weather nested-property blobs never match: short bit-path prefixes
/// from other properties and a 13-byte squadron-position payload all fail
/// the shape gate.
#[test]
fn rejects_non_weather_nested_blobs() {
    assert!(parse_weather_nested(&hex_literal("bcf6902e01")).is_none());
    assert!(parse_weather_nested(&hex_literal("d64001")).is_none());
    // Squadron position: entity/u32-heavy, no weather-shaped id anywhere.
    let squad = hex_literal("c68e6809c40000000049247543");
    assert_eq!(squad.len(), 13);
    assert!(parse_weather_nested(&squad).is_none());
    assert!(parse_weather_nested(&[]).is_none());
}

/// Compress `data` with zlib — the mirror of what the decoder inflates.
fn zlib_compress(data: &[u8]) -> Vec<u8> {
    use std::io::Write as _;
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
    enc.write_all(data).expect("compress");
    enc.finish().expect("finish zlib stream")
}

/// The inflate cap rejects a decompression bomb: ~1 MiB of zeros compresses
/// into a couple of KB, but must not be buffered past the requested cap, and
/// the error names the cap it tripped.
#[test]
fn inflate_cap_rejects_decompression_bomb() {
    let bomb = zlib_compress(&vec![0u8; 1024 * 1024]);
    assert!(
        bomb.len() < 64 * 1024,
        "the bomb's compressed form is tiny (got {} bytes)",
        bomb.len()
    );
    let err = inflate_zlib_with_cap(&bomb, 64 * 1024)
        .expect_err("must trip the cap")
        .to_string();
    assert!(err.contains("65536"), "error names the cap: {err}");
    assert!(
        err.contains("malicious"),
        "error flags corrupt-or-malicious: {err}"
    );
}

/// A legitimate payload under the cap round-trips byte-exact through both the
/// capped primitive and the production wrapper.
#[test]
fn inflate_with_cap_round_trips_small_payload() {
    let payload: Vec<u8> = (0..50_000u32).map(|i| (i % 251) as u8).collect();
    let compressed = zlib_compress(&payload);
    let out = inflate_zlib_with_cap(&compressed, MAX_INFLATED_STREAM_BYTES)
        .expect("inflate under the cap");
    assert_eq!(out, payload);
    assert_eq!(inflate_zlib(&compressed).expect("wrapper"), payload);
}

// ── Arena state (onArenaStateReceived) ────────────────────────────────────

/// A value the test pickler below can encode.
trait PickleValue {
    fn push_pickle(&self, out: &mut Vec<u8>);
}
impl PickleValue for i64 {
    fn push_pickle(&self, out: &mut Vec<u8>) {
        out.push(0x8a); // LONG1 — 1-byte length + LE two's-complement payload
        out.push(8);
        out.extend_from_slice(&self.to_le_bytes());
    }
}
impl PickleValue for str {
    fn push_pickle(&self, out: &mut Vec<u8>) {
        let raw = self.as_bytes();
        out.push(0x55); // SHORT_BINSTRING — u8 length + raw bytes
        out.push(raw.len() as u8);
        out.extend_from_slice(raw);
    }
}
impl PickleValue for String {
    fn push_pickle(&self, out: &mut Vec<u8>) {
        self.as_str().push_pickle(out);
    }
}
impl PickleValue for f64 {
    fn push_pickle(&self, out: &mut Vec<u8>) {
        out.push(0x47); // BINFLOAT — 8-byte BIG-endian double
        out.extend_from_slice(&self.to_be_bytes());
    }
}

/// A nickname riding BINSTRING 'T' (u32 length) — the 15.9 arena blob's
/// spelling for one player row (the WW2 operation replay, user report
/// 2026-10-26). The parser historically only knew SHORT_BINSTRING 'U'.
struct BinStringValue<'a>(&'a str);

impl PickleValue for BinStringValue<'_> {
    fn push_pickle(&self, out: &mut Vec<u8>) {
        out.push(0x54); // BINSTRING — u32 LE length + raw bytes
        out.extend_from_slice(&(self.0.len() as u32).to_le_bytes());
        out.extend_from_slice(self.0.as_bytes());
    }
}

/// An embedded `CamouflageInfo` OBJECT: GLOBAL 'c' (module\nname\n) + a
/// two-element args tuple + NEWOBJ. The 15.9 player FixedDict fields one of
/// these per row; the identity join never reads it, but the parser must
/// keep the stack balanced through it.
struct CamouflageObject(i64, i64);

impl PickleValue for CamouflageObject {
    fn push_pickle(&self, out: &mut Vec<u8>) {
        out.push(0x63); // GLOBAL — "module\nname\n"
        out.extend_from_slice(b"CamouflageInfo\nCamouflageInfo\n");
        out.push(0x28); // MARK (args tuple)
        out.push(0x49); // INT (text decimal + newline)
        out.extend_from_slice(self.0.to_string().as_bytes());
        out.push(b'\n');
        out.push(0x4b); // BININT1
        out.push(self.1 as u8);
        out.push(0x74); // TUPLE
        out.push(0x81); // NEWOBJ — pop args + class, push the object
    }
}

/// Hand-assemble one arena player FixedDict the way the client pickles it:
/// a list of `(index, value)` tuples (proto-2: EMPTY_LIST + APPEND over
/// TUPLE pairs, nested under the outer roster list's MARK).
fn pickle_player(fields: &[(&i64, &dyn PickleValue)]) -> Vec<u8> {
    let mut out = vec![0x80, 0x02, 0x5d, 0x71, 0x01, 0x28, 0x5d]; // PROTO, list, BINPUT, MARK, inner list
    for field in fields {
        let (idx, value): (&i64, &dyn PickleValue) = *field;
        out.push(0x28); // MARK (tuple)
        out.push(0x4a); // BININT (i32 LE)
        out.extend_from_slice(&(*idx as i32).to_le_bytes());
        value.push_pickle(&mut out);
        out.push(0x74); // TUPLE
        out.push(0x61); // APPEND (single item into the list below)
    }
    out.push(0x2e); // STOP
    out
}

/// Wrap pickled players into the arena blob's outer list.
fn pickle_list(items: &[&[u8]]) -> Vec<u8> {
    let mut out = vec![0x80, 0x02, 0x5d, 0x71, 0x01, 0x28];
    for it in items {
        out.extend_from_slice(&it[6..it.len() - 1]); // strip PROTO+LIST+BINPUT+MARK head and STOP
    }
    out.push(0x65); // APPENDS
    out.push(0x2e); // STOP
    out
}

/// Build an `onArenaStateReceived` args blob: `i64 arenaId, i8
/// teamBuildTypeId, BLOB×3` (BigWorld wire blobs: u8 length, 0xff-escaped to
/// a 24-bit length whose high byte is 0 below 64 KiB).
fn arena_args(players_pickle: &[u8], bots_pickle: &[u8]) -> Vec<u8> {
    fn push_blob(out: &mut Vec<u8>, data: &[u8]) {
        if data.len() < 0xff {
            out.push(data.len() as u8);
        } else {
            out.push(0xff);
            out.extend_from_slice(&(data.len() as u16).to_le_bytes());
            out.push(0); // the 24-bit length's zero high byte
        }
        out.extend_from_slice(data);
    }
    let mut out = Vec::new();
    out.extend_from_slice(&0x1234_5678_9abc_def0i64.to_le_bytes());
    out.push(1); // teamBuildTypeId
    push_blob(&mut out, b""); // preBattlesInfo (empty)
    push_blob(&mut out, players_pickle);
    push_blob(&mut out, bots_pickle);
    out
}

/// `onArenaStateReceived` decode (0.11.11+ player layout): entity id, team,
/// accountDBID, GameParams ship id, max health and name come out of the
/// pair-list FixedDict; bots arrive in the separate blob with their own
/// (0.12.8-shifted) layout.
#[test]
fn decodes_arena_state_players() {
    let (f_avatar, f_id, _f_isbot, f_health, f_name, f_ship, f_params, f_team) =
        (2i64, 11i64, 15i64, 24i64, 25i64, 33i64, 34i64, 36i64);
    let human = pickle_player(&[
        (&f_avatar, &7_710_001i64),
        (&f_id, &601i64),
        (&_f_isbot, &0i64),
        (&f_health, &12_600i64),
        (&f_name, &"langyo".to_string()),
        (&f_ship, &7_561_151i64),
        (&f_params, &4_076_255_216i64),
        (&f_team, &1i64),
    ]);
    // Bot layout (0.12.8+): accountDBID 0, id 10, isBot 13, maxHealth 18,
    // name 19, shipId 23, shipParamsId 24, teamId 26; no avatarId.
    let (b_account, b_id, b_isbot, b_health, b_name, b_ship, b_params, b_team) =
        (0i64, 10i64, 13i64, 18i64, 19i64, 23i64, 24i64, 26i64);
    let bot = pickle_player(&[
        (&b_account, &0i64),
        (&b_id, &5_370_374i64),
        (&b_isbot, &1i64),
        (&b_health, &14_080i64),
        (&b_name, &"provisional_gunner".to_string()),
        (&b_ship, &7_561_099i64),
        (&b_params, &3_542_005_040i64),
        (&b_team, &0i64),
    ]);
    let args = arena_args(&pickle_list(&[&human]), &pickle_list(&[&bot]));
    let players = decode_arena_state(&args, Some((15, 8, 0))).expect("arena state must decode");
    assert_eq!(players.len(), 2);
    let human = players
        .iter()
        .find(|p| p.entity_id == 7_561_151)
        .expect("human entry");
    assert_eq!(human.team_id, 1);
    assert_eq!(human.player_id, 601);
    assert_eq!(human.ship_params_id, 4_076_255_216);
    assert_eq!(human.max_health, 12_600);
    assert_eq!(human.name, "langyo");
    assert_eq!(human.avatar_id, Some(7_710_001));
    assert!(!human.is_bot);
    let bot = players
        .iter()
        .find(|p| p.entity_id == 7_561_099)
        .expect("bot entry");
    assert!(bot.is_bot);
    assert_eq!(bot.team_id, 0);
    assert_eq!(bot.ship_params_id, 3_542_005_040);
    assert_eq!(bot.name, "provisional_gunner");
    assert_eq!(bot.avatar_id, None);
    // Truncated / garbage args never panic, just yield None.
    assert!(decode_arena_state(&args[..9], Some((15, 8, 0))).is_none());
    assert!(decode_arena_state(&[], Some((15, 8, 0))).is_none());
}

/// The division (组队) pair decode (15.9.0 layout era): two members share
/// equal non-zero values in the FixedDict's division slots and surface as
/// `prebattle`; a solo player (slots absent) and a mismatched pair stay 0,
/// and the read is gated OFF below 15.9.0 — the pair's indices were only
/// ever pinned on a 15.9.0 capture, so older layouts must not have their
/// unrelated fields dressed up as division ids.
#[test]
fn decodes_arena_state_division_pairs() {
    // The 15.9.0 human layout (ARENA_PLAYER_FIELDS' newest row): the tail
    // trio sits one slot above the 0.11-era positions.
    let (f_avatar, f_id, f_health, f_name, f_ship, f_params, f_team) =
        (2i64, 11i64, 24i64, 25i64, 34i64, 35i64, 37i64);
    let (d_a, d_b) = (27i64, 29i64);
    let div_id = 672_417_374i64;
    let a_name = "ZundaShake".to_string();
    let b_name = "ayumochi".to_string();
    let solo_name = "langyo".to_string();
    let mismatch_name = "halfdrift".to_string();
    let member_a = pickle_player(&[
        (&f_avatar, &7_561_150i64),
        (&f_id, &601i64),
        (&f_health, &12_600i64),
        (&f_name, &a_name),
        (&f_ship, &7_561_151i64),
        (&f_params, &4_076_255_216i64),
        (&f_team, &1i64),
        (&d_a, &div_id),
        (&d_b, &div_id),
    ]);
    let member_b = pickle_player(&[
        (&f_avatar, &7_561_152i64),
        (&f_id, &602i64),
        (&f_health, &30_200i64),
        (&f_name, &b_name),
        (&f_ship, &7_561_153i64),
        (&f_params, &4_076_255_216i64),
        (&f_team, &1i64),
        (&d_a, &div_id),
        (&d_b, &div_id),
    ]);
    let solo = pickle_player(&[
        (&f_avatar, &7_561_154i64),
        (&f_id, &603i64),
        (&f_health, &17_500i64),
        (&f_name, &solo_name),
        (&f_ship, &7_561_155i64),
        (&f_params, &4_076_255_216i64),
        (&f_team, &1i64),
    ]);
    // A layout whose pair slots DISAGREE reads solo — the equality check is
    // what keeps a half-drifted field from inventing a division.
    let mismatch = pickle_player(&[
        (&f_avatar, &7_561_156i64),
        (&f_id, &604i64),
        (&f_health, &20_000i64),
        (&f_name, &mismatch_name),
        (&f_ship, &7_561_157i64),
        (&f_params, &4_076_255_216i64),
        (&f_team, &1i64),
        (&d_a, &div_id),
        (&d_b, &(div_id + 1)),
    ]);
    let args = arena_args(
        &pickle_list(&[&member_a, &member_b, &solo, &mismatch]),
        &pickle_list(&[]),
    );
    let players =
        decode_arena_state(&args, Some((15, 9, 0))).expect("15.9 arena state must decode");
    let prebattle_of = |name: &str| {
        players
            .iter()
            .find(|p| p.name == name)
            .unwrap_or_else(|| panic!("row {name} missing"))
            .prebattle
    };
    assert_eq!(prebattle_of("ZundaShake"), div_id);
    assert_eq!(prebattle_of("ayumochi"), div_id);
    assert_eq!(prebattle_of("langyo"), 0);
    assert_eq!(prebattle_of("halfdrift"), 0);
    // Below the pinned era the whole read is off: the same blob decodes
    // with the 15.8-era layout (its own shape probes a shifted trio) and
    // every row reads solo.
    let players =
        decode_arena_state(&args, Some((15, 8, 0))).expect("15.8 arena state must decode");
    assert!(players.iter().all(|p| p.prebattle == 0));
}

/// Review M-1 regression: the arena-state method id must be gated on a
/// PARSED version. Without one, the id would come from the newest table
/// while `ArenaFields::for_version(None, _)` decodes with the OLDEST
/// field layout — a plausible-looking but wrong arena roster. The gate
/// holds for both container families (the field layout has no
/// family-specific default).
#[test]
fn arena_state_method_requires_a_parsed_version() {
    // WG, modern pinned version → the table's id rides through.
    let p = build_layout_profile(Some((15, 8, 0)), false, Some("15,8,0,11791718"));
    assert!(p.arena_state_method.is_some_and(|id| id > 0));
    // WG, NO parsed version → the arena decode is skipped entirely.
    let p = build_layout_profile(None, false, None);
    assert!(
        p.arena_state_method.is_none(),
        "no version → newest method id + oldest fields must not mix"
    );
    // The same gate holds for the Lesta family.
    let p = build_layout_profile(None, true, None);
    assert!(p.arena_state_method.is_none());
    let p = build_layout_profile(Some((0, 12, 0)), true, Some("0,12,0,1"));
    assert!(p.arena_state_method.is_some());
    // Pre-table versions keep the whole events surface disabled.
    let p = build_layout_profile(Some((0, 11, 5)), false, Some("0,11,5,1"));
    assert!(p.methods.is_none());
    assert!(p.arena_state_method.is_none());
}

/// Event/asymmetric modes pickle maxHealth as a scaled FLOAT — it must
/// round to the whole number the ship actually sails with (a plain
/// float→int cast truncates and reads 1 HP short of the true total).
#[test]
fn rounds_fractional_arena_max_health() {
    let (f_avatar, f_id, f_health, f_name, f_ship, f_params, f_team) =
        (2i64, 11i64, 24i64, 25i64, 33i64, 34i64, 36i64);
    let scaled = pickle_player(&[
        (&f_avatar, &7_710_009i64),
        (&f_id, &602i64),
        (&f_health, &46_436.8f64),
        (&f_name, &"scaled_bot".to_string()),
        (&f_ship, &7_561_152i64),
        (&f_params, &4_076_255_217i64),
        (&f_team, &0i64),
    ]);
    // A second entry exists only to clear decode_arena_state's "both teams
    // present" guard (a single-entry blob is treated as a misparse).
    let filler = pickle_player(&[
        (&f_avatar, &7_710_010i64),
        (&f_id, &603i64),
        (&f_health, &40_100i64),
        (&f_name, &"other".to_string()),
        (&f_ship, &7_561_153i64),
        (&f_params, &4_076_255_218i64),
        (&f_team, &1i64),
    ]);
    let args = arena_args(&pickle_list(&[&scaled, &filler]), &pickle_list(&[]));
    let players = decode_arena_state(&args, Some((15, 8, 0))).expect("arena state must decode");
    assert_eq!(players.len(), 2);
    let scaled = players
        .iter()
        .find(|p| p.entity_id == 7_561_152)
        .expect("scaled entry");
    assert_eq!(scaled.max_health, 46_437);
}

/// The 15.9 arena blob shape regression (user report 2026-10-26, the WW2
/// operation replay): one player row fields its nickname through BINSTRING
/// 'T' and carries an embedded `CamouflageInfo` OBJECT pair — a GLOBAL +
/// NEWOBJ value the identity join never reads but the parser must survive.
/// Without the BINSTRING arm the pickle parse aborted, the arena state was
/// lost for EVERY 15.9 battle, and the single-team operation map painted
/// its whole scripted enemy fleet ally-green.
#[test]
fn decodes_arena_state_15_9_blob_with_object_and_binstring_fields() {
    let (f_avatar, f_id, f_object, f_health, f_name, f_ship, f_params, f_team) =
        (2i64, 11i64, 3i64, 24i64, 25i64, 34i64, 35i64, 37i64);
    let human = pickle_player(&[
        (&f_avatar, &7_710_009i64),
        (&f_id, &601i64),
        (&f_object, &CamouflageObject(4_291_424_176, 0)),
        (&f_health, &12_600i64),
        (&f_name, &BinStringValue("langyo")),
        (&f_ship, &7_710_010i64),
        (&f_params, &4_076_255_216i64),
        (&f_team, &0i64),
    ]);
    let filler = pickle_player(&[
        (&f_avatar, &7_710_019i64),
        (&f_id, &603i64),
        (&f_object, &CamouflageObject(4_291_424_176, 0)),
        (&f_health, &40_100i64),
        (&f_name, &BinStringValue("other")),
        (&f_ship, &7_710_020i64),
        (&f_params, &4_076_255_218i64),
        (&f_team, &1i64),
    ]);
    let args = arena_args(&pickle_list(&[&human, &filler]), &pickle_list(&[]));
    let players = decode_arena_state(&args, Some((15, 9, 0))).expect("15.9 arena must decode");
    assert_eq!(players.len(), 2);
    let self_row = players
        .iter()
        .find(|p| p.entity_id == 7_710_010)
        .expect("entity row");
    assert_eq!(self_row.name, "langyo");
    assert_eq!(self_row.team_id, 0);
    assert_eq!(self_row.ship_params_id, 4_076_255_216);
    assert_eq!(self_row.avatar_id, Some(7_710_009));
    let other = players
        .iter()
        .find(|p| p.entity_id == 7_710_020)
        .expect("filler row");
    assert_eq!(other.name, "other");
    assert_eq!(other.team_id, 1);
}

/// Diagnostic: the arena's initial player state vs the descriptor roster.
/// Every arena entry that joins the roster by account id must agree on the
/// team (relation 0/1 → the recorder's side, 2+ → the other), and the
/// recorder's avatar must mark exactly one entry `isSelf` — the regression
/// the spawn-side shipId heuristic got wrong (mirror picks sailed onto the
/// wrong team). Run with `WOWSP_TEST_REPLAY=path/to/replay.wowsreplay`.
#[test]
fn dump_arena_state() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("dump_arena_state");
        return;
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    let mut client_version: Option<String> = None;
    let mut roster: std::collections::HashMap<i64, (u32, String)> =
        std::collections::HashMap::new();
    for i in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4;
        let block = &bytes[cur..cur + bl];
        cur += bl;
        if i == 0 {
            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(block) {
                client_version = json
                    .get("clientVersionFromExe")
                    .and_then(|x| x.as_str())
                    .map(str::to_string);
                if let Some(arr) = json.get("vehicles").and_then(|v| v.as_array()) {
                    for v in arr {
                        roster.insert(
                            v.get("id").and_then(|x| x.as_i64()).unwrap_or(0),
                            (
                                v.get("relation").and_then(|x| x.as_i64()).unwrap_or(0) as u32,
                                v.get("name")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                            ),
                        );
                    }
                }
            }
        }
    }
    let decoded = decode_replay(
        &bytes[cur..],
        &std::collections::HashSet::new(),
        client_version.as_deref(),
        false,
    )
    .expect("decode must succeed");
    eprintln!(
        "arena players: {} (client {client_version:?})",
        decoded.arena_players.len()
    );
    if decoded.arena_players.is_empty() {
        eprintln!("(arena state not decoded — version unpinned or shape mismatch)");
        return;
    }
    let self_entries: Vec<_> = decoded.arena_players.iter().filter(|p| p.is_self).collect();
    assert_eq!(self_entries.len(), 1, "exactly one self entry");
    let self_team = self_entries[0].team_id;
    for p in &decoded.arena_players {
        let Some((rel, name)) = roster.get(&p.player_id) else {
            continue;
        };
        let expected_side = if *rel <= 1 { self_team } else { 1 - self_team };
        assert_eq!(
            p.team_id, expected_side,
            "arena team disagrees with roster relation for {name}"
        );
    }
}

fn hex(data: &[u8]) -> String {
    data.iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Diagnostic: dump weather-related signals from a real replay — non-ship
/// EntityCreates (BattleLogic / InteractiveZone), nested-property packets on
/// them, 0x2a movement streams for non-ship entities, and float/string
/// patterns inside the largest non-ship create state.
/// Run with `WOWSP_TEST_REPLAY=path/to/replay.wowsreplay`.
#[test]
fn dump_weather_signals() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("dump_weather_signals");
        return;
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    for _ in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4 + bl;
    }
    let decrypted = decrypt_stream(&bytes[cur..]).expect("decrypt");
    let inflated = inflate_zlib(&decrypted).expect("inflate");
    let mut c = 0usize;
    let mut creates: std::collections::BTreeMap<i32, (i16, usize, f32)> =
        std::collections::BTreeMap::new();
    let mut nested_counts: std::collections::BTreeMap<i32, usize> =
        std::collections::BTreeMap::new();
    let mut nested_samples: std::collections::BTreeMap<i32, Vec<(f32, Vec<u8>)>> =
        std::collections::BTreeMap::new();
    let mut prop_counts: std::collections::BTreeMap<i32, usize> = std::collections::BTreeMap::new();
    let mut prop_samples: std::collections::BTreeMap<i32, Vec<(f32, Vec<u8>)>> =
        std::collections::BTreeMap::new();
    let mut aux_moves: std::collections::BTreeMap<i32, Vec<(f32, f32, f32, f32)>> =
        std::collections::BTreeMap::new();
    while c + 12 <= inflated.len() {
        let size = u32::from_le_bytes(inflated[c..c + 4].try_into().unwrap()) as usize;
        let ptype = u32::from_le_bytes(inflated[c + 4..c + 8].try_into().unwrap());
        let time = f32::from_le_bytes(inflated[c + 8..c + 12].try_into().unwrap());
        let payload_end = c + 12 + size;
        if size > super::frames::MAX_FRAME_BYTES || payload_end > inflated.len() {
            break;
        }
        let payload = &inflated[c + 12..payload_end];
        match ptype {
            PACKET_ENTITY_CREATE | PACKET_CELL_PLAYER_CREATE => {
                if payload.len() >= 38 {
                    let eid = i32::from_le_bytes(payload[0..4].try_into().unwrap());
                    let etype = if ptype == PACKET_CELL_PLAYER_CREATE {
                        1
                    } else {
                        i16::from_le_bytes(payload[4..6].try_into().unwrap())
                    };
                    creates.insert(eid, (etype, payload.len(), time));
                }
            },
            PACKET_NESTED_PROPERTY => {
                if payload.len() >= 9 {
                    let eid = i32::from_le_bytes(payload[0..4].try_into().unwrap());
                    let size2 = u32::from_le_bytes(payload[5..9].try_into().unwrap()) as usize;
                    let data = &payload[9..(9 + size2).min(payload.len())];
                    *nested_counts.entry(eid).or_default() += 1;
                    let entry = nested_samples.entry(eid).or_default();
                    if entry.len() < 4000 {
                        entry.push((time, data.to_vec()));
                    }
                }
            },
            PACKET_ENTITY_PROPERTY => {
                if payload.len() >= 4 {
                    let eid = i32::from_le_bytes(payload[0..4].try_into().unwrap());
                    *prop_counts.entry(eid).or_default() += 1;
                    let entry = prop_samples.entry(eid).or_default();
                    if entry.len() < 1300 {
                        entry.push((time, payload[..payload.len().min(40)].to_vec()));
                    }
                }
            },
            PACKET_POSITION_AUX if payload.len() >= 32 => {
                let eid = i32::from_le_bytes(payload[0..4].try_into().unwrap());
                let x = f32::from_le_bytes(payload[8..12].try_into().unwrap());
                let y = f32::from_le_bytes(payload[12..16].try_into().unwrap());
                let z = f32::from_le_bytes(payload[16..20].try_into().unwrap());
                let entry = aux_moves.entry(eid).or_default();
                if entry.len() < 3 || (entry.len() % 200 == 0 && entry.len() < 2000) {
                    entry.push((time, x, y, z));
                }
            },
            _ => {},
        }
        c = payload_end;
    }
    eprintln!("== non-ship entity creates ==");
    for (eid, (etype, len, t)) in &creates {
        if *etype != 2 && *etype != 1 {
            eprintln!("  eid {eid}: type {etype}, payload {len}B @t={t}");
        }
    }
    eprintln!("== nested-property packets per entity (non-avatar/ship) ==");
    for (eid, n) in &nested_counts {
        let etype = creates.get(eid).map(|x| x.0);
        if etype != Some(2) && etype != Some(1) {
            eprintln!("NESTEDIT eid {eid} (type {etype:?}): {n} nested");
            if *n > 300 {
                for (t, data) in nested_samples.get(eid).into_iter().flatten() {
                    eprintln!("NESTED t={t} len={}: {}", data.len(), hex(data));
                }
            } else {
                for (t, data) in nested_samples.get(eid).into_iter().flatten().take(8) {
                    eprintln!("    t={t}: {}", hex(&data[..data.len().min(48)]));
                }
            }
        }
    }
    eprintln!("== 0x07 property packets per entity (non-avatar/ship) ==");
    for (eid, n) in &prop_counts {
        let etype = creates.get(eid).map(|x| x.0);
        if etype != Some(2) && etype != Some(1) {
            eprintln!("  eid {eid} (type {etype:?}): {n} props");
            if *n > 300 {
                for (t, data) in prop_samples.get(eid).into_iter().flatten() {
                    eprintln!("PROP t={t}: {}", hex(data));
                }
            }
        }
    }
    eprintln!("== 0x2a movement per entity (non-avatar/ship) ==");
    for (eid, moves) in &aux_moves {
        let etype = creates.get(eid).map(|x| x.0);
        if etype != Some(2) && etype != Some(1) {
            eprintln!(
                "  eid {eid} (type {etype:?}): {} sampled moves",
                moves.len()
            );
            for (t, x, y, z) in moves.iter().take(6) {
                eprintln!("    t={t}: ({x:.1}, {y:.1}, {z:.1})");
            }
        }
    }
    let mut biggest: Option<(i32, &[u8])> = None;
    c = 0;
    while c + 12 <= inflated.len() {
        let size = u32::from_le_bytes(inflated[c..c + 4].try_into().unwrap()) as usize;
        let ptype = u32::from_le_bytes(inflated[c + 4..c + 8].try_into().unwrap());
        let payload_end = c + 12 + size;
        if size > super::frames::MAX_FRAME_BYTES || payload_end > inflated.len() {
            break;
        }
        let payload = &inflated[c + 12..payload_end];
        if ptype == PACKET_ENTITY_CREATE
            && payload.len() >= 38
            && i16::from_le_bytes(payload[4..6].try_into().unwrap()) != 2
            && biggest.is_none_or(|(_, b)| payload.len() > b.len())
        {
            biggest = Some((
                i32::from_le_bytes(payload[0..4].try_into().unwrap()),
                payload,
            ));
        }
        c = payload_end;
    }
    if let Some((eid, payload)) = biggest {
        let state = &payload[38..];
        eprintln!(
            "== biggest non-ship create eid {eid}: state {}B ==",
            state.len()
        );
        eprintln!("STATE {}", hex(state));
        for off in 0..state.len().saturating_sub(4) {
            let f = f32::from_le_bytes(state[off..off + 4].try_into().unwrap());
            if f.is_finite() && (20.0..=700.0).contains(&f) && (f - f.round()).abs() < 0.01 {
                eprintln!("  integral float @ {off}: {f}");
            }
        }
        for needle in ["weather", "localWeather", "Rain", "rain", "Cyclone"] {
            if let Some(i) = state
                .windows(needle.len())
                .position(|w| w == needle.as_bytes())
            {
                let lo = i.saturating_sub(16);
                let hi = (i + 96).min(state.len());
                eprintln!("  str {needle:?} @ {i}: {}", hex(&state[lo..hi]));
            }
        }
    }
}

/// The state-stream shipId scanner also looks inside base64 runs: Lesta
/// wraps the ship's GameParams id property in a base64 blob in the
/// EntityCreate state (26.10).
#[test]
fn scans_state_for_ship_id_inside_base64() {
    // "01 00 00 00" + shipId LE + filler, base64-encoded and
    // embedded mid-state with noise around it.
    let mut inner = vec![0x01, 0x00, 0x00, 0x00];
    inner.extend_from_slice(&3540989648u32.to_le_bytes());
    inner.extend_from_slice(&[0x36, 0x00, 0x00, 0x00, 0xaa, 0xbb]);
    let encoded = base64_encode(&inner);
    let mut state = vec![0u8; 200];
    let off = 120;
    state[off..off + encoded.len()].copy_from_slice(&encoded);
    let candidates: std::collections::HashSet<u32> = [3550394352, 3540989648].into_iter().collect();
    assert_eq!(
        scan_state_for_ship_id(&state, &candidates),
        Some(3540989648)
    );
    // Candidates that appear nowhere (raw or in any decoded run) match
    // nothing.
    let none: std::collections::HashSet<u32> = [4275878552, 4026531840].into_iter().collect();
    assert_eq!(scan_state_for_ship_id(&state, &none), None);
}

/// Minimal RFC 4648 base64 encoder for the scan test (the decoder under
/// test lives in payloads.rs; this only produces valid input for it).
fn base64_encode(bytes: &[u8]) -> Vec<u8> {
    const ALPHA: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(ALPHA[(n >> 18) as usize & 63]);
        out.push(ALPHA[(n >> 12) as usize & 63]);
        out.push(if chunk.len() > 1 {
            ALPHA[(n >> 6) as usize & 63]
        } else {
            b'='
        });
        out.push(if chunk.len() > 2 {
            ALPHA[n as usize & 63]
        } else {
            b'='
        });
    }
    out
}

/// Lesta's receiveDamageStat payload: u8 length prefix + zlib(MessagePack)
/// map of `[weapon, category] -> [count, float32 total]` (+ an ignored
/// trailing second blob). WG pickles the same shape (covered by captures);
/// both decode to the same samples.
#[test]
fn decodes_lesta_msgpack_damage_stat() {
    // zlib(fixmap2 { [1,0]: [6, 22162.0f32], [4,0]: [2, 1500.5f32] }) with
    // a trailing ignored second-blob stub.
    let arg: Vec<u8> = [
        0x1e, 0x78, 0x9c, 0x6b, 0x9a, 0xc4, 0xc8, 0x30, 0x89, 0xed, 0x94, 0xdb, 0x5a, 0x15, 0x86,
        0x49, 0x2c, 0x0c, 0x93, 0x98, 0x4e, 0xb9, 0xec, 0x9e, 0xc0, 0x00, 0x00, 0x4c, 0xa4, 0x07,
        0x12, 0x00, 0x00,
    ]
    .to_vec();
    let out = super::events::decode_damage_stat(12.5, &arg);
    assert_eq!(out.len(), 2);
    assert_eq!((out[0].weapon, out[0].category, out[0].count), (1, 0, 6));
    assert!((out[0].total - 22162.0).abs() < 0.5);
    assert_eq!((out[1].weapon, out[1].category, out[1].count), (4, 0, 2));
    assert!((out[1].total - 1500.5).abs() < 0.5);
}

/// The MessagePack subset reader consumes the signed int markers with their
/// real widths (int16/int32 → 2/4 bytes, NOT the doubling the uint sequence
/// suggests) — a payload using them must parse without dropping.
#[test]
fn decodes_lesta_msgpack_damage_stat_signed_ints() {
    // zlib(fixmap1 { [int16 2, int32 5]: [int32 100, f32 999.0] }).
    let arg: Vec<u8> = [
        0x1b, 0x78, 0x9c, 0x6b, 0x9c, 0x74, 0x91, 0x81, 0xe9, 0x12, 0x03, 0x03, 0x03, 0xeb, 0x24,
        0x10, 0x99, 0x72, 0xca, 0xa5, 0xf2, 0x00, 0x03, 0x00, 0x4b, 0xd2, 0x06, 0xcd,
    ]
    .to_vec();
    let out = super::events::decode_damage_stat(1.0, &arg);
    assert_eq!(out.len(), 1);
    assert_eq!((out[0].weapon, out[0].category, out[0].count), (2, 5, 100));
    assert!((out[0].total - 999.0).abs() < 0.5);
}

// ── live temp-replay truncation tolerance ───────────────────────────────────

/// Encrypt `plain` with the replay scheme's inverse (Blowfish-ECB + the
/// plaintext XOR chain, `decrypt_stream` run backwards) and prefix the 8-byte
/// marker block the decryptor skips. Mirrors what the game writes, so the
/// partial-decode tests exercise the real wire path.
fn encrypt_stream_for_test(plain: &[u8]) -> Vec<u8> {
    use blowfish::cipher::{BlockCipherEncrypt, KeyInit};

    let cipher = WowsBlowfish::new_from_slice(&WOWS_BLOWFISH_KEY).unwrap();
    let mut out = vec![0u8; 8]; // the marker block decrypt_stream skips
    let mut prev_plain: i64 = 0;
    for chunk in plain.chunks(8) {
        let mut block = [0u8; 8];
        block[..chunk.len()].copy_from_slice(chunk);
        let v = i64::from_le_bytes(block);
        let mut buf: [u8; 8] = (v ^ prev_plain).to_le_bytes();
        let mut block: Block<WowsBlowfish> = buf.into();
        cipher.encrypt_block(&mut block);
        buf = block.into();
        out.extend_from_slice(&buf);
        prev_plain = v;
    }
    out
}

/// A truncated in-progress stream decodes (partial) but is rejected by the
/// strict path — the exact split `temp.wowsreplay` tailing relies on.
#[test]
fn partial_decode_tolerates_torn_tail() {
    use std::io::Write as _;

    let frames: Vec<u8> = (0..4096u32)
        .flat_map(|i| i.to_le_bytes().to_vec())
        .collect();
    let mut plain = Vec::new();
    flate2::write::ZlibEncoder::new(&mut plain, flate2::Compression::default())
        .write_all(&frames)
        .unwrap();
    let encrypted = encrypt_stream_for_test(&plain);
    // Tear the stream: a partial trailing block AND a mid-deflate cut.
    let torn = &encrypted[..encrypted.len() - 13];

    let strict = decode_replay(torn, &Default::default(), None, false);
    assert!(strict.is_err(), "strict decode must reject a torn stream");

    let partial = decode_replay_partial(torn, &Default::default(), None, false);
    assert!(
        partial.is_ok(),
        "partial decode must tolerate the torn tail"
    );
    // The walk stays total — no panic, and the marker-only prefix decodes to
    // an empty-but-valid result shape.
    let decoded = partial.unwrap();
    assert!(decoded.positions.is_empty());
}

/// A complete stream decodes identically through both entry points.
#[test]
fn partial_decode_matches_strict_on_complete_stream() {
    use std::io::Write as _;

    let plain = Vec::new();
    let mut enc = flate2::write::ZlibEncoder::new(plain, flate2::Compression::default());
    enc.write_all(&[1, 2, 3, 4, 5, 6, 7, 8]).unwrap();
    let plain = enc.finish().unwrap();
    let encrypted = encrypt_stream_for_test(&plain);

    let a = decode_replay(&encrypted, &Default::default(), None, false).unwrap();
    let b = decode_replay_partial(&encrypted, &Default::default(), None, false).unwrap();
    assert_eq!(a.version, b.version);
    assert_eq!(a.positions.len(), b.positions.len());
}

/// Garbage (not a zlib stream at all) is rejected by the partial path too —
/// only the `UnexpectedEof` truncation signal is tolerated.
#[test]
fn partial_decode_still_rejects_garbage() {
    let garbage = encrypt_stream_for_test(&[0xff; 512]);
    assert!(decode_replay_partial(&garbage, &Default::default(), None, false).is_err());
}

/// A valid deflate prefix with a zero-filled tail — the still-unwritten
/// region of a pre-allocated temp container — must keep the frames the
/// prefix holds on the partial path (the frame walk is total, so the
/// snapshot loses only the tail), while the strict path keeps its hard
/// error for the same bytes.
#[test]
fn partial_decode_keeps_prefix_behind_zero_fill() {
    use std::io::Write as _;

    // Server-tick frames (size 0, type 0x0e): the walk counts them even
    // though they carry no payload, so any surviving prefix is observable.
    let mut frames = Vec::new();
    for i in 0..2048u32 {
        frames.extend_from_slice(&0u32.to_le_bytes()); // payload size
        frames.extend_from_slice(&0x0eu32.to_le_bytes()); // server tick
        frames.extend_from_slice(&(i as f32).to_le_bytes()); // time
    }
    let mut compressed = Vec::new();
    flate2::write::ZlibEncoder::new(&mut compressed, flate2::Compression::default())
        .write_all(&frames)
        .unwrap();
    let encrypted = encrypt_stream_for_test(&compressed);
    // Cut at a block boundary mid-stream, then a zero-filled region.
    let cut = encrypted.len() / 2 / 8 * 8;
    let mut torn = encrypted[..cut].to_vec();
    torn.extend_from_slice(&[0u8; 8192]);

    let strict = decode_replay(&torn, &Default::default(), None, false);
    assert!(
        strict.is_err(),
        "the strict decode must reject the zero-filled tail"
    );

    let partial = decode_replay_partial(&torn, &Default::default(), None, false)
        .expect("the partial decode must keep the prefix");
    assert!(
        partial.diagnostics.server_ticks > 0,
        "frames before the zero fill must survive the partial decode"
    );
}

// ── light BattleResults scan (the replay list's outcome) ──────────────────

/// A BattleResults (0x22) wire payload: u32 length + UTF-8 JSON body.
fn battle_results_wire_payload(json: &str) -> Vec<u8> {
    let mut payload = (json.len() as u32).to_le_bytes().to_vec();
    payload.extend_from_slice(json.as_bytes());
    payload
}

/// zlib-deflate + encrypt a raw frame stream exactly like the game writes
/// it — the generic form of `synthetic_packet_stream`.
fn encrypted_stream(frames: &[u8]) -> Vec<u8> {
    use std::io::Write as _;
    let mut plain = Vec::new();
    let mut encoder = flate2::write::ZlibEncoder::new(&mut plain, flate2::Compression::default());
    encoder.write_all(frames).expect("deflate frames");
    encoder.finish().expect("finish zlib stream");
    encrypt_stream_for_test(&plain)
}

/// A synthetic BattleResults JSON the scan must hand back verbatim.
const SYNTH_BATTLE_RESULTS_JSON: &str = r#"{"accountDBID":42,"commonList":[0,0,0,0,8,0,0,0,1200],"playersPublicInfo":{"42":[42,"langyo",0,0,0,0,0,4182828960]}}"#;

/// Filler position frames around the results packet: the scan must skip
/// them by size without parsing (and without a ship-id candidate set).
fn filler_frames(count: usize) -> Vec<u8> {
    (0..count)
        .flat_map(|i| {
            wire_frame(
                PACKET_POSITION,
                i as f32,
                &synthetic_position_payload(SYNTH_SHIP_A, i as f32, 20.0, 0.0),
            )
        })
        .collect()
}

/// The scan finds the results JSON behind other frames and answers exactly
/// what the full decode's `battle_results` carries — same decrypt, same
/// inflate, same first-packet rule — at a fraction of the work.
#[test]
fn scan_battle_results_finds_the_results_json() {
    let mut frames = filler_frames(3);
    frames.extend_from_slice(&wire_frame(
        PACKET_BATTLE_RESULTS,
        735.0,
        &battle_results_wire_payload(SYNTH_BATTLE_RESULTS_JSON),
    ));
    frames.extend_from_slice(&filler_frames(2));
    let stream = encrypted_stream(&frames);
    let scanned = scan_battle_results(&stream, Some(SYNTH_CLIENT_VERSION)).expect("scan");
    assert_eq!(scanned.as_deref(), Some(SYNTH_BATTLE_RESULTS_JSON));
    // Parity with the full decode's own results slot.
    let full = decode_replay(
        &stream,
        &Default::default(),
        Some(SYNTH_CLIENT_VERSION),
        false,
    )
    .unwrap();
    assert_eq!(scanned.as_deref(), full.battle_results.as_deref());
    // The version only selects the id layout: None assumes the modern one.
    assert_eq!(
        scan_battle_results(&stream, None).unwrap().as_deref(),
        Some(SYNTH_BATTLE_RESULTS_JSON)
    );
}

/// A stream without a results packet — other frames only, or nothing at
/// all behind the marker block (a header-only container) — answers
/// `Ok(None)`, never an error; undecodable garbage keeps the hard error.
#[test]
fn scan_battle_results_answers_none_without_a_results_packet() {
    let stream = encrypted_stream(&filler_frames(5));
    assert_eq!(scan_battle_results(&stream, None).unwrap(), None);
    assert_eq!(
        scan_battle_results(&encrypt_stream_for_test(&[]), None).unwrap(),
        None
    );
    assert_eq!(scan_battle_results(&[], None).unwrap(), None);
    assert!(
        scan_battle_results(&encrypt_stream_for_test(&[0xff; 512]), None).is_err(),
        "garbage (no zlib stream at all) stays an error"
    );
}

/// First one wins, like the full walk: a second results packet later in
/// the stream never replaces the first, and a malformed first payload (too
/// short for its length prefix) leaves the slot open for a later one.
#[test]
fn scan_battle_results_keeps_the_first_results_packet() {
    let first = battle_results_wire_payload(r#"{"first":true}"#);
    let second = battle_results_wire_payload(SYNTH_BATTLE_RESULTS_JSON);
    let frames = [
        wire_frame(PACKET_BATTLE_RESULTS, 700.0, &first),
        wire_frame(
            PACKET_POSITION,
            710.0,
            &synthetic_position_payload(SYNTH_SHIP_A, 1.0, 2.0, 0.0),
        ),
        wire_frame(PACKET_BATTLE_RESULTS, 735.0, &second),
    ]
    .concat();
    let stream = encrypted_stream(&frames);
    assert_eq!(
        scan_battle_results(&stream, None).unwrap().as_deref(),
        Some(r#"{"first":true}"#)
    );
    let frames = [
        wire_frame(PACKET_BATTLE_RESULTS, 700.0, &[0x01, 0x02]),
        wire_frame(PACKET_BATTLE_RESULTS, 735.0, &second),
    ]
    .concat();
    let stream = encrypted_stream(&frames);
    assert_eq!(
        scan_battle_results(&stream, None).unwrap().as_deref(),
        Some(SYNTH_BATTLE_RESULTS_JSON),
        "a malformed first payload is skipped"
    );
}

/// Legacy (<12.6.0) replays carry no BattleResults: their raw 0x22 is a
/// NestedPropertyUpdate, so the remap must keep even a results-shaped
/// payload at that id from being read. The floor itself (12.6.0) and an
/// unparseable version assume the modern layout, like the full decode.
#[test]
fn scan_battle_results_ignores_raw_0x22_on_legacy_streams() {
    let frames = wire_frame(
        PACKET_BATTLE_RESULTS,
        735.0,
        &battle_results_wire_payload(SYNTH_BATTLE_RESULTS_JSON),
    );
    let stream = encrypted_stream(&frames);
    for legacy in ["12,5,0,12345", "11,11,0,999", "0,10,0,1"] {
        assert_eq!(
            scan_battle_results(&stream, Some(legacy)).unwrap(),
            None,
            "{legacy} is a legacy layout"
        );
    }
    for modern in ["12,6,0,12345", SYNTH_CLIENT_VERSION, "not a version"] {
        assert_eq!(
            scan_battle_results(&stream, Some(modern))
                .unwrap()
                .as_deref(),
            Some(SYNTH_BATTLE_RESULTS_JSON),
            "{modern} uses the modern layout"
        );
    }
}

/// A stream cut mid-write never panics the scan and answers the prefix's
/// verdict: every cut point yields `Ok`, a cut behind the results packet
/// keeps its JSON, a cut before it (or a bare marker block) yields `None`.
#[test]
fn scan_battle_results_tolerates_a_torn_tail() {
    let mut frames = filler_frames(64);
    frames.extend_from_slice(&wire_frame(
        PACKET_BATTLE_RESULTS,
        735.0,
        &battle_results_wire_payload(SYNTH_BATTLE_RESULTS_JSON),
    ));
    frames.extend_from_slice(&filler_frames(512));
    let stream = encrypted_stream(&frames);
    assert_eq!(
        scan_battle_results(&stream, None).unwrap().as_deref(),
        Some(SYNTH_BATTLE_RESULTS_JSON)
    );
    let torn = &stream[..stream.len() - 13];
    assert_eq!(
        scan_battle_results(torn, None).unwrap().as_deref(),
        Some(SYNTH_BATTLE_RESULTS_JSON),
        "the prefix behind a torn tail keeps its results packet"
    );
    for cut in [0, 8, 9, 16, 20, 24, 40, 64, 128, 256] {
        let scanned = scan_battle_results(&stream[..cut], None);
        assert!(
            matches!(scanned, Ok(None) | Ok(Some(_))),
            "cut at {cut}: {scanned:?}"
        );
    }
    assert_eq!(
        scan_battle_results(&stream[..8], None).unwrap(),
        None,
        "the bare marker block holds no frame"
    );
}

/// The walk stops cleanly at an oversized or truncated frame header — the
/// trailing padding of a real capture never panics the scan, and whatever
/// landed before it is kept.
#[test]
fn scan_battle_results_stops_at_oversized_or_truncated_frames() {
    // A declared size past the frame ceiling (a desynced header).
    let mut oversized = Vec::new();
    oversized.extend_from_slice(&u32::MAX.to_le_bytes());
    oversized.extend_from_slice(&PACKET_BATTLE_RESULTS.to_le_bytes());
    oversized.extend_from_slice(&0.0f32.to_le_bytes());
    let stream = encrypted_stream(&oversized);
    assert_eq!(scan_battle_results(&stream, None).unwrap(), None);

    // A results frame, then a header declaring 100 payload bytes of which
    // only 10 are on the wire, then a partial header.
    let mut frames = wire_frame(
        PACKET_BATTLE_RESULTS,
        735.0,
        &battle_results_wire_payload(SYNTH_BATTLE_RESULTS_JSON),
    );
    frames.extend_from_slice(&100u32.to_le_bytes());
    frames.extend_from_slice(&PACKET_POSITION.to_le_bytes());
    frames.extend_from_slice(&1.0f32.to_le_bytes());
    frames.extend_from_slice(&[0u8; 10]);
    let stream = encrypted_stream(&frames);
    assert_eq!(
        scan_battle_results(&stream, None).unwrap().as_deref(),
        Some(SYNTH_BATTLE_RESULTS_JSON),
        "a truncated payload behind the results frame keeps the verdict"
    );
    frames.truncate(frames.len() - 7);
    let stream = encrypted_stream(&frames);
    assert_eq!(
        scan_battle_results(&stream, None).unwrap().as_deref(),
        Some(SYNTH_BATTLE_RESULTS_JSON),
        "a partial frame header ends the walk cleanly"
    );
}

// ─────────────────────────────────────────────────────────────────────────
// Recorder-ship anchor (live calibration, 2026-10-08 Lesta battle)
// ─────────────────────────────────────────────────────────────────────────

/// The recorder's own ship never emits Position (0x0a) packets — its
/// transform rides the 0x2c stream instead — so among the type-2 entities
/// exactly ONE carries no 0x0a samples, verified on a Lesta capture; the
/// anchor is consumed only on the Lesta paths today. That
/// anchor survives roster gaps, co-op mirror configs and Lesta's missing
/// arena state, where the config-id join falls apart (the live battle this
/// rule was cut on: the self entry vanished mid-fight before it).
fn calib_sample_at(time: f32) -> wowsp_tauri_shared::PositionSample {
    wowsp_tauri_shared::PositionSample {
        entity_id: 0,
        vehicle_id: 0,
        time,
        x: 0.0,
        y: 0.0,
        z: 0.0,
        yaw: 0.0,
    }
}

#[test]
fn recorder_ship_is_the_type2_entity_without_0x0a_samples() {
    // Three ships: 11 streams 0x0a, the recorder's 12 only ever rides the
    // 0x2c stream (present in the position map, absent from the 0x0a
    // counts), 13 streams 0x0a; entity 14 is not a ship.
    let mut kinds = std::collections::BTreeMap::new();
    kinds.insert(11, test_entity_kind(2));
    kinds.insert(12, test_entity_kind(2));
    kinds.insert(13, test_entity_kind(2));
    kinds.insert(14, test_entity_kind(7));
    let mut positions = std::collections::BTreeMap::new();
    positions.insert(11, vec![calib_sample_at(1.0)]);
    positions.insert(12, vec![calib_sample_at(1.0)]); // the 0x2c stream
    positions.insert(13, vec![calib_sample_at(2.0)]);
    let mut a_counts = std::collections::BTreeMap::new();
    a_counts.insert(11, 1usize);
    a_counts.insert(13, 1usize);
    assert_eq!(
        super::frames::recorder_ship_of(&kinds, &a_counts, &positions),
        Some(12)
    );
}

/// A ship created but never sampled (torn prefix) must NOT become the
/// anchor: only a 0x2c-riding ship qualifies, and 0 or 2+ candidates
/// mean no anchor at all (the config-id fallback stays in force).
#[test]
fn recorder_ship_anchor_refuses_ambiguous_captures() {
    let mut kinds = std::collections::BTreeMap::new();
    let mut positions = std::collections::BTreeMap::new();
    let mut a_counts = std::collections::BTreeMap::new();
    for eid in [21i32, 22, 23] {
        kinds.insert(eid, test_entity_kind(2));
        positions.insert(eid, vec![calib_sample_at(1.0)]);
        a_counts.insert(eid, 1usize);
    }
    // Every ship streams 0x0a: no candidate.
    assert_eq!(
        super::frames::recorder_ship_of(&kinds, &a_counts, &positions),
        None
    );
    // One candidate that is NOT in the position map (created, unsampled):
    // still refused — the anchor must ride the 0x2c stream.
    a_counts.remove(&22);
    positions.remove(&22);
    assert_eq!(
        super::frames::recorder_ship_of(&kinds, &a_counts, &positions),
        None
    );
    // Two 0x2c-riding ships (a spectator-era ambiguity): refused.
    a_counts.remove(&21);
    a_counts.remove(&23);
    assert_eq!(
        super::frames::recorder_ship_of(&kinds, &a_counts, &positions),
        None
    );
}

fn test_entity_kind(entity_type: i16) -> wowsp_tauri_shared::EntityKind {
    wowsp_tauri_shared::EntityKind {
        entity_type,
        vehicle_id: 0,
        initial_x: 0.0,
        initial_y: 0.0,
        initial_z: 0.0,
        creation_time: 0.0,
        ship_id: None,
        max_health: None,
        control_point_index: None,
        initial_team: None,
        radius: None,
        team_id: None,
    }
}

/// CruiseState (0x32): the 8-byte `u32 controller, i32 level` layout
/// decodes for both controllers, maps confirmed levels to normalized
/// values, leaves unconfirmed ones as `None`, and rejects non-8-byte
/// payloads outright.
#[test]
fn decodes_cruise_state_payload() {
    let mk = |controller: u32, level: i32| {
        let mut p = Vec::new();
        p.extend_from_slice(&controller.to_le_bytes());
        p.extend_from_slice(&level.to_le_bytes());
        p
    };
    // Throttle: battle-start W W W W burst (real bytes from the reference
    // replay): 0 -> 1 -> 2 -> 3 -> 4.
    for (level, want) in [(0, 0.0f32), (1, 0.25), (2, 0.5), (3, 0.75), (4, 1.0)] {
        let s = parse_cruise_state(&mk(0, level), 7.2).expect("must parse");
        assert_eq!(s.controller, 0);
        assert_eq!(s.level, level);
        assert!((s.value.expect("ahead presets map") - want).abs() < 1e-6);
    }
    // Astern tap (real bytes: ff ff ff ff): sign mapped, depth kept at
    // -1.0 with the documented uncertainty.
    let s = parse_cruise_state(&mk(0, -1), 483.14).expect("must parse");
    assert_eq!(s.value, Some(-1.0));
    // Deeper astern levels were never observed — must stay unmapped.
    assert_eq!(
        parse_cruise_state(&mk(0, -2), 0.0)
            .expect("structure decodes")
            .value,
        None
    );
    // Rudder: the t=112 hard-over burst 1 -> 0 -> -1 -> -2 (real bytes).
    for (level, want) in [(1, 0.5f32), (0, 0.0), (-1, -0.5), (-2, -1.0)] {
        let s = parse_cruise_state(&mk(1, level), 112.9).expect("must parse");
        assert_eq!(s.controller, 1);
        assert!((s.value.expect("rudder marks map") - want).abs() < 1e-6);
    }
    // Unknown controller id — structure decodes, semantics stay None.
    let s = parse_cruise_state(&mk(3, 1), 1.0).expect("must parse");
    assert_eq!(s.value, None);
    // Length discipline: 7 or 9 bytes never observed — rejected.
    assert!(parse_cruise_state(&mk(0, 4)[..7], 0.0).is_none());
    let mut nine = mk(0, 4);
    nine.push(0);
    assert!(parse_cruise_state(&nine, 0.0).is_none());
}

/// E2 verification against a real replay (skips without
/// `WOWSP_TEST_REPLAY`): the decoded throttle timeline must be consistent
/// with position-differentiated speed of the recorder's own ship —
/// sustained full-ahead reaches (at least) half the ship's top observed
/// speed, and sustained stop events bring it to a near standstill — and
/// the recorder-vehicle join (avatar's 0x2c link) must resolve to the
/// type-2 entity whose cruise samples are attached.
#[test]
fn cruise_state_consistent_with_speed_on_real_replay() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("cruise_state_consistent_with_speed_on_real_replay");
        return;
    };
    let bytes = std::fs::read(&path).expect("read real replay");
    // Mirror read_replay_positions' preamble minimally: block-walk to the
    // packet stream, descriptor roster ids, version-driven profile.
    let mut cur = 8usize;
    let mut client_version: Option<String> = None;
    if let Some(json) = crate::meta::extract_descriptor_json(&bytes) {
        if let Ok(raw) = serde_json::from_str::<serde_json::Value>(&json) {
            client_version = raw
                .get("clientVersionFromExe")
                .and_then(|x| x.as_str())
                .map(str::to_string);
        }
    }
    // Walk EVERY header block (not count-1): the container's block_count
    // covers only the JSON-ish prelude — the packet stream follows it
    // unframed, exactly as `packet_stream_after_blocks` walks it. The
    // count-1 walk predates the 3-header-block containers (15.10) and
    // stopped one block short there, decrypting garbage.
    {
        let n = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        for _ in 0..n {
            let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
            cur += 4 + bl;
        }
    }
    let decoded = decode_replay(
        &bytes[cur..],
        &std::collections::HashSet::new(),
        client_version.as_deref(),
        false,
    )
    .expect("decode real replay");
    let stream = crate::assemble::group_by_entity(decoded);
    let recorder_id = stream
        .recorder_vehicle_id
        .expect("modern replay must carry the avatar->vehicle link");
    let traj = stream
        .trajectories
        .iter()
        .find(|t| t.entity_id == recorder_id)
        .expect("recorder trajectory");
    assert_eq!(
        traj.kind.as_ref().map(|k| k.entity_type),
        Some(2),
        "recorder vehicle must be a type-2 ship"
    );
    let cruise = &traj.cruise_samples;
    assert!(
        !cruise.is_empty(),
        "a real replay must carry CruiseState packets"
    );
    // Every sample must be one of the two known controllers with
    // dynamics-confirmed level ranges.
    for s in cruise {
        assert!(s.controller <= 1, "unexpected controller {}", s.controller);
        if s.controller == 0 {
            assert!((-1..=4).contains(&s.level), "throttle level {}", s.level);
        } else {
            assert!((-2..=2).contains(&s.level), "rudder level {}", s.level);
        }
    }
    // No other entity carries cruise samples.
    for t in &stream.trajectories {
        if t.entity_id != recorder_id {
            assert!(
                t.cruise_samples.is_empty(),
                "cruise samples leaked onto entity {}",
                t.entity_id
            );
        }
    }
    // Speed series (planar) of the recorder's ship.
    let samples = &traj.samples;
    if samples.len() < 2 {
        eprintln!(
            "[e2] degenerate replay: {} position samples - skipping",
            samples.len()
        );
        return;
    }
    let speed_at = |t: f32, win: f32| -> Option<f32> {
        let a = samples.iter().find(|s| s.time >= t - win)?;
        let b = samples.iter().rev().find(|s| s.time <= t + win)?;
        let dt = b.time - a.time;
        if dt < 0.5 {
            return None;
        }
        Some(((b.x - a.x).powi(2) + (b.z - a.z).powi(2)).sqrt() / dt)
    };
    // Ship's top observed speed: 95th percentile of the 30s-window series
    // (robust against any stray jumps).
    let mut speeds = Vec::new();
    let mut t = samples.first().unwrap().time;
    let t_end = samples.last().unwrap().time;
    while t < t_end {
        if let Some(v) = speed_at(t + 15.0, 15.0) {
            speeds.push(v);
        }
        t += 10.0;
    }
    speeds.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p95 = speeds[(speeds.len() as f32 * 0.95) as usize].max(1e-3);
    // Step-hold the throttle timeline; check quasi-steady consistency.
    let throttle_at = |tt: f32| -> Option<i32> {
        cruise
            .iter()
            .rfind(|s| s.controller == 0 && s.time <= tt)
            .map(|s| s.level)
    };
    let mut full_ok = 0usize;
    let mut stop_ok = 0usize;
    let mut full_total = 0usize;
    let mut stop_total = 0usize;
    let mut tt = samples.first().unwrap().time + 60.0;
    while tt < t_end - 60.0 {
        let level = throttle_at(tt);
        let held = |target: i32| -> bool {
            // The level at tt and 20 s earlier match -> held long enough
            // for the ship to have settled towards it.
            level == Some(target) && throttle_at(tt - 20.0) == Some(target)
        };
        if held(4) {
            full_total += 1;
            if let Some(v) = speed_at(tt, 8.0) {
                if v >= 0.5 * p95 {
                    full_ok += 1;
                }
            }
        } else if held(0) {
            stop_total += 1;
            if let Some(v) = speed_at(tt, 8.0) {
                if v <= 0.25 * p95 {
                    stop_ok += 1;
                }
            }
        }
        tt += 5.0;
    }
    eprintln!(
        "[e2] {} cruise samples ({} throttle / {} rudder); p95 speed {:.2}; full-ahead settled {}/{} windows >= 50% p95; stop settled {}/{} windows <= 25% p95",
        cruise.len(),
        cruise.iter().filter(|s| s.controller == 0).count(),
        cruise.iter().filter(|s| s.controller == 1).count(),
        p95,
        full_ok,
        full_total,
        stop_ok,
        stop_total
    );
    // The reference Lexington replay: 17/31 throttle, 14/31 rudder. Both
    // behaviors must have been exercised and held at least 80% of the
    // settled windows.
    assert!(full_total > 0, "no sustained full-ahead window observed");
    assert!(stop_total > 0, "no sustained stop window observed");
    assert!(
        full_ok as f32 / full_total as f32 >= 0.8,
        "full-ahead windows inconsistent with speed ({full_ok}/{full_total})"
    );
    assert!(
        stop_ok as f32 / stop_total as f32 >= 0.8,
        "stop windows inconsistent with speed ({stop_ok}/{stop_total})"
    );
}

/// The exact SmokeScreen create-state bytes captured from the 15.8.0
/// reference replay — one per smoke family present in that match.
/// eid 205831 (Amalfi exhaust smoke), 205853 (Yorktown plane smoke),
/// 205884 (Colonna BB oil smoke).
fn smoke_state_blob(family: u8) -> Vec<u8> {
    match family {
            // radius 17.0, height 5.0, one puff point at (483.50, 0, -96.24).
            0 => "5c00000007000101000088410200008841030000a0400401baccf143000000001e9ac0c2051f7061727469636c65732f536d6f6b6553637265656e5f737061776e2e786d6c06197061727469636c65732f536d6f6b6553637265656e2e786d6c",
            // radius 17.5, height 10.0.
            1 => "5c0000000700010100008c410200008c4103000020410401353a3c4200000000883be343051f7061727469636c65732f536d6f6b6553637265656e5f737061776e2e786d6c06197061727469636c65732f536d6f6b6553637265656e2e786d6c",
            // radius 30.0, height 5.0.
            _ => "5c000000070001010000f041020000f041030000a04004013bf307c30000000045f06cc2051f7061727469636c65732f536d6f6b6553637265656e5f737061776e2e786d6c06197061727469636c65732f536d6f6b6553637265656e2e786d6c",
        }
        .chars()
        .map(|c| c.to_digit(16).unwrap() as u8)
        .collect::<Vec<u8>>()
        .chunks(2)
        .map(|c| (c[0] << 4) | c[1])
        .collect()
}

/// parse_smoke_state walks the real captured state blobs and yields the
/// GameParams radius/height of each family: 17.0/5.0 (Italian exhaust
/// smoke), 17.5/10.0 (support-CV plane smoke), 30.0/5.0 (Italian BB oil
/// smoke).
#[test]
fn parses_smoke_state_from_reference_replay_bytes() {
    let (r, h) = parse_smoke_state(&smoke_state_blob(0));
    assert_eq!(r, Some(17.0));
    assert_eq!(h, Some(5.0));
    let (r, h) = parse_smoke_state(&smoke_state_blob(1));
    assert_eq!(r, Some(17.5));
    assert_eq!(h, Some(10.0));
    let (r, h) = parse_smoke_state(&smoke_state_blob(2));
    assert_eq!(r, Some(30.0));
    assert_eq!(h, Some(5.0));
    // The blob is passed with its u32 length prefix included (payload
    // tail as the frame loop sees it); a bare prefix shorter than the
    // count byte yields nothing.
    assert_eq!(parse_smoke_state(&[0x5c, 0, 0, 0]), (None, None));
    assert_eq!(parse_smoke_state(&[]), (None, None));
}

/// Any desync disables the fields instead of guessing: an unknown
/// property id (future def change) or a truncated value aborts the walk.
#[test]
fn smoke_state_walk_rejects_desync() {
    let mut blob = smoke_state_blob(0);
    // Corrupt the first property id (offset 4+1) to an id the smoke def
    // does not define.
    blob[5] = 0x63;
    assert_eq!(parse_smoke_state(&blob), (None, None));
    // Truncating mid-string also aborts.
    let short = &smoke_state_blob(0)[..40];
    assert_eq!(parse_smoke_state(short), (None, None));
    // An out-of-plausibility radius (id 2) is rejected: flip the float to
    // 1e9 (0x4e6e6b28) — walk succeeds but the gate zeroes both fields.
    let mut hot = smoke_state_blob(0);
    let off = 4 + 1 + 2 + 5 + 1; // prefix + nProps + id0/i8 + id1/f32 + id2
    hot[off..off + 4].copy_from_slice(&1e9f32.to_le_bytes());
    assert_eq!(parse_smoke_state(&hot), (None, None));
}

/// Frame-level lifecycle: a SmokeScreen EntityCreate followed by its
/// EntityLeave produces one event with the walked radius/height and the
/// leave time as the observed dissipation end.
#[test]
fn walk_frames_collects_smoke_lifecycle() {
    fn frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&time.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    // EntityCreate payload: eid=205831, type=4, vehicle/space=0, pos,
    // direction, then the real captured state blob.
    let mut create = Vec::new();
    create.extend_from_slice(&205831i32.to_le_bytes());
    create.extend_from_slice(&4i16.to_le_bytes());
    create.extend_from_slice(&0i32.to_le_bytes());
    create.extend_from_slice(&0i32.to_le_bytes());
    create.extend_from_slice(&484.0f32.to_le_bytes());
    create.extend_from_slice(&0.0f32.to_le_bytes());
    create.extend_from_slice(&(-96.0f32).to_le_bytes());
    create.extend_from_slice(&[0u8; 12]);
    create.extend_from_slice(&smoke_state_blob(0));
    let mut stream = frame(PACKET_ENTITY_CREATE, 81.7, &create);
    // A ship EntityCreate must NOT produce a smoke event.
    let mut ship_create = create.clone();
    ship_create[4..6].copy_from_slice(&2i16.to_le_bytes());
    stream.extend(frame(PACKET_ENTITY_CREATE, 82.0, &ship_create));
    // The entity leaves the observed area at 131.7 — dissipation.
    stream.extend(frame(PACKET_ENTITY_LEAVE, 131.7, &205831i32.to_le_bytes()));

    let profile = LayoutProfile {
        e11: None,
        ..profile_for(false)
    };
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        None,
    );
    assert_eq!(
        decoded.smoke_screens.len(),
        1,
        "only the type-4 create counts"
    );
    let s = &decoded.smoke_screens[0];
    assert_eq!(s.entity_id, 205831);
    assert!((s.time - 81.7).abs() < 1e-4);
    assert!((s.x - 484.0).abs() < 1e-3);
    assert!((s.z + 96.0).abs() < 1e-3);
    assert_eq!(s.radius, Some(17.0));
    assert_eq!(s.height, Some(5.0));
    assert_eq!(s.end_time, Some(131.7));
    // The entity kind is still recorded for the position-stream consumer.
    assert_eq!(
        decoded.kinds.get(&205831).map(|k| k.entity_type),
        Some(ENTITY_TYPE_SMOKE_SCREEN)
    );
}

/// E8 against the real replay (skips without `WOWSP_TEST_REPLAY`): every
/// smoke must decode a plausible radius/height, carry a dissipation end
/// after its creation, and spawn where its own position trail begins
/// (the create state's first puff point equals the header position, so
/// the trajectory's first sample must sit next to it).
#[test]
fn smoke_screens_on_real_replay() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("smoke_screens_on_real_replay");
        return;
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    let mut client_version: Option<String> = None;
    for i in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4;
        if i == 0 {
            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&bytes[cur..cur + bl]) {
                client_version = json
                    .get("clientVersionFromExe")
                    .and_then(|x| x.as_str())
                    .map(str::to_string);
            }
        }
        cur += bl;
    }
    let decoded = decode_replay(
        &bytes[cur..],
        &std::collections::HashSet::new(),
        client_version.as_deref(),
        false,
    )
    .expect("decode must succeed");
    if decoded.smoke_screens.is_empty() {
        eprintln!("[e8] no smoke screens in this replay - skipping");
        return;
    }
    eprintln!(
        "[e8] {} smoke screens (version {:?}):",
        decoded.smoke_screens.len(),
        client_version
    );
    for s in &decoded.smoke_screens {
        eprintln!(
            "  t={:>6.1} eid={} pos=({:>6.1},{:>6.1}) r={:?} h={:?} end={:?} dur={}",
            s.time,
            s.entity_id,
            s.x,
            s.z,
            s.radius,
            s.height,
            s.end_time,
            s.end_time.map(|e| e - s.time).unwrap_or(f32::NAN)
        );
    }
    for s in &decoded.smoke_screens {
        let (Some(r), Some(h), Some(end)) = (s.radius, s.height, s.end_time) else {
            panic!("smoke {} must decode radius/height/end_time", s.entity_id);
        };
        assert!((1.0..=100.0).contains(&r), "implausible radius {r}");
        assert!((0.5..=100.0).contains(&h), "implausible height {h}");
        assert!(end > s.time, "dissipation before creation");
        // Total smoke lifetimes in WoWS run ~20-140 s (emission + puff
        // lifeTime); the observed entity lifetime must land there.
        assert!(
            (10.0..=180.0).contains(&(end - s.time)),
            "implausible lifetime {:.1}",
            end - s.time
        );
        // Positional anchor: the smoke entity's own trail starts at its
        // spawn point (within the cloud radius in scene units, ~2x slack).
        if let Some(first) = decoded.positions.get(&s.entity_id).and_then(|v| v.first()) {
            let d = ((first.x - s.x).powi(2) + (first.z - s.z).powi(2)).sqrt();
            let r_scene = r * 30.0 / 5.86; // GameParams units -> scene units
            assert!(
                d <= 2.0 * r_scene,
                "trail starts {d:.0}u from spawn but radius is only {r_scene:.0}u scene"
            );
        }
    }
    // Every smoke entity is a type-4 kind.
    for s in &decoded.smoke_screens {
        assert_eq!(
            decoded.kinds.get(&s.entity_id).map(|k| k.entity_type),
            Some(ENTITY_TYPE_SMOKE_SCREEN)
        );
    }
}

/// updateMinimapVisionInfo: the exact wire bytes captured from the 15.8.0
/// reference replay — the t=30.3 packet (one live marker update for
/// vehicle 963613) and a synthetic batch echoing the t=0 opening packet's
/// shape (live entries + the hidden sentinel + empty second array).
#[test]
fn decodes_minimap_vision_packets() {
    // Real t=30.3 payload: count=1, {963613, 0x37e4836f}, count=0.
    let args: Vec<u8> = [0x01u8, 0x1d, 0xb4, 0x0e, 0x00, 0x6f, 0x83, 0xe4, 0x37, 0x00]
        .into_iter()
        .collect();
    let events = decode_minimap_vision(30.3, &args);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].entity_id, 963613);
    assert_eq!(events[0].packed_data, 0x37e4_836f);
    assert!(events[0].visible);
    assert!((events[0].time - 30.3).abs() < 1e-6);

    // Opening-packet shape: live entries for the allied set, one sentinel
    // (unspotted) entry, empty second array.
    let mut batch: Vec<u8> = vec![0x04];
    for (id, packed) in [
        (963601u32, 0x37e6_9bce_u32),
        (963603, 0x37e6_1383),
        (963607, 0x37e7_6bcb),
        (963617, 0x8000_0000u32),
    ] {
        batch.extend_from_slice(&id.to_le_bytes());
        batch.extend_from_slice(&packed.to_le_bytes());
    }
    batch.push(0x00); // second array: empty
    let events = decode_minimap_vision(0.0, &batch);
    assert_eq!(events.len(), 4);
    assert!(events[..3].iter().all(|e| e.visible));
    let hidden = &events[3];
    assert!(!hidden.visible);
    assert_eq!(hidden.entity_id, 963617);
    assert_eq!(hidden.packed_data, 0x8000_0000u32);

    // Second-array entries decode under the same rules (never observed on
    // the wire — preserved as evidence, not assigned new semantics).
    let mut two_arrays: Vec<u8> = vec![0x00, 0x01];
    two_arrays.extend_from_slice(&963621u32.to_le_bytes());
    two_arrays.extend_from_slice(&0x37e2_6b2bu32.to_le_bytes());
    let events = decode_minimap_vision(12.0, &two_arrays);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].entity_id, 963621);
    assert!(events[0].visible);

    // Desync discipline: truncated entry, or trailing garbage after the
    // second array, drops the whole packet's events.
    assert!(decode_minimap_vision(0.0, &batch[..8]).is_empty());
    let mut trailing = batch.clone();
    trailing.push(0xff);
    assert!(decode_minimap_vision(0.0, &trailing).is_empty());
    assert!(decode_minimap_vision(0.0, &[]).is_empty());
}

/// onConsumableUsed: every usage variant decodes; desyncs are skipped.
/// The DEFAULT bytes are the real t=74.9 capture (usage blob {1, 10},
/// workTimeLeft 120.5 s).
#[test]
fn decodes_consumable_used_variants() {
    let real: Vec<u8> = [0x02u8, 0x01, 0x0a, 0x00, 0x00, 0xf2, 0x42]
        .into_iter()
        .collect();
    let e = decode_consumable_used(74.9, 963623, &real, true).expect("must decode");
    assert_eq!(e.usage_type, 1);
    assert_eq!(e.consumable_id, 10);
    assert!((e.duration - 121.0).abs() < 1e-3);
    assert_eq!(e.entity_id, 963623);
    assert!(e.target_x.is_none() && e.target_z.is_none() && e.target_id.is_none());

    // POSITION variant: blob <BBff> plus f32 duration.
    let mut pos: Vec<u8> = vec![0x0a, 0x02, 0x05];
    pos.extend_from_slice(&123.5f32.to_le_bytes());
    pos.extend_from_slice(&(-67.25f32).to_le_bytes());
    pos.extend_from_slice(&30.0f32.to_le_bytes());
    let e = decode_consumable_used(83.3, 951995, &pos, true).expect("must decode");
    assert_eq!(e.usage_type, 2);
    assert_eq!(e.consumable_id, 5);
    assert!((e.target_x.unwrap() - 123.5).abs() < 1e-3);
    assert!((e.target_z.unwrap() + 67.25).abs() < 1e-3);
    assert_eq!(e.target_id, None);

    // ENTITY variant: blob <BBbQ>.
    let mut ent: Vec<u8> = vec![0x0b, 0x03, 0x07, 0x01];
    ent.extend_from_slice(&963621u64.to_le_bytes());
    ent.extend_from_slice(&45.0f32.to_le_bytes());
    let e = decode_consumable_used(90.0, 951999, &ent, true).expect("must decode");
    assert_eq!(e.usage_type, 3);
    assert_eq!(e.consumable_id, 7);
    assert_eq!(e.target_id, Some(963621));

    // NONE variant: empty blob, duration only.
    let mut none: Vec<u8> = vec![0x00];
    none.extend_from_slice(&5.0f32.to_le_bytes());
    let e = decode_consumable_used(101.0, 963619, &none, true).expect("must decode");
    assert_eq!(e.usage_type, 0);
    assert_eq!(e.consumable_id, 0);
    assert!((e.duration - 5.0).abs() < 1e-4);

    // Desyncs: variant/length contradiction, truncation, bad duration.
    assert!(decode_consumable_used(0.0, 1, &[0x02, 0x02, 0x09, 0, 0, 0x16, 0x44], true).is_none());
    assert!(decode_consumable_used(0.0, 1, &real[..5], true).is_none());
    assert!(decode_consumable_used(0.0, 1, &[], true).is_none());
    let mut nan = real.clone();
    nan[6] = 0xff; // duration exponent all-ones -> non-finite
    nan[3] = 0x7f;
    assert!(decode_consumable_used(0.0, 1, &nan, true).is_none());
}

/// The 14.5 pre-blob shape: `u8 consumable id, f32 workTimeLeft` in exactly
/// five bytes. Real capture bytes (t=82.4 s, the Shokaku's carrier patrol
/// fighter: id 9, 600 s work time) and the repair-party cluster (id 8, 28 s)
/// pin both the shape and the id byte's position.
#[test]
fn decodes_consumable_used_145_preblob_shape() {
    let mut shield_use: Vec<u8> = vec![9];
    shield_use.extend_from_slice(&600.0f32.to_le_bytes());
    assert_eq!(shield_use.len(), 5);
    let e = decode_consumable_used(82.4, 845628, &shield_use, false).expect("must decode");
    assert_eq!(e.consumable_id, 9);
    assert_eq!(e.usage_type, 0, "pre-blob shape carries no usage variant");
    assert!((e.duration - 600.0).abs() < 1e-4);
    assert_eq!(e.entity_id, 845628);
    assert!(e.target_x.is_none() && e.target_z.is_none() && e.target_id.is_none());

    let mut repair: Vec<u8> = vec![8];
    repair.extend_from_slice(&28.0f32.to_le_bytes());
    let e = decode_consumable_used(220.5, 845640, &repair, false).expect("must decode");
    assert_eq!(e.consumable_id, 8, "repair party id");
    assert!((e.duration - 28.0).abs() < 1e-4);

    // The pre-blob gate refuses anything but the exact five bytes: a longer
    // (15.2+) blob payload must NOT be half-read as the 14.5 shape, and a
    // shorter block is a desync.
    assert!(decode_consumable_used(0.0, 1, &shield_use[..4], false).is_none());
    assert!(decode_consumable_used(0.0, 1, &[], false).is_none());
    let mut nan: Vec<u8> = vec![9];
    nan.extend_from_slice(&[0xff, 0xff, 0xff, 0x7f]);
    assert!(decode_consumable_used(0.0, 1, &nan, false).is_none());
    let mut negative: Vec<u8> = vec![9];
    negative.extend_from_slice(&(-5.0f32).to_le_bytes());
    assert!(decode_consumable_used(0.0, 1, &negative, false).is_none());
}

/// Hostile EntityCreate floods are capped at MAX_TRACKED_ENTITIES: the
/// walk keeps tracking existing entities and drops NEW ones instead of
/// growing kinds (and, downstream, the merge's trajectories) without
/// bound. 100_001 distinct creations must leave exactly the cap in
/// place.
#[test]
fn entity_create_flood_is_capped_at_the_tracking_budget() {
    fn frame(ptype: u32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&0f32.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    fn entity_create(eid: i32, etype: i16) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&etype.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&[0u8; 24]);
        p
    }
    let mut stream = Vec::new();
    for eid in 0..=super::frames::MAX_TRACKED_ENTITIES as i32 {
        stream.extend(frame(
            PACKET_ENTITY_CREATE,
            &entity_create(eid, ENTITY_TYPE_VEHICLE),
        ));
    }
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile_for(false),
        None,
    );
    assert_eq!(
        decoded.kinds.len(),
        super::frames::MAX_TRACKED_ENTITIES,
        "the flood must stop at the cap, one entity short of the input"
    );
}

/// The engine-state projection: type-2 entities' idx 9/10 property changes
/// become samples; other entities and other indices stay out; a version
/// without the E11 pin projects nothing.
#[test]
fn walk_frames_collects_engine_states() {
    fn frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&time.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    fn entity_create(eid: i32, etype: i16) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&etype.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&[0u8; 24]);
        p
    }
    fn property(eid: i32, idx: u32, value: u8) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&idx.to_le_bytes());
        p.extend_from_slice(&1u32.to_le_bytes());
        p.push(value);
        p
    }
    let mut stream = Vec::new();
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(963613, ENTITY_TYPE_VEHICLE),
    ));
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(963614, ENTITY_TYPE_AVATAR),
    ));
    stream.extend(frame(PACKET_ENTITY_PROPERTY, 29.0, &property(963613, 9, 2)));
    stream.extend(frame(PACKET_ENTITY_PROPERTY, 31.0, &property(963613, 9, 5)));
    stream.extend(frame(
        PACKET_ENTITY_PROPERTY,
        32.0,
        &property(963613, 10, 0xff),
    ));
    // Avatar property at the same indices must not leak in.
    stream.extend(frame(PACKET_ENTITY_PROPERTY, 33.0, &property(963614, 9, 7)));

    let profile = |e11: Option<E11MethodIds>| LayoutProfile {
        e11,
        ..profile_for(false)
    };
    let ids = e11_method_ids(Some((15, 8, 0)));
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile(ids),
        None,
    );
    assert_eq!(decoded.engine_states.len(), 3, "two power + one dir change");
    let s0 = &decoded.engine_states[0];
    assert_eq!(s0.entity_id, 963613);
    assert_eq!(s0.power, Some(2));
    assert_eq!(s0.dir, None);
    assert!((s0.time - 29.0).abs() < 1e-6);
    let dir = &decoded.engine_states[2];
    assert_eq!(dir.dir, Some(-1), "0xff as i8 = -1 (braking)");
    assert_eq!(dir.power, None);
    // Without the E11 pin the projection stays empty.
    let off = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile(None),
        None,
    );
    assert!(off.engine_states.is_empty());
}

/// Shared helper for the E11 real-replay tests: decode the env-gated
/// replay (None when `WOWSP_TEST_REPLAY` is unset).
fn decoded_real_replay() -> Option<DecodedReplay> {
    let path = std::env::var("WOWSP_TEST_REPLAY").ok()?;
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let mut cur = 8;
    let mut client_version: Option<String> = None;
    for i in 0..block_count {
        let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
        cur += 4;
        if i == 0 {
            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&bytes[cur..cur + bl]) {
                client_version = json
                    .get("clientVersionFromExe")
                    .and_then(|x| x.as_str())
                    .map(str::to_string);
            }
        }
        cur += bl;
    }
    let decoded = decode_replay(
        &bytes[cur..],
        &std::collections::HashSet::new(),
        client_version.as_deref(),
        false,
    )
    .expect("decode must succeed");
    Some(decoded)
}

/// The server-authoritative damage fold at `t`: the latest sample per
/// (weapon, category) pair, category-0 (enemy) totals summed — the same
/// semantics as the webui's `foldDamageStats`.
fn fold_damage_at(samples: &[wowsp_tauri_shared::DamageStatSample], t: f32) -> f64 {
    let mut latest = std::collections::BTreeMap::new();
    for s in samples {
        if s.time <= t {
            latest.insert((s.weapon, s.category), s.total);
        }
    }
    latest
        .iter()
        .filter(|((_, category), _)| *category == 0)
        .map(|(_, total)| *total)
        .sum()
}

/// E11 against the real replay (skips without `WOWSP_TEST_REPLAY`): the
/// minimap vision stream is the explicit spot/unspot signal. Every >4 s
/// gap in a vehicle's position stream must be bracketed by vision events,
/// the last event before a gap must be the hidden sentinel in the strong
/// majority, and the first event after must be positional. This is the G1
/// core metric: the alignment rate of the explicit events against E3's
/// gap-inferred visibility.
#[test]
fn e11_vision_events_on_real_replay() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("e11_vision_events_on_real_replay");
        return;
    };
    if decoded.vision_events.is_empty() {
        eprintln!("[e11] no vision events decoded (version without pin?) - skipping");
        return;
    }
    let ships: std::collections::BTreeSet<i32> = decoded
        .kinds
        .iter()
        .filter(|(_, k)| k.entity_type == ENTITY_TYPE_VEHICLE)
        .map(|(eid, _)| *eid)
        .collect();
    // Every referenced entity is a vehicle.
    for e in &decoded.vision_events {
        assert!(
            ships.contains(&e.entity_id),
            "non-vehicle id {}",
            e.entity_id
        );
    }
    let hidden = decoded.vision_events.iter().filter(|e| !e.visible).count();
    eprintln!(
        "[e11] {} vision events across {} vehicles; {} hidden-sentinel events ({:.1}%)",
        decoded.vision_events.len(),
        decoded
            .vision_events
            .iter()
            .map(|e| e.entity_id)
            .collect::<std::collections::BTreeSet<_>>()
            .len(),
        hidden,
        100.0 * hidden as f32 / decoded.vision_events.len() as f32
    );
    // Gap alignment over every vehicle's position stream.
    let by_entity: std::collections::BTreeMap<i32, Vec<&wowsp_tauri_shared::VisionEvent>> = decoded
        .vision_events
        .iter()
        .fold(std::collections::BTreeMap::new(), |mut m, e| {
            m.entry(e.entity_id).or_default().push(e);
            m
        });
    let gap_threshold = 4.0f32;
    let mut starts_total = 0usize;
    let mut starts_hit = 0usize;
    let mut starts_sentinel = 0usize;
    let mut ends_total = 0usize;
    let mut ends_hit = 0usize;
    let mut ends_positional = 0usize;
    for (eid, samples) in &decoded.positions {
        if !ships.contains(eid) || samples.len() < 2 {
            continue;
        }
        let Some(events) = by_entity.get(eid) else {
            continue;
        };
        for w in samples.windows(2) {
            let (a, b) = (w[0].time, w[1].time);
            if b - a <= gap_threshold {
                continue;
            }
            starts_total += 1;
            if let Some(last) = events
                .iter()
                .rfind(|e| a - 3.5 <= e.time && e.time <= a + 1.5)
            {
                starts_hit += 1;
                if !last.visible {
                    starts_sentinel += 1;
                }
            }
            ends_total += 1;
            if let Some(first) = events
                .iter()
                .find(|e| b - 1.5 <= e.time && e.time <= b + 3.5)
            {
                ends_hit += 1;
                if first.visible {
                    ends_positional += 1;
                }
            }
        }
    }
    eprintln!(
        "[e11] gap alignment: starts {starts_hit}/{starts_total} (sentinel {starts_sentinel}), ends {ends_hit}/{ends_total} (positional {ends_positional})"
    );
    assert!(starts_total > 0, "reference capture must contain gaps");
    assert!(
        starts_hit * 10 >= starts_total * 9,
        "gap starts without vision event: {}",
        starts_total - starts_hit
    );
    assert!(
        ends_hit * 10 >= ends_total * 9,
        "gap ends without vision event: {}",
        ends_total - ends_hit
    );
    assert!(
        starts_sentinel * 7 >= starts_hit * 5,
        "too few hidden-sentinel terminations: {starts_sentinel}/{starts_hit}"
    );
    assert_eq!(
        ends_positional, ends_hit,
        "every gap-end resumption must be positional"
    );
}

/// E11 against the real replay: consumable uses decode on vehicles of
/// both teams with sane durations.
#[test]
fn e11_consumables_on_real_replay() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("e11_consumables_on_real_replay");
        return;
    };
    if decoded.consumable_uses.is_empty() {
        eprintln!("[e11] no consumable uses decoded (version without pin?) - skipping");
        return;
    }
    let ships: std::collections::BTreeSet<i32> = decoded
        .kinds
        .iter()
        .filter(|(_, k)| k.entity_type == ENTITY_TYPE_VEHICLE)
        .map(|(eid, _)| *eid)
        .collect();
    let users: std::collections::BTreeSet<i32> = decoded
        .consumable_uses
        .iter()
        .map(|e| e.entity_id)
        .collect();
    let ids: std::collections::BTreeSet<u8> = decoded
        .consumable_uses
        .iter()
        .map(|e| e.consumable_id)
        .collect();
    eprintln!(
        "[e11] {} consumable uses across {}/{} vehicles; ids {:?}",
        decoded.consumable_uses.len(),
        users.len(),
        ships.len(),
        ids
    );
    assert!(
        decoded.consumable_uses.len() >= 40,
        "reference capture carries 104 uses"
    );
    assert!(users.len() >= 10, "expected double-digit vehicle coverage");
    assert!(
        users.len() * 2 >= ships.len() - 4,
        "uses must cover vehicles of both teams"
    );
    for e in &decoded.consumable_uses {
        assert!(ships.contains(&e.entity_id), "non-vehicle consumer");
        assert!(e.usage_type <= 3, "unknown usage variant {}", e.usage_type);
        assert!(
            e.duration > 0.0 && e.duration <= 700.0,
            "implausible workTimeLeft {}",
            e.duration
        );
    }
}

/// The 14.5 damage-stat stream (the bug this pin fixes). The generated method
/// table leaves 14.5's `receiveDamageStat` row `None` (DEF_ID_SUPPRESSED),
/// so without the exact-minor layout pin `damage_stats` was EMPTY and the
/// recorder panel fell back to the HP-delta heuristic — the clip read 300,245
/// where the post-battle modal read 108,120. With the pin the stream decodes
/// and folds to the user's own screenshots.
#[test]
fn damage_stat_145_stream_on_real_replay() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("damage_stat_145_stream_on_real_replay");
        return;
    };
    let version = decoded.version.as_deref().and_then(parse_version_key);
    if version != Some((14, 5, 0)) {
        eprintln!("skipped: corpus replay is {version:?}, not the 14.5 reference capture");
        return;
    }
    assert!(
        !decoded.damage_stats.is_empty(),
        "the 14.5 pin must decode receiveDamageStat samples (the bug decoded 0)"
    );
    let final_damage = fold_damage_at(&decoded.damage_stats, f32::INFINITY);
    // Battle time 04:33 = replay 353.1 s: this capture opens ~80 s before the
    // battle clock starts (descriptor battle window 1200 s; the last sample
    // lands at 1159.054 s).
    let at_0433 = fold_damage_at(&decoded.damage_stats, 353.1);
    eprintln!(
        "[dmgstat] {} samples; final fold {final_damage:.3}; 04:33 fold {at_0433:.3}",
        decoded.damage_stats.len()
    );
    // Post-battle modal oracle: 108,120. The stream's latest-per-pair fold is
    // 108,119.29 — inside the ±1 rounding the report allows.
    assert!(
        (final_damage - 108_120.0).abs() <= 1.0,
        "final fold {final_damage:.3} must match the post-battle modal's 108,120 (±1)"
    );
    // Tactical-strip oracle at 04:33: 21,522. The strip was still on the
    // HP-delta fallback there (79 low against the server stream); the decoded
    // stream's fold is 21,601.17 — same reading within the fallback's error.
    assert!(
        (at_0433 - 21_522.0).abs() <= 100.0,
        "04:33 fold {at_0433:.3} must match the strip's 21,522 (heuristic fallback)"
    );
    assert!(
        (at_0433 - 21_601.17).abs() <= 1.0,
        "the server stream's own 04:33 fold is 21,601.17"
    );
    // The stream carries the full category mix, and every total is finite.
    let categories: std::collections::BTreeSet<i64> =
        decoded.damage_stats.iter().map(|s| s.category).collect();
    assert!(categories.contains(&0), "no enemy-damage (category 0) rows");
    assert!(categories.contains(&2), "no spotting (category 2) rows");
    assert!(categories.contains(&3), "no agro (category 3) rows");
    for s in &decoded.damage_stats {
        assert!(s.total.is_finite() && s.count >= 0, "bad sample {s:?}");
    }
}

/// E11 against the real replay: every vehicle carries engine-state
/// samples; settled low power means near-standstill, full power tracks
/// the ship's top speed, and the recorder's own engine power follows its
/// CruiseState throttle (10 under sustained full-ahead).
#[test]
fn e11_engine_states_on_real_replay() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("e11_engine_states_on_real_replay");
        return;
    };
    if decoded.engine_states.is_empty() {
        eprintln!("[e11] no engine states decoded (version without pin?) - skipping");
        return;
    }
    let ships: std::collections::BTreeSet<i32> = decoded
        .kinds
        .iter()
        .filter(|(_, k)| k.entity_type == ENTITY_TYPE_VEHICLE)
        .map(|(eid, _)| *eid)
        .collect();
    let covered: std::collections::BTreeSet<i32> =
        decoded.engine_states.iter().map(|s| s.entity_id).collect();
    // Reference capture: 23/24 vehicles carry engine-state samples — the
    // 24th (951997) streams positions but no idx-9/10 property packets at
    // all, so full coverage cannot be forced.
    assert!(
        covered.len() + 1 >= ships.len(),
        "engine states must cover nearly every vehicle ({}/{})",
        covered.len(),
        ships.len()
    );

    // Windowed speed helper over one entity's (sorted) samples.
    let speed_at = |eid: i32, t: f32, win: f32| -> Option<f32> {
        let samples = decoded.positions.get(&eid)?;
        let a = samples.iter().find(|s| s.time >= t - win)?;
        let b = samples.iter().rev().find(|s| s.time <= t + win)?;
        let dt = b.time - a.time;
        if dt < 1.0 {
            return None;
        }
        Some(((b.x - a.x).powi(2) + (b.z - a.z).powi(2)).sqrt() / dt)
    };
    // p95 of windowed planar speed per ship.
    let p95 = |eid: i32| -> f32 {
        let mut speeds = Vec::new();
        if let Some(ss) = decoded.positions.get(&eid) {
            for w in ss.windows(2) {
                let dt = w[1].time - w[0].time;
                if (0.5..=4.0).contains(&dt) {
                    speeds
                        .push(((w[1].x - w[0].x).powi(2) + (w[1].z - w[0].z).powi(2)).sqrt() / dt);
                }
            }
        }
        speeds.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        speeds
            .get(speeds.len() * 95 / 100)
            .copied()
            .unwrap_or(f32::MAX)
            .max(1e-3)
    };
    let power_at = |eid: i32, t: f32| -> Option<u8> {
        decoded
            .engine_states
            .iter()
            .rfind(|s| s.entity_id == eid && s.power.is_some() && s.time <= t)
            .and_then(|s| s.power)
    };
    let stream_bounds = |eid: i32| -> Option<(f32, f32)> {
        decoded
            .positions
            .get(&eid)
            .and_then(|v| v.first().zip(v.last()))
            .map(|(a, b)| (a.time, b.time))
    };

    let mut low_ratios = Vec::new();
    let mut full_ratios = Vec::new();
    for eid in &ships {
        let Some((t0, t1)) = stream_bounds(*eid) else {
            continue;
        };
        let top = p95(*eid);
        let mut t = t0 + 20.0;
        while t < t1 {
            if let (Some(ep), Some(v)) = (power_at(*eid, t), speed_at(*eid, t, 8.0)) {
                if ep <= 2 {
                    low_ratios.push(v / top);
                } else if ep == 10 {
                    full_ratios.push(v / top);
                }
            }
            t += 10.0;
        }
    }
    low_ratios.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    full_ratios.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let low_med = low_ratios[low_ratios.len() / 2];
    let full_med = full_ratios[full_ratios.len() / 2];
    eprintln!(
        "[e11] engine anchors: low-power median speed ratio {low_med:.3} (n={}), full-power median {full_med:.3} (n={})",
        low_ratios.len(),
        full_ratios.len()
    );
    assert!(
        low_med <= 0.25,
        "settled low power must be near-standstill (median ratio {low_med:.3})"
    );
    assert!(
        full_med >= 0.35,
        "full power must track top speed (median ratio {full_med:.3})"
    );

    // Recorder anchor: sustained full-ahead CruiseState -> engine power 10.
    let Some(rec) = decoded.recorder_vehicle else {
        panic!("modern replay must carry the avatar->vehicle link");
    };
    let throttle_at = |t: f32| -> Option<i32> {
        decoded
            .cruise
            .iter()
            .rfind(|c| c.controller == 0 && c.time <= t)
            .map(|c| c.level)
    };
    let mut checked = 0;
    let mut agreed = 0;
    for t in [50.0f32, 100.0, 150.0, 200.0, 250.0] {
        if throttle_at(t) == Some(4) {
            checked += 1;
            if power_at(rec, t) == Some(10) {
                agreed += 1;
            }
        }
    }
    eprintln!("[e11] recorder throttle->power agreement: {agreed}/{checked} probes");
    assert!(checked > 0, "recorder must hold full-ahead long enough");
    assert_eq!(
        agreed, checked,
        "sustained full throttle must read power 10"
    );
}

// ── vehicle build decode (15.9 create-state properties) ────────────────────
//
// The fixtures below are raw EntityCreate (0x05) payloads from the 2026-10-25
// reference capture (20261025_144331_..._e09_Halloween_2019.wowsreplay): the
// recorder's own ship (roster relation 0) and an ENEMY ship (relation 2). They
// prove the DECODE layer keeps both teams' builds; the IPC exit filters to
// allies (covered in the Tauri crate's tests).

/// Raw EntityCreate payload, 475 bytes: entity 677453, ship 4065212112
/// (PJSD219 Kitakaze), relation 0, 6 modernizations, 4 + 2 empty consumable
/// slots, 4 economic bonuses and 5 learned captain skills.
const FIXTURE_ALLY_SELF_HEX: &str = "4d560a0002000b17000000000000e774b6c300000000788bcec39ceb453f0000000000000000b10100003600000100020003000400050106010701080109000a000b000c000d000e000f0010001100120013000014ffff159f11160000179f111800001900001a00001b000000001c0054ba461d000000001e000000001f0054ba462000000000210000000022005043482300000000244c560a00250000000026b36a0e002700000000280000000029000000002a00000000000000002b04000000002c0400010101020103012d002e002fdc01000000d0364ef2340000000e000000d02e3ccbd0aeefcbd02e16cdd0ae36cbd0ae4dcb0000000000000000000000000000000000000000000000000000000000000000000000000000000006000000b0cf12feb0cfa2fbb0cfe2fdb0cf72feb0cf42feb0cf22ff0000000000000000000000000000000006000000b09f62ffb09f12ffb09f02ffb09fd2fe00000000000000000000000004000000b0ef2fffb0ef8ffeb0efeffdb0ef4ffd06000000000000000800000000000000000000000000000000000000000000000000000000000000000000001b00000030d0a6e2ff0006000000050c12141922000031003200330580024b002e3404b0c7e6ff350001000000000100";

/// Raw EntityCreate payload, 525 bytes: entity 677451, ship 3750639408
/// (PGSD519 Z-44), relation 2, 6 modernizations, camouflage + 5 signal flags
/// (PCEP/PCEF ids in the exterior slots) and 17 learned captain skills.
const FIXTURE_ENEMY_HEX: &str = "4b560a0002000b17000000000000fa98f942518e3632df7501c3777bddbf0000000000000000e301000036000001000200030004010500060107010801090a0a010b000c000d000e000f0010001100120013000014221a15221a16000017601118000019ea001a00001b000000001c002cb0461d000000001e000000001f002cb0462000000000210000000022005043482301000000244a560a00250000000026495a1400270000000028920a063f29000000002a00000000000000002b01002c0100012d002e002ffc0100000030378edf3c0000000e000000302f7ccd30af9fcd302f86cd30af76cd30af9dcd0000000000000000000000000000000000000000000000000000000000000000000000000000000006000000b0cf12feb0cfa2fbb0cf92fbb0cf72feb0cf42feb0cf12ff06000000b06f28f9b06fcdfeb06fadffb06f1dffb06f9dffb06f3dfe0000000001000000b06f28f9010000000000000006000000b09f62ffb09f12ffb09f02ff0000000000000000000000000000000004000000b0ef4fffb0ef9ffeb0effffdb0ef4ffd1e00000000000000080000000000000000000000000000000000000000000000000000000000000000000000100000003030a7e2ff000600000903080c11131517192608040c111214171819000031003200330580024b002e3404b0c7e6ff3500010110c5c9f6030100000000000080bf000000000100";

/// The 15.9.x version key the fixtures were captured on.
const FIXTURE_VERSION: (u32, u32, u32) = (15, 9, 0);

#[test]
fn decodes_ally_vehicle_build_from_the_reference_capture() {
    let payload = hex_literal(FIXTURE_ALLY_SELF_HEX);
    assert_eq!(payload.len(), 475, "fixture byte length");
    let build = super::build::decode_vehicle_build(677_453, &payload[38..], FIXTURE_VERSION)
        .expect("ally build must decode");
    assert_eq!(build.entity_id, 677_453);
    assert_eq!(build.ship_params_id, 4_065_212_112);
    // Hull/artillery/torpedo/sonar/engine modules (zero-padded to 14 slots).
    assert_eq!(build.units.len(), 14);
    assert_eq!(
        build.units[..5],
        [
            0xcb3c_2ed0,
            0xcbef_aed0,
            0xcd16_2ed0,
            0xcb36_aed0,
            0xcb4d_aed0
        ]
    );
    assert!(build.units[5..].iter().all(|unit| *unit == 0));
    assert_eq!(
        build.modernization,
        [
            0xfe12_cfb0,
            0xfba2_cfb0,
            0xfde2_cfb0,
            0xfe72_cfb0,
            0xfe42_cfb0,
            0xff22_cfb0
        ]
    );
    // No camouflage/signal exterior slots on this capture's recoder ship.
    assert!(build.exteriors.is_empty());
    // AbilitySlots: 4 mounted consumables + 2 empty slots.
    assert_eq!(
        build.abilities,
        [0xff62_9fb0, 0xff12_9fb0, 0xff02_9fb0, 0xfed2_9fb0, 0, 0]
    );
    assert!(build.ensigns.is_empty());
    assert_eq!(
        build.ecoboosts,
        [0xff2f_efb0, 0xfe8f_efb0, 0xfdef_efb0, 0xfd4f_efb0]
    );
    // Captain + per-species learned-skill arrays (6 rows, destroyer row = 3).
    assert_eq!(build.crew_params_id, 0xffe2_a6d0);
    assert!(!build.is_in_adaptation);
    assert_eq!(build.learned_skills.len(), 6);
    assert_eq!(build.learned_skills[3], [12, 18, 20, 25, 34]);
    assert!(build.learned_skills[0].is_empty());
    // The Repair-Party cap property IS walked (not skipped), and this capture
    // carries a zero there — the "unknown cap" reading, not a real one.
    assert_eq!(build.regen_crew_hp_limit, Some(0.0));
}

#[test]
fn decodes_enemy_vehicle_build_from_the_reference_capture() {
    let payload = hex_literal(FIXTURE_ENEMY_HEX);
    assert_eq!(payload.len(), 525, "fixture byte length");
    let build = super::build::decode_vehicle_build(677_451, &payload[38..], FIXTURE_VERSION)
        .expect("enemy build must decode in the decode layer");
    assert_eq!(build.entity_id, 677_451);
    assert_eq!(build.ship_params_id, 3_750_639_408);
    assert_eq!(build.units.len(), 14);
    assert_eq!(build.modernization.len(), 6);
    // Camouflage + signal flags live in the ExteriorSlots section.
    assert_eq!(build.exteriors.len(), 6);
    assert_eq!(build.exteriors[0], 0xf928_6fb0);
    assert_eq!(build.abilities.len(), 6);
    assert_eq!(build.ecoboosts.len(), 4);
    assert_eq!(build.crew_params_id, 0xffe2_a730);
    assert_eq!(build.learned_skills.len(), 6);
    assert_eq!(build.learned_skills[2], [3, 8, 12, 17, 19, 21, 23, 25, 38]);
    assert_eq!(build.learned_skills[3], [4, 12, 17, 18, 20, 23, 24, 25]);
    assert_eq!(build.regen_crew_hp_limit, Some(0.0));
}

/// The create-state walk READS the `regenCrewHpLimit` property instead of
/// skipping its fixed-width slot. The reference capture carries 0 in it (the
/// server never replicated the cap for those hulls), which would also pass a
/// walk that read the wrong slot — so patch the four bytes at the property's
/// pinned offset and require the decoder to surface exactly that absolute HP
/// value, with the rest of the build unchanged (a skip or a one-byte drift
/// fails here).
#[test]
fn create_state_walk_reads_the_repair_party_hp_cap() {
    // state = payload[38..]; the walk is 5 frame bytes + 33 (index + value)
    // slots before the property, then its own index byte:
    // indices 0..=32 are 19×1 + 8×2 + 6×4 = 59 value bytes.
    const REGEN_VALUE_OFFSET: usize = 38 // EntityCreate fixed header
        + 5 // u32 declared length + u8 property count
        + 33 // index bytes of the 33 preceding properties
        + 59 // their fixed widths (19×1 + 8×2 + 6×4)
        + 1; // this property's own index byte
    // Sanity: the byte just before is this property's exposed index (33).
    let mut payload = hex_literal(FIXTURE_ALLY_SELF_HEX);
    assert_eq!(payload[REGEN_VALUE_OFFSET - 1], 33);
    // The defs type the property FLOAT32 (absolute HP) — patch the float.
    payload[REGEN_VALUE_OFFSET..REGEN_VALUE_OFFSET + 4].copy_from_slice(&11_750.0f32.to_le_bytes());
    let build = super::build::decode_vehicle_build(677_453, &payload[38..], FIXTURE_VERSION)
        .expect("the patched create state must still decode");
    assert_eq!(build.regen_crew_hp_limit, Some(11_750.0));
    // The neighbouring reads stay put: the patch touched only that u32.
    assert_eq!(build.ship_params_id, 4_065_212_112);
    assert_eq!(build.crew_params_id, 0xffe2_a6d0);
    assert_eq!(build.learned_skills[3], [12, 18, 20, 25, 34]);
}

/// The 15.10 shipConfig layout against the real replay (skips without
/// `WOWSP_TEST_REPLAY`): structural invariants only. The reference-capture test
/// above pins its own roster join; event battles list the descriptor's ship ids
/// in a DIFFERENT id space than the create state's `shipConfig.ship_params_id`,
/// so this test asserts the LAYOUT (every vehicle decodes, sections stay in
/// bounds) instead of the join.
#[test]
fn vehicle_builds_decode_on_the_real_15_10_capture() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("vehicle_builds_decode_on_the_real_15_10_capture");
        return;
    };
    let Some(version) = decoded.version.as_deref().and_then(parse_version_key) else {
        eprintln!("skipped: replay carries no parsable version");
        return;
    };
    if version < (15, 10, 0) {
        eprintln!("skipped: replay {version:?} predates the 15.10 shipConfig pin");
        return;
    }
    assert!(
        !decoded.vehicle_builds.is_empty(),
        "the 15.10 layout must decode the capture's vehicle builds"
    );
    assert_eq!(
        decoded.vehicle_builds.len(),
        decoded.diagnostics.builds_decoded as usize,
        "diagnostics must count every decoded build"
    );
    let vehicles: std::collections::HashSet<i32> = decoded
        .kinds
        .iter()
        .filter(|(_, k)| k.entity_type == ENTITY_TYPE_VEHICLE)
        .map(|(eid, _)| *eid)
        .collect();
    for build in &decoded.vehicle_builds {
        assert!(
            vehicles.contains(&build.entity_id),
            "build entity {} must be a vehicle",
            build.entity_id
        );
        assert!(build.ship_params_id != 0, "the dump's ship id must be set");
        assert!(!build.units.is_empty(), "hull/module units must decode");
        // 15.10 modernization = per-slot groups; the selected ids surface here.
        assert!(
            build.modernization.len() <= 10,
            "slot count {} exceeds the pinned slot bound",
            build.modernization.len()
        );
        assert!(build.abilities.len() <= 8, "ability slots exceed the bound");
        assert!(
            build.ecoboosts.len() <= 4,
            "ecoboost slots exceed the bound"
        );
    }
    eprintln!(
        "[build-15.10] {} vehicle builds decoded, {} skipped",
        decoded.diagnostics.builds_decoded, decoded.diagnostics.builds_skipped
    );
}

#[test]
fn vehicle_build_walk_rejects_a_desynced_create_state() {
    let payload = hex_literal(FIXTURE_ALLY_SELF_HEX);
    let state = &payload[38..];
    assert!(super::build::decode_vehicle_build(1, &state[..100], FIXTURE_VERSION).is_none());
    // Wrong property count byte.
    let mut wrong_count = state.to_vec();
    wrong_count[4] = 53;
    assert!(super::build::decode_vehicle_build(1, &wrong_count, FIXTURE_VERSION).is_none());
    // Declared total length disagrees with the slice.
    let mut wrong_len = state.to_vec();
    wrong_len[0] ^= 0xff;
    assert!(super::build::decode_vehicle_build(1, &wrong_len, FIXTURE_VERSION).is_none());
}

#[test]
fn builds_are_counted_as_skipped_on_older_client_versions() {
    // The synthetic container pins client 15.8.0: the decoder must leave
    // vehicle_builds empty, count each ship entity as skipped, and never run
    // a decode against the wrong property map.
    let decoded = decode_synthetic_replay();
    assert!(decoded.vehicle_builds.is_empty());
    assert_eq!(decoded.diagnostics.builds_decoded, 0);
    assert_eq!(
        decoded.diagnostics.builds_skipped, 2,
        "the synthetic replay has two ship entities"
    );
}

#[test]
fn build_decode_is_pinned_to_the_15_9_to_15_11_eras() {
    assert!(super::build::builds_supported(Some((15, 9, 0))));
    assert!(super::build::builds_supported(Some((15, 9, 7))));
    assert!(super::build::builds_supported(Some((15, 10, 0))));
    assert!(super::build::builds_supported(Some((15, 10, 12))));
    assert!(super::build::builds_supported(Some((15, 11, 0))));
    assert!(super::build::builds_supported(Some((15, 11, 7))));
    assert!(!super::build::builds_supported(Some((15, 8, 1))));
    // The NEXT era stays off until its own row is derived and verified --
    // never guessed from the previous one.
    assert!(!super::build::builds_supported(Some((15, 12, 0))));
    assert!(!super::build::builds_supported(Some((16, 0, 0))));
    assert!(!super::build::builds_supported(None));
}

/// 15.11 resolves to a property map identical to 15.10's, every patch inside
/// the era inherits it, and the era after it has no map at all.
#[test]
fn vehicle_property_tables_cover_15_11_with_the_15_10_map() {
    use crate::packets::property_tables::{
        VehiclePropertyTable, vehicle_property_table_for_version,
    };
    let ten = vehicle_property_table_for_version((15, 10, 0)).expect("15.10 map");
    let entries = |table: &VehiclePropertyTable| {
        table
            .properties
            .iter()
            .map(|entry| (entry.name, entry.fixed_width))
            .collect::<Vec<_>>()
    };
    for version in [(15, 11, 0), (15, 11, 7), (15, 11, 23)] {
        let map = vehicle_property_table_for_version(version).expect("15.11 map");
        assert_eq!(map.count, ten.count, "{version:?} property count");
        assert_eq!(
            map.ship_config, ten.ship_config,
            "{version:?} shipConfig index"
        );
        assert_eq!(
            map.crew_modifiers_compact_params, ten.crew_modifiers_compact_params,
            "{version:?} crew index"
        );
        assert_eq!(
            entries(map),
            entries(ten),
            "{version:?} exposed-property list"
        );
    }
    assert!(vehicle_property_table_for_version((15, 12, 0)).is_none());
}

/// The 15.10 modernization section is a per-slot GROUP list (selected id +
/// option list) instead of the flat id list: the same bytes must surface the
/// selected ids under the 15.10 grammar and be refused under the 15.9 one.
#[test]
fn ship_config_slot_groups_are_15_10_gated() {
    fn push_u32(blob: &mut Vec<u8>, value: u32) {
        blob.extend_from_slice(&value.to_le_bytes());
    }
    let mut blob = Vec::new();
    // header: version, ship_params_id, element_count (patched below), unit
    // count, one unit, 13.2+ unknown.
    for value in [1u32, 4_065_212_112, 0, 1, 100, 0] {
        push_u32(&mut blob, value);
    }
    // 15.10 slot groups: 3 slots — empty, selected=0xFF22_CD10 among two
    // options, selected=0xFF32_CD10 among three options.
    push_u32(&mut blob, 3);
    push_u32(&mut blob, 0);
    push_u32(&mut blob, 0);
    push_u32(&mut blob, 0xff22_cd10);
    push_u32(&mut blob, 2);
    push_u32(&mut blob, 0xff12_cd10);
    push_u32(&mut blob, 0xff22_cd10);
    push_u32(&mut blob, 0xff32_cd10);
    push_u32(&mut blob, 3);
    push_u32(&mut blob, 0xff32_cd10);
    push_u32(&mut blob, 0xff42_cd10);
    push_u32(&mut blob, 0xff52_cd10);
    // exteriors (empty), supply, color schemes (empty), 15.9 unknown.
    for _ in 0..4 {
        push_u32(&mut blob, 0);
    }
    // ability slots (2), ensign slots (0), ecoboost slots (1).
    push_u32(&mut blob, 2);
    push_u32(&mut blob, 0xff62_9fb0);
    push_u32(&mut blob, 0xff12_9fb0);
    push_u32(&mut blob, 0);
    push_u32(&mut blob, 1);
    push_u32(&mut blob, 0xff2f_efb0);
    let element_count = (blob.len() as u32 - 12) / 4;
    blob[8..12].copy_from_slice(&element_count.to_le_bytes());

    let config = super::build::decode_ship_config_blob(&blob, (15, 10, 0))
        .expect("15.10 slot groups decode");
    assert_eq!(config.modernization, [0xff22_cd10, 0xff32_cd10]);
    assert_eq!(config.abilities, [0xff62_9fb0, 0xff12_9fb0]);
    assert_eq!(config.ecoboosts, [0xff2f_efb0]);
    assert_eq!(config.units, [100]);

    // The flat grammar over these bytes reads the slot count as a
    // modernization count and then trips over the slot payloads; because a
    // wrong-era walk can coincidentally land back on section boundaries, the
    // version-less path prefers the NEWEST grammar (see the auto test below),
    // while an explicit era stays the caller's assertion of the layout.
    assert!(super::build::decode_ship_config_blob(&blob, (15, 10, 0)).is_some());

    // The version-less auto path picks 15.10 by the element-count header.
    let auto = super::build::decode_ship_config_blob_auto(&blob).expect("auto detects 15.10");
    assert_eq!(auto.modernization, [0xff22_cd10, 0xff32_cd10]);
    assert_eq!(auto.ship_params_id, 4_065_212_112);
}

/// 15.9's extra section is ExteriorStateKeeper.KillTagState — a COUNT plus that
/// many (exterior_id, enabled) u32 PAIRS, not a lone unknown u32. A blob that
/// actually carries kill tags must still land on the ability section: the
/// pre-pin "skip one u32" model would read the first pair as the ability count
/// and shift every later section.
#[test]
fn ship_config_kill_tag_pairs_are_walked() {
    fn push_u32(blob: &mut Vec<u8>, value: u32) {
        blob.extend_from_slice(&value.to_le_bytes());
    }
    let mut blob = Vec::new();
    // header: version, ship_params_id, element_count (patched below), unit
    // count, one unit, 13.2+ unknown.
    for value in [1u32, 4_065_212_112, 0, 1, 100, 0] {
        push_u32(&mut blob, value);
    }
    // modernization (flat, one id), exteriors (0), auto-buy flags (0), colors (0).
    for value in [1u32, 0xff12_cfb0, 0, 0, 0] {
        push_u32(&mut blob, value);
    }
    // kill-tag overrides: two entries — (0xFF12_AAAA, enabled), (0xFF22_BBBB, off).
    push_u32(&mut blob, 2);
    push_u32(&mut blob, 0xff12_aaaa);
    push_u32(&mut blob, 1);
    push_u32(&mut blob, 0xff22_bbbb);
    push_u32(&mut blob, 0);
    // ability slots (2), ensign slots (0), ecoboost slots (1).
    push_u32(&mut blob, 2);
    push_u32(&mut blob, 0xff62_9fb0);
    push_u32(&mut blob, 0xff12_9fb0);
    push_u32(&mut blob, 0);
    push_u32(&mut blob, 1);
    push_u32(&mut blob, 0xff2f_efb0);
    let element_count = (blob.len() as u32 - 12) / 4;
    blob[8..12].copy_from_slice(&element_count.to_le_bytes());

    let config = super::build::decode_ship_config_blob(&blob, (15, 9, 0))
        .expect("15.9 kill-tag section decodes");
    assert_eq!(config.abilities, [0xff62_9fb0, 0xff12_9fb0]);
    assert!(
        config.ensigns.is_empty(),
        "the kill-tag pairs must not shift ensigns"
    );
    assert_eq!(config.ecoboosts, [0xff2f_efb0]);

    // Without the 15.9 gate the kill-tag COUNT is read as the ability count: the
    // ability ids come out shifted (and the walk ends over the caps).
    let older = super::build::decode_ship_config_blob(&blob, (15, 8, 1));
    if let Some(older) = older {
        assert_ne!(
            older.abilities, config.abilities,
            "the pre-15.9 order must not agree with the pinned one"
        );
    }
}

/// The 15.9 shipConfig inserted one u32 between the color-scheme section and
/// the ability slots: the SAME bytes must read the ability section under the
/// 15.8 order and fail the sanity caps under the 15.9 order.
#[test]
fn ship_config_section_order_is_version_gated() {
    fn push_u32(blob: &mut Vec<u8>, value: u32) {
        blob.extend_from_slice(&value.to_le_bytes());
    }
    let mut blob = Vec::new();
    // header: version, ship_params_id, element_count, unit_count, units[1],
    // 13.2+ unknown field.
    for value in [1u32, 4_065_212_112, 0, 1, 100] {
        push_u32(&mut blob, value);
    }
    push_u32(&mut blob, 0); // >= 13.2 unknown
    // modernization section (1 item).
    push_u32(&mut blob, 1);
    push_u32(&mut blob, 0xff12_cfb0);
    // exteriors (empty), supply state, color schemes (empty).
    push_u32(&mut blob, 0);
    push_u32(&mut blob, 0);
    push_u32(&mut blob, 0);
    // ability slots (2), ensign slots (0), ecoboost slots (1).
    push_u32(&mut blob, 2);
    push_u32(&mut blob, 0xff62_9fb0);
    push_u32(&mut blob, 0xff12_9fb0);
    push_u32(&mut blob, 0);
    push_u32(&mut blob, 1);
    push_u32(&mut blob, 0xff2f_efb0);

    let old = super::build::decode_ship_config_blob(&blob, (15, 8, 1))
        .expect("15.8 layout matches the bytes");
    assert_eq!(old.abilities, [0xff62_9fb0, 0xff12_9fb0]);
    assert!(old.ensigns.is_empty());
    assert_eq!(old.ecoboosts, [0xff2f_efb0]);

    // 15.9 reads the ability COUNT as the extra u32 slot, then interprets the
    // first ability id as a section count — over the sanity cap, so the whole
    // config is refused instead of silently shifted.
    assert!(super::build::decode_ship_config_blob(&blob, (15, 9, 0)).is_none());
}

/// Corpus check on the real reference capture (read-only): the decode layer
/// covers every vehicle, INCLUDING the enemy team, and the per-player values
/// stay within the format's slot bounds.
#[test]
fn decodes_every_vehicle_build_on_the_reference_capture() {
    let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
        corpus_skip("decodes_every_vehicle_build_on_the_reference_capture");
        return;
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    let stream = crate::meta::packet_stream_after_blocks(&bytes).expect("packet stream");
    let json = crate::meta::extract_descriptor_json(&bytes).expect("descriptor JSON");
    let raw: serde_json::Value = serde_json::from_str(&json).expect("descriptor must be JSON");
    let roster = crate::meta::roster_from_raw(std::path::Path::new(&path), &raw);
    let ship_relations: std::collections::HashMap<i64, i64> =
        roster.iter().map(|v| (v.ship_id, v.relation)).collect();
    let candidates: std::collections::HashSet<u32> = roster
        .iter()
        .filter(|v| v.ship_id > 0)
        .map(|v| v.ship_id as u32)
        .collect();
    let version = raw
        .get("clientVersionFromExe")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let decoded = decode_replay(stream, &candidates, version.as_deref(), false)
        .expect("reference capture must decode");
    eprintln!(
        "[build] {} vehicle builds decoded, {} skipped",
        decoded.diagnostics.builds_decoded, decoded.diagnostics.builds_skipped
    );
    assert!(
        decoded.vehicle_builds.len() >= 6,
        "the reference capture has 6 vehicles, got {}",
        decoded.vehicle_builds.len()
    );
    assert_eq!(
        decoded.vehicle_builds.len(),
        decoded.diagnostics.builds_decoded as usize,
        "diagnostics must count every decoded build"
    );
    let mut enemies = 0usize;
    for build in &decoded.vehicle_builds {
        assert!(
            candidates.contains(&build.ship_params_id),
            "build ship id {} must join the roster",
            build.ship_params_id
        );
        assert!(!build.units.is_empty(), "hull/module units must decode");
        assert!(build.modernization.len() <= 6);
        assert!(build.abilities.len() <= 6);
        assert_eq!(build.learned_skills.len(), 6);
        if ship_relations.get(&i64::from(build.ship_params_id)) == Some(&2) {
            enemies += 1;
        }
    }
    // Decode-layer completeness: the enemy team's builds are decoded too (the
    // IPC exit is what drops them).
    assert!(enemies >= 1, "enemy builds must exist in the decode layer");
}

// ── 15.10 shield + gun-heat streams (Bermuda Triangle event era) ────────────

/// `receiveShieldDamageInfo` args decode as
/// `i32 victimId, i32 hitOwnerId, u32 shieldDamage, u8 hitYaw`; anything that
/// is not exactly 13 bytes is rejected (the avatar arm's shape gate).
#[test]
fn decodes_shield_damage_info_args() {
    let mut args = Vec::new();
    args.extend_from_slice(&1201004i32.to_le_bytes());
    args.extend_from_slice(&963613i32.to_le_bytes());
    args.extend_from_slice(&770u32.to_le_bytes());
    args.push(0x40);
    let e = decode_shield_damage_info(20.3, &args).expect("13-byte args decode");
    assert_eq!(e.time, 20.3);
    assert_eq!(e.victim_id, 1201004);
    assert_eq!(e.attacker_id, 963613);
    assert_eq!(
        e.shield_damage, 770,
        "the SAP shield cap from the ammo panel"
    );
    assert_eq!(e.hit_yaw, 0x40);
    assert!(decode_shield_damage_info(0.0, &args[..12]).is_none());
    assert!(decode_shield_damage_info(0.0, &[]).is_none());
}

/// `setGunOverheated` args decode as `u8 weaponType, u8 gunID, BOOL
/// isOverheated`; wrong lengths are rejected.
#[test]
fn decodes_gun_overheated_args() {
    let e = decode_gun_overheated(61.0, 963613, &[0, 2, 1]).expect("3-byte args");
    assert_eq!(e.entity_id, 963613);
    assert_eq!(e.weapon_type, 0);
    assert_eq!(e.gun_id, 2);
    assert!(e.is_overheated);
    let off = decode_gun_overheated(62.0, 963613, &[0, 2, 0]).expect("cool-down");
    assert!(!off.is_overheated);
    assert!(decode_gun_overheated(0.0, 963613, &[0, 2]).is_none());
    assert!(decode_gun_overheated(0.0, 963613, &[]).is_none());
}

/// The nested `state.shield` byte path: the reference capture's exact
/// payload shapes decode to their HP values, and every neighbouring
/// fixed-dict key (ATBA targets, decals) with the same framing stays out.
#[test]
fn parses_shield_state_nested_byte_paths() {
    let g = crate::layout_tables::vehicle_gun_state_for(Some((15, 10, 0))).expect("15.10 row");
    // remainingHP update: `ED 68 <u32>` — key 3 (shield), stop, field 1.
    let (is_max, v) = parse_shield_state_nested(&[0xED, 0x68, 0x2D, 0x12, 0x00, 0x00], g, 54, 55)
        .expect("shield remainingHP update");
    assert!(!is_max);
    assert_eq!(v, 4653, "a reference-capture value");
    // maxHp update: field selector 0.
    let (is_max, v) = parse_shield_state_nested(&[0xED, 0x60, 0x88, 0x13, 0x00, 0x00], g, 54, 55)
        .expect("shield maxHp update");
    assert!(is_max);
    assert_eq!(v, 5000);
    // ATBA target (`ED B4 <entity id>`) shares byte 0 but not the key bits.
    assert!(parse_shield_state_nested(&[0xED, 0xB4, 0xBD, 0x59, 0x12, 0x00], g, 54, 55).is_none());
    // A descend-into-field marker (bit 4 set) is never a leaf SetKey.
    assert!(parse_shield_state_nested(&[0xED, 0x78, 0x2D, 0x12, 0x00, 0x00], g, 54, 55).is_none());
    // Wrong enclosing property index / wrong lengths / wrong table shape.
    assert!(parse_shield_state_nested(&[0xED, 0x68, 0x2D, 0x12], g, 54, 55).is_none());
    assert!(parse_shield_state_nested(&[0xEC, 0x68, 0x2D, 0x12, 0x00, 0x00], g, 54, 55).is_none());
    assert!(
        parse_shield_state_nested(&[0xED, 0x68, 0x2D, 0x12, 0x00, 0x00], g, 53, 55).is_none(),
        "byte 0 encodes index 54, not 53"
    );
    assert!(
        parse_shield_state_nested(&[0xED, 0x68, 0x2D, 0x12, 0x00, 0x00], g, 54, 65).is_none(),
        "a 65-property table needs 7 path bits — the walk refuses"
    );
    assert!(
        parse_shield_state_nested(&[0xED, 0x68, 0x2D, 0x12, 0x00, 0x00], g, 54, 0).is_none(),
        "an empty table decodes nothing"
    );
}

/// End-to-end: the frame walk lifts all four 15.10 surfaces — the avatar's
/// shield-damage broadcast, the vehicle zero-arg markers, the per-gun
/// overheat transitions and the nested shield-HP updates — and everything
/// stays empty without the exact-minor pin.
#[test]
fn walk_frames_collects_shield_and_overheat_streams() {
    fn frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&time.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    fn entity_create(eid: i32, etype: i16) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&etype.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&[0u8; 24]);
        p
    }
    fn method_call(eid: i32, mid: i32, args: &[u8]) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&mid.to_le_bytes());
        p.extend_from_slice(&(args.len() as u32).to_le_bytes());
        p.extend_from_slice(args);
        p
    }
    fn nested(eid: i32, blob: &[u8]) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.push(0);
        p.extend_from_slice(&(blob.len() as u32).to_le_bytes());
        p.extend_from_slice(blob);
        p
    }
    let mut stream = Vec::new();
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(963613, ENTITY_TYPE_VEHICLE),
    ));
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(963614, ENTITY_TYPE_AVATAR),
    ));
    // Shield damage on the avatar (id 87, 13-byte args).
    let mut dmg = Vec::new();
    dmg.extend_from_slice(&963613i32.to_le_bytes());
    dmg.extend_from_slice(&963613i32.to_le_bytes());
    dmg.extend_from_slice(&770u32.to_le_bytes());
    dmg.push(181);
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        20.3,
        &method_call(963614, 87, &dmg),
    ));
    // Zero-arg vehicle markers: shieldHit (1) then shieldRegen (0).
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        2.7,
        &method_call(963613, 1, &[]),
    ));
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        9.1,
        &method_call(963613, 0, &[]),
    ));
    // Gun overheat on (21, 3-byte args).
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        61.0,
        &method_call(963613, 21, &[0, 2, 1]),
    ));
    // Nested shield HP: remainingHP 4653 then maxHp 5000 (out of order in
    // time on purpose — the walk sorts).
    stream.extend(frame(
        PACKET_NESTED_PROPERTY,
        8.0,
        &nested(963613, &[0xED, 0x60, 0x88, 0x13, 0x00, 0x00]),
    ));
    stream.extend(frame(
        PACKET_NESTED_PROPERTY,
        5.0,
        &nested(963613, &[0xED, 0x68, 0x2D, 0x12, 0x00, 0x00]),
    ));
    // ATBA traffic on the same vehicle shares the framing, not the key —
    // it must stay out of the shield timeline.
    stream.extend(frame(
        PACKET_NESTED_PROPERTY,
        8.5,
        &nested(963613, &[0xED, 0xB4, 0xBD, 0x59, 0x12, 0x00]),
    ));
    // An avatar-carried nested blob must not leak into the vehicle stream.
    stream.extend(frame(
        PACKET_NESTED_PROPERTY,
        8.75,
        &nested(963614, &[0xED, 0x68, 0x2D, 0x12, 0x00, 0x00]),
    ));

    let g = crate::layout_tables::vehicle_gun_state_for(Some((15, 10, 0))).expect("15.10 row");
    // The avatar method ids must be pinned for the shield-damage arm to
    // fire at all; the 15.10 row carries receiveShieldDamageInfo, the
    // 15.9-era rows (like the pre-15.8 reference) carry None.
    let profile = |gun: Option<crate::layout_tables::VehicleGunStateRow>, ver: (u32, u32, u32)| {
        let client = format!("{},{},{},0", ver.0, ver.1, ver.2);
        LayoutProfile {
            methods: Some(method_ids_for_version(Some(client.as_str()))),
            gun_state: gun,
            state_property_index: gun.map(|_| 54),
            ..profile_for(false)
        }
    };
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile(Some(g), (15, 10, 0)),
        Some((15, 10, 0)),
    );
    assert_eq!(decoded.shield_damage_events.len(), 1);
    let e = &decoded.shield_damage_events[0];
    assert_eq!(e.victim_id, 963613);
    assert_eq!(e.attacker_id, 963613);
    assert_eq!(e.shield_damage, 770);
    assert_eq!(e.hit_yaw, 181);
    assert_eq!(decoded.shield_markers.len(), 2, "hit + regen");
    assert!(!decoded.shield_markers[0].is_regen, "hit first in time");
    assert!(decoded.shield_markers[1].is_regen);
    assert_eq!(decoded.gun_overheats.len(), 1);
    assert!(decoded.gun_overheats[0].is_overheated);
    assert_eq!(decoded.gun_overheats[0].gun_id, 2);
    // The nested shield timeline: exactly the two HP updates, time-sorted,
    // ATBA and avatar-side blobs filtered out.
    assert_eq!(decoded.shield_state_events.len(), 2);
    assert!((decoded.shield_state_events[0].time - 5.0).abs() < 1e-6);
    assert!(!decoded.shield_state_events[0].is_max_hp);
    assert_eq!(decoded.shield_state_events[0].value, 4653);
    assert!(decoded.shield_state_events[1].is_max_hp);
    assert_eq!(decoded.shield_state_events[1].value, 5000);

    // Without the pin (an older client) every stream stays empty — the
    // raw method calls still flow through the histogram untouched.
    let off = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile(None, (15, 9, 0)),
        Some((15, 9, 0)),
    );
    assert!(off.shield_damage_events.is_empty());
    assert!(off.shield_markers.is_empty());
    assert!(off.gun_overheats.is_empty());
    assert!(off.shield_state_events.is_empty());
}

/// The 15.10 shield/overheat streams against the real replay (skips without
/// `WOWSP_TEST_REPLAY`): structural invariants only — the corpus replay may
/// be any 15.10+ capture, so exact counts stay with the reference-pinned
/// diagnostics above. Pre-15.10 replays decode nothing by design.
#[test]
fn shield_streams_on_real_replay() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("shield_streams_on_real_replay");
        return;
    };
    let Some(version) = decoded.version.as_deref().and_then(parse_version_key) else {
        eprintln!("skipped: replay carries no parsable version");
        return;
    };
    if version < (15, 10, 0) {
        assert!(decoded.shield_damage_events.is_empty());
        assert!(decoded.shield_state_events.is_empty());
        assert!(decoded.shield_markers.is_empty());
        assert!(decoded.gun_overheats.is_empty());
        eprintln!("skipped: replay {version:?} predates the 15.10 shield pin");
        return;
    }
    let vehicles: std::collections::HashSet<i32> = decoded
        .kinds
        .iter()
        .filter(|(_, k)| k.entity_type == ENTITY_TYPE_VEHICLE)
        .map(|(eid, _)| *eid)
        .collect();
    // The damage broadcast: victimId joins a live VEHICLE, hitOwnerId the
    // attacker's owner entity — an avatar id when the broadcast names the
    // attacker (the reference capture only names the recorder's own hits),
    // the 0 sentinel otherwise.
    let avatars: std::collections::HashSet<i32> = decoded
        .kinds
        .iter()
        .filter(|(_, k)| k.entity_type == ENTITY_TYPE_AVATAR)
        .map(|(eid, _)| *eid)
        .collect();
    for e in &decoded.shield_damage_events {
        assert!(
            vehicles.contains(&e.victim_id),
            "victim {} must be a vehicle",
            e.victim_id
        );
        assert!(
            e.attacker_id == 0
                || vehicles.contains(&e.attacker_id)
                || avatars.contains(&e.attacker_id),
            "attacker {} must be a vehicle, an avatar or the no-owner sentinel",
            e.attacker_id
        );
    }
    // The HP timeline stays within physical bounds and names vehicles.
    let mut max_by_entity: std::collections::BTreeMap<i32, u32> = std::collections::BTreeMap::new();
    for e in &decoded.shield_state_events {
        assert!(
            vehicles.contains(&e.entity_id),
            "state entity must be a vehicle"
        );
        if e.is_max_hp {
            max_by_entity.insert(e.entity_id, e.value);
        } else if let Some(&max) = max_by_entity.get(&e.entity_id) {
            assert!(
                e.value <= max,
                "remaining {} exceeds max {} for entity {}",
                e.value,
                max,
                e.entity_id
            );
        }
    }
    for m in &decoded.shield_markers {
        assert!(
            vehicles.contains(&m.entity_id),
            "marker entity must be a vehicle"
        );
    }
    for g in &decoded.gun_overheats {
        assert!(
            vehicles.contains(&g.entity_id),
            "overheat entity must be a vehicle"
        );
    }
    eprintln!(
        "[shield15] damage={} state={} markers={} overheat={} ships={}",
        decoded.shield_damage_events.len(),
        decoded.shield_state_events.len(),
        decoded.shield_markers.len(),
        decoded.gun_overheats.len(),
        max_by_entity.len(),
    );
}
/// End-to-end: the 14.5 shape of the vehicle consumable stream. Same method
/// id pin resolves through the layout table, but the args are the pre-blob
/// "u8 consumable id, f32 workTimeLeft" (5 bytes) — the walk must lift them
/// with the era flag, and 15.x calls (7-byte blob form) must still decode on
/// their own row. This is the stream the grey recoverable HP bar feeds on.
#[test]
fn walk_frames_decodes_145_consumable_uses() {
    fn frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        f.extend_from_slice(&ptype.to_le_bytes());
        f.extend_from_slice(&time.to_le_bytes());
        f.extend_from_slice(payload);
        f
    }
    fn entity_create(eid: i32, etype: i16) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&etype.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&0i32.to_le_bytes());
        p.extend_from_slice(&[0u8; 24]);
        p
    }
    fn method_call(eid: i32, mid: i32, args: &[u8]) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&eid.to_le_bytes());
        p.extend_from_slice(&mid.to_le_bytes());
        p.extend_from_slice(&(args.len() as u32).to_le_bytes());
        p.extend_from_slice(args);
        p
    }
    let mut repair = vec![8u8]; // repair party, 28 s work time
    repair.extend_from_slice(&28.0f32.to_le_bytes());
    let mut fighter = vec![9u8]; // carrier patrol fighter, 600 s
    fighter.extend_from_slice(&600.0f32.to_le_bytes());
    let mut stream = Vec::new();
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(845640, ENTITY_TYPE_VEHICLE),
    ));
    stream.extend(frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &entity_create(845628, ENTITY_TYPE_VEHICLE),
    ));
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        220.5,
        &method_call(845640, 27, &repair),
    ));
    stream.extend(frame(
        PACKET_ENTITY_METHOD,
        82.4,
        &method_call(845628, 27, &fighter),
    ));
    // The method-id table MUST resolve too: the walk bails out before the
    // vehicle branch when no table is pinned (a pre-0.11.6 replay).
    let methods = crate::method_tables::method_ids_for_version(Some("14,5,0,10087791"));
    let profile = |e11: Option<E11MethodIds>| LayoutProfile {
        methods: Some(methods),
        e11,
        ..profile_for(false)
    };
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile(e11_method_ids(Some((14, 5, 0)))),
        Some((14, 5, 0)),
    );
    assert_eq!(decoded.consumable_uses.len(), 2);
    let repair = &decoded.consumable_uses[0];
    assert_eq!(repair.entity_id, 845640);
    assert_eq!(repair.consumable_id, 8);
    assert!((repair.duration - 28.0).abs() < 1e-4);
    assert_eq!(repair.usage_type, 0, "the 14.5 wire has no usage variant");
    let fighter = &decoded.consumable_uses[1];
    assert_eq!(fighter.consumable_id, 9);
    assert!((fighter.duration - 600.0).abs() < 1e-4);

    // Without the 14.5 pin the same calls decode nothing ...
    let off = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile(None),
        Some((14, 5, 0)),
    );
    assert!(off.consumable_uses.is_empty());
    // ... and the 15.8 pin (blob shape, other ids) must not mis-read them.
    let on_158 = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile(e11_method_ids(Some((15, 8, 0)))),
        Some((14, 5, 0)),
    );
    assert!(on_158.consumable_uses.is_empty());
}

/// The 14.5 damage-stat pin: the exact-minor layout row resolves avatar id
/// 149, the receiveDamageStat BLOB decodes on it, and neither the wrong id nor
/// the unpinned 14.6 row reads anything.
#[test]
fn walk_frames_decodes_145_damage_stat() {
    // Byte-for-byte the 15.8 fixture: BLOB length prefix + pickle-proto-2 dict
    // {(weapon 28, category 0): [count 4, total 2640.0]}. The 14.5 wire is the
    // same shape (the probe's 59 calls all parse with this decoder).
    let pickle: Vec<u8> = vec![
        0x80, 0x02, 0x7d, 0x71, 0x01, 0x4b, 0x1c, 0x4b, 0x00, 0x86, 0x71, 0x02, 0x5d, 0x71, 0x03,
        0x28, 0x4b, 0x04, 0x47, 0x40, 0xa4, 0xa0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x65, 0x73, 0x2e,
    ];
    let mut args = vec![pickle.len() as u8];
    args.extend_from_slice(&pickle);
    // The avatar method branch only runs on a type-1 entity, so create the
    // recorder's avatar first (the real capture's entity 845627).
    let mut create = Vec::new();
    create.extend_from_slice(&845627i32.to_le_bytes());
    create.extend_from_slice(&ENTITY_TYPE_AVATAR.to_le_bytes());
    create.extend_from_slice(&0i32.to_le_bytes());
    create.extend_from_slice(&0i32.to_le_bytes());
    create.extend_from_slice(&[0u8; 24]);
    let stream = |method_id: i32| {
        let mut payload = Vec::new();
        payload.extend_from_slice(&845627i32.to_le_bytes());
        payload.extend_from_slice(&method_id.to_le_bytes());
        payload.extend_from_slice(&(args.len() as u32).to_le_bytes());
        payload.extend_from_slice(&args);
        let mut s = wire_frame(PACKET_ENTITY_CREATE, 0.0, &create);
        s.extend(wire_frame(PACKET_ENTITY_METHOD, 100.75, &payload));
        s
    };
    let pinned = build_layout_profile(Some((14, 5, 0)), false, Some("14,5,0,10087791"));
    assert_eq!(pinned.damage_stat_method, Some(149));
    let decoded = walk_frames(
        &stream(149),
        &std::collections::HashSet::new(),
        false,
        &pinned,
        Some((14, 5, 0)),
    );
    assert_eq!(decoded.damage_stats.len(), 1);
    let sample = &decoded.damage_stats[0];
    assert_eq!(sample.weapon, 28);
    assert_eq!(sample.category, 0);
    assert_eq!(sample.count, 4);
    assert!((sample.total - 2640.0).abs() < 1e-9);
    assert!((sample.time - 100.75).abs() < 1e-6);

    // Same call, wrong id: the pin must not fall through to a neighbouring id.
    let wrong = walk_frames(
        &stream(150),
        &std::collections::HashSet::new(),
        false,
        &pinned,
        Some((14, 5, 0)),
    );
    assert!(wrong.damage_stats.is_empty());

    // Neighbouring minor (14.6) has no pin: the same 149 call decodes nothing.
    let unpinned = build_layout_profile(Some((14, 6, 0)), false, Some("14,6,0,10087791"));
    assert_eq!(unpinned.damage_stat_method, None);
    let off = walk_frames(
        &stream(149),
        &std::collections::HashSet::new(),
        false,
        &unpinned,
        Some((14, 6, 0)),
    );
    assert!(off.damage_stats.is_empty());
}

// ── operation/scenario battle tasks (BattleLogic `state.tasks`) ────────────

/// Build one EntityCreate payload (the 38-byte fixed prefix other tests use).
fn battle_logic_create(eid: i32, etype: i16) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&eid.to_le_bytes());
    p.extend_from_slice(&etype.to_le_bytes());
    p.extend_from_slice(&0i32.to_le_bytes());
    p.extend_from_slice(&0i32.to_le_bytes());
    p.extend_from_slice(&[0u8; 24]);
    p
}

/// Build one NestedPropertyUpdate (0x23) payload: `eid i32, is_slice u8,
/// size u32, blob`.
fn nested_update_payload(eid: i32, is_slice: bool, blob: &[u8]) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&eid.to_le_bytes());
    p.push(u8::from(is_slice));
    p.extend_from_slice(&(blob.len() as u32).to_le_bytes());
    p.extend_from_slice(blob);
    p
}

fn hex_bytes(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("valid hex"))
        .collect()
}

/// End-to-end frame-walk wiring: BattleLogic entity + real task blobs produce
/// time-ordered task snapshots; other nested properties on the same entity
/// (weather, key objects) and task-shaped blobs on other entity types are
/// ignored; an unpinned version leaves the stream empty without error.
#[test]
fn operation_battle_tasks_decode_from_frames() {
    // Real 15.11.0 s12 WW2_OP1 blobs: MAIN_TASK_1 add (array len 0), the
    // SECONDARY countdown add (array len 1), plus a weather and a key-object
    // nested update that ride the same BattleLogic stream.
    let add_main = hex_bytes(
        "bd400101154f505f31325f5757325f4d41494e5f5441534b5f31010200000000000000000200000100001569636f6e5f7461736b5f646566656e645f616c6c790c78016b60f2d3030002d400ff",
    );
    let add_timer = hex_bytes(
        "bd4c0102264f505f31325f5757325f5345434f4e444152595f5441534b5f47554152445f494e5f54494d4501060000006c0200000303000001001f5345434f4e444152595f5441534b5f315f4553434f52545f494e5f54494d451169636f6e5f7461736b5f6d6f76655f746f0c78016b60f2d3030002d400ff",
    );
    let weather = hex_bytes("bcb48001b0c7c4ffb0c7c4ff0000b004");
    let key_object =
        hex_bytes("bcc001104b65795f4f626a6563745f48505f334201ab64110000d09d460000d09d46");
    const BATTLE_LOGIC: i32 = 1_139_863;
    const VEHICLE: i32 = 700;

    let mut stream = Vec::new();
    stream.extend(wire_frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &battle_logic_create(BATTLE_LOGIC, ENTITY_TYPE_BATTLE_LOGIC),
    ));
    stream.extend(wire_frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &battle_logic_create(VEHICLE, ENTITY_TYPE_VEHICLE),
    ));
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        32.056,
        &nested_update_payload(BATTLE_LOGIC, true, &add_main),
    ));
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        35.0,
        &nested_update_payload(BATTLE_LOGIC, false, &weather),
    ));
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        36.244,
        &nested_update_payload(BATTLE_LOGIC, true, &add_timer),
    ));
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        37.0,
        &nested_update_payload(BATTLE_LOGIC, true, &key_object),
    ));
    // A task-shaped blob on a non-BattleLogic entity must not decode.
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        38.0,
        &nested_update_payload(VEHICLE, true, &add_main),
    ));

    let mut profile = profile_for(false);
    profile.battle_logic_state = crate::layout_tables::battle_logic_state_for(Some((15, 11, 0)));
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        Some((15, 11, 0)),
    );
    assert_eq!(decoded.battle_tasks.len(), 2);
    let first = &decoded.battle_tasks[0];
    assert_eq!(first.index, 0);
    assert_eq!(first.id, "OP_12_WW2_MAIN_TASK_1");
    assert_eq!(first.category, 1);
    assert_eq!(first.status, 1);
    assert!((first.time - 32.056).abs() < 1e-3);
    let second = &decoded.battle_tasks[1];
    assert_eq!(second.index, 1);
    assert_eq!(second.id, "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME");
    assert_eq!(second.name, "SECONDARY_TASK_1_ESCORT_IN_TIME");
    assert_eq!(second.category, 2);
    assert_eq!(second.task_type, 3);
    assert_eq!(second.current_value, 620);
    assert_eq!(second.start_time, 6);
    assert!((second.time - 36.244).abs() < 1e-3);

    // Unknown version: layout resolves None → no task stream, no error.
    profile.battle_logic_state = crate::layout_tables::battle_logic_state_for(Some((15, 10, 0)));
    assert!(profile.battle_logic_state.is_none());
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        Some((15, 10, 0)),
    );
    assert!(decoded.battle_tasks.is_empty());

    // Non-operation battle: BattleLogic streams only weather / key objects →
    // no task snapshots even though the layout is pinned.
    let mut non_op = Vec::new();
    non_op.extend(wire_frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &battle_logic_create(BATTLE_LOGIC, ENTITY_TYPE_BATTLE_LOGIC),
    ));
    non_op.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        10.0,
        &nested_update_payload(BATTLE_LOGIC, false, &weather),
    ));
    non_op.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        11.0,
        &nested_update_payload(BATTLE_LOGIC, true, &key_object),
    ));
    let mut profile = profile_for(false);
    profile.battle_logic_state = crate::layout_tables::battle_logic_state_for(Some((15, 11, 0)));
    let decoded = walk_frames(
        &non_op,
        &std::collections::HashSet::new(),
        false,
        &profile,
        Some((15, 11, 0)),
    );
    assert!(decoded.battle_tasks.is_empty());
}

/// Diagnostic: print the decoded operation task timeline for a real replay.
/// Run with `WOWSP_TEST_REPLAY=path/to/operation.wowsreplay -- --nocapture`.
#[test]
fn dump_operation_battle_tasks() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("dump_operation_battle_tasks");
        return;
    };
    for e in &decoded.battle_tasks {
        eprintln!(
            "  t={:8.3} idx={:2} cat={} status={} cur={:5} tgt={:5} type={} start={:5} achieved={} close={} id={} name={} icon={}",
            e.time,
            e.index,
            e.category,
            e.status,
            e.current_value,
            e.target_value,
            e.task_type,
            e.start_time,
            e.target_value_achieved,
            e.close_time,
            e.id,
            e.name,
            e.icon,
        );
    }
    let mut ids: Vec<&str> = decoded.battle_tasks.iter().map(|e| e.id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    eprintln!(
        "battle_tasks: {} events across {} distinct tasks",
        decoded.battle_tasks.len(),
        ids.len()
    );
}

// ── team score timeline (BattleLogic `state.missions.teamsScore`) ───────────

/// End-to-end frame-walk wiring: the real 15.11 BattleLogic create payload
// seeds team ids/scores and teamWinScore; real 0x23 score field updates are
// applied in time order; unrelated/non-BattleLogic payloads are ignored and
// the unpinned layout yields an empty timeline.
#[test]
fn battle_scores_decode_from_frames() {
    const BATTLE_LOGIC: i32 = 858_429;
    let create = hex_bytes(&[
        "3d190d000b00c215000000000000000000000000000000000000000000000000000000000000d40000000c00",
        "020103028d0303000004000005fe000600000000000000000000000007000000023d3904003e39040000",
        "0000000000b0c7c4ff00000000010102000000020001060001e8030000020001051e002d000944657374726f796572",
        "19002800095375626d6172696e6523003200074372756973657228003c000a426174746c65736869702d00",
        "41000a416972436172726965720000000002002c01012c01e803000000000000000000000100013c00000008",
        "02020002010209000a000000000000000b01b0c7acff000000000000000000000000"
    ].concat());
    let team0_302 = hex_bytes("bcf7902e01");
    let team1_302 = hex_bytes("bcf7d02e01");
    let team0_304 = hex_bytes("bcf7903001");
    let weather = hex_bytes("bcb48001b0c7c4ffb0c7c4ff0000b004");

    let mut stream = Vec::new();
    stream.extend(wire_frame(PACKET_ENTITY_CREATE, 0.0, &create));
    stream.extend(wire_frame(
        PACKET_ENTITY_CREATE,
        0.0,
        &battle_logic_create(700, ENTITY_TYPE_VEHICLE),
    ));
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        24.63,
        &nested_update_payload(BATTLE_LOGIC, false, &weather),
    ));
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        30.532,
        &nested_update_payload(BATTLE_LOGIC, false, &team0_302),
    ));
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        30.532,
        &nested_update_payload(BATTLE_LOGIC, false, &team1_302),
    ));
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        36.366,
        &nested_update_payload(BATTLE_LOGIC, false, &team0_304),
    ));
    // Same-shaped blob on the Vehicle entity must not decode.
    stream.extend(wire_frame(
        PACKET_NESTED_PROPERTY,
        40.0,
        &nested_update_payload(700, false, &team0_302),
    ));

    let mut profile = profile_for(false);
    profile.battle_logic_state = crate::layout_tables::battle_logic_state_for(Some((15, 11, 0)));
    let decoded = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        Some((15, 11, 0)),
    );
    let expected = |time, team_id, score| wowsp_tauri_shared::ScoreTimelineEvent {
        time,
        team_id,
        score,
    };
    assert_eq!(
        decoded.score_events,
        vec![
            expected(0.0, 0, 300),
            expected(0.0, 1, 300),
            expected(30.532, 0, 302),
            expected(30.532, 1, 302),
            expected(36.366, 0, 304),
        ]
    );
    assert_eq!(decoded.win_score, Some(1000));

    // Unpinned version: no layout, no timeline and no guessed win score.
    profile.battle_logic_state = crate::layout_tables::battle_logic_state_for(Some((15, 10, 0)));
    assert!(profile.battle_logic_state.is_none());
    let off = walk_frames(
        &stream,
        &std::collections::HashSet::new(),
        false,
        &profile,
        Some((15, 10, 0)),
    );
    assert!(off.score_events.is_empty());
    assert_eq!(off.win_score, None);
}

/// Diagnostic: print the decoded score timeline for a real replay. Run with
/// `WOWSP_TEST_REPLAY=path/to/replay.wowsreplay -- --ignored --nocapture`.
#[test]
#[ignore]
fn dump_battle_scores() {
    let Some(decoded) = decoded_real_replay() else {
        corpus_skip("dump_battle_scores");
        return;
    };
    eprintln!(
        "battle scores: {} events, win_score={:?}",
        decoded.score_events.len(),
        decoded.win_score
    );
    let head = 8.min(decoded.score_events.len());
    for e in &decoded.score_events[..head] {
        eprintln!(
            "  head t={:8.3} team={} score={}",
            e.time, e.team_id, e.score
        );
    }
    let tail_start = decoded.score_events.len().saturating_sub(8);
    for e in &decoded.score_events[tail_start..] {
        eprintln!(
            "  tail t={:8.3} team={} score={}",
            e.time, e.team_id, e.score
        );
    }
    let mut last_time = f32::NEG_INFINITY;
    let mut latest: std::collections::BTreeMap<i8, u16> = std::collections::BTreeMap::new();
    let mut drops = 0usize;
    for e in &decoded.score_events {
        assert!(e.time >= last_time, "score events must be time ordered");
        assert!(
            e.team_id == 0 || e.team_id == 1,
            "unexpected team id {}",
            e.team_id
        );
        assert!(e.score <= 1000, "score {} exceeds the 1000 cap", e.score);
        if let Some(previous) = latest.insert(e.team_id, e.score) {
            if e.score < previous {
                drops += 1;
            }
        }
        last_time = e.time;
    }
    eprintln!(
        "  final per-team scores: {:?}; downward steps: {drops}",
        latest
    );
    if let Some(win_score) = decoded.win_score {
        assert!(win_score > 0, "win_score must be positive");
    }
}
