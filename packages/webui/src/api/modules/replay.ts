/** Replay domain of the WoWSP API client: replay metadata and packet
 *  streams, the overlay/arena watcher surface and their event payloads
 *  (composed into `api` by client.ts). */
import { transport } from "@/transport";
import { WINPROB_STATE_EVENT } from "@/features/replay/winprobEvents";
import { RPC } from "@/rpc";
import type { GameInstallKind, TelemetryPayload } from "./game";
import { decode as msgpackDecode } from "@msgpack/msgpack";

/** Mirrors `wowsp_tauri_shared::VehicleEntry`. */
export interface VehicleEntry {
  id: number;
  name: string;
  /** 0/1 = ally (self + division), 2+ = enemy — including operation
   *  scenarios (行动): their rosters carry real side semantics too
   *  (allied escort waves sit at relation ≤ 1, enemy warships at > 1 —
   *  verified against the operation replay fixtures). `isOperationBattle`
   *  only gates VISUAL rules (hidden enemy column, map marker colors).
   *  Numeric in the client JSON. */
  relation: number;
  /** Client ship id (numeric, JSON number). */
  shipId: number;
  /** Pre-resolved ship display name, if known. */
  shipName?: string | null;
}

/** Mirrors `wowsp_tauri_shared::ReplayMeta`. */
export interface ReplayMeta {
  path: string;
  matchGroup?: string | null;
  /** Parsed from the replay filename (`YYYYMMDD` or `YYYYMMDD_HHMMSS`). */
  dateTime?: string | null;
  /** Internal numeric map id. */
  mapId?: number | null;
  /** Client display name, e.g. "15_NE_north". */
  mapName?: string | null;
  /** Scenario name, e.g. "domination_3point", "asymm_3point_coop". */
  scenario?: string | null;
  /** Battle-script id, e.g. "PCVE027" (EV27AsymCoop = asymmetric). */
  eventType?: string | null;
  /** Roster entries with the client's bot nicknames (`:Name:` bots, `IDS_*` / `#Name` scripted units). */
  botCount?: number | null;
  /** Scripted-unit roster entries (`IDS_*` text keys / `#Name` scenario
   *  style) — the operation (行动) half of `botCount`. Co-op and random
   *  fills carry `:Name:` bots only, so a non-zero count in a pve-family
   *  match group marks an operation (see `modeKey`). */
  scriptedUnitCount?: number | null;
  /** Enemy-side roster entries (relation >= 2) — the other half of the
   *  roster shape. A pve-family roster with listed players but ZERO
   *  enemy-side entries is the single-team story/operation shape (WW2
   *  operations): official co-op always fields the enemy bot team, so the
   *  count marks an operation for the lite-metadata classifier
   *  (`singleTeamRosterFromCounts`). Counted from `vehicles`. */
  enemyCount?: number | null;
  vehicles: VehicleEntry[];
  raw: unknown;
}

/** Mirrors `wowsp_tauri_shared::ReplayMetaLite`. Lightweight replay summary
 *  returned by `list_replays_meta` — only the descriptor-JSON block is parsed
 *  (no packet stream), and the scan is uncapped (the game's versioned replay
 *  archives can hold well past a few hundred files). The full `ReplayMeta`
 *  (with roster + raw JSON) comes later from `readReplayHeader`. */
export interface ReplayMetaLite {
  path: string;
  /** `YYYYMMDD_HHMMSS` when recoverable, else `YYYYMMDD`, else null. */
  dateTime?: string | null;
  /** e.g. "pvp", "ranked", "clan", "event". */
  matchGroup?: string | null;
  /** Client map display name, e.g. "15_NE_north". */
  mapName?: string | null;
  mapId?: number | null;
  /** Scenario name, e.g. "domination_3point", "asymm_3point_coop". */
  scenario?: string | null;
  /** Battle-script id, e.g. "PCVE027" (EV27AsymCoop = asymmetric). */
  eventType?: string | null;
  /** Roster entries with the client's bot nicknames (`:Name:` bots, `IDS_*` / `#Name` scripted units). */
  botCount?: number | null;
  /** Scripted-unit roster entries (`IDS_*` / `#Name`) — the operation half
   *  of `botCount` (see `ReplayMeta.scriptedUnitCount`). The list view has
   *  no roster to scan, so the classifier reads this count instead. */
  scriptedUnitCount?: number | null;
  /** Enemy-side roster entries (relation >= 2) — the lite twin of
   *  `ReplayMeta.enemyCount`. A pve-family row with listed players but
   *  zero enemy-side entries is the single-team story/operation shape, the
   *  rule `singleTeamRosterFromCounts` applies for the list card / mode
   *  filter. */
  enemyCount?: number | null;
  /** The recorder's ship id (roster relation == 0). Drives the ship preview. */
  ownShipId?: number | null;
  /** The recorder's NICKNAME — the descriptor's `playerName`, or the
   *  relation-0 roster entry's name when only the roster carries one. The
   *  rail titles each card with it (the renamed `ownShipName`, which used
   *  to hold this same nickname but never said so). */
  playerName?: string | null;
  /** Every HUMAN participant's nickname (both sides, roster order; bots and
   *  scripted scenario units excluded) — the rail's player-search filter
   *  matches these, so a search finds any battle a given player fought in,
   *  not only the ones this client recorded. Absent on payloads from an
   *  older backend (phone pairing serves the same DTO) — callers fall back
   *  to `playerName` alone. */
  playerNames?: string[] | null;
  /** Number of players in the roster. */
  playerCount: number;
  /** Root path (GameInstall.path) of the install whose `replays/` folder
   *  holds this file — the replay's server identity, since a file is
   *  recorded by the client that wrote it. Null (with the two tags below)
   *  for files under an unowned replay folder, e.g. the phone's managed
   *  dir, which belongs to no detected client. */
  installPath?: string | null;
  /** Client kind of the owning install (null under an unowned root). */
  installKind?: GameInstallKind | null;
  /** Realm of the owning install (null under an unowned root / unknown). */
  installRealm?: string | null;
  /** How the recorded battle ended — present only when the on-disk cache
   *  already knows it (a prior decode); absent/null otherwise, and the
   *  list view fills it in progressively through `resolveReplayOutcomes`. */
  outcome?: ReplayOutcome | null;
}

/** Mirrors `wowsp_tauri_shared::ReplayOutcome` — how a recorded battle
 *  ended. `truncated` = the recording stopped before the results settled
 *  (the client closed, the file was cut); `unknown` = the results block
 *  carries no decidable verdict. */
export type ReplayOutcomeResult = "win" | "loss" | "draw" | "unknown" | "truncated";

/** Why the battle ended the way it did — null when the results carry no
 *  reason (the generic hints cover that). */
export type ReplayOutcomeReason =
  | "points"
  | "base"
  | "extermination"
  | "timeout"
  | "missionSuccess"
  | "missionFailed";

export interface ReplayOutcome {
  result: ReplayOutcomeResult;
  reason: ReplayOutcomeReason | null;
}

/** Reply of `resolve_replay_outcomes`: `resolved` carries an outcome per
 *  answered path (cache hits included — they cost no budget), `pending`
 *  the paths this call's fresh-decode budget did not reach, original order
 *  preserved — the caller re-asks those next round. */
export interface ReplayOutcomeResolution {
  resolved: { path: string; outcome: ReplayOutcome }[];
  pending: string[];
}

/** Mirrors `wowsp_tauri_shared::ArenaInfo`. */
export interface ArenaInfo {
  matchGroup?: string | null;
  dateTime?: string | null;
  mapName?: string | null;
  /** Scenario name — the "tournament" variants are custom-room fingerprints. */
  scenario?: string | null;
  /** Battle-script id, e.g. "PCVE027"; operations carry PCVO* — mirrors
   *  `ReplayMeta.eventType`. */
  eventType?: string | null;
  /** Roster entries with the client's bot nicknames (`:Name:` bots, `IDS_*` / `#Name` scripted units). */
  botCount?: number | null;
  /** Scripted-unit roster entries (`IDS_*` / `#Name`) — the operation half
   *  of `botCount` (see `ReplayMeta.scriptedUnitCount`). Labels the live
   *  battle's mode before any replay of it exists. */
  scriptedUnitCount?: number | null;
  vehicles: VehicleEntry[];
  raw: unknown;
}

/** One playable map in a local game install, as returned by
 *  `list_game_maps` (desktop only — phones get an error). Mirrors
 *  `wowsp_tauri::commands::game_maps::GameMapEntry`. A space is a playable
 *  map iff the install's VFS carries `spaces/<spaceId>/minimap.png`. */
/** One capture point as the replay recorded it (world units) — mirrors
 *  `wowsp_tauri_shared` / commands/replay/cap_layouts.rs. */
export interface LearnedCapPoint {
  index: number;
  x: number;
  z: number;
  radius: number | null;
  team: number | null;
  appearT: number | null;
}

/** One replay file behind a learned layout (tooltip provenance). */
export interface LearnedReplaySource {
  name: string;
  time: string | null;
}

/** One learned (matchGroup, scenario) layout of a map. */
export interface LearnedCapLayout {
  modeGroup: string | null;
  scenario: string | null;
  sourceReplay: string;
  sourceTime: string | null;
  /** Team id (0/1) the source replay was recorded from — caps whose team
   *  equals it are the recorder's side. Null when unanchored. */
  recorderTeam?: number | null;
  /** Every replay that yielded this exact arrangement, newest first
   *  (content duplicates merge into one entry; optional because corpus
   *  rows synthesize the shape without files). */
  replays?: LearnedReplaySource[];
  caps: LearnedCapPoint[];
}

export interface GameMapEntry {
  /** Space id, e.g. "20_NE_two_brothers". */
  spaceId: string;
  /** Virtual VFS path of the minimap marker. */
  path: string;
  /** Absolute on-disk path of the backing .pkg volume file. */
  pkgPath: string;
  /** Backing volume's mtime in ms since the epoch; null when stat failed. */
  mtimeMs: number | null;
}

/** Mirrors `wowsp_tauri_shared::Rect` — an axis-aligned rect in physical px. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Mirrors `wowsp_tauri_shared::OverlayAnchor`. All coordinates are PHYSICAL
 *  pixels relative to the overlay window's top-left corner (which Rust places
 *  exactly over the game window); divide by `devicePixelRatio` for CSS px. */
