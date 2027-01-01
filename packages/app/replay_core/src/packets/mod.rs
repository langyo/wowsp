//! Replay packet-stream decoder (milestones M3 + entity-create).
//!
//! The `.wowsreplay` packet stream (everything after the JSON header blocks) is
//! Blowfish-ECB-encrypted with a hardcoded 16-byte game key, XOR-chained across
//! consecutive 8-byte plaintext blocks, then zlib-compressed. This module
//! reverses that and walks the resulting frame stream to extract entity
//! position trajectories (Position, 0x0a), entity-creation metadata
//! (EntityCreate, 0x05) and the battle-effect entity-method events (0x08):
//! artillery launches, torpedo launches/spreads and aircraft squadrons.
//!
//! Reference: `Monstrofil/replays_unpack` for framing, and
//! `MarshalPartyByJack/replay_unpack` (vendored in the local minimap_renderer
//! checkout) for the entity-method semantics. EntityMethod ids are BigWorld
//! "exposed indices" (client-method tables sorted by wire size) that drift
//! every game version — [`crate::method_tables`] resolves them per replay
//! version.
//! Battle-effect arg layouts come from the per-version `alias.xml` type
//! definitions: `SHOTS_PACK` / `TORPEDOES_PACK` / `receive_*MinimapSquadron`.
//!
//! Vehicle build payloads (`shipConfig` modules/upgrades/camouflage/signals/
//! consumables and the captain's `crewModifiersCompactParams`) ride the SAME
//! EntityCreate state stream as exposed PROPERTIES — decoded by [`build`], which
//! resolves the payloads BY NAME from the generated per-version property table
//! (`packets/property_tables.rs`, script `scripts/gen_property_tables.py`). The
//! output is the decode-layer
//! [`VehicleBuildRaw`] list: BOTH teams, so the app's IPC exit can decide what
//! to expose (it currently exposes allies only).
//!
//! Moved wholesale out of the Tauri app crate (`wowsp_tauri::commands::
//! packets`) into the reusable decoding core (wave 4a); the app re-exports
//! this module under its historical path.

use anyhow::{Result, anyhow, bail};

use std::collections::BTreeMap;
use std::io::Read;

use blowfish::Blowfish;
use blowfish::cipher::{Block, BlockCipherDecrypt, KeyInit};
use byteorder::BigEndian;
use flate2::read::ZlibDecoder;

use wowsp_tauri_shared::{EntityKind, PositionSample};

use crate::method_tables::{MethodIds, method_ids_for_version};

/// WoWS uses the big-endian Blowfish variant (PyCryptodome default).
type WowsBlowfish = Blowfish<BigEndian>;

/// The 16-byte WoWS Blowfish key (hardcoded in the game client; same for every
/// replay regardless of version).
const WOWS_BLOWFISH_KEY: [u8; 16] = [
    0x29, 0xB7, 0xC9, 0x09, 0x38, 0x3F, 0x84, 0x88, 0xFA, 0x98, 0xEC, 0x4E, 0x13, 0x19, 0x79, 0xFB,
];