export interface OverlayAnchor {
  /** Game-window rect in physical screen px (diagnostics; mirrored by the
   *  overlay window placement). */
  gameRect: Rect;
  /** Detected team-list rect, physical px relative to the game window. */
  rosterRect: Rect;
  /** Vertical center of each mapped player row (top to bottom, header rows
   *  trimmed), physical px relative to the game window. */
  rowCenters: number[];
  /** Allies/enemies column split as a fraction (0–1) of the roster width. */
  teamSplit: number;
  /** Per-row alive classification read off the name strips (sunk rows
   *  render dim gray in-game). Same length/order as `rowCenters`; `true` =
   *  alive; null/absent = the luma pass did not run (treat every row as
   *  alive). */
  rowAlive?: boolean[] | null;
}

/** Mirrors `wowsp_tauri_shared::CaptureResult`. */
export interface CaptureResult {
  imageBase64: string;
  rosterRect?: Rect | null;
  anchor?: OverlayAnchor | null;
}

/** Lifecycle of the in-game Tab-table detection (mirrors
 *  `wowsp_tauri_shared::OverlayState`, serde-lowercase on the wire). */
export type OverlayState = "idle" | "searching" | "detected" | "fallback" | "manual";

/** Payload of the `wowsp://overlay-status` event (mirrors
 *  `wowsp_tauri_shared::OverlayStatus`), pushed on every detection-state
 *  TRANSITION by the Tab watcher. `rows` is set only while `state` is
 *  detected/manual; `manual` is always `false` until the manual-locate
 *  flow ships. */
export interface OverlayStatus {
  state: OverlayState;
  rows?: number | null;
  manual: boolean;
}

/** What the overlay page last reported it painted (mirrors
 *  `wowsp_tauri_shared::OverlayPaintKind`, serde-camelCase on the wire). */
export type OverlayPaintKind = "hint" | "waitingRoster" | "chips";

/** Verdict of the overlay window's presentation verify (mirrors
 *  `wowsp_tauri_shared::OverlayPresentation`). */
export type OverlayPresentation = "unverified" | "certified" | "failed";

/** Payload of the `wowsp://overlay-diag` event (mirrors
 *  `wowsp_tauri_shared::OverlayDiag`), pushed when the presentation
 *  verdict TRANSITIONS. The risk flags are advisory context for a
 *  confirmed `failed` verdict — never standalone alarms. */
export interface OverlayDiag {
  presentation: OverlayPresentation;
  paint?: OverlayPaintKind | null;
  paintRows?: number | null;
  webview2Version?: string | null;
  mpoDisabled: boolean;
  transparencyEffectsOff: boolean;
  hagsOff: boolean;
  cloaked: boolean;
  /** Machine-readable reason of the last roster-detection refusal
   * (overlay review H-2); null while every detection succeeds. */
  detectFailure?: string | null;
  detectFailureAgeSec?: number | null;
}

/** Payload of the `wowsp://sink-attrib` event (mirrors
 *  `wowsp_tauri_shared::SinkAttribution`): for one confirmed sink
 *  transition, the rows whose players just left the alive block — indices
 *  into the side's PRE-sink alive order (the Tab sort key keeps that order
 *  exact), solved by fingerprint-matching the table's name strips across
 *  the sink. An EMPTY side means "no attribution" — degrade that side
 *  (keep its full order un-flagged), never guess. */
export interface SinkAttribution {
  allyRows: number[];
  enemyRows: number[];
}

/** Mirrors `wowsp_tauri_shared::ManualLocateGuides`: alignment guides the
 *  detector found on the manual-locate picker's cached frame, PHYSICAL px
 *  relative to the capture origin (the game window's top-left at capture
 *  time). Snap targets for the drag box; all fields default-empty. */
export interface ManualLocateGuides {
  tableRect?: Rect | null;
  rowLines?: number[];
  seamX?: number | null;
}

/** Mirrors `wowsp_tauri_shared::ManualLocateContext`: the cached frame the
 *  picker layer draws on (integer-factor downscaled to ≤1280 px wide, PNG,
 *  base64 WITHOUT the data-URL prefix) plus the detector's guides on it.
 *  `imageBase64 == null` = no usable cached frame right now (the layer
 *  shows its retry state). Coordinates are PHYSICAL px relative to the
 *  capture origin — the submitted selection maps back into the same space. */
export interface ManualLocateContext {
  imageBase64?: string | null;
  imageWidth?: number | null;
  imageHeight?: number | null;
  physWidth: number;
  physHeight: number;
  capturedAtMs?: number | null;
  capturedGameRect?: Rect | null;
  guides: ManualLocateGuides;
}

/** Mirrors `wowsp_tauri_shared::ManualLocateSource`: which image the picker
 *  (or the calibration editor behind it) anchors against. Absent/undefined
 *  = the newest automatic capture; `{ kind: "frame", atMs }` resolves one
 *  of the gallery's cached captures by stamp; `{ kind: "image",
 *  imageBase64 }` is a user-supplied picture (pasted / picked from a file),
 *  base64 WITHOUT the data-URL prefix. */
export interface ManualLocateSource {
  kind: string;
  atMs?: number;
  imageBase64?: string;
}

/** Mirrors `wowsp_tauri_shared::ManualLocateGalleryFrame`: one entry of the
 *  picker's image selector row — a recent automatic capture's thumbnail
 *  (downscaled to ≤320 px wide) plus the metadata that resolves it back to
 *  full pixels (`ManualLocateSource` with `kind: "frame"`). */
export interface ManualLocateGalleryFrame {
  /** Wall-clock capture time (unix ms) — the row's label and the frame's
   *  identity. */
  atMs: number;
  /** Base64 PNG thumbnail (no data-URL prefix). */
  imageBase64: string;
  imageWidth: number;
  imageHeight: number;
  /** Capture size in PHYSICAL px — the coordinate space selections map
   *  back to. */
  physWidth: number;
  physHeight: number;
  /** Game-window rect (physical screen px) the frame was captured from. */
  gameRect: Rect;
}

/** Mirrors `wowsp_tauri_shared::ScreenSchemeMonitor`: one monitor of a
 *  known layout, as a PHYSICAL-px rectangle (left/top/right/bottom on the
 *  virtual desktop) plus its DPI scale and the Windows primary flag. The
 *  scheme picker's drawing scales these rects into one normalized box. */
export interface ScreenSchemeMonitor {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** DPI scale percent (96 = 100%). */
  dpi: number;
  /** Windows primary monitor — the drawing numbers it 1. */
  primary: boolean;
}

/** Mirrors `wowsp_tauri_shared::ScreenSchemeInfo`: one known monitor
 *  arrangement the backend has seen. The fingerprint is the layout's
 *  identity — calibration caches are keyed by it, and the scheme list /
 *  delete RPCs address schemes through it. */
export interface ScreenSchemeInfo {
  /** Stable monitor-configuration fingerprint. */
  fingerprint: string;
  /** Every monitor of the arrangement (physical-px rects, see
   *  {@link ScreenSchemeMonitor}). */
  monitors: ScreenSchemeMonitor[];
  /** First-seen stamp (unix ms). */
  createdAtMs: number;
  /** Last-seen stamp (unix ms) — the poller refreshes it while the
   *  arrangement is live. */
  lastSeenMs: number;
  /** The CURRENTLY connected arrangement (exactly one scheme is active
   *  while a layout is known). */
  active: boolean;
  /** The arrangement the machine's own settings mark primary-first
   *  (survives re-detection; only one per machine). */
  default: boolean;
}

/** Mirrors `wowsp_tauri_shared::CalibrationEntryInfo`: one battle-class
 *  entry of the persistent anchor calibration, as the settings calibration
 *  list shows it. Coordinates are capture-relative (game-window relative)
 *  physical px. The header-band TOP is SHARED per scheme
 *  ({@link CalibrationSchemeInfo.sharedTop}); an entry only deviates from
 *  it when a manual draw overrode the shared band — `effectiveTop` is the
 *  value the detector actually anchors on (the shared top, or the
 *  override), `topOverride` marks that deviation. */
export interface CalibrationEntryInfo {
  /** `"pvp"` or `"pve"`. */
  class: string;
  /** Game-window ORIGIN (physical screen px) the entry was measured at. */
  gameOrigin: [number, number];
  /** Game-window SIZE (physical px). */
  gameSize: [number, number];
  /** True when a manual draw pinned THIS entry's own band top instead of
   *  the scheme's shared one. */
  topOverride: boolean;
  /** The band top the entry anchors on (game-window relative physical
   *  px): the scheme's shared top, or the entry's own override. */
  effectiveTop: number;
  /** Certified (stable across presses) — the watcher skips its periodic
   *  re-detection while this holds. */
  certified: boolean;
  /** Hand-drawn in the calibration editor (vs auto-measured). */
  manual: boolean;
  /** The stored band kept failing verification — kept only as the remap
   *  fallback's proportional prior. */
  suspect: boolean;
  /** Consecutive stable presses counted so far. */
  stablePresses: number;
  /** The table rectangle, game-window relative. */
  rosterRect: Rect;
  /** Row centers, game-window relative. */
  rowCenters: number[];
  /** Allies/enemies column split (1.0 = single-team PvE layout). */
  teamSplit: number;
  /** Team sizes the grid was built for. */
  teamSizes: [number, number];
}

/** Mirrors `wowsp_tauri_shared::CalibrationSchemeInfo`: one screen
 *  scheme's calibration block of a client file — the shared header-band
 *  geometry both battle classes anchor on (TOP + height, keyed by the
 *  monitor arrangement) plus the per-class rows, each keeping its own
 *  LEFT origin inside the shared band. */
export interface CalibrationSchemeInfo {
  /** The monitor-arrangement fingerprint this block belongs to (joins
   *  {@link ScreenSchemeInfo.fingerprint}). */
  screen: string;
  /** Game-window SIZE (physical px) the block was measured at. */
  gameSize: [number, number];
  /** Detector style bitfield the block was recorded with. */
  styleBits: number;
  /** The SHARED header-band top (game-window relative physical px) both
   *  classes anchor on unless a per-class override exists. */
  sharedTop: number;
  /** The SHARED header-band height (physical px). */
  sharedHeight: number;
  pvp: CalibrationEntryInfo | null;
  pve: CalibrationEntryInfo | null;
}

/** Mirrors `wowsp_tauri_shared::CalibrationClientInfo`: one client's
 *  calibration file as the settings list shows it — one block per screen
 *  scheme, each keeping independent PvP / PvE entries. */
export interface CalibrationClientInfo {
  /** Install-identity key (the install root path) — also the display
   *  identity of the client. */
  clientKey: string;
  /** Client family, as `kind_name` spells it (`wargaming` / `steam` /
   *  `lesta` / `cn360` / `kongzhong` / `manual`). */
  kind: string;
  /** Calibration blocks by screen scheme (most clients carry exactly
   *  one; a client played across monitor layouts carries several). */
  schemes: CalibrationSchemeInfo[];
  /** File modification time (unix ms), when known. */
  updatedAtMs: number | null;
}

/** Payload of the `wowsp://screen-schemes` event (mirrors
 *  `wowsp_tauri_shared::ScreenSchemesEvent`): the full scheme list after
 *  every change, plus `added` — the fingerprint that just appeared
 *  (null on refreshes), so a listener can toast "the backend just
 *  memorized a new layout". */
export interface ScreenSchemesEvent {
  schemes: ScreenSchemeInfo[];
  added: string | null;
}

/** One position sample (mirrors `wowsp_tauri_shared::PositionSample`). WoWS
 *  maps are planar: x = east, z = north, y ≈ 0 (sea level). */
export interface PositionSample {
  time: number;
  entityId: number;
  vehicleId: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
}

/** One player/bot entry from the arena's initial state
 *  (`onArenaStateReceived`, mirrors `wowsp_tauri_shared::ArenaPlayer`) — the
 *  server's authoritative ship-entity → team/player mapping. Empty on
 *  versions whose decode isn't pinned; consumers then fall back to the
 *  EntityCreate shipId join + spawn-side heuristics. */
export interface ArenaPlayer {
  /** The player's SHIP vehicle entity id (joins EntityTrajectory.entityId). */
  entityId: number;
  /** 0/1 team slot; `selfTeam` on the stream marks the recorder's side. */
  teamId: number;
  /** Roster player id (joins ReplayMeta.vehicles[].id). */
  playerId?: number;
  /** GameParams ship id (joins the ship encyclopedia; mirror picks share it). */
  shipParamsId?: number;
  /** Starting health of this exact ship build (upgrades included). */
  maxHealth?: number;
  name?: string;
  isBot?: boolean;
  /** The player's Avatar entity id (human players only). */
  avatarId?: number | null;
  /** True for the recorder's own entry. */
  isSelf?: boolean;
  /** Division (组队) id from the arena's prebattle field: players who
   *  queued as a division share one id (2-3 same-team members); 0/absent
   *  = solo. Optional so older decoded payloads stay valid. */
  prebattle?: number;
}

/** Entity creation metadata (mirrors `wowsp_tauri_shared::EntityKind`). The
 *  fixed header of an EntityCreate (0x05) packet plus the roster shipId
 *  recovered from its state blob. `entityType` 2 = vehicle (ships). */
export interface EntityKind {
  entityType: number;
  /** Per-version constant — NOT a player id. Use `shipId` for roster joins. */
  vehicleId: number;
  initialX: number;
  initialY: number;
  initialZ: number;
  creationTime: number;
  /** Roster shipId scanned from the EntityCreate state stream — the reliable
   *  join key into `ReplayMeta.vehicles[].shipId`. Undefined when not found. */
  shipId?: number | null;
  /** Starting (max) health scanned from the create state (ships only). The
   *  arena broadcast stays the authoritative source; this backs the Lesta
   *  arena synthesis. Undefined when not found. */
  maxHealth?: number | null;
  /** Capture-zone radius (m) from the create state (entityType 14 only). */
  radius?: number | null;
  /** 0-based capture-point index (A=0, B=1, ...) from the create state's
   *  `controlPoint` component. Only real domination points carry it;
   *  strike/event InteractiveZones leave it undefined. */
  controlPointIndex?: number | null;
  /** Initial owning team (0/1, -1 = neutral) from the InteractiveZone
   *  `teamId` property — zones owned from match start emit no capSamples
   *  updates, so the opening colour comes from here. */
  initialTeam?: number | null;
  /** The VEHICLE's own team slot (0/1) walked off the create state's
   *  `teamId` property through the per-version property table. Only
   *  versions whose pinned table exposes it carry it; earlier replays stay
   *  undefined. Covers ships the arena broadcast never lists (scripted
   *  operation waves spawn mid-battle) — the map's side fallback reads this
   *  before any spawn-order guess. */
  teamId?: number | null;
}

/** A per-entity trajectory (mirrors `wowsp_tauri_shared::EntityTrajectory`). */
export interface EntityTrajectory {
  entityId: number;
  kind?: EntityKind | null;
  samples: PositionSample[];
  /** Match time (s) the entity was destroyed (EntityDestroy 0x06), if sunk.
   *  Undefined/null = survived. The map freezes + greys the marker from here. */
  deathTime?: number | null;
  /** HP timeline samples from EntityProperty (0x07) packets. */
  hpSamples?: HpSample[];
  /** Capture zone property 0 samples (neutral/captured status). */
  capSamples?: HpSample[];
  /** Live capture progress (0..1000) from NestedPropertyUpdate packets —
   *  the game's own progress, present for capture zones on modern clients. */
  capProgress?: HpSample[];
}

/** An HP value at a point in time. */
export interface HpSample {
  time: number;
  value: number;
}

/** A shell in flight (receiveArtilleryShots on the avatar): muzzle point,
 *  server-computed aim point and remaining flight time — the primary source
 *  for shell trajectory arcs. */
export interface ShellLaunchEvent {
  time: number;
  /** Firing vehicle entity id (joins EntityTrajectory.entityId). */
  ownerId: number;
  /** GameParams id of the shell — resolves to HE/AP/SAP for colors. */
  paramsId: number;
  salvoId: number;
  shotId: number;
  x: number;
  y: number;
  z: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  /** Server time units until impact — battle seconds = value / 2.75. */
  serverTimeLeft: number;
  speed: number;
  gunBarrelId: number;
}

/** A shell impact / explosion observed by the recorder's avatar
 *  (receiveExplosions). World-space point in map coordinates. */
export interface ExplosionEvent {
  time: number;
  x: number;
  y: number;
  z: number;
  /** GameParams id of the shell — resolves to HE/AP/SAP for colors. */
  paramsId?: number;
}

/** A torpedo launch (receiveTorpedoes on the avatar): each fish carries its
 *  own spawn point, direction and shot id. */
export interface TorpedoLaunch {
  time: number;
  /** Firing vehicle entity id (joins EntityTrajectory.entityId). */
  ownerId: number;
  paramsId: number;
  salvoId: number;
  shotId: number;
  x: number;
  y: number;
  z: number;
  /** Launch direction (world space, not normalized). */
  dirX: number;
  dirY: number;
  dirZ: number;
  armed: boolean;
}

/** A depth-charge launch (receiveDepthChargesPacks on the avatar, E29): the
 *  torpedo launch field set without the homing-dict extras — a depth charge
 *  neither maneuvers nor acoustic-homes. Mirrors
 *  wowsp_tauri_shared::DepthChargeLaunch. The wire layout is def-derived and
 *  not yet wire-verified, so the Rust decoder plausibility-gates every
 *  charge: a misparse degrades to an empty list, never garbage. */
export interface DepthChargeLaunch {
  time: number;
  /** Dropping vehicle entity id (joins EntityTrajectory.entityId). */
  ownerId: number;
  paramsId: number;
  salvoId: number;
  shotId: number;
  x: number;
  y: number;
  z: number;
  /** Drop direction (world space, not normalized). */
  dirX: number;
  dirY: number;
  dirZ: number;
  armed: boolean;
}

/** One bomb's impact inside an airstrike pack (PLANE_PROJECTILE, E29): the
 *  per-bomb element the impact marker and its countdown render from. */
export interface PlaneBombImpact {
  shotId: number;
  x: number;
  y: number;
  z: number;
  /** Index of the squadron plane that dropped this bomb. */
  planeIndex: number;
}

/** An airstrike pack (receivePlaneProjectilePack on the avatar, E29): HE/AP
 *  bombs from a squadron — the area-bombing family behind CV strikes and the
 *  operation call-bombers consumables (incl. the PvE submarine bomber
 *  skill). One pack = one squadron attack run: the squadron→target vector
 *  plus the fall timers drive the area marker, impacts carry each bomb's
 *  landing point. Mirrors wowsp_tauri_shared::PlaneBombLaunch. The wire
 *  layout is def-derived and not yet wire-verified, so the Rust decoder
 *  plausibility-gates every pack: a misparse degrades to an empty list,
 *  never garbage. */
export interface PlaneBombLaunch {
  time: number;
  /** GameParams id of the bomb. */
  bombParamsId: number;
  /** Attacking squadron's PLANE_ID (joins the squadron trajectory ids). */
  squadronId: number;
  /** Squadron → target vector (world space). */
  x: number;
  y: number;
  z: number;
  /** Total fall time of the attack run (seconds). */
  fallTime: number;
  /** Time left until impact at decode moment (seconds). */
  timeLeft: number;
  impacts: PlaneBombImpact[];
}

/** A guidance update for a homing torpedo (receiveTorpedoDirection). */
export interface TorpedoSteer {
  time: number;
  ownerId: number;
  shotId: number;
  x: number;
  y: number;
  z: number;
  targetYaw: number;
}

/** A weapon-lock state change (SetWeaponLock 0x30) by the recorder's ship. */
export interface WeaponLockEvent {
  time: number;
  weaponType: number;
  /** 0 = none, 3 = target lock. */
  lockType: number;
  targetId: number;
}

/** One camera pose sample (Camera 0x25) — the recorder's spectating view. */
export interface CameraSample {
  time: number;
  rotX: number;
  rotY: number;
  rotZ: number;
  rotW: number;
  x: number;
  y: number;
  z: number;
  fov: number;
}

/** One player network-stat sample (PlayerNetStats 0x1d). */
export interface NetStatsSample {
  time: number;
  fps: number;
  ping: number;
  isLagging: boolean;
}