/// Packet type for entity transform updates (position + heading). Self-describing
/// fixed layout — does NOT need the per-version entity DB. Extended fields
/// (health, speed, etc.) are parsed from the trailing payload when present.
const PACKET_POSITION: u32 = 0x0a;
/// Packet type for entity property updates (health, consumables, etc.).
const PACKET_ENTITY_PROPERTY: u32 = 0x07;
/// Packet type for entity creation. The fixed header (entityID / type /
/// vehicleId / spaceId / position / direction) is readable without the entity
/// DB; the trailing `state` BinaryStream (entity properties) is skipped.
const PACKET_ENTITY_CREATE: u32 = 0x05;
/// Packet type for entity destruction. Payload is just the entity id (i32) —
/// emitted when a ship is sunk / a transient (plane, torpedo) expires. We
/// record the time so the frontend can freeze + grey out sunk ships.
const PACKET_ENTITY_DESTROY: u32 = 0x06;
/// Packet type for the recorder's own-player position stream ("PlayerPosition"
/// in Monstrofil's `replays_unpack`). The recorder's own ship never emits
/// Position (0x0a) packets — its transform arrives here instead. Layout:
///   i32 entity_id, i32 linked_entity_id, f32×3 position, f32 yaw/pitch/roll.
/// Current WG clients (12.6+) and Lesta ≤26.9 use 0x2c; older builds use
/// 0x2b; Lesta 26.10 moved the own-ship half of this stream to
/// [`PACKET_PLAYER_POSITION_LESTA`].
const PACKET_PLAYER_POSITION: u32 = 0x2c;
/// Secondary position stream (0x2a) sharing the PlayerPosition 32-byte
/// layout; carried by transient entities on current clients (the reference
/// replay_unpack leaves it undecoded).
const PACKET_POSITION_AUX: u32 = 0x2a;
/// Lesta 26.10 moved the recorder's own-ship/squadron transform stream from
/// 0x2c (which keeps only the avatar anchor) onto this previously-unused
/// tail id, same 32-byte PlayerPosition layout. WG layouts leave the slot
/// empty (the gap between PACKET_PLAYER_POSITION and PACKET_CAMERA_FREELOOK,
/// 0x2d/0x2e undefined) and legacy ids are remapped before the match, so the
/// stream is family-gated on `LayoutProfile::lesta` rather than version-gated:
/// Lesta containers of any age either carry it (26.10+) or emit nothing
/// there, while a WG replay can never reach the arm. Verified on the
/// 26.10.0.8867689 Slava capture (2026-10-13): the own ship streamed 5792
/// 32-byte 0x2e packets and zero 0x0a/0x2c ones.
const PACKET_PLAYER_POSITION_LESTA: u32 = 0x2e;
/// Packet type for the recorder's own-player entity creation ("CellPlayerCreate"
/// in Monstrofil's `replays_unpack`). The avatar (the recorder's own player)
/// is created with this packet rather than EntityCreate (0x05); same layout.
const PACKET_CELL_PLAYER_CREATE: u32 = 0x01;
/// Avatar entity type id (spec index 1). Its method table drives the
/// battle-effect events (shots, torpedoes, squadrons, explosions).
const ENTITY_TYPE_AVATAR: i16 = 1;
/// Vehicle entity type id (spec index 2) — ships. Its method table carries
/// the per-vehicle client events (consumable uses, E11).
const ENTITY_TYPE_VEHICLE: i16 = 2;
/// SmokeScreen entity type id (spec index 4 in the ClientServerEntities
/// order, confirmed against the 15.8.0 `entities.xml`). Smoke clouds are real
/// entities: created when emission starts and despawned on dissipation.
const ENTITY_TYPE_SMOKE_SCREEN: i16 = 4;
/// BattleLogic entity type id (spec index 11 in the ClientServerEntities
/// order). Its `state` nested-property stream carries operation/scenario
/// battle tasks (`state.tasks`) and global weather.
const ENTITY_TYPE_BATTLE_LOGIC: i16 = 11;
/// NestedPropertyUpdate (0x23): nested property blob updates, used by
/// capture zones (InteractiveZone — type 13 pre-14.5.0, 14 after) to stream
/// their live capture progress (0..1 fraction at the tail of the payload).
const PACKET_NESTED_PROPERTY: u32 = 0x23;
/// SetWeaponLock (0x30): the recorder's weapon lock state change.
/// Payload: `u32 weapon_type, u32 lock_type, u32 target_id`.
const PACKET_SET_WEAPON_LOCK: u32 = 0x30;
/// BattleResults (0x22): post-battle statistics payload (a JSON string with a
/// u32 length prefix). Emitted once near match end.
const PACKET_BATTLE_RESULTS: u32 = 0x22;
/// Version (0x16): protocol version string (u32 len + utf8).
const PACKET_VERSION: u32 = 0x16;
/// Camera (0x25): recorder camera pose every tick (quat + pos + fov + dir).
const PACKET_CAMERA: u32 = 0x25;
/// Lesta 26.10 moved the camera stream one slot up onto 0x26 (WG uses that
/// id for the tiny BasePlayerCreateStub — parse_camera's ≥56-byte gate
/// rejects those, so the arm is family-gated rather than version-gated and
/// stays safe on both Lesta ≤26.9 and any WG container). The 60-byte
/// payload's first 32 bytes keep the WG camera layout exactly — quaternion
/// (x,y,z,w), position (x,y,z), fov — followed by 28 bytes of auxiliary
/// floats we do not decode. Verified on the 26.10.0.8867689 Slava capture
/// (2026-10-13): 7795 packets at ~9.4 Hz, every quaternion unit-norm, fov
/// sweeping 0.078..0.873 rad (the same zoom band WG cameras show), the
/// position tracking the recorder's ship (median offset 21 m).
const PACKET_CAMERA_LESTA: u32 = 0x26;
/// PlayerNetStats (0x1d): packed u32 (fps 8b | ping 16b | isLagging 1b).
const PACKET_NET_STATS: u32 = 0x1d;
/// Map (0x28): arena + map-name packet (carries the map's internal name).
const PACKET_MAP: u32 = 0x28;
/// EntityLeave (0x04) / EntityEnter (0x03): entities leaving/entering the
/// observed area (ships out of view, smoke/planes expiring).
const PACKET_ENTITY_LEAVE: u32 = 0x04;
const PACKET_ENTITY_ENTER: u32 = 0x03;
/// System/utility packets we decode and count (diagnostics only): server
/// tick rate, timestamp, init markers, base player create, create stub,
/// entity control, camera mode, camera freelook, sub controller, cruise
/// state, shot tracking, gun marker.
const PACKET_SERVER_TICK: u32 = 0x0e;
const PACKET_SERVER_TIMESTAMP: u32 = 0x0f;
const PACKET_INIT_FLAG: u32 = 0x10;
const PACKET_INIT_MARKER: u32 = 0x13;
const PACKET_BASE_PLAYER_CREATE: u32 = 0x00;
const PACKET_BASE_PLAYER_CREATE_STUB: u32 = 0x26;
const PACKET_ENTITY_CONTROL: u32 = 0x02;
const PACKET_CAMERA_MODE: u32 = 0x27;
const PACKET_CAMERA_FREELOOK: u32 = 0x2f;
const PACKET_SUB_CONTROLLER: u32 = 0x31;
/// CruiseState (0x32): the recorder's own discrete control presets —
/// `u32 controller, i32 level` (8-byte payload; see [`parse_cruise_state`]
/// and [`wowsp_tauri_shared::CruiseSample`] for the reverse-engineered
/// semantics). Legacy (<12.6.0) wire id is 0x31 via [`remap_legacy_packet_id`].
const PACKET_CRUISE_STATE: u32 = 0x32;
const PACKET_SHOT_TRACKING: u32 = 0x33;
const PACKET_GUN_MARKER: u32 = 0x18;
/// Packet type for entity method calls (0x08). Battle events that have no
/// dedicated entity (artillery salvos, torpedo spreads, squadron markers)
/// arrive here as client-method calls on the avatar (the recorder's own
/// entity). Method ids are per-version exposed indices — resolved through
/// [`method_ids_for_version`], never hardcoded.
const PACKET_ENTITY_METHOD: u32 = 0x08;

/// Experiment E11 method ids (see [`E11MethodIds`]): resolved per version
/// through the layout table's exact-minor pin (`layout_tables::e11_for`).
fn e11_method_ids(version_key: Option<(u32, u32, u32)>) -> Option<E11MethodIds> {
    crate::layout_tables::e11_for(version_key).map(|ids| E11MethodIds {
        avatar_update_minimap_vision_info: ids.avatar_update_minimap_vision_info,
        vehicle_on_consumable_used: ids.vehicle_on_consumable_used,
        consumable_use_params_blob: ids.consumable_use_params_blob,
    })
}