/** Counts of decoded system packets (diagnostics). */
export interface DiagnosticCounts {
  serverTicks?: number;
  serverTimestamps?: number;
  initFlags?: number;
  initMarkers?: number;
  basePlayerCreates?: number;
  createStubs?: number;
  entityControls?: number;
  entityEnters?: number;
  cameraModes?: number;
  cameraFreelooks?: number;
  subControllers?: number;
  cruiseStates?: number;
  shotTrackings?: number;
  gunMarkers?: number;
}

/** An aircraft-squadron creation (receive_addSquadron on the avatar).
 *  `totalNumPlanes` is the hangar total; `numPlanes` the planes actually
 *  LAUNCHED — the denominator of every squadronHealth fraction (partial
 *  launches from a depleted hangar exist: 6 of 10 → hp 0.6667 = 4/6).
 *  Both optional: pre-field payloads deserialize without them. */
export interface SquadronCreate {
  time: number;
  planeId: number;
  paramsId: number;
  totalNumPlanes?: number;
  numPlanes?: number;
  x: number;
  y: number;
  z: number;
}

/** One aircraft position sample (receive_updateSquadron on the avatar).
 *  Each update packet carries `count` planes of one squadron; `index` is the
 *  position within that formation, so (planeId, index) is one aircraft.
 *  `pitch` is the plane's attitude in degrees (negative = nose down) — the
 *  attack-run signal the plane-follow card reads. Optional: pre-pitch
 *  decoded payloads (and every fixture built before it) simply omit it. */
export interface SquadronPlane {
  time: number;
  planeId: number;
  index: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch?: number;
}

/** A squadron marker appearing on the minimap (receive_addMinimapSquadron).
 *  The composite plane id packs the owning carrier's vehicle id in its low
 *  32 bits (`ownerId` here, already unpacked). */
export interface MinimapSquadronAdd {
  time: number;
  planeId: number;
  ownerId: number;
  teamId: number;
  paramsId: number;
  x: number;
  z: number;
}

/** A squadron marker move (receive_updateMinimapSquadron). */
export interface MinimapSquadronMove {
  time: number;
  planeId: number;
  x: number;
  z: number;
}

/** A squadron marker disappearing (receive_removeMinimapSquadron). */
export interface MinimapSquadronRemove {
  time: number;
  planeId: number;
}

/* ── Squadron-state streams (experiment E27, one IPC payload — see
 *  SquadronStateEvents / readReplaySquadronStates) ─────────────────────── */

/** Which half of the squadron-consumable lifecycle an event records: the
 *  activation (`squadronConsumableUsed`) or the effect-window END
 *  (`squadronConsumableStopWorking`). A Used with no matching StopWorking is
 *  a consumable still active at stream end (or a squadron that died with it
 *  on) — the active window is the Used→StopWorking bracket. Mirrors
 *  `wowsp_tauri_shared::SquadronConsumableKind` (camelCase wire). */
export type SquadronConsumableKind = "used" | "stopWorking";

/** One squadron total-HP tick (receive_squadronHealth on the avatar, E27):
 *  `hp` is the squadron's TOTAL HP as a 0..1 fraction (1.0 at launch,
 *  decaying as planes take damage), NOT an absolute value. Mirrors
 *  `wowsp_tauri_shared::SquadronHealthEvent`. Empirically validated on the
 *  14.5.0.0 Shokaku reference capture: every hp in 0..=1 with step-downs
 *  aligned to damage ticks and plane deaths. */
export interface SquadronHealthEvent {
  time: number;
  planeId: number;
  /** Squadron HP fraction, 0..=1. */
  hp: number;
}

/** One per-plane HP packing (receive_squadronPlanesHealth on the avatar,
 *  E27): `packed` is the RAW u64 — 3 bits per plane LSB-first, band digits
 *  1 = HP > 3/4, 2 = (1/4, 3/4], 4 = <= 1/4, digit count = flying planes
 *  (see planeFollow.ts unpackSquadronBands for the TS twin). Mirrors
 *  `wowsp_tauri_shared::SquadronPlanesHealthEvent`. */
export interface SquadronPlanesHealthEvent {
  time: number;
  planeId: number;
  /** Raw packed per-plane HP bands (kept verbatim; decode via
   *  unpackSquadronBands). */
  packed: number;
}

/** One squadron damage tick (receive_squadronDamage on the avatar, E27).
 *  `hitType` is a raw id (0 observed on the reference capture). Mirrors
 *  `wowsp_tauri_shared::SquadronDamageEvent` (14.5-validated). */
export interface SquadronDamageEvent {
  time: number;
  planeId: number;
  damage: number;
  /** Raw hit-type id (0 observed so far). */
  hitType: number;
}

/** One engine-mode toggle (receive_changeThrottleMode on the avatar, E27):
 *  0 = cruise, 1 = engine boost — the BOOST signal of the plane-follow
 *  card. Values beyond {0,1} are unobserved, so the raw mode rides along.
 *  Mirrors `wowsp_tauri_shared::SquadronThrottleEvent` (14.5-validated). */
export interface SquadronThrottleEvent {
  time: number;
  planeId: number;
  /** Engine mode: 0 = cruise, 1 = boost, −1 = slow-down (a third mode
   *  empirically observed 146× across 12 CV replays with variable 0.1–12.4 s
   *  windows); raw otherwise. */
  mode: number;
}

/** Branch-NORMALIZED semantic identity of the squadron-consumable wire
 *  byte (E27d normalization layer): WG (.wowsreplay) and Lesta
 *  (.korablireplay) forked the raw id space (WG 20/21/22/42 vs Lesta
 *  21/22/23/42 — only 42 coincides), so the decoder resolves the branch at
 *  the decode boundary and everything downstream speaks this one
 *  vocabulary. Named variants ride the wire as camelCase strings; an
 *  unmapped byte rides as `{ unknown: <raw> }` so nothing is ever lost.
 *  Mirrors `wowsp_tauri_shared::SquadronConsumableType` (provenance: E27b
 *  workTime fingerprints for WG, the Lesta battle.xml CONSUMABLE_TYPES enum
 *  for Lesta — 22 → fighters is PROVISIONAL there, see E27c/E27d). */
export type SquadronConsumableType =
  | "healForsage"
  | "planeTacticalFighters"
  | "fireExtinguishing"
  | "planeSmokeGenerator"
  | "regenerateHealth"
  | { unknown: number };

/** One squadron-consumable lifecycle event (squadronConsumableUsed /
 *  squadronConsumableStopWorking on the avatar, E27): the wire carries one
 *  byte — the consumable type id — and `kind` says which half of the
 *  lifecycle fired. `consumableType` keeps the RAW branch-specific byte
 *  (WG: 20/21/22/42 observed; Lesta: 21/22/23/42) for compatibility and
 *  losslessness, while `semantic` is the branch-normalized identity to
 *  key off. Mirrors `wowsp_tauri_shared::SquadronConsumableEvent`
 *  (14.5-validated). */
export interface SquadronConsumableEvent {
  time: number;
  planeId: number;
  /** RAW wire byte, branch-specific — prefer `semantic`. */
  consumableType: number;
  /** Branch-normalized identity of `consumableType` (E27d); always
   *  serialized by the backend. */
  semantic: SquadronConsumableType;
  /** Which lifecycle half this event is. */
  kind: SquadronConsumableKind;
}

/** One plane-loss report (receive_planeDeath on the avatar, E27): one call
 *  can report several planes lost at once (flak bursts) — `deadIndexes`
 *  are formation slots. Mirrors
 *  `wowsp_tauri_shared::PlaneDeathEvent` (14.5-validated). */
export interface PlaneDeathEvent {
  time: number;
  planeId: number;
  /** Formation-slot indexes of the planes lost in this call. */
  deadIndexes: number[];
  /** Raw death reason (1 observed). */
  reason: number;
  /** Attacking vehicle entity id (joins EntityTrajectory.entityId). */
  attackerId: number;
}

/** One squadron notify (receive_squadronNotify on the avatar, E27): the
 *  value is a raw notify enum (1/2/4/5 observed; semantics unanalysed).
 *  Mirrors `wowsp_tauri_shared::SquadronNotifyEvent` (14.5-validated). */
export interface SquadronNotifyEvent {
  time: number;
  planeId: number;
  /** Raw notify enum (1/2/4/5 observed). */
  notify: number;
}

/** One squadron deactivation (receive_deactivateSquadron on the avatar,
 *  E27): the reason the squadron stopped being (0..5 observed — the
 *  recall/death/out-of-fuel family; kept raw until every value is named).
 *  Mirrors `wowsp_tauri_shared::SquadronDeactivateEvent`
 *  (14.5-validated). */
export interface SquadronDeactivateEvent {
  time: number;
  planeId: number;
  /** Raw deactivation reason (0..5 observed). */
  reason: number;
}

/** The E27 squadron-state aggregate the plane-follow card consumes: the
 *  nine avatar-method streams (read_replay_squadron_states) in one IPC
 *  payload. Streams are independent timelines keyed by `planeId`; every
 *  array is OPTIONAL because the backend skips empty vectors on the wire,
 *  and a version whose method ids are not pinned decodes to none of them
 *  (consumers read with ?? []). Mirrors
 *  `wowsp_tauri_shared::SquadronStateEvents`. */
export interface SquadronStateEvents {
  /** Total-HP fractions (receive_squadronHealth). */
  health?: SquadronHealthEvent[];
  /** Raw per-plane HP band packings (receive_squadronPlanesHealth). */
  planesHealth?: SquadronPlanesHealthEvent[];
  /** Damage ticks (receive_squadronDamage). */
  damage?: SquadronDamageEvent[];
  /** Engine-mode toggles (receive_changeThrottleMode) — the boost signal. */
  throttle?: SquadronThrottleEvent[];
  /** Consumable lifecycle (squadronConsumableUsed / …StopWorking). */
  consumables?: SquadronConsumableEvent[];
  /** Plane-loss reports (receive_planeDeath). */
  planeDeaths?: PlaneDeathEvent[];
  /** Notify enums (receive_squadronNotify). */
  notifies?: SquadronNotifyEvent[];
  /** Deactivation reasons (receive_deactivateSquadron). */
  deactivations?: SquadronDeactivateEvent[];
}

/** A fighter-patrol ward (receive_wardAdded): the circle aircraft hold while
 *  orbiting. World-space centre + radius; scene units match world metres. */
export interface WardEvent {
  time: number;
  squadronId: number;
  ownerId: number;
  teamId: number;
  x: number;
  y: number;
  z: number;
  radius: number;
  /** Ward kind (13.2.0+); 0 = unknown on older replays. */
  wardType: number;
}

/** A patrol ward disappearing (receive_wardRemoved). */
export interface WardRemoveEvent {
  time: number;
  planeId: number;
}

/** One projectile kill (receiveShotKills): the terminal position of a shell
 *  or torpedo that hit something. Joins ShellLaunchEvent /
 *  TorpedoLaunch by (ownerId, shotId). */
export interface ShotKillEvent {
  time: number;
  ownerId: number;
  /** Raw hit-type bitfield. Observed on a 15.7 replay: shell hits cluster in
   *  96–100 (0x60 | flags) with 64; torpedo hits include 0 and 104 alongside
   *  shared values — semantics unconfirmed, do not filter on it. */
  hitType: number;
  shotId: number;
  x: number;
  y: number;
  z: number;
}

/** One cumulative damage-stat tick (receiveDamageStat): the server's running
 *  total for a (weapon, category) pair at a battle time. CUMULATIVE and
 *  replace-per-pair — fold by keeping the latest sample per pair (at or
 *  before time T), never by summing samples. category is the game's
 *  DamageStatsType: 0 = damage dealt to enemies, 1 = damage dealt to allied
 *  ships, 2 = spotting (teammates' damage on targets I spotted), 3 =
 *  potential damage / "agro" (incoming fire aimed at me). The fold keeps
 *  0/2/3 — 2 and 3 are server truth with no hit-level attribution
 *  equivalent, so discarding them loses the only source. weapons
 *  11/12/28/41-43/51-58/63-70/74-81 are aircraft weapons. */
export interface DamageStatSample {
  time: number;
  weapon: number;
  category: number;
  count: number;
  total: number;
}

/** One battle-chat message (avatar onChatMessage). `playerId` joins the
 *  descriptor roster (`vehicles[].id` — account ids), not entity ids. */
export interface ChatEvent {
  time: number;
  playerId: number;
  /** Channel namespace. The audiences the client's BattleController knows:
   *  `battle_common` (all), `battle_team` (team), `battle_prebattle`
   *  (division); anything else is server-specific and shown as private. */
  namespace: string;
  message: string;
}

/** One in-battle achievement award (avatar onAchievementEarned).
 *  `achievementId` joins `data/achievement_names.json`. */
export interface AchievementEvent {
  time: number;
  playerId: number;
  achievementId: number;
}

/** Aircraft weapon ids (DamageStatWeapon), straight off the vendored enum
 *  table (wows-core game_constants.rs): carrier rockets / bombs / torpedo
 *  bombers / skip bombers / fighters plus the Asup-, Alter- and Tc-built
 *  variants. Burn (17) and flood (20) are DoT categories shared with ship
 *  weapons, so they stay out; 70 (Recon) only spots and 79-81 are the
 *  laser/event weapons — no aircraft, no damage. The 飞机伤害 tile and the
 *  航空 composition chip sum exactly this set. */
const PLANE_WEAPON_IDS: ReadonlySet<number> = new Set<number>([
  10, 11, 12, 13, 14, 28, 41, 42, 43,
  ...range(51, 58), ...range(61, 69), ...range(71, 78),
]);

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

/** Whether a damage-stat weapon id is an aircraft weapon (carrier planes).
 *  Exported for the damage-composition split (features/replay/damageComp.ts)
 *  so the 航空 family matches the 飞机伤害 tile exactly. */
export function isPlaneWeapon(weapon: number): boolean {
  return PLANE_WEAPON_IDS.has(weapon);
}

/** Folded damage-stat totals at one battle time. `damage` / `planeDamage` /
 *  `hits` are the enemy-damage family (category 0) the HUD, the composition
 *  strip and the live panel read; `spotDamage` / `potentialDamage` are the
 *  server's spotting (category 2) and potential ("agro", category 3) credit
 *  the post-battle banner shows. */
export interface DamageStatTotals {
  damage: number;
  planeDamage: number;
  hits: number;
  /** Spotting damage (category 2, server truth); null when the stream
   *  never reported one (older client / undecoded capture). */
  spotDamage: number | null;
  /** Potential damage ("agro", category 3, server truth); null when the
   *  stream never reported one. */
  potentialDamage: number | null;
}

/** Fold cumulative damage-stat samples into the totals at (or before) `t`.
 *  Keeps the latest sample per (weapon, category) pair — the values are
 *  running totals, so summing across samples would multi-count. The game
 *  stream carries fractional totals (f64 damage), but damage displays as an
 *  integer everywhere, so round at the shared fold instead of per view.
 *  Category 0 folds into the dealt family; category 2 (spotting) and
 *  category 3 (potential "agro") fold into their own sums because they are
 *  the only source for those figures — no hit-level attribution can
 *  reconstruct them. Category 1 (allied damage) has no consumer and stays
 *  out. A category the stream never carried reads null, not 0: the UI then
 *  hides the stat instead of printing a wrong zero (older clients / streams
 *  whose method id isn't pinned yet). */
export function foldDamageStats(
  samples: DamageStatSample[] | null | undefined,
  t: number,
): DamageStatTotals {
  const latest = new Map<string, DamageStatSample>();
  for (const s of samples ?? []) {
    if (s.time > t) continue;
    latest.set(`${s.weapon}_${s.category}`, s);
  }
  let damage = 0;
  let planeDamage = 0;
  let hits = 0;
  // null, not 0: "this category never decoded" must stay distinguishable
  // from a genuine zero so the banner can hide it.
  let spotDamage: number | null = null;
  let potentialDamage: number | null = null;
  for (const s of latest.values()) {
    if (s.category === 0) {
      damage += s.total;
      hits += s.count;
      if (isPlaneWeapon(s.weapon)) planeDamage += s.total;
    } else if (s.category === 2) {
      spotDamage = (spotDamage ?? 0) + s.total;
    } else if (s.category === 3) {
      potentialDamage = (potentialDamage ?? 0) + s.total;
    }
    // 1 = allied damage — never displayed. Unknown future categories stay
    // out until the game gives them a meaning.
  }
  return {
    damage: Math.round(damage),
    planeDamage: Math.round(planeDamage),
    hits,
    spotDamage: spotDamage == null ? null : Math.round(spotDamage),
    potentialDamage: potentialDamage == null ? null : Math.round(potentialDamage),
  };
}

/** One player's decoded ship build (replay build-decode wave). Mirrors
 *  `wowsp_tauri_shared::PlayerBuild`.
 *
 *  The IPC surface is ALLY-ONLY by product decision: the Rust exit filters the
 *  decode layer's builds to the roster's relation <= 1, so no enemy loadout
 *  can ever reach the webui and this DTO has no enemy variant. Numeric
 *  GameParams ids resolve through the baked data layer (gameparam_ids.json,
 *  modernizations.json, signals.json, consumable_details.json,
 *  crew_skill_types.json). */
export interface PlayerBuild {
  /** BigWorld vehicle entity id (joins EntityTrajectory.entityId). */
  entityId: number;
  /** GameParams ship id the config was built for (joins the roster). */
  shipParamsId: number;
  /** Roster player name when the ship id maps to exactly one ally roster
   *  entry (probe-sourced builds always carry it); null for a hull shared by
   *  two teammates — the build is still genuine, only anonymous. */
  name?: string | null;
  /** Mounted hull/artillery/torpedo/sonar/engine module ids, hull first. */
  units?: number[];
  /** Modernization (upgrade slot) item ids. */
  modernization?: number[];
  /** Exterior slots: camouflage/paintwork ids and signal-flag ids (PCEF). */
  exteriors?: number[];
  /** Mounted consumable (AbilitySlot) ids. */
  abilities?: number[];
  /** National flag / ensign slot ids. */
  ensigns?: number[];
  /** Economic bonus slot ids. */
  ecoboosts?: number[];
  /** Captain params id (GameParams crew entry: default or unique commander). */
  crewParamsId?: number;
  /** Captain is in adaptation (retraining) after a ship/class switch. */
  isInAdaptation?: boolean;
  /** Learned captain skills: per-species rows of GameParams skill ordinals
   *  (CrewSkillType ids); see features/replay/playerBuild.ts for the row map. */
  learnedSkills?: number[][];
}

/** One probe-sourced build frame: the payload of the
 *  `wowsp://ingame-builds` event AND the `ingame_builds_snapshot` command
 *  (the cross-root latest frame, pulled when the panel mounts after the
 *  event already fired). Mirrors the Rust payload 1:1 — camelCase, every
 *  build carries the player `name`, enemy builds are filtered by the Rust
 *  exit and never appear here. */
export interface IngameBuildsFrame {
  /** Probe session stamp (epoch-ms) of the battle the builds belong to. */
  battle: string;
  builds: PlayerBuild[];
}

/** Decoded packet stream: entity trajectories plus battle-effect events.
 *  Mirrors `wowsp_tauri_shared::ReplayStream`. */
/** One battle-task state snapshot from the replay's BattleLogic task stream
 *  (operation/scenario primary & secondary missions). `time` is battle
 *  seconds; the timeline carries a full snapshot whenever a task is added or
 *  one of its fields changes. */
export interface BattleTaskEvent {
  /** Battle time of the change (seconds). */
  time: number;
  /** Stable position of the task in the replay's task array (when present). */
  index?: number;
  /** 1 = primary, 2 = secondary. */
  category: number;
  /** Task id (e.g. "OP_12_WW2_MAIN_TASK_1") — the primary text key suffix. */
  id: string;
  /** Fallback text key suffix (e.g. "SECONDARY_TASK_1_ESCORT_IN_TIME"). */
  name: string;
  /** Game task icon name (e.g. "icon_task_defend_ally"). */
  icon: string;
  /** 1 = in progress, 2 = success, 3 = failed. */
  status: number;
  /** Raw TaskType enum (0 no type, 1 counter, 2 timer, 3 countdown
   *  (ReversedTimer), 4 progress bar, 5 single value). */
  taskType: number;
  startTime: number;
  currentValue: number;
  targetValue: number;
  /** Extra threshold flag carried by the server row (0 when unset). */
  targetValueAchieved?: number;
  /** Battle time the task closed (0 / absent while open). */
  closeTime?: number;
}