/// Experiment E11 method ids for the G1 candidate events that are not yet in
/// the generated [`MethodIds`] tables: the avatar's minimap vision stream and
/// the vehicle consumable-use stream. The engine-state projection needs no
/// method ids (properties are index-addressed) but shares the same 15.8.0
/// pin, so it rides on this being `Some`.
#[derive(Debug, Clone, Copy)]
struct E11MethodIds {
    avatar_update_minimap_vision_info: i32,
    vehicle_on_consumable_used: i32,
    /// The onConsumableUsed argument shape (see `layout_tables::E11Ids`):
    /// true = length-prefixed CONSUMABLE_USAGE_PARAMS blob + f32 workTimeLeft
    /// (15.2+), false = the 14.5 bare `u8 consumable id, f32 workTimeLeft`.
    consumable_use_params_blob: bool,
}

/// Version-dependent decoder inputs resolved once per replay: the method-id
/// table and the InteractiveZone entity-type index (13 before 14.5.0, 14 after
/// — `VehicleAppearance` was inserted into `entities.xml` ahead of it).
struct LayoutProfile {
    /// `None` when the replay predates every shipped table (pre-0.11.6): the
    /// exposed indices can't be trusted, so battle-effect decoding is disabled
    /// rather than risk plausible-looking garbage.
    methods: Option<&'static MethodIds>,
    zone_entity_type: i16,
    /// receive_wardAdded carries a trailing `wardType` byte from 13.2.0 on.
    ward_has_type: bool,
    /// SHOTKILL entries carry a nullable TERMINAL_BALLISTICS_INFO from 12.7.0
    /// on (flag byte; 29 bytes when present).
    shotkill_has_ballistics: bool,
    /// E11 experimental decoders (minimap vision, consumable uses, engine
    /// state projection) — only for versions whose ids/indices are pinned.
    e11: Option<E11MethodIds>,
    /// The recorder's `receiveDamageStat` exposed id. The generated method
    /// table leaves 14.5's row `None` (its defs ship the method but the id is
    /// suppressed until wire-probed), so the exact-minor layout pin
    /// (`layout_tables::damage_stat_for`) overrides it; the 15.8/15.10 ids
    /// still come from `methods`. `None` = the stream stays empty and the
    /// frontend keeps its HP-delta fallback.
    damage_stat_method: Option<i32>,
    /// Vehicle build decode (create-state property walk → shipConfig + crew
    /// modifiers). Pinned to the 15.9.x era (see `packets::build`; the 15.10
    /// shipConfig BINARY is an open item there); other versions skip it and
    /// count a diagnostic.
    builds: bool,
    /// 15.10+ shield/gun-heat layout (method ids + the `state`-nested
    /// SHIELD_STATE dict keys) — `None` on versions without the exact-minor
    /// pin; all four streams then stay empty.
    gun_state: Option<crate::layout_tables::VehicleGunStateRow>,
    /// Exposed property index of the Vehicle `state` property (the nested
    /// SHIELD_STATE's parent), resolved BY NAME from the version's property
    /// table; `None` when no table is pinned for the version.
    state_property_index: Option<u8>,
    /// 15.11+ BattleLogic nested-property layout for `state.tasks` (the
    /// operation/scenario battle-task stream). `None` on versions without an
    /// exact-minor pin (or Lesta): `battle_tasks` then stays empty.
    battle_logic_state: Option<crate::layout_tables::BattleLogicStateRow>,
    /// The arena's initial state broadcast (onArenaStateReceived) — the
    /// authoritative ship-entity → team/player mapping. `None` when the
    /// version's exposed id isn't pinned (>0); the arena player list then
    /// stays empty and consumers fall back to the shipId-join heuristics.
    arena_state_method: Option<i32>,
    /// The container family picks more than the method table: Lesta 26.10
    /// renumbered the tail position stream onto 0x2e
    /// ([`PACKET_PLAYER_POSITION_LESTA`]), an id WG layouts never emit.
    lesta: bool,
}

/// A single property change sample — one field of an entity updated at a
/// specific time. Health, speed, consumable state, etc.
#[derive(Debug, Clone)]
pub struct PropertyChange {
    pub time: f32,
    pub entity_id: i32,
    /// Property index within the entity definition (e.g. 20 = health for ships).
    pub property_index: u32,
    /// Raw value bytes (1, 2, or 4) packed little-endian into a u32. For
    /// size-4 float properties this is the f32 bit pattern.
    pub value: u32,
    /// Number of value bytes on the wire (1, 2, or 4).
    pub size: u8,
}