export interface ReplayStream {
  trajectories: EntityTrajectory[];
  /** Entity id of the recorder's own vehicle (the type-2 entity the avatar
   *  links to in its PlayerPosition stream) — the authoritative self anchor
   *  for the personal report: it survives a version-drifted arena state and
   *  disambiguates mirror shipId picks. Absent on pre-modern-layout or
   *  truncated captures. */
  recorderVehicleId?: number | null;
  /** Artillery launches (receiveArtilleryShots) — true shell trajectories. */
  shellLaunches?: ShellLaunchEvent[];
  explosions?: ExplosionEvent[];
  torpedoes?: TorpedoLaunch[];
  /** Depth-charge launches (receiveDepthChargesPacks, E29). Absent on
   *  versions whose exposed method id isn't pinned. */
  depthCharges?: DepthChargeLaunch[];
  /** Airstrike bomb packs (receivePlaneProjectilePack, E29). Absent on
   *  versions whose exposed method id isn't pinned. */
  planeBombs?: PlaneBombLaunch[];
  torpedoSteers?: TorpedoSteer[];
  weaponLocks?: WeaponLockEvent[];
  /** Raw post-battle statistics JSON (BattleResults 0x22). */
  battleResults?: string | null;
  /** Replay protocol version (Version 0x16). */
  version?: string | null;
  /** Map name from the Map packet (0x28). */
  mapName?: string | null;
  /** Recorder camera timeline (0x25). */
  camera?: CameraSample[];
  /** Player net stats (0x1d). */
  netStats?: NetStatsSample[];
  /** Entity id → last leave time (0x04). */
  leaves?: Record<string, number>;
  /** Camera-mode changes (0x27). */
  cameraModes?: HpSample[];
  diagnostics?: DiagnosticCounts;
  /** Aircraft squadrons (avatar receive_add/updateSquadron — 3D stream). */
  squadronCreates?: SquadronCreate[];
  squadronPlanes?: SquadronPlane[];
  /** Minimap squadron markers (receive_add/update/removeMinimapSquadron) —
   *  the 2D trail source the in-game minimap itself uses. */
  minimapSquadronAdds?: MinimapSquadronAdd[];
  minimapSquadronMoves?: MinimapSquadronMove[];
  minimapSquadronRemoves?: MinimapSquadronRemove[];
  /** Fighter-patrol wards (receive_wardAdded / receive_wardRemoved). */
  wards?: WardEvent[];
  wardRemoves?: WardRemoveEvent[];
  /** Projectile kills (receiveShotKills) — terminal impact points. */
  shotKills?: ShotKillEvent[];
  /** Server-authoritative cumulative damage stats (receiveDamageStat) for
   *  the recorder — exact per-weapon damage incl. aircraft weapons. Absent
   *  on versions whose exposed method id isn't pinned yet. */
  damageStats?: DamageStatSample[];
  /** Battle chat timeline (avatar onChatMessage). */
  chatMessages?: ChatEvent[];
  /** In-battle achievement awards (avatar onAchievementEarned). */
  achievements?: AchievementEvent[];
  /** The arena's initial player/bot state — the authoritative ship-entity →
   *  team/player join (see ArenaPlayer). */
  arenaPlayers?: ArenaPlayer[];
  /** Team slot (0/1) of the recorder, from the arena's isSelf entry. */
  selfTeam?: number | null;
  /** Global-weather timeline (BattleLogic state.weather.globalWeather
   *  "item" updates) — cyclone/storm interpolation windows. */
  weatherTransitions?: WeatherTransition[];
  /** Announced upcoming weather changes (the in-game warning banners). */
  weatherNotifications?: WeatherNotification[];
  /** Operation/scenario battle-task timeline (BattleLogic state.tasks) — one
   *  full task snapshot per add/field change. Absent outside PvE scenarios. */
  battleTasks?: BattleTaskEvent[];
  /** Ally ship builds decoded off the create states (self + team only; any
   *  empty array is omitted by the Rust side). */
  allyBuilds?: PlayerBuild[];
  /** Consumable activations (vehicle onConsumableUsed, experiment E11) —
   *  both teams' vehicles visible to the recording client, so an enemy's
   *  repair party is observable. `consumableId` is the RAW GameParams enum
   *  (id 8 = repair party, ~28 s); the Repair-Party gray-bar feature
   *  consumes this. Absent on versions whose exposed method id isn't
   *  pinned. */
  consumableUses?: ConsumableUseEvent[];
  /** Shield-damage broadcasts (avatar receiveShieldDamageInfo, 15.10+):
   *  one absorbed-hit event with the attacker join. Absent on older
   *  versions. */
  shieldDamageEvents?: ShieldDamageEvent[];
  /** Shield HP state timeline (vehicle state.shield nested property,
   *  15.10+). Absent on older versions. */
  shieldStateEvents?: ShieldStateEvent[];
  /** Zero-arg shield lifecycle markers (vehicle shieldRegen / shieldHit,
   *  15.10+). Absent on older versions. */
  shieldMarkers?: ShieldMarkerEvent[];
  /** Gun overheat transitions (vehicle setGunOverheated, 15.10+). Absent
   *  on older versions and on battles where no gun overheated. */
  gunOverheats?: GunOverheatEvent[];
  /** Team-score timeline (BattleLogic state.missions.teamsScore, one event
   *  per element update; domination modes — absent on versions whose
   *  layout is not pinned or modes without a score). `score` runs toward
   *  `teamWinScore` (1000 in domination). */
  scoreEvents?: ScoreTimelineEvent[] | null;
  /** The mode's score ceiling (BattleLogic state.missions.teamWinScore,
   *  e.g. 1000 in domination), when the stream carried it. */
  teamWinScore?: number | null;
}

/** One team-score element update (BattleLogic missions stream). Mirrors
 *  the replay core's score event. */
export interface ScoreTimelineEvent {
  /** Battle seconds of the update. */
  time: number;
  /** Team slot (0/1). */
  teamId: number;
  /** The team's score AFTER this update (running value, not a delta). */
  score: number;
}

/**
 * One minimap vision-info update (avatar updateMinimapVisionInfo, method id
 * version-dependent — experiment E11). The server pushes one entry per vehicle
 * whose minimap marker state changed; `visible` is false exactly for the
 * hidden-marker sentinel (packedData bit 31) it sends when a vehicle becomes
 * unspotted.
 *
 * Evidence chain (15.8.0 reference replay, 1,821 calls / 12,096 entries over
 * a 24-vehicle match): every >4 s gap in a vehicle's position-sample stream
 * has an entry at its start (89/89) and at its end (89/89) — this stream IS
 * the explicit spot/unspot signal, which is why the 点亮 badge prefers it
 * over the sample-gap inference whenever a replay carries it. Mirrors
 * `wowsp_tauri_shared::VisionEvent`.
 */
export interface VisionEvent {
  /** Seconds since match start. */
  time: number;
  /** The vehicle entity the minimap marker belongs to (joins entityId). */
  entityId: number;
  /** False for the hidden-marker sentinel (unspotted), true for a live
   *  marker update. */
  visible: boolean;
  /** Raw 32-bit packed marker payload, sentinel included; the packing is
   *  undocumented and preserved for future analysis. */
  packedData: number;
}

/** One consumable activation (vehicle onConsumableUsed, experiment E11).
 *  Mirrors `wowsp_tauri_shared::ConsumableUseEvent`. `consumableId` is the
 *  RAW GameParams enum — id 8 is the repair party (~28 s), the event the
 *  Repair-Party gray-bar overlay keys off; the id→name map stays a GameParams
 *  concern. */
export interface ConsumableUseEvent {
  /** Seconds since match start. */
  time: number;
  /** Vehicle entity that used the consumable (joins entityId). */
  entityId: number;
  /** ConsumableUsageType of the params blob: 0 none, 1 default, 2 position,
   *  3 entity target. */
  usageType: number;
  /** Raw consumable type id (0 for the none variant; 8 = repair party). */
  consumableId: number;
  /** Remaining work time in seconds (the consumable's active duration). */
  duration: number;
  /** Map position for the position usage variant (tactical map pings). */
  targetX?: number;
  targetZ?: number;
  /** Target entity id for the entity usage variant. */
  targetId?: number;
}

/** One shield-damage broadcast (avatar receiveShieldDamageInfo, 15.10+):
 *  a shell hit a vehicle's shield and was absorbed. Mirrors
 *  wowsp_tauri_shared::ShieldDamageEvent. */
export interface ShieldDamageEvent {
  time: number;
  /** The vehicle whose shield absorbed the hit (joins entityId). */
  victimId: number;
  /** The vehicle that fired the hit; 0 when the broadcast carries no
   *  owner (bot-owned damage on the reference capture). */
  attackerId: number;
  /** Damage the shield absorbed (the shell's shield-damage cap). */
  shieldDamage: number;
  /** The engine's 0..=255 quantized impact bearing. */
  hitYaw: number;
}

/** One vehicle state.shield nested-property update (15.10+): either the
 *  shield's remaining HP (falls with absorbed hits, regenerates between
 *  engagements) or its maximum HP. Mirrors
 *  wowsp_tauri_shared::ShieldStateEvent. */
export interface ShieldStateEvent {
  time: number;
  entityId: number;
  /** The streamed HP value (max HP when isMaxHp, else remaining HP). */
  value: number;
  /** True = maxHp update, false = remainingHP update. */
  isMaxHp: boolean;
}

/** One zero-arg shield lifecycle marker (vehicle shieldRegen / shieldHit,
 *  15.10+). Mirrors wowsp_tauri_shared::ShieldMarkerEvent. */
export interface ShieldMarkerEvent {
  time: number;
  entityId: number;
  /** True = shieldRegen (re-armed), false = shieldHit (absorbed). */
  isRegen: boolean;
}

/** One gun overheat transition (vehicle setGunOverheated, 15.10+): the heat
 *  level itself never replicates, only this per-gun boolean. Mirrors
 *  wowsp_tauri_shared::GunOverheatEvent. */
export interface GunOverheatEvent {
  time: number;
  entityId: number;
  weaponType: number;
  gunId: number;
  isOverheated: boolean;
}

/** The running client's in-progress replay container
 *  (`temp.wowsreplay` / `temp.korablireplay`) — the live self-stats feed's
 *  anchor. Mirrors `commands::replay::LiveTempReplay`. */
export interface LiveTempReplay {
  path: string;
  /** Current byte length — the caller re-decodes only when it grew. */
  size: number;
}