/// Output of decoding: per-entity trajectories plus the EntityCreate metadata
/// keyed by entity id (so the frontend can filter ships vs zones vs avatars),
/// a map of entity id → sink time for ships destroyed during the match, and
/// per-entity property change timelines (health, etc.).
pub struct DecodedReplay {
    /// The recorder's own SHIP entity id — the unique type-2 entity with
    /// zero Position (0x0a) samples that still rides the self stream (0x2c,
    /// or 0x2e on Lesta 26.10+; see `frames::recorder_ship_of`). `None` when
    /// the capture is ambiguous or carries no self stream.
    pub recorder_ship: Option<i32>,
    pub positions: BTreeMap<i32, Vec<PositionSample>>,
    pub kinds: BTreeMap<i32, EntityKind>,
    /// The InteractiveZone entity-type index THIS replay's layout uses
    /// (14 from client 14.5.0, 13 before; Lesta tracks WG). Stamped from
    /// the layout profile so consumers (`caps::cap_points_of` and any
    /// zone filter) never re-hardcode a version-dependent index (review
    /// M-4: a pre-14.5.0 replay used to lose its cap geometry silently).
    pub zone_entity_type: i16,
    /// Entity id → match time (seconds) at which the entity was destroyed.
    /// Ships whose id never appears here survived the whole match.
    pub destroys: BTreeMap<i32, f32>,
    /// Per-entity per-property change timelines (property_index → samples).
    pub properties: BTreeMap<i32, Vec<PropertyChange>>,
    /// Artillery launches (`receiveArtilleryShots` on the avatar): per-shell
    /// muzzle point, aim point and flight time.
    pub shell_launches: Vec<wowsp_tauri_shared::ShellLaunchEvent>,
    /// World-space shell impact points (`receiveExplosions` on the avatar).
    pub explosions: Vec<wowsp_tauri_shared::ExplosionEvent>,
    /// Torpedo launches (`receiveTorpedoes` on the avatar).
    pub torpedoes: Vec<wowsp_tauri_shared::TorpedoLaunch>,
    /// Depth-charge launches (`receiveDepthChargesPacks` on the avatar,
    /// E29) — the torpedo pack family shape without its homing dicts.
    /// Empty on versions whose exposed id isn't pinned or whose payloads
    /// fail the decoder's plausibility gates: the element layout is
    /// def-derived and not yet wire-verified against a 15.8+ ASW capture.
    pub depth_charges: Vec<wowsp_tauri_shared::DepthChargeLaunch>,
    /// Airstrike bomb-pack launches (`receivePlaneProjectilePack` on the
    /// avatar, E29) — the HE/AP bombs of CV strikes and the operation
    /// call-bombers consumables. Empty on versions whose exposed id isn't
    /// pinned or whose payloads fail the decoder's plausibility gates: the
    /// pack layout is def-derived and not yet wire-verified against a 15.8+
    /// CV / operation capture.
    pub plane_bombs: Vec<wowsp_tauri_shared::PlaneBombLaunch>,
    /// Homing-torpedo guidance updates (`receiveTorpedoDirection`).
    pub torpedo_steers: Vec<wowsp_tauri_shared::TorpedoSteer>,
    /// Capture-zone progress streams (NestedPropertyUpdate 0x23, entity
    /// type 14): 0..1 fraction of the current capture per entity.
    pub cap_progress: BTreeMap<i32, Vec<wowsp_tauri_shared::HpSample>>,
    /// Recorder weapon-lock timeline (SetWeaponLock 0x30).
    pub weapon_locks: Vec<wowsp_tauri_shared::WeaponLockEvent>,
    /// Raw post-battle statistics payload (BattleResults 0x22).
    pub battle_results: Option<String>,
    /// Every EntityMethod call (time, entity_id, method_id, arg_len) — a
    /// diagnostic surface for identifying yet-undecoded signals (team score
    /// updates, consumables, chat) without re-decoding the stream. Collected
    /// unconditionally; nothing reads it yet (protocol-diagnostics groundwork).
    #[allow(dead_code)]
    pub method_histogram: Vec<(f32, i32, i32, u32)>,
    /// First few raw argument blobs per (entity_id, method_id) for offline
    /// protocol identification (hex-dumped by the replay dump test). Kept
    /// alongside the histogram for the same reason.
    #[allow(dead_code)]
    pub method_arg_samples: std::collections::BTreeMap<(i32, i32), Vec<Vec<u8>>>,
    /// Protocol version string (0x16).
    pub version: Option<String>,
    /// Map name from the Map packet (0x28).
    pub map_name: Option<String>,
    /// Recorder camera timeline (0x25).
    pub camera: Vec<wowsp_tauri_shared::CameraSample>,
    /// Player net stats (0x1d).
    pub net_stats: Vec<wowsp_tauri_shared::NetStatsSample>,
    /// Entity id → last leave time (0x04).
    pub leaves: BTreeMap<i32, f32>,
    /// Camera-mode changes (0x27): (time, mode).
    pub camera_modes: Vec<wowsp_tauri_shared::HpSample>,
    /// Counts of decoded system packets (diagnostics).
    pub diagnostics: wowsp_tauri_shared::DiagnosticCounts,
    /// Aircraft squadrons (avatar receive_add/updateSquadron — 3D stream).
    pub squadron_creates: Vec<wowsp_tauri_shared::SquadronCreate>,
    pub squadron_planes: Vec<wowsp_tauri_shared::SquadronPlane>,
    /// Minimap squadron markers (avatar receive_add/update/removeMinimapSquadron).
    pub minimap_squadron_adds: Vec<wowsp_tauri_shared::MinimapSquadronAdd>,
    pub minimap_squadron_moves: Vec<wowsp_tauri_shared::MinimapSquadronMove>,
    pub minimap_squadron_removes: Vec<wowsp_tauri_shared::MinimapSquadronRemove>,
    /// Fighter-patrol wards (avatar receive_wardAdded / receive_wardRemoved).
    pub wards: Vec<wowsp_tauri_shared::WardEvent>,
    pub ward_removes: Vec<wowsp_tauri_shared::WardRemoveEvent>,
    /// Projectile kills (avatar receiveShotKills) — terminal impact points.
    pub shot_kills: Vec<wowsp_tauri_shared::ShotKillEvent>,
    /// Cumulative damage stats (avatar receiveDamageStat) — the server's
    /// authoritative per-weapon totals for the recorder, incl. aircraft
    /// weapons. Empty on versions whose exposed method id isn't pinned.
    pub damage_stats: Vec<wowsp_tauri_shared::DamageStatSample>,
    /// Battle chat timeline (avatar onChatMessage) — every player's messages
    /// with match timestamps. Empty when the version's exposed id isn't
    /// pinned or the payload fails the wire-shape check.
    pub chat_messages: Vec<wowsp_tauri_shared::ChatEvent>,
    /// In-battle achievement awards (avatar onAchievementEarned): a roster
    /// player earned a GameParams achievement at a match time.
    pub achievements: Vec<wowsp_tauri_shared::AchievementEvent>,
    /// The arena's initial player/bot state (onArenaStateReceived) — the
    /// authoritative ship-entity → team/player join. Empty when the version's
    /// exposed method id isn't pinned or the payload fails the shape checks.
    pub arena_players: Vec<wowsp_tauri_shared::ArenaPlayer>,
    /// Global-weather transitions (NestedPropertyUpdate 0x23 on the
    /// BattleLogic entity): the cyclone/storm timeline as interpolation
    /// windows between weather logics.
    pub weather_transitions: Vec<wowsp_tauri_shared::WeatherTransition>,
    /// Global-weather approach warnings (the same nested-property stream):
    /// one weather id + the battle second it fires at.
    pub weather_notifications: Vec<wowsp_tauri_shared::WeatherNotification>,
    /// Operation/scenario battle-task timeline (`BattleLogic.state.tasks`,
    /// NestedPropertyUpdate 0x23): full task snapshots in time order — one
    /// per add or field change. Empty on non-operation battles and on
    /// versions without a pinned BattleLogic nested layout.
    pub battle_tasks: Vec<wowsp_tauri_shared::BattleTaskEvent>,
    /// Team-score timeline (`BattleLogic.state.missions.teamsScore` nested
    /// updates plus the create-state baseline): current score snapshots in
    /// time order. Empty on versions without a pinned BattleLogic layout.
    pub score_events: Vec<wowsp_tauri_shared::ScoreTimelineEvent>,
    /// Latest `BattleLogic.state.missions.teamWinScore` from the same stream
    /// (e.g. 1000 in Domination); `None` when unpinned or absent.
    pub win_score: Option<i64>,
    /// Recorder control-input timeline (CruiseState, 0x32) — engine telegraph
    /// and rudder presets (experiment E2). Recorder-scoped, like `camera`.
    pub cruise: Vec<wowsp_tauri_shared::CruiseSample>,
    /// Smoke-screen lifecycles (entityType 4 entities, experiment E8):
    /// creation time/position plus radius / height walked out of the create
    /// state, with the observed dissipation time filled in from the entity's
    /// leave/destroy. Empty on streams without smoke.
    pub smoke_screens: Vec<wowsp_tauri_shared::SmokeScreenEvent>,
    /// Entity id of the recorder's own vehicle — recovered from the avatar's
    /// PlayerPosition (0x2c) packets: a subset of them link the avatar entity
    /// (created by CellPlayerCreate) to the vehicle it occupies. `None` when
    /// no link was seen.
    pub recorder_vehicle: Option<i32>,
    /// Minimap vision updates (avatar `updateMinimapVisionInfo`, experiment
    /// E11): the explicit spot/unspot stream — one entry per vehicle whose
    /// minimap marker state changed. Empty on versions without a pinned id.
    #[allow(dead_code)]
    pub vision_events: Vec<wowsp_tauri_shared::VisionEvent>,
    /// Consumable activations (Vehicle `onConsumableUsed`, experiment E11) on
    /// every vehicle the client observed, both teams. Empty on versions
    /// without a pinned id.
    #[allow(dead_code)]
    pub consumable_uses: Vec<wowsp_tauri_shared::ConsumableUseEvent>,
    /// Per-vehicle engine-state changes (enginePower idx 9 / engineDir idx 10
    /// properties on type-2 entities, experiment E11). Empty on versions
    /// without the pinned property indices.
    #[allow(dead_code)]
    pub engine_states: Vec<wowsp_tauri_shared::EngineStateSample>,
    /// Per-vehicle player builds decoded out of the EntityCreate state stream
    /// (`shipConfig` modules/upgrades/camouflage/signals/consumables and the
    /// captain's crew modifiers). Decode-layer completeness: BOTH teams'
    /// vehicles are kept here; the IPC exit filters to allies only. Empty on
    /// client versions without a pinned build layout (currently only 15.9.x).
    pub vehicle_builds: Vec<VehicleBuildRaw>,
    /// Shield-damage broadcasts (Avatar `receiveShieldDamageInfo`, 15.10+):
    /// one blocked-damage event per hit a shield absorbs, with the attacker
    /// join. Empty on versions without a pinned id.
    pub shield_damage_events: Vec<wowsp_tauri_shared::ShieldDamageEvent>,
    /// Shield HP state timeline (Vehicle `state.shield` nested property,
    /// 15.10+): `remainingHP`/`maxHp` updates as the shield absorbs, regens
    /// and breaks. Empty on versions without the pinned dict layout.
    pub shield_state_events: Vec<wowsp_tauri_shared::ShieldStateEvent>,
    /// Zero-arg shield lifecycle markers on Vehicle entities (15.10+):
    /// `shieldRegen` (the shield re-armed) / `shieldHit` (a hit was absorbed)
    /// — the sound/visual cue broadcast, complementary to the damage stream.
    pub shield_markers: Vec<wowsp_tauri_shared::ShieldMarkerEvent>,
    /// Gun overheat transitions (Vehicle `setGunOverheated`, 15.10+): one
    /// event per gun entering/leaving the overheated state. The heat LEVEL
    /// itself never replicates (client-local), only this broadcast.
    pub gun_overheats: Vec<wowsp_tauri_shared::GunOverheatEvent>,
    // E27 squadron-state streams (avatar methods — the plane-follow card's
    // HP / boost / consumable / death timelines). Each stream is gated on
    // its per-version Option id, so versions without a pin decode empty.
    /// Squadron total-HP fractions (avatar receive_squadronHealth).
    pub squadron_health: Vec<wowsp_tauri_shared::SquadronHealthEvent>,
    /// Raw per-plane HP packings (avatar receive_squadronPlanesHealth).
    pub squadron_planes_health: Vec<wowsp_tauri_shared::SquadronPlanesHealthEvent>,
    /// Damage ticks (avatar receive_squadronDamage).
    pub squadron_damage: Vec<wowsp_tauri_shared::SquadronDamageEvent>,
    /// Engine-mode toggles (avatar receive_changeThrottleMode) — the boost
    /// signal for the plane-follow card.
    pub squadron_throttle: Vec<wowsp_tauri_shared::SquadronThrottleEvent>,
    /// Consumable lifecycle (avatar squadronConsumableUsed /
    /// squadronConsumableStopWorking) — Used→StopWorking brackets the active
    /// window.
    pub squadron_consumables: Vec<wowsp_tauri_shared::SquadronConsumableEvent>,
    /// Plane-loss reports (avatar receive_planeDeath) — dead formation
    /// slots, reason and attacking vehicle id per call.
    pub plane_deaths: Vec<wowsp_tauri_shared::PlaneDeathEvent>,
    /// Notify enums (avatar receive_squadronNotify), raw.
    pub squadron_notifies: Vec<wowsp_tauri_shared::SquadronNotifyEvent>,
    /// Deactivation reasons (avatar receive_deactivateSquadron), raw.
    pub squadron_deactivations: Vec<wowsp_tauri_shared::SquadronDeactivateEvent>,
}