/** Slim battle snapshot for the live self-stats view — the ReplayStream
 *  families the personal report reads (ship trajectories only). Mirrors
 *  `wowsp_tauri_shared::LiveSelfStream`. */
export interface LiveSelfStream {
  trajectories: EntityTrajectory[];
  /** The recorder's own vehicle entity id — see `ReplayStream` (carried
   *  over by the slim projection for the personal report's self join). */
  recorderVehicleId?: number | null;
  shotKills?: ShotKillEvent[];
  damageStats?: DamageStatSample[];
  achievements?: AchievementEvent[];
  arenaPlayers?: ArenaPlayer[];
  /** Launch events — the (ownerId, shotId) join that classifies a hit's
   *  weapon family for the per-target damage composition. */
  shellLaunches?: ShellLaunchEvent[];
  torpedoes?: TorpedoLaunch[];
  battleResults?: string | null;
  /** Ally ship builds decoded off the live container's create states (the
   *  same ally-only surface as ReplayStream). */
  allyBuilds?: PlayerBuild[];
  /** Team-score timeline + ceiling — see `ReplayStream.scoreEvents`. */
  scoreEvents?: ScoreTimelineEvent[] | null;
  teamWinScore?: number | null;
}

/** One global-weather change window — mirrors
 *  `wowsp_tauri_shared::WeatherTransition`. The server lerps every
 *  weather-logic field (spotting caps, badness) linearly from `fromParam`
 *  to `toParam` across [startTime, endTime]. */
export interface WeatherTransition {
  /** Packet clock when the update arrived. */
  time: number;
  startTime: number;
  endTime: number;
  /** GlobalWeather GameParams ids (see features/holographic/weather.ts). */
  fromParam: number;
  toParam: number;
}

/** Announced upcoming weather change — mirrors
 *  `wowsp_tauri_shared::WeatherNotification`. */
export interface WeatherNotification {
  /** Packet clock when the update arrived. */
  time: number;
  /** Battle second the announced weather lands. */
  atTime: number;
  param: number;
}

/** Decode the packed replay-stream IPC response. The Tauri command answers
 *  raw MessagePack bytes (rmp-serde to_vec_named — see the Rust command
 *  docs): same camelCase object shape the JSON wire carried, at roughly
 *  half the size and without materializing a ~10 MB JSON string on the
 *  main thread. The leaves fold below is DEFENSIVE: @msgpack/msgpack v3
 *  already decodes the integer-keyed leaves BTreeMap into a plain record
 *  (its map state is Record-based), matching the JSON path exactly — the
 *  fold only guards against a decoder revision (or an alternative
 *  decoder) handing back a Map, which no consumer indexes with. */
export function decodeReplayStreamPacked(buf: ArrayBuffer): ReplayStream {
  const stream = msgpackDecode(new Uint8Array(buf)) as ReplayStream & {
    leaves?: unknown;
  };
  if (stream.leaves instanceof Map) {
    const flat: Record<string, number> = {};
    for (const [k, v] of stream.leaves) flat[String(k)] = v as number;
    stream.leaves = flat;
  }
  return stream;
}