/// A raw nested-property update captured from the stream (entity id + the
/// property blob); resolved against the entity types afterwards so only
/// capture zones (type 14) keep their progress stream.
struct RawNestedProperty {
    time: f32,
    entity_id: i32,
    /// `NestedPropertyUpdate` byte 4: 1 = array slice (SetRange) update,
    /// 0 = SetKey / SetElement scalar update. Existing capture-progress /
    /// weather / shield consumers ignore it; the BattleLogic task decoder
    /// uses it to tell task-array appends from element field updates.
    is_slice: bool,
    payload: Vec<u8>,
}

/// A global-weather signal recovered from a nested-property blob on the
/// BattleLogic entity (`state.weather.globalWeather`): either an "item"
/// transition blending between two weather logics over an interpolation
/// window, or a "notification" warning that a weather state (cyclone,
/// storm) arrives at a battle second.
#[derive(Debug)]
enum WeatherSignal {
    /// SetKey "item": from/to GlobalWeather GameParams ids plus the linear
    /// interpolation window in battle seconds.
    Transition {
        from_param: u32,
        to_param: u32,
        start_time: f32,
        end_time: f32,
    },
    /// SetKey "notification": one GlobalWeather GameParams id and the battle
    /// second it fires at.
    Notification { param: u32, at_time: f32 },
}

/// A raw entity-method call captured from the stream, resolved into an event
/// after the entity types are known (the avatar entity's method table differs
/// from the vehicle table).
struct RawMethodCall {
    time: f32,
    entity_id: i32,
    method_id: i32,
    args: Vec<u8>,
}

/// Decrypt + decompress the packet stream, then walk frames extracting both
/// Position (0x0a) and EntityCreate (0x05) packets.
///
/// `ship_id_candidates`: roster shipIds from the descriptor JSON. Each
/// EntityCreate's trailing state stream is scanned for these so ships can be
/// joined to roster entries (the header `vehicle_id` field is a per-version
/// constant and useless for that).
///
/// `client_version`: the header's `clientVersionFromExe` (comma-separated
/// `major,minor,patch,build`). Selects the packet-ID layout: pre-12.6.0 replays
/// shift ids down and carry no `BattleResults`; it also selects the
/// entity-method id table (see [`method_tables`]) and the InteractiveZone
/// entity-type index. `None` assumes the modern layout.
///
/// `lesta`: the replay container's family (`.korablireplay`), which selects
/// the Lesta entity-method id table outright — Lesta's version keys sit above
/// every WG table, so version-keyed lookup would resolve the newest WG row
/// and cross-wire the method-gated streams (see [`method_tables_lesta`]).
pub fn decode_replay(
    packet_stream: &[u8],
    ship_id_candidates: &std::collections::HashSet<u32>,
    client_version: Option<&str>,
    lesta: bool,
) -> Result<DecodedReplay> {
    decode_replay_with(
        packet_stream,
        ship_id_candidates,
        client_version,
        lesta,
        false,
    )
}

/// Live-battle variant of [`decode_replay`]: the input is the game's
/// in-progress `temp.wowsreplay`, whose tail is mid-write — the zlib stream
/// ends abruptly and the final packet may be torn. Everything decodable up to
/// the truncation point is returned (frames are self-delimiting, and the walk
/// is total on malformed input), so repeated calls while the file grows yield
/// a monotonically fuller snapshot of the battle so far. A finished replay
/// must keep using [`decode_replay`]: corruption there should surface as an
/// error, not silently masquerade as "battle still in progress".
///
/// `lesta`: same container-family meaning as [`decode_replay`]'s.
pub fn decode_replay_partial(
    packet_stream: &[u8],
    ship_id_candidates: &std::collections::HashSet<u32>,
    client_version: Option<&str>,
    lesta: bool,
) -> Result<DecodedReplay> {
    decode_replay_with(
        packet_stream,
        ship_id_candidates,
        client_version,
        lesta,
        true,
    )
}

/// Shared body of [`decode_replay`] / [`decode_replay_partial`]; see those.
fn decode_replay_with(
    packet_stream: &[u8],
    ship_id_candidates: &std::collections::HashSet<u32>,
    client_version: Option<&str>,
    lesta: bool,
    tolerate_truncation: bool,
) -> Result<DecodedReplay> {
    let decrypted = decrypt_stream(packet_stream)?;
    let inflated = if tolerate_truncation {
        inflate_zlib_partial(&decrypted)?
    } else {
        inflate_zlib(&decrypted)?
    };
    let version_key = client_version.and_then(parse_version_key);
    if client_version.is_some() && version_key.is_none() {
        // A present-but-unparseable version would silently flip every
        // version-gated layout — surface it instead. (Plain stderr: this lib
        // deliberately carries no logging stack; the app's own surfaces log
        // through tracing.)
        eprintln!(
            "wowsp_replay_core: unparseable clientVersionFromExe {:?}; assuming modern layout",
            client_version
        );
    }
    let legacy = match version_key {
        Some(k) => k < crate::layout_tables::LEGACY_STREAM_FLOOR,
        None => false,
    };
    let profile = build_layout_profile(version_key, lesta, client_version);
    Ok(walk_frames(
        &inflated,
        ship_id_candidates,
        legacy,
        &profile,
        version_key,
    ))
}