export const replayApi = {
  readReplayHeader: (path: string) => transport.invoke<ReplayMeta>(RPC.read_replay_header, { path }),
  /** Lowercase SHA-256 hex of the replay file's bytes — the share sheet's
   *  short replay fingerprint (the last six chars identify the battle). */
  replayContentHash: (path: string) =>
    transport.invoke<string>(RPC.replay_content_hash, { path }),
  readReplayPositions: (path: string): Promise<ReplayStream> => {
    // Tauri shell: packed bytes. Browser/mock: the same command answers
    // JSON objects (see the mock endpoints), so probe the capability.
    const bin = transport.invokeBin;
    if (bin) {
      return bin(RPC.read_replay_positions, { path }).then((buf) =>
        decodeReplayStreamPacked(buf),
      );
    }
    return transport.invoke<ReplayStream>(RPC.read_replay_positions, { path });
  },
  /** The E27 squadron-state streams of one replay (see SquadronStateEvents)
   *  — the plane-follow card's HP / boost / consumable readouts. Plain JSON,
   *  not the packed-MathPipe bytes of readReplayPositions: the payload is a
   *  few thousand small events, far below the size that motivated packing.
   *  Call through features/holographic/squadronStatesLoader.ts, which fetches
   *  once per replay path. */
  readReplaySquadronStates: (path: string) =>
    transport.invoke<SquadronStateEvents>(RPC.read_replay_squadron_states, { path }),
  /** Live self-stats feed (我的战绩): locate the running client's in-progress
   *  `temp.*replay` container. Null when no battle is being recorded. */
  liveTempReplay: () => transport.invoke<LiveTempReplay | null>(RPC.live_temp_replay),
  /** Decode the in-progress temp replay tolerating its torn tail — a
   *  complete "battle so far" snapshot in the same shape as
   *  readReplayPositions. Seconds-scale CPU work; re-call only when the
   *  file's size grew (see liveTempReplay). */
  readLiveReplaySnapshot: (path: string) =>
    transport.invoke<LiveSelfStream>(RPC.read_live_replay_snapshot, { path }),
  /** The minimap vision-info stream (experiment E11): the server's explicit
   *  spot/unspot calls per vehicle, hidden-marker sentinel included. The
   *  replay view's 点亮 badge reads it for enemy ships; an empty list (a
   *  version without a pinned method id) falls the badge back to the
   *  position-sample gap. Served off the shared decode prologue, so it costs
   *  one extra decode pass alongside the positions fetch. */
  readReplayVisionEvents: (path: string) =>
    transport.invoke<VisionEvent[]>(RPC.read_replay_vision_events, { path }),
  listReplays: (dir?: string, limit?: number) =>
    transport.invoke<string[]>(RPC.list_replays, { dir, limit }),
  /** List replays with parsed descriptor metadata (date/mode/map/recorder).
   *  Only reads the JSON header block per file — fast even for hundreds.
   *  `all: true` scans EVERY detected install's `replays/` folder in one
   *  call and tags each entry with its owning install (installPath /
   *  installKind / installRealm), ignoring `dir` — the rail's default
   *  multi-client mode. Without it the call keeps its historical
   *  single-root behavior (`dir` or the active install's folder). */
  listReplaysMeta: (dir?: string, limit?: number, all?: boolean) =>
    transport.invoke<ReplayMetaLite[]>(RPC.list_replays_meta, { dir, limit, all }),
  /** Resolve how the given replays' battles ended (win / loss / draw /
   *  truncated / unknown). At most `budget` FRESH decodes per call (the
   *  Rust side defaults to 24); paths the cache already knows are answered
   *  for free and the ones this call did not reach come back in
   *  `pending` — the replay list's resolver re-asks those next round (see
   *  features/replay/useReplayOutcomeResolver.ts). */
  resolveReplayOutcomes: (paths: string[], budget?: number) =>
    transport.invoke<ReplayOutcomeResolution>(RPC.resolve_replay_outcomes, { paths, budget }),
  /** Reveal one replay file in the OS file manager (Explorer), pre-selected.
   *  Desktop only — the phone shell has no file manager. */
  revealReplay: (path: string) => transport.invoke<null>(RPC.replays_reveal, { path }),
  /** Inventory every playable map in a local game install (space id, VFS
   *  minimap path, backing .pkg volume + its mtime). Desktop only — the
   *  shell answers with an error on phones. */
  listGameMaps: (gameRoot: string) =>
    transport.invoke<GameMapEntry[]>(RPC.list_game_maps, { gameRoot }),
  /** Capture layouts of one map learned from the local replay history
   *  (newest replay per (matchGroup, scenario)); `dir` follows the replay-dir
   *  resolution (undefined = the active install's replays). Empty when the
   *  map was never played here. */
  getMapCapLayouts: (spaceId: string, dir?: string) =>
    transport.invoke<LearnedCapLayout[]>(RPC.get_map_cap_layouts, { spaceId, dir }),
  /** One explicitly picked replay's capture layout — the cap editor's
   *  manual import (a practice recording need not be in the scanned
   *  history). Null = the file carries no capture points. */
  getReplayCapLayout: (path: string) =>
    transport.invoke<LearnedCapLayout | null>(RPC.get_replay_cap_layout, { path }),
  readTempArenaInfo: (dir?: string) =>
    transport.invoke<ArenaInfo | null>(RPC.read_temp_arena_info, { dir }),
  startArenaWatcher: (dir?: string) => transport.invoke<null>(RPC.start_arena_watcher, { dir }),
  stopArenaWatcher: () => transport.invoke<null>(RPC.stop_arena_watcher),
  listenArenaInfo: (handler: (info: ArenaInfo) => void) =>
    transport.listen?.<ArenaInfo>("wowsp://arena-info", handler),
  /** The live win-probability BATTLE STATE (commands/live_winprob.rs): the
   *  in-progress container folded to per-side counts, broadcast once per
   *  container growth step. Optional — an older shell never fires it, and
   *  the estimate then simply has no state to read. */
  listenWinprobState: (
    handler: (frame: {
      battle: string;
      t: number;
      us: { alive: number; roster: number; hp: number; hpMax: number; caps: number };
      them: { alive: number; roster: number; hp: number; hpMax: number; caps: number };
      unjoined: number;
    }) => void,
  ) => transport.listen?.<never>(WINPROB_STATE_EVENT, handler),
  /** The live win-probability poller gate (commands/live_winprob.rs): the
   *  Rust live-state source tails the in-progress container only while
   *  `enabled` is true — the opt-in statsPrefs flag (`liveWinprobEnabled`,
   *  off by default). AppShell pushes it at boot and on every flip from the
   *  main window; the overlay window pushes the same flag through its own
   *  raw invoke (it bypasses the API client). */
  liveWinprobSetEnabled: (enabled: boolean) =>
    transport.invoke<null>(RPC.live_winprob_set_enabled, { enabled }),
  /** Probe-sourced ally ship builds: one frame per content change while the
   *  in-game bridge observes a battle (wowsp://ingame-builds). Optional
   *  source — an older shell simply never fires it. */
  listenIngameBuilds: (handler: (frame: IngameBuildsFrame) => void) =>
    transport.listen?.<IngameBuildsFrame>("wowsp://ingame-builds", handler),
  /** The newest probe build frame across every running install (the event is
   *  transition-only, so a panel mounting after the frame landed pulls it
   *  instead). Null = no probe battle frame right now / older shell. */
  ingameBuildsSnapshot: () =>
    transport.invoke<IngameBuildsFrame | null>(RPC.ingame_builds_snapshot),
  captureGameWindow: () => transport.invoke<CaptureResult>(RPC.capture_game_window),
  setOverlayVisible: (visible: boolean) =>
    transport.invoke<null>(RPC.set_overlay_visible, { visible }),
  /** Create (once) the hidden transparent overlay window + start the Rust
   *  Tab watcher. `realm` is forwarded to the overlay webview via the URL so
   *  its batch lookups don't need a separate install detection. */
  createOverlayWindow: (realm?: string, locale?: string) =>
    transport.invoke<null>(RPC.create_overlay_window, {
      realm: realm ?? null,
      locale: locale ?? null,
    }),
  destroyOverlayWindow: () => transport.invoke<null>(RPC.destroy_overlay_window),
  startOverlayTabWatch: () => transport.invoke<null>(RPC.start_overlay_tab_watch),
  stopOverlayTabWatch: () => transport.invoke<null>(RPC.stop_overlay_tab_watch),
  /** Open the manual-locate picker INSIDE the main window: the backend runs
   *  its gates (fresh battle roster, resolvable game window, usable cached
   *  frame) and arms the open flag; the full-cover picker layer itself is
   *  rendered by ManualLocateOverlay. Refusals reject with a STABLE code —
   *  "no-battle" / "no-game" / "no-frame" — the panel localizes into a
   *  toast next to the button shake. */
  startManualLocate: () => transport.invoke<null>(RPC.start_manual_locate),
  /** Close the picker layer without storing anything (its Esc / Cancel
   *  path) — clears the backend's open flag. */
  cancelManualLocate: () => transport.invoke<null>(RPC.cancel_manual_locate),
  /** Fetch the picker's cached frame + guides (ManualLocateOverlay's boot
   *  payload; the layer re-invokes it on retry). `teamSizes` is the
   *  calibration editor's per-team roster hint — the guides then fit the
   *  battle class it edits; omitted = the live arena read (battle flow). */
  fetchManualLocateContext: (teamSizes?: [number, number] | null) =>
    transport.invoke<ManualLocateContext>(RPC.manual_locate_context, {
      teamSizes: teamSizes ?? null,
    }),
  /** The picker's image-selector row: the last few cached captures (four as of the 10→4 ring slim-down), memory
   *  ring merged with the disk archive (survives restarts and game exits),
   *  newest first. */
  fetchManualLocateGallery: () =>
    transport.invoke<ManualLocateGalleryFrame[]>(RPC.manual_locate_gallery),
  /** The picker context for a CHOSEN source: one of the gallery's cached
   *  captures (by stamp) or a user-supplied picture (base64). Switching
   *  the selector re-runs the whole context build — guides included —
   *  against the new image. `source` omitted/undefined = the newest
   *  capture (plain `manual_locate_context`). */
  fetchManualLocateContextFor: (source?: ManualLocateSource, teamSizes?: [number, number] | null) =>
    transport.invoke<ManualLocateContext>(RPC.manual_locate_context_for, {
      source: source ?? null,
      teamSizes: teamSizes ?? null,
    }),
  /** Submit the picker's drag-box selection (PHYSICAL px relative to the
   *  game window origin). Validates + freezes the manual roster anchor;
   *  the layer closes on this Ok and the overlay chips re-anchor on the
   *  next Tab hold. */
  setManualRosterRect: (x: number, y: number, width: number, height: number, frameGameRect?: Rect | null) =>
    transport.invoke<null>(RPC.set_manual_roster_rect, { x, y, width, height, frameGameRect }),
  /** Drop the manual anchor; detection returns to the automatic flow. */
  clearManualRosterRect: () => transport.invoke<null>(RPC.clear_manual_roster_rect),
  /** Open the picker for the SETTINGS calibration editor: the same layer
   *  and reference-frame machinery as `startManualLocate`, but without the
   *  battle gates — the editor adjusts STORED calibration entries, which
   *  exist outside any battle. Still arms the open flag so a running Tab
   *  watcher stands down while the picker is up. */
  startCalibrationLocate: () => transport.invoke<null>(RPC.start_calibration_locate),
  /** The settings calibration list: one row per client install that has a
   *  stored calibration file, newest write first. Pure read. */
  fetchOverlayCalibrationList: () =>
    transport.invoke<CalibrationClientInfo[]>(RPC.overlay_calibration_list),
  /** The known monitor-layout schemes (the screen-scheme picker's rows):
   *  every arrangement the backend has seen, active flag included. Pure
   *  read — the poller keeps the set current and pushes
   *  `listenScreenSchemes` events as it changes. */
  fetchScreenSchemes: () =>
    transport.invoke<ScreenSchemeInfo[]>(RPC.overlay_screen_scheme_list),
  /** Drop one recorded screen scheme by fingerprint (the picker row's
   *  delete affordance). Refuses the ACTIVE scheme — the poller would
   *  re-record it within one beat — and rejects with the backend's
   *  message. */
  deleteScreenScheme: (fingerprint: string) =>
    transport.invoke<null>(RPC.overlay_screen_scheme_delete, { fingerprint }),
  /** Submit the calibration editor's hand-drawn box (PHYSICAL frame px,
   *  exactly like `setManualRosterRect`): the selection is scaled from the
   *  reference image's pixels onto the stored entry's window size — the
   *  entry's identity is KEPT, so editing never depends on the client
   *  currently running. A target with no stored entry yet is CREATED from
   *  the drawing (placeholder identity, remap-usable immediately) — `kind`
   *  (the install's client kind) is required only for that case. `source`
   *  describes the reference image the drawing was made against (omitted =
   *  the newest capture). `teamSizes` is the editor's per-team count
   *  override (the bottom-right control): rosters differ between battles,
   *  so the saved grid follows the shape the drawing was aligned to.
   *  Refusals reject with the backend's message. */
  setCalibrationAnchor: (
    clientKey: string,
    cls: "pvp" | "pve",
    x: number,
    y: number,
    width: number,
    height: number,
    source?: ManualLocateSource,
    kind?: string,
    teamSizes?: [number, number] | null,
  ) =>
    transport.invoke<null>(RPC.set_calibration_anchor, {
      clientKey,
      class: cls,
      x,
      y,
      width,
      height,
      source: source ?? null,
      kind: kind ?? null,
      teamSizes: teamSizes ?? null,
    }),
  /** Backend force-close push for the picker layer: the game window vanished
   *  underneath it (or overlay mode ended) — unmount the layer. */
  listenManualLocateClose: (handler: () => void) =>
    transport.listen?.<void>("wowsp://manual-locate-close", handler),
  /** Screen-scheme registry push (the layout poller): the FULL scheme list
   *  after every change, with `added` naming the fingerprint that just
   *  appeared (null on plain refreshes) — the app-wide listener toasts on
   *  it (ScreenSchemeToast). */
  listenScreenSchemes: (handler: (event: ScreenSchemesEvent) => void) =>
    transport.listen?.<ScreenSchemesEvent>("wowsp://screen-schemes", handler),
  /** Anchor push from the Rust Tab watcher (capture + detector result). */
  listenOverlayAnchor: (handler: (anchor: OverlayAnchor) => void) =>
    transport.listen?.<OverlayAnchor>("wowsp://overlay-anchor", handler),
  /** Detection-state push from the Tab watcher (transition-only). */
  listenOverlayStatus: (handler: (status: OverlayStatus) => void) =>
    transport.listen?.<OverlayStatus>("wowsp://overlay-status", handler),
  /** Presentation-verdict push from the Tab watcher's self-diagnostics
   *  (transition-only): whether the transparent overlay window's content
   *  actually reaches the screen, plus the advisory risk flags. */
  listenOverlayDiag: (handler: (diag: OverlayDiag) => void) =>
    transport.listen?.<OverlayDiag>("wowsp://overlay-diag", handler),
  /** Catch-up pull for the same stream: the last broadcast diag payload
   *  (null before any verdict) — the events are transition-only, so a
   *  surface mounting after a standing Failed verdict reads it here. */
  getOverlayDiag: () => transport.invoke<OverlayDiag | null>(RPC.get_overlay_diag),
  /** Sink-attribution push from the Tab watcher: for one confirmed sink
   *  transition, the pre-sink alive-row indices whose players just sank
   *  (solved by strip-fingerprint matching). Consumers resolve the rows
   *  against their sort-key layouts and render the exact [alive] ++
   *  [sunk] order. */
  listenSinkAttribution: (handler: (attrib: SinkAttribution) => void) =>
    transport.listen?.<SinkAttribution>("wowsp://sink-attrib", handler),
  /** In-game plugin telemetry broadcast (commands/ingame_plugin.rs poller):
   *  { t, battle, players: { [name]: alive } } — the authoritative alive
   *  set when the roster mode is "plugin" (`players` is ABSENT on the
   *  probe's fail-safe frame, a mid-tick failure that omits the map rather
   *  than publishing a partial one — a FRESH frame holds the previous
   *  state while staleness is decided first, see
   *  features/replay/telemetryFrameGate.ts). Probe builds with realm
   *  reporting add ground-truth identity: `self` (the local player's name
   *  + realm) and `identity` (name → account/realm) straight off the
   *  game's own roster records; older builds omit both. Probes reading the
   *  avatars' ship components add `sortKeys` (name → the client's OWN Tab
   *  sort key — ShipSystem's str(class)+str(100-tier)+str(nation)+shortName
   *  string): sorting the roster by it reproduces the game's row order
   *  exactly; a build/prefix that cannot read the component omits the
   *  field. */
  listenIngameTelemetry: (handler: (payload: TelemetryPayload) => void) =>
    transport.listen?.("wowsp://ingame-telemetry", handler),
  /** The per-instance stream: EVERY running install's telemetry frames,
   *  each tagged with the `root` it came from (the plain event above
   *  carries the PREFERRED install's frames only). Consumers that serve a
   *  user-selected install — the live panel — filter by root; `root` is
   *  absent on older shells, where the frames describe the preferred
   *  install and adopting them unfiltered matches the old behavior. */
  listenIngameTelemetryWatched: (handler: (payload: TelemetryPayload) => void) =>
    transport.listen?.("wowsp://ingame-telemetry-watched", handler),
};