/// The per-replay [`LayoutProfile`] resolved from the parsed version —
/// extracted from [`decode_replay_with`] so the version gates are
/// unit-testable without a full container.
fn build_layout_profile(
    version_key: Option<(u32, u32, u32)>,
    lesta: bool,
    client_version: Option<&str>,
) -> LayoutProfile {
    use crate::layout_tables as lt;
    // Battle-effect method decoding requires a table that actually covers
    // the replay's version: below the oldest shipped table the exposed
    // indices predate anything we know, so events stay empty.
    let in_table_range = version_key
        .map(|k| k >= lt::METHODS_TABLE_FLOOR)
        .unwrap_or(true);
    let methods: Option<&'static MethodIds> = if lesta {
        Some(&crate::method_tables_lesta::LESTA_METHOD_IDS)
    } else {
        in_table_range.then(|| method_ids_for_version(client_version))
    };
    // Every wire-shape gate below is a layout-table row (review M-5):
    // pinning a new era appends a row there, never decode-logic surgery.
    LayoutProfile {
        methods,
        // The generated 14.5 row suppresses receiveDamageStat's id
        // (DEF_ID_SUPPRESSED); the exact-minor wire-probed pin wins. Lesta
        // keeps its own table (its 26.10 row carries 166).
        damage_stat_method: if lesta {
            methods.and_then(|m| m.avatar_receive_damage_stat)
        } else {
            lt::damage_stat_for(version_key)
                .or_else(|| methods.and_then(|m| m.avatar_receive_damage_stat))
        },
        zone_entity_type: lt::row_newest(&lt::ZONE_ENTITY_TYPE, version_key),
        ward_has_type: lt::row_newest(&lt::WARD_HAS_TYPE, version_key),
        shotkill_has_ballistics: lt::row_newest(&lt::SHOTKILL_HAS_BALLISTICS, version_key),
        e11: e11_method_ids(version_key),
        // The arena-state FixedDict layout is version-gated; without a
        // parsed version the method id would come from the newest table
        // while the field indices default to the oldest layout — skip the
        // decode entirely (consumers fall back to the shipId join). The
        // gate applies to BOTH families: `ArenaFields::for_version` keys
        // off the same version and has no family-specific default.
        arena_state_method: methods
            .map(|m| m.avatar_on_arena_state_received)
            .filter(|id| *id > 0 && version_key.is_some()),
        // Build data is decoded from the SAME create-state stream, but its
        // property index map + the shipConfig binary layout are pinned per
        // era (see `packets::build`); Lesta containers use their own entity
        // defs, so they stay off until pinned.
        builds: !lesta && build::builds_supported(version_key),
        gun_state: if !lesta {
            crate::layout_tables::vehicle_gun_state_for(version_key)
        } else {
            None
        },
        // The shield-state bit walk needs the `state` property's exposed
        // index — resolved by name from the version's generated property
        // table (None = no table pinned, the walk stays off).
        state_property_index: if !lesta {
            build::state_property_index_for(version_key)
        } else {
            None
        },
        battle_logic_state: if !lesta {
            crate::layout_tables::battle_logic_state_for(version_key)
        } else {
            None
        },
        lesta,
    }
}

/// `\"15,0,0,11791718\"` → `(15, 0, 0)`; malformed input yields `None`.
fn parse_version_key(v: &str) -> Option<(u32, u32, u32)> {
    let mut parts = v.split(',');
    let (Some(a), Some(b), Some(c)) = (parts.next(), parts.next(), parts.next()) else {
        return None;
    };
    Some((
        a.trim().parse().ok()?,
        b.trim().parse().ok()?,
        c.trim().parse().ok()?,
    ))
}

/// Blowfish-ECB decrypt with the WoWS key + XOR chain. Skips the first 8-byte
/// block (a replay-format marker the client writes). The XOR chain mixes each
/// decrypted plaintext block with the previous plaintext block (NOT ciphertext).
fn decrypt_stream(dirty: &[u8]) -> Result<Vec<u8>> {
    let cipher = WowsBlowfish::new_from_slice(&WOWS_BLOWFISH_KEY)
        .map_err(|_| anyhow!("invalid Blowfish key length"))?;
    let mut out = Vec::with_capacity(dirty.len());
    let mut prev_plain: Option<i64> = None;
    let mut blocks = dirty.chunks_exact(8);
    // The first 8-byte block is a marker — skip it entirely.
    blocks.next();
    for chunk in blocks {
        let mut buf: [u8; 8] = [0; 8];
        buf.copy_from_slice(chunk);
        let mut block: Block<WowsBlowfish> = buf.into();
        cipher.decrypt_block(&mut block);
        let dec: [u8; 8] = block.into();
        // Interpret as a signed 64-bit little-endian (matching Monstrofil's
        // native-order `struct.unpack('q')` on x86) then XOR with previous plaintext.
        let mut v = i64::from_le_bytes(dec);
        if let Some(prev) = prev_plain {
            v ^= prev;
        }
        prev_plain = Some(v);
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(out)
}

/// Upper bound on the decompressed size of a replay's packet stream.
/// Legitimate full-match streams measure in the tens of MB, so 256 MiB sits
/// far above any real replay — the cap exists because the encrypted stream
/// can also arrive from a paired peer (not only from local files), and a
/// zlib-compressed bomb would otherwise let an unbounded inflate exhaust
/// memory before the frame walk's per-frame sanity checks ever run.
pub(crate) const MAX_INFLATED_STREAM_BYTES: usize = 256 * 1024 * 1024;

/// zlib-decompress the decrypted stream, bounded by
/// [`MAX_INFLATED_STREAM_BYTES`].
fn inflate_zlib(decrypted: &[u8]) -> Result<Vec<u8>> {
    inflate_zlib_with_cap(decrypted, MAX_INFLATED_STREAM_BYTES)
}

/// zlib-decompress `decrypted`, refusing to buffer more than `cap` bytes.
///
/// `Read::take` feeds the decoder `cap + 1` bytes at most, so a stream whose
/// decompressed size strictly exceeds `cap` is rejected instead of being
/// buffered whole — a decompression-bomb guard, not a fidelity trade-off
/// (every real stream stays far under the cap).
pub(crate) fn inflate_zlib_with_cap(decrypted: &[u8], cap: usize) -> Result<Vec<u8>> {
    let mut dec = ZlibDecoder::new(decrypted).take(cap as u64 + 1);
    let mut out = Vec::new();
    dec.read_to_end(&mut out)
        .map_err(|e| anyhow!("zlib inflate: {e}"))?;
    if out.len() > cap {
        bail!(
            "zlib inflate: decompressed stream exceeds the {cap}-byte cap; \
             the replay may be corrupted or malicious"
        );
    }
    Ok(out)
}

/// Truncation-tolerant counterpart of [`inflate_zlib_with_cap`] for the live
/// `temp.wowsreplay` snapshot: a stream the game is still appending to ends
/// mid-deflate, which surfaces as `UnexpectedEof` from the decoder — that is
/// not an error here, but the signal to keep the bytes decompressed so far
/// (the frame walk then stops at the last complete frame). Every other error
/// kind (corrupt data, the size cap) still rejects the stream.
fn inflate_zlib_partial(decrypted: &[u8]) -> Result<Vec<u8>> {
    let cap = MAX_INFLATED_STREAM_BYTES;
    let mut dec = ZlibDecoder::new(decrypted).take(cap as u64 + 1);
    let mut out = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        use std::io::ErrorKind;
        match dec.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => out.extend_from_slice(&buf[..n]),
            // Truncated tail — the game is mid-append; accept the prefix.
            Err(e) if e.kind() == ErrorKind::UnexpectedEof => break,
            Err(e) => {
                // A torn tail also surfaces as InvalidData: behind a valid
                // prefix, a still-zero pre-allocated region decrypts to
                // bytes the inflater rejects mid-stream. Keep whatever
                // decompressed already — the frame walk is total and
                // self-delimiting, so every complete frame the prefix holds
                // still lands in the snapshot instead of being thrown away
                // wholesale. With NO prefix the stream is unusable outright
                // and the error stays (the live caller turns it into the
                // empty snapshot; the strict reader never reaches this
                // function — see its sibling above).
                if !out.is_empty() {
                    break;
                }
                return Err(anyhow!("zlib inflate: {e}"));
            },
        }
    }
    if out.len() > cap {
        bail!(
            "zlib inflate: decompressed stream exceeds the {cap}-byte cap; \
             the replay may be corrupted or malicious"
        );
    }
    Ok(out)
}

/// Map a legacy (<12.6.0) wire packet id to its modern-layout equivalent so the
/// frame loop can match against the modern constants. The modern layout inserts
/// `BattleResults` at 0x22 and `CameraMode` at 0x27, shifting every later id up;
/// legacy replays therefore carry no `BattleResults` and no `CameraMode`.
fn remap_legacy_packet_id(raw: u32) -> u32 {
    match raw {
        0x22 => PACKET_NESTED_PROPERTY,
        0x24 => PACKET_CAMERA,
        0x27 => PACKET_MAP,
        0x29 => PACKET_POSITION_AUX,
        0x2b => PACKET_PLAYER_POSITION,
        0x2e => PACKET_CAMERA_FREELOOK,
        0x2f => PACKET_SET_WEAPON_LOCK,
        0x30 => PACKET_SUB_CONTROLLER,
        0x31 => PACKET_CRUISE_STATE,
        0x32 => PACKET_SHOT_TRACKING,
        other => other,
    }
}

/// Copy `N` bytes out of `data` starting at `off` without panicking on a
/// truncated slice. Every caller length-guards ahead of use, so `None` replaces
/// the previously hardcoded panic on the (unreachable) short-slice case while
/// keeping the decoders total on malformed input (skip the item / stop the
/// walk, as each site dictates).
fn read_bytes<const N: usize>(data: &[u8], off: usize) -> Option<[u8; N]> {
    data.get(off..off + N).and_then(|s| s.try_into().ok())
}

mod build;
mod events;
mod frames;
mod missions;
mod outcome;
mod payloads;
mod pickle;
mod property_tables;
mod tasks;

pub use build::{
    ShipConfigRaw, VehicleBuildRaw, decode_ship_config_blob, decode_ship_config_blob_auto,
};
pub use outcome::scan_battle_results;

#[cfg(test)]
mod tests;

use events::{
    args_is_plane_id, decode_achievement, decode_arena_state, decode_artillery_shots,
    decode_chat_message, decode_consumable_used, decode_damage_stat, decode_depth_charges,
    decode_explosions, decode_gun_overheated, decode_minimap_squadron_add,
    decode_minimap_squadron_move, decode_minimap_vision, decode_plane_death,
    decode_plane_projectile_packs, decode_shield_damage_info, decode_shot_kills,
    decode_squadron_add, decode_squadron_consumable, decode_squadron_damage,
    decode_squadron_deactivate, decode_squadron_health, decode_squadron_notify,
    decode_squadron_planes_health, decode_squadron_throttle, decode_squadron_update,
    decode_torpedo_directions, decode_torpedo_salvos, decode_ward_added,
};
use frames::walk_frames;
#[cfg(test)]
use payloads::is_global_weather_param;
#[cfg(test)]
use payloads::scan_state_for_control_point;
#[cfg(test)]
use payloads::scan_state_for_radius;
use payloads::{
    parse_battle_results, parse_camera, parse_camera_mode, parse_cell_player_create,
    parse_cruise_state, parse_entity_create, parse_entity_destroy, parse_entity_method,
    parse_map_name, parse_nested_property, parse_net_stats, parse_player_position, parse_position,
    parse_property, parse_shield_state_nested, parse_smoke_state, parse_version, parse_weapon_lock,
    parse_weather_nested, scan_state_for_max_health, scan_state_for_ship_id,
};
use pickle::{PyVal, parse_pickle};
