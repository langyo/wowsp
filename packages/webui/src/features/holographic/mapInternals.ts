/**
 * The holographic map's shared internals: one explicit context object that
 * owns every mutable holder (GPU pools, slot tables, epochs, caches, scratch
 * vectors) the big map functions — rebuildActors, updateMarkersAt,
 * drawMinimap and their helper clusters — read and write. It was extracted
 * from HolographicMap.tsx's setup closure so those functions can live in
 * focused modules (actorBuild / markerUpdate / minimapPainter / …) without
 * duplicating state or threading a dozen loose variables.
 *
 * Ownership model: HolographicMap.tsx creates exactly one context per
 * component instance in setup (createMapInternals) and passes it to every
 * extracted function. Reactive pieces (props + the refs/computeds the
 * extracted code touches) are handed in as dependencies and stay reactive —
 * the context is deliberately NOT reactive itself.
 */
import * as THREE from "three";
import type { SquadronStateEvents } from "@/api";
import type { ShipDataBranch } from "@/utils/realms";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { Line2 } from "three/examples/jsm/lines/Line2.js";
import type { ComputedRef, Ref } from "vue";
import type {
  AchievementEvent,
  CameraSample,
  ChatEvent,
  ConsumableUseEvent,
  DecisionDebugReport,
  DecisionSuggestionReport,
  DepthChargeLaunch,
  EntityTrajectory,
  PlaneBombLaunch,
  ExplosionEvent,
  MinimapSquadronAdd,
  MinimapSquadronMove,
  MinimapSquadronRemove,
  ShellLaunchEvent,
  ShipInfo,
  SquadronCreate,
  SquadronPlane,
  ShotKillEvent,
  TorpedoLaunch,
  TorpedoSteer,
  VehicleEntry,
  VisionEvent,
  WardEvent,
  WardRemoveEvent,
  WeaponLockEvent,
  WeatherNotification,
  WeatherTransition,
} from "@/api";
import type { ArenaPlayer } from "@/api";
import type { PostBattleData } from "@/features/replay/postBattle";
import type { ShipStatusIndex } from "./shipStatusModel";
import type { FiringBloomIndex } from "./spotting";
import type { ThreeScene } from "./useThreeScene";
import { disposeMarker } from "./shipMarker";
import { disposeAny } from "./sceneUtils";
import { disposeMoveAdviceArrows } from "./moveAdvisories";
import { roleFromRelation } from "./teamColors";
import type { ArenaIdentity } from "./rosterRoles";
import { loadMapMinimapImage, loadMapBounds, type MapBounds } from "./modelLoader";
import { viewWindow } from "./tactical/render";
import type { CapZoneState } from "./capZones";
import { disposeRangeRings } from "./rangeRings";
import type { RangeRingDef, RangeRingSlot } from "./rangeRings";
import type { TeamRole } from "./teamColors";
import type { ShipLabel } from "./shipLabel";
import type { FeedEntry } from "./HoloEventFeed";
import type { TacticalView } from "./tactical/render";
import type { OsdContrast } from "./osdContrast";
import type { MoveAdviceArrowSlot } from "./moveAdvisories";
import type { PlaneAnimState } from "./minimapFx";
import type { PlaneWardAnchor } from "./planeWarfare";

/** The subset of HolographicMap's props the extracted map modules read.
 *  Structurally satisfied by the component's reactive props object. */
export interface HoloMapDataProps {
  trajectories: EntityTrajectory[];
  /** Operation scenario (行动): the roster's relation values follow
   *  scenario team slots, so every ship renders on the ally tint and the
   *  team splits collapse to one side. */
  operation: boolean;
  /** Tutorial/sandbox PvE (LOW_LVL_OPERATION / FIRST_BATTLE family): keeps
   *  the two-team layout but gates scripted/bot victims out of the kill feed
   *  like an operation (see killFeedAttribution.ts). */
  tutorialPve?: boolean;
  /** Artillery launches (receiveArtilleryShots on the avatar). */
  shellLaunches: ShellLaunchEvent[];
  /** World-space shell impacts (receiveExplosions on the avatar). */
  explosions: ExplosionEvent[];
  /** Torpedo launches (receiveTorpedoes on the avatar). */
  torpedoes: TorpedoLaunch[];
  /** Depth-charge drops (receiveDepthChargesPacks, E29). */
  depthCharges: DepthChargeLaunch[];
  /** Plane bomb packs (receivePlaneProjectilePack, E29) — the area-
   *  bombing family behind CV strikes and PvE bomber-call consumables. */
  planeBombs: PlaneBombLaunch[];
  /** Homing-torpedo guidance updates (receiveTorpedoDirection). */
  torpedoSteers: TorpedoSteer[];
  /** Recorder weapon-lock timeline (SetWeaponLock 0x30). */
  weaponLocks: WeaponLockEvent[];
  /** Raw post-battle statistics JSON (BattleResults 0x22). */
  battleResults: string;
  /** Map space id (e.g. "15_NE_north"). */
  mapId: string;
  /** Match group from the replay descriptor (pvp/ranked/clan/brawl/...). */
  matchGroup: string;
  /** Map space id, for applying per-map domination scoring overrides. */
  mapName: string;
  /** Aircraft squadrons (avatar receive_addSquadron / updateSquadron). */
  squadronCreates: SquadronCreate[];
  squadronPlanes: SquadronPlane[];
  /** Minimap squadron markers (receive_add/update/removeMinimapSquadron). */
  minimapSquadronAdds: MinimapSquadronAdd[];
  minimapSquadronMoves: MinimapSquadronMove[];
  minimapSquadronRemoves: MinimapSquadronRemove[];
  /** Fighter-patrol wards (receive_wardAdded) — static patrol circles. */
  wards: WardEvent[];
  wardRemoves: WardRemoveEvent[];
  /** Projectile kills (receiveShotKills). */
  shotKills: ShotKillEvent[];
  /** Entity id → last leave time (EntityLeave 0x04). */
  leavesMap: Record<string, number>;
  /** Recorder camera timeline (Camera 0x25). */
  cameraFrames: CameraSample[];
  /** Battle chat timeline (avatar onChatMessage). */
  chatMessages: ChatEvent[];
  /** In-battle achievement awards (avatar onAchievementEarned). */
  achievements: AchievementEvent[];
  /** The arena's initial player state — the authoritative ship-entity →
   *  team/player join (see rosterRoles.arenaIdentities). */
  arenaPlayers: ArenaPlayer[];
  /** Roster from the replay header. */
  vehicles: VehicleEntry[];
  /** Ship encyclopedia (shipId → ShipInfo). */
  encyclopedia: Map<number, ShipInfo>;
  /** Global-weather timeline (BattleLogic state.weather.globalWeather
   *  transitions) — cyclone/storm approach + interpolation windows. */
  weatherTransitions: WeatherTransition[];
  /** Announced upcoming weather changes (the in-game warning banners). */
  weatherNotifications: WeatherNotification[];
  /** Vehicle consumable activations (onConsumableUsed, experiment E11) —
   *  the Repair Party (id 8) windows behind the HP bar's grey recoverable
   *  segment (repairPool.ts). Absent on replays whose exposed method id is
   *  not pinned: the feature stays off and every bar renders unchanged. */
  consumableUses?: ConsumableUseEvent[];
}

/** Rectangular XZ rect in scene coordinates (z = -worldZ). */
export interface SceneBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** One shell flight, as plain data — launch/impact window, arc height and
 *  colors. GPU objects are NOT per shell: matches carry 10k+ shells but only
 *  a few dozen are airborne at once, so the renderer draws them from a fixed
 *  pool of [`ShellTraceSlot`]s assigned per frame. */
export interface ShellTraceState {
  t0: number;
  t1: number;
  h: number;
  /** Launch point (three.js coords; null when the firing ship is unknown). */
  from: THREE.Vector3 | null;
  to: THREE.Vector3;
  color: number;
  /** Firing vehicle + per-barrel shot id — the join key into shotKills.
   *  `shotId` is null for legacy explosion-derived traces (no join). */
  ownerId: number;
  shotId: number | null;
  /** True when a receiveShotKills entry snapped this shell onto a victim —
   *  its endpoint and flight end are server-confirmed. */
  joined: boolean;
}

/** A pooled trace's GPU objects; tinted per assignment. A shell trace is
 *  just the arc + the in-flight shell (cone or GLB) — no impact markers. */
export interface ShellTraceSlot {
  line: THREE.Line;
  lineMat: THREE.LineBasicMaterial;
  shell: THREE.Object3D;
}

/** One smoke puff: a point of the laid smoke band. Each SmokeScreen
 *  entity update the recorder observed drops one puff at the laying
 *  ship's position; the puff lives from its update until 90 s later
 *  (WoWS smoke lifetime), capped by the entity's recorded leave. World
 *  XZ — the same convention as cluster sx/sz (scene z is mirrored). */
export interface SmokePuff {
  x: number;
  z: number;
  t0: number;
  endT: number;
}

/** One smoke-screen cluster (entityType 4 = SmokeScreen). Each cluster
 *  keeps the puff points of the smoke band it merges (puffs spawned
 *  within 300 m of each other collapse together — the one with the
 *  longest lifetime wins) and a remaining-time sprite. The band renders
 *  as translucent discs from the shared instanced pool (ctx.smokeDiscs);
 *  the old per-cluster ring meshes are gone. */
export interface SmokeClusterState {
  traj: EntityTrajectory;
  t0: number;
  lastT: number;
  endT: number;
  sx: number;
  sz: number;
  puffs: SmokePuff[];
  timeSprite: THREE.Sprite | null;
}

/** Eased 3D formation anchor (planeId-keyed): the raw squadron anchor
 *  steps between update packets, so markerUpdate eases it with the same
 *  exponential decay the minimap trails use — the 3D formation glides
 *  instead of jumping, and the chase camera inherits the smoothness. */
export interface PlaneAnchorAnim {
  x: number;
  y: number;
  z: number;
  yaw: number;
  t: number;
}

/** Fighter-patrol ward: one flat ring + area fill per receive_wardAdded,
 *  alive from its add time until the matching remove (or match end). */
export interface WardRingState {
  ring: THREE.Mesh;
  fill: THREE.Mesh;
  t0: number;
  t1: number | null;
}

/** One in-flight torpedo: straight capsule from the launch point along
 *  the launch direction (swapped for the real torpedo GLB once loaded).
 *  Homing fish re-anchor at each receiveTorpedoDirection guidance
 *  update (position + heading), bending the otherwise straight run. */
export interface TorpedoMeshState {
  mesh: THREE.Object3D;
  wake: THREE.Line;
  t0: number;
  base: THREE.Vector3;
  dir: THREE.Vector3;
  /** Guidance updates for this fish (owner+shot keyed), time-sorted. */
  steers: TorpedoSteer[];
  steerIdx: number;
  /** Join keys into shotKills (owner + shot). */
  ownerId: number;
  shotId: number;
  /** Launch anchor — steering rebases from here when the playhead
   *  scrubs backwards past applied guidance updates. */
  launchT0: number;
  launchBase: THREE.Vector3;
  launchDir: THREE.Vector3;
  /** Joined detonation position (shotKills join) — the below-hull status
   *  rows reuse it for torpedo-hit attribution; null = ran out of fuel. */
  killX: number | null;
  killZ: number | null;
  /** Absolute battle time at which the fish disappears (launch + 240 s,
   *  or its detonation instant when a shotKill joins). Absolute — not a
   *  relative life — because steering rebases t0 forward. */
  endT: number;
}

/** planeId → formation render state: the GameParams squadron size, the
 *  inferred group layout and the per-plane model instances. */
export interface PlaneFormationState {
  /** Planes actually LAUNCHED (SquadronCreate.numPlanes). */
  count: number;
  /** The wing's FULL strength: the AIRFRAME's squadron size (the GameParams
   *  count / plane_specs squadron field, see planeFullStrength), floored by
   *  the decoded hangar total. It is the HUD's denominator and the panel's
   *  slot count, so a 4-of-12 launch still reads twelve cells with eight grey. */
  full?: number;
  /** GameParams ammo/role family (torpedo / rocket / heBomber / apBomber /
   *  asw / mine / scout / dive / ...) — the panel's leading type label. */
  role?: string;
  groupSize: number;
  groupCount: number;
  meshes: THREE.Object3D[];
}

/** Per-zone incremental capture simulator state (see capSimulator.ts). */
export interface CapSimState {
  lastT: number;
  progress: number;
  owner: number;
  prevHp: Map<number, number>;
  /** Seconds the point has been controlled without contest (accrual). */
  accrualT: number;
  /** Score accumulated from this point (completion + accrual). */
  scoreAlly: number;
  scoreEnemy: number;
  /** Battle second a ship first sailed into the zone — the operation story
   *  objective's reveal latch (see capZones.zoneNeedsEngagement). Null =
   *  nothing has entered yet. Latched by the forward walk, so it survives
   *  frame-by-frame playback and is recomputed identically on scrub-back. */
  revealAt: number | null;
}

/** Reactive inputs threaded from HolographicMap's setup. The extracted
 *  modules read them exactly like the old closure variables did. */
export interface MapInternalsDeps {
  props: HoloMapDataProps;
  /** The client that RECORDED the open replay ("wg" | "lesta") — every
   *  baked ship number the scene builders quote (the floating labels'
   *  total HP above all) must come from that client, never the other
   *  realm's bake. A ref (not a snapshot): the host may switch replays
   *  under one mounted map, and the builders re-read it on every rebuild. */
  dataBranch: ComputedRef<ShipDataBranch>;
  api: Ref<ThreeScene | null>;
  container: Ref<HTMLElement | null>;
  /** Playback clock (seconds). */
  current: Ref<number>;
  /** Per-ship display data for the floating HTML labels. */
  shipLabels: Ref<ShipLabel[]>;
  /** Player stats shown in the follow menu (entityId → "WR% · battles"). */
  followStats: Ref<Map<number, string>>;
  /** Entity id whose marker the camera follows (null = free orbit). */
  selectedEntityId: Ref<number | null>;
  /** The small minimap thumbnail canvas (template ref). */
  minimapCanvas: Ref<HTMLCanvasElement | null>;
  /** The enlarged 2D overlay canvas (template ref). */
  zoomCanvas: Ref<HTMLCanvasElement | null>;
  /** Enlarged-2D-map viewport: world-space center + zoom (1 = full map). */
  mmView: Ref<TacticalView>;
  /** 2D minimap enlarged overlay state. */
  minimapZoom: Ref<boolean>;
  minimapShowTrails: Ref<boolean>;
  minimapShowGrid: Ref<boolean>;
  /** Enlarged-map world-frame rotation in degrees (+90° per clockwise
   *  click; the painter spins art/grid/trails/glyphs together). */
  mmRotationDeg: Ref<number>;
  /** AI fire-suggestion overlay toggle (G4-b) — the enlarged 2D map draws
   *  probability rings / dashed fire lines over the ship glyphs while on. */
  aiAnalysisOn: Ref<boolean>;
  /** Latest decision-suggestion report (null = off / nothing fetched /
   *  last fetch failed); owned by HolographicMap's setup. */
  decisionReport: Ref<DecisionSuggestionReport | null>;
  /** Latest debug report (movement advice + score timeline); null when off,
   *  unfetched or failed. */
  debugReport: Ref<DecisionDebugReport | null>;
  /** Alt held → show in-game point timers on the cap letters. */
  showCapEta: Ref<boolean>;
  /** Cap zone status (A=0, B=1, C=2) — 0=neutral, 1=ally, 2=enemy. */
  capStatus: Ref<number[]>;
  /** Ships alive per side, recomputed every frame from death times. */
  allyAlive: Ref<number>;
  enemyAlive: Ref<number>;
  /** Roster totals per side (clearActors restores alive counts to them). */
  allyTotal: ComputedRef<number>;
  enemyTotal: ComputedRef<number>;
  /** Live per-zone capture state the rings/scorebar/minimap render. */
  capDisplay: Ref<CapZoneState[]>;
  /** Estimated match score (kills + cap points). */
  allyScore: Ref<number>;
  enemyScore: Ref<number>;
  /** Unified bottom-left event feed (sinks + chat + achievements). */
  feed: Ref<FeedEntry[]>;
  /** Real capture-point trajectories, ordered A→C. */
  capZones: ComputedRef<EntityTrajectory[]>;
  /** Zones that actually score: same set as the visible capture points —
   *  strike/event zones never reach this list. */
  scoringZones: ComputedRef<EntityTrajectory[]>;
  /** The recorder's own 0/1 side from the post-battle payload. */
  selfTeam: ComputedRef<number | null>;
}

/** One object in the trajectory/ring overlay pool. Its members are not all
 *  `THREE.Line`s: the shell traces and trajectory lines are lines, but the cap
 *  rings are `Line2` (which extends Mesh) and the cap letters are `Sprite`.
 *  What the pool actually needs is the disposable surface they share —
 *  `geometry` + `material` — so that is the contract, and every push site is
 *  checked against it instead of being cast to a `Line` it is not. */
export type TrajectoryOverlay = THREE.Object3D & {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
};

/** One depth-charge marker: the drop's anchor plus its orange body dot and
 *  the surface-to-charge leader line (see buildDepthChargeTraces). The
 *  sink motion itself is minimapFx's shared model — this record only
 *  carries the anchor, the detonation instant and the GPU pair. */
export interface DepthChargeMarker {
  t0: number;
  /** Detonation instant (fuse or kill-joined hit — minimapFx). */
  endT: number;
  /** Splash point, world coordinates (scene draw mirrors z). */
  x: number;
  z: number;
  dot: THREE.Mesh;
  line: THREE.Line;
}

/** One consumable strike-zone marker (the hollow area outline + label
 *  tag, user request 2026-12-11): any consumable-projected ordnance onto
 *  a designated area — plane bomb packs now, minefields and special-mode
 *  missiles ride the same shape later. The outline is WORLD-sized (the
 *  zone is a real patch of water) and shaped/sized by its own ordnance
 *  spread: rect for the bombing reticle (impact-point extent), circle
 *  for minefields/missiles. The team tint rides minimapFx's palette
 *  (red enemy / green ally / grey unknown; white reserved for own). */
export interface StrikeZoneMarker {
  kind: "bomb" | "mine" | "missile";
  shape: "rect" | "circle";
  /** rect: full width/depth (world m); circle: d = diameter, w unused. */
  w: number;
  d: number;
  t0: number;
  /** Impact instant (countdown target); Infinity = persistent zone. */
  endT: number;
  /** Area centre, world coordinates (scene draw mirrors z). */
  x: number;
  z: number;
  tint: "self" | "ally" | "enemy" | "unknown";
  loop: Line2;
  sprite: THREE.Sprite;
}

/** The shared context handed to every extracted map function. Field-for-
 *  field these are the setup-closure holders HolographicMap.tsx used to
 *  keep as loose `let`/`const` variables. */
export interface MapInternals extends MapInternalsDeps {
  // ── GPU pools & scene actors ─────────────────────────────────────────
  /** Trajectory lines + cap rings/sprites (see TrajectoryOverlay). */
  trajectoryLines: TrajectoryOverlay[];
  /** Ship marker groups (one per vessel, incl. per-marker userData). */
  shipMarkers: THREE.Group[];
  /** Successfully loaded ship models, one per marker build — cloned as
   *  substitute hulls for ships whose own GLB is missing or failed to
   *  load (a same-team stand-in beats a bare cone). */
  loadedModelPool: { model: THREE.Group; role: TeamRole }[];
  /** Markers still waiting for a model (no URL or load failure); filled
   *  from `loadedModelPool` as soon as any model finishes loading. */
  modelWaiters: { marker: THREE.Group; traj: EntityTrajectory }[];
  /** Smoke-screen clusters (entityType 4 = SmokeScreen). */
  smokeClusters: SmokeClusterState[];
  /** Shared translucent-disc pool the smoke bands render through — one
   *  InstancedMesh rewritten per tick (markerUpdate) instead of a mesh
   *  per ring. It writes ONLY the stencil coverage mask now (colorWrite
   *  off); the visible band is the film quad below. Null until actorBuild
   *  creates it; disposed in clearActors. */
  smokeDiscs: THREE.InstancedMesh | null;
  /** Uniform smoke film: one quad filling the union of the alive puff
   *  discs (stencil-marked by the pool above) at a fixed global alpha —
   *  stacked per-disc blends used to saturate the band pure white (user
   *  report). Null until actorBuild creates it; disposed in clearActors. */
  smokeFilm: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> | null;
  /** Shell flight states (see ShellTraceState). */
  shellStates: ShellTraceState[];
  /** Fixed pool of trace GPU objects, assigned to airborne shells each
   *  frame — bounded cost regardless of how many shells a match carries. */
  shellTraceSlots: ShellTraceSlot[];
  /** Fighter-patrol ward rings. */
  wardRings: WardRingState[];
  /** In-flight torpedo meshes + wakes (see TorpedoMeshState). */
  torpedoMeshes: TorpedoMeshState[];
  /** Depth-charge markers — body dot + surface leader line each (see
   *  DepthChargeMarker); motion rides minimapFx's sink model. */
  depthCharges: DepthChargeMarker[];
  /** Consumable strike zones — hollow square/circle area markers with
   *  countdown + label (see StrikeZoneMarker). */
  strikeZones: StrikeZoneMarker[];
  /** Per-ship below-hull combat status index (see shipStatusModel.ts),
   *  rebuilt alongside the actors and queried per playhead tick. */
  shipStatus: Map<number, ShipStatusIndex>;
  /** entityId → that ship's main-battery firing blooms (spotting.ts), the
   *  ally/self half of the 点亮 badge; empty when the replay carries no
   *  shell-launch stream. */
  firingBlooms: FiringBloomIndex;
  /** entityId → vision events (E11 updateMinimapVisionInfo), time-sorted —
   *  the enemy half of the badge: the server's explicit spot/unspot calls.
   *  DERIVED from the retained raw `visionEvents`; cleared with the actors
   *  and rebuilt by rebuildActors (see below). */
  visionByEntity: Map<number, VisionEvent[]>;
  /** The raw vision stream as loaded for THIS replay (null until the loader
   *  resolves). DELIBERATELY survives clearActors: rebuildActors re-fires on
   *  encyclopedia / roster arrivals that land after the seconds-scale decode,
   *  and re-indexes from here — dropping it with the actors would silently
   *  degrade the enemy half of the badge to the sample-gap rule for the rest
   *  of the session. */
  visionEvents: readonly VisionEvent[] | null;
  /** Scratch orientation basis for in-flight shells/torpedoes. */
  _shellUp: THREE.Vector3;
  _shellDir: THREE.Vector3;
  /** Recorder aim line to the currently locked target (SetWeaponLock). */
  lockLine: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial> | null;
  /** Aircraft formation cloud (one point per plane) — fallback for planes
   *  without a baked model; modeled planes render as GLB meshes instead. */
  planeCloud: THREE.Points | null;
  /** Live colour buffer of the plane cloud (rebuilt with the cloud). */
  colorsCloud: Float32Array;
  /** Per-frame "this cloud slot was written" flags (plane cloud housekeeping
   *  in markerUpdate) — slots not flagged park below the sea so expired
   *  squadrons stop leaving frozen dots behind. */
  planeCloudActive: Uint8Array;
  /** Per-frame formation anchor table — cleared and reused every playhead
   *  tick instead of allocating a fresh Map per frame. */
  /** planeId → eased 3D formation anchor (see PlaneAnchorAnim). */
  planeAnchorAnim: Map<number, PlaneAnchorAnim>;
  planeAnchorScratch: Map<
    number,
    { s: SquadronPlane; born: number; expiry: number }
  >;
  /** Per-plane sample lists grouped by plane id, sorted by time. */
  planeTrails: { id: number; samples: SquadronPlane[] }[];
  /** Per-trail aircraft motion smoothing state (see minimapFx.ts) — the 2D
   *  painter advances it once per redraw and the hover picker reads the same
   *  eased poses, so a marker and its tooltip can never disagree. */
  planeSmoothState: Map<number, PlaneAnimState>;
  /** Real aircraft models: planeId → 3D model pool (one per slot). */
  planeMeshes: Map<number, THREE.Object3D[]>;
  /** The replay's E27 squadron-state streams (health/planesHealth/…), set by
   *  HolographicMap once the IPC load lands — the aircraft surface reads the
   *  live flying count and HP fraction from here (null until loaded, and on
   *  pre-E27 replays which carry no such stream). */
  squadronStates: SquadronStateEvents | null;
  /** planeId → formation render state. */
  planeFormations: Map<number, PlaneFormationState>;
  /** Trail id (planeId*16+index) → the plane's LAUNCH pose (its first 3D
   *  sample, i.e. the pose before the minimap merge pads the anchor trail at
   *  the front). buildPlaneFormations clusters these to infer the flight
   *  groups: sampling the merged trail at a padded minimap sample would mix
   *  the squadron-centre pose with the wingmen's launch poses and flip the
   *  wedge layout (measured on the reference capture: 14 of 64 multi-member
   *  squadrons changed group size). */
  planeLaunchPoses: Map<number, { x: number; z: number }>;
  /** labelId → the planeId whose rendered wedge carries that aircraft card
   *  (labelOverlay's nearest-wedge pick, refreshed per frame). The CONTENT
   *  pass reads the same formation so ✈N / HP always describe the squadron
   *  actually on screen (user report: the card said ✈2 while the rendered
   *  wedge showed the launch strength of a different sortie). */
  planeLabelPicks: Map<number, number>;
  /** planeId → the WEDGE CENTROID the marker pass actually rendered this
   *  tick (world coords). Floating labels and other overlays project the
   *  aircraft card here: the trail sample is NOT where the models are — the
   *  recorded lens ride hangs them 80 units ahead of the camera, and the
   *  synthetic orbit swings them around the anchor (user report: the
   *  aircraft showed no labels next to them). */
  planeWedge: Map<number, { x: number; y: number; z: number }>;
  /** planeId → smoothed roll (radians) the models bank into a turn with.
   *  Kept on the ctx so the easing carries across ticks instead of
   *  recomputing a hard snap from one sample pair (markerUpdate). */
  planeBank: Map<number, number>;
  /** True while the recorded PLANE-camera segment has picked the formation
   *  that rides the lens (markerUpdate). The applied camera uses the
   *  formation heading below to face the aircraft's own forward instead of
   *  the recorder's possibly-sideways view. */
  planeLensActive: boolean;
  /** World heading (radians, the map's yaw convention) of the lens-riding
   *  formation; null when there is none. */
  planeLensHeading: number | null;
  /** Carrier entity id the chase camera is following as AIRCRAFT, or null.
   *  While set, the map shows only that carrier's aircraft labels/cards —
   *  every other wing's floating card is noise in the plane view (user
   *  request: 视野里没有别的飞机就别显示别的卡片). */
  followAircraftId: number | null;
  /** Altitude (world y) of the lens-riding formation this tick. The applied
   *  camera never dips below it by more than the plane-view clearance — the
   *  recorded plane camera sometimes flies INTO the terrain, and the user
   *  wants the aircraft view to sit above the aircraft. */
  planeLensY: number | null;
  /** Set while the recorded/original camera is the APPLIED view
   *  (HolographicMap's originalView). The aircraft wedge then hangs on each
   *  formation's RECORDED anchor with its recorded heading (and the
   *  recorder camera's altitude) instead of the synthetic patrol orbit: the
   *  recorded camera framed the REAL formation, so the orbit left every
   *  model outside its view — original camera mode showed empty sky (user
   *  report). Free/follow camera modes keep the orbit placement untouched. */
  planeRecordedView: boolean;
  /** Set while the recorded camera sits inside a PLANE-camera segment (the
   *  recorder was framing aircraft): only then does the recorder's own
   *  squadron ride the lens (see markerUpdate). A ship-camera segment with
   *  the same recorded view must not paste the player's aircraft in front
   *  of the ship's view. `null` = the replay carries no 0x27 camera-mode
   *  stream, so the segment cannot be named — markerUpdate then infers the
   *  ride from the lens↔squadron proximity. */
  planeLensRide: boolean | null;
  /** Capture-zone ring meshes (repainted per frame by cap state). */
  capRings: THREE.Mesh[];
  /** Cap-letter sprites (redrawn with the point ETA while Alt is held). */
  capLetterSprites: THREE.Sprite[];
  /** 3D dashed range rings around the recorder's ship (see rangeRings.ts);
   *  rebuilt with the actors, repositioned per playhead tick. */
  rangeRingSlots: RangeRingSlot[];
  /** The recorder's resolved stock ranges (main/torpedo/AA/radar/hydro/…)
   *  feeding BOTH the 2D circles and the 3D rings; [] until the self ship
   *  resolves. */
  selfRings: RangeRingDef[];
  /** Line materials of every screen-space overlay ring (cap / smoke /
   *  ward). Their viewport resolution uniform is refreshed each frame. */
  overlayLineMats: LineMaterial[];
  /** The loaded map terrain GLB group (null → GridHelper fallback). */
  mapModel: THREE.Group | null;
  /** Deep-sea floor + translucent sea surface planes (see mapTerrain.ts). */
  waterFloor: THREE.Mesh | null;
  seaSurface: THREE.Mesh | null;
  /** 3D storm mask — the cyclone's drifting dark core on the sea surface
   *  (see weatherScene.ts). Created lazily, repositioned per playhead tick. */
  stormZone: THREE.Mesh | null;
  /** 3D movement-advice arrow pool (E18, see moveAdvisories.ts) — grown
   *  lazily per report, reused across refreshes, disposed in clearActors. */
  moveAdviceArrows: MoveAdviceArrowSlot[];

  // ── World geometry & roster join state ───────────────────────────────
  /** Fitted battle bounds in scene coordinates (z mirrored). */
  bounds: SceneBounds | null;
  /** entityId → trajectory lookup, rebuilt with the actors — replaces the
   *  per-frame linear `trajectories.find` scans in the hot playhead path
   *  (marker refresh, cap simulator, plane carrier resolution). */
  trajById: Map<number, EntityTrajectory>;
  /** Roster assignment per ship entity — THE single source of truth for
   *  team roles, shared by 3D markers, minimap trails, shell-arc targets
   *  and self-stats. Rebuilt in rebuildActors; empty before first build. */
  rosterAssignments: Map<number, VehicleEntry | null>;
  /** Sorted ship entity ids — the spawn-order fallback for roleless ships
   *  (the game client spawns team A before team B). */
  shipEntityIds: number[];
  /** Authoritative per-entity identity from the arena's initial state
   *  (team slot / roster player id / self flag); `null` when the arena
   *  state didn't decode and consumers fall back to the spawn heuristics. */
  arenaIdentities: Map<number, ArenaIdentity> | null;
  /** The recorder's team slot from the arena state (0 when unknown). */
  arenaSelfTeam: number;

  // ── Plane / squadron lookup tables (keyed by planeId or planeId*16+i) ─
  /** squadron id → slot index in the planeCloud position buffer. */
  planeCloudSlots: Map<number, number>;
  /** planeId → squadron remove time — caps trail lifetimes. */
  minimapTrailEnd: Map<number, number>;
  /** planeId*16+index → aircraft type (fighter/dive/torpedo/...). */
  planeTypesById: Map<number, string>;
  /** Per trail key: the PLANE_TYPES row's role ("asw" wings never ride the
   *  aircraft card — the utility-wing rule). */
  planeRoleByTrail: Map<number, string>;
  /** planeId*16+index → GameParams index (for the baked model GLB). */
  planeIndexById: Map<number, string>;
  /** Squadron label id → controlling ship's entity id. */
  planeLabelCarriers: Map<number, number | null>;
  /** planeId → team role of the controlling ship (drives marker colour). */
  planeRoleById: Map<number, string>;
  /** planeId → the carrier card label id that shows it. */
  planeLabelOfPlane: Map<number, number>;
  /** Aircraft-card label id → the fighter-patrol anchors its card may sit on
   *  (one entry per ward of that carrier: the ward circle, the deployment
   *  window opened by the fighter consumable, and the wing's arrival time).
   *  See planeWarfare.buildPlaneWardAnchors — the deployment countdown and
   *  the fixed-circle anchor of item C both read this. */
  planeWardAnchors: Map<number, PlaneWardAnchor[]>;
  /** planeId → controlling ship's entity id (the carrier join the aircraft
   *  follow camera and the AI-report jump read; null when unresolved). */
  planeCarrierOf: Map<number, number | null>;

  // ── Minimap base art (see loadMinimapBase) ────────────────────────────
  minimapImage: HTMLImageElement | null;
  minimapBounds: MapBounds | null;
  /** Cancels stale minimap-base loads when the map switches mid-flight. */
  minimapEpoch: number;
  /** Lazily acquired 2D context of the small minimap canvas. */
  _mmCtx: CanvasRenderingContext2D | null;

  // ── Async-load invalidation & caches ──────────────────────────────────
  /** Tokens used to cancel in-flight async marker loads when actors are
   *  rebuilt/unmounted before a GLB resolves. Each rebuild bumps the epoch;
   *  stale loads compare against the live epoch before mutating the scene. */
  markerEpoch: number;
  /** Lazily parsed post-battle payload (killer resolution + self team). */
  pbCache: PostBattleData | null;

  // ── Event feed + cap simulator scratch ────────────────────────────────
  feedSeq: number;
  /** Per-stream cursors into the time-ordered chat/achievement events. */
  chatPtr: number;
  achPtr: number;
  /** Entity ids already reported as sunk (avoid double-counting). */
  reportedSinks: Set<number>;
  /** Sunk post-battle victim rows already consumed by an earlier sink feed
   *  entry — repeated sinks of one hull consume distinct sunk rows where the
   *  payload offers them (see killFeedAttribution.ts). Cleared with actors. */
  consumedVictimRows: Set<number>;
  /** Per-zone capture simulator state (see capSimulator.ts). */
  capSim: Map<number, CapSimState>;

  /** Shared projection scratch vector (label projection / canvas picking). */
  _projVec: THREE.Vector3;
  /** Torpedo-wake tail scratch (per-frame wake line endpoint). */
  _wakeTail: THREE.Vector3;
  /** Imperative label/status slot elements, keyed `l<entityId>` /
   *  `s<entityId>` — the render loop writes translate3d/display straight to
   *  these (see labelOverlay), bypassing Vue so per-frame position churn
   *  never re-renders the map. */
  labelSlotEls: Map<string, HTMLDivElement | null>;
  /** Playhead (s) the label CONTENT (hp / status rows) was last refreshed
   *  at — content updates are throttled to ~10 Hz while positions stay
   *  per-frame (see markerUpdate). */
  labelContentAt: number;
  /** Change signature of the last published capDisplay array (see
   *  capSimulator): identical frames skip the re-assign so the scorebar's
   *  computed state is not invalidated every rendered frame. */
  _capDisplaySig: string;
  /** OSD auto-contrast sampler (osdContrast.ts) — created lazily once the
   *  scene is live, disposed on unmount. Null until then. */
  osd: OsdContrast | null;
}

/** Create the per-instance context. Called exactly once from
 *  HolographicMap's setup; the deps are the reactive pieces created there. */
export function createMapInternals(deps: MapInternalsDeps): MapInternals {
  return {
    ...deps,

    trajectoryLines: [],
    shipMarkers: [],
    loadedModelPool: [],
    modelWaiters: [],
    smokeClusters: [],
    smokeDiscs: null,
    smokeFilm: null,
    shellStates: [],
    shellTraceSlots: [],
    wardRings: [],
    torpedoMeshes: [],
    depthCharges: [],
    strikeZones: [],
    shipStatus: new Map(),
    firingBlooms: new Map(),
    visionByEntity: new Map(),
    visionEvents: null,
    _shellUp: new THREE.Vector3(0, 1, 0),
    _shellDir: new THREE.Vector3(),
    lockLine: null,
    planeCloud: null,
    colorsCloud: new Float32Array(0),
    planeCloudActive: new Uint8Array(0),
    planeAnchorAnim: new Map(),
    planeAnchorScratch: new Map(),
    planeTrails: [],
    planeSmoothState: new Map(),
    planeMeshes: new Map(),
    squadronStates: null,
    planeFormations: new Map(),
    planeLaunchPoses: new Map(),
    planeWedge: new Map(),
    planeBank: new Map(),
    planeLabelPicks: new Map(),
    followAircraftId: null,
    planeLensActive: false,
    planeLensHeading: null,
    planeLensY: null,
    planeRecordedView: false,
    planeLensRide: null,
    capRings: [],
    capLetterSprites: [],
    rangeRingSlots: [],
    selfRings: [],
    overlayLineMats: [],
    mapModel: null,
    waterFloor: null,
    seaSurface: null,
    stormZone: null,
    moveAdviceArrows: [],

    bounds: null,
    trajById: new Map(),
    rosterAssignments: new Map(),
    shipEntityIds: [],
    arenaIdentities: null,
    arenaSelfTeam: 0,

    planeCloudSlots: new Map(),
    minimapTrailEnd: new Map(),
    planeTypesById: new Map(),
  planeRoleByTrail: new Map(),
    planeIndexById: new Map(),
    planeLabelCarriers: new Map(),
    planeRoleById: new Map(),
    planeLabelOfPlane: new Map(),
    planeWardAnchors: new Map(),
    planeCarrierOf: new Map(),

    minimapImage: null,
    minimapBounds: null,
    minimapEpoch: 0,
    _mmCtx: null,

    markerEpoch: 0,
    pbCache: null,

    feedSeq: 0,
    chatPtr: 0,
    achPtr: 0,
    reportedSinks: new Set(),
    consumedVictimRows: new Set(),
    capSim: new Map(),
    labelSlotEls: new Map(),
    labelContentAt: -Infinity,
    _capDisplaySig: "",

    _projVec: new THREE.Vector3(),
    _wakeTail: new THREE.Vector3(),
    osd: null,
  };
}

// ── Pool disposal ──────────────────────────────────────────────────────
export function clearActors(ctx: MapInternals) {
  ctx.markerEpoch++;
  const scene = ctx.api.value?.scene;
  if (!scene) return;
  for (const l of ctx.trajectoryLines) {
    scene.remove(l);
    l.geometry.dispose();
    (l.material as THREE.Material).dispose();
  }
  for (const m of ctx.shipMarkers) {
    scene.remove(m);
    const ghost = m.userData.ghost as THREE.Mesh | undefined;
    if (ghost) {
      scene.remove(ghost);
      ghost.geometry.dispose();
      (ghost.material as THREE.Material).dispose();
    }
    // Hull outline (LineLoop child — not a Mesh, so the mesh traversal
    // below would leak its buffers).
    const hull = m.userData.hull as THREE.LineLoop | undefined;
    if (hull) {
      hull.geometry.dispose();
      (hull.material as THREE.Material).dispose();
    }
    if (m.userData.isDot) {
      m.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
    } else {
      disposeMarker(m);
    }
  }
  ctx.trajectoryLines = [];
  ctx.shipMarkers = [];
  ctx.loadedModelPool = [];
  ctx.modelWaiters = [];
  ctx.capRings = [];
  // SpriteMaterial.dispose() does not release its map — free the canvas
  // textures explicitly (256²/256x128 each after the hi-res bump).
  for (const s of ctx.capLetterSprites) {
    (s.material as THREE.SpriteMaterial).map?.dispose();
  }
  ctx.capLetterSprites = [];
  ctx.overlayLineMats = [];
  // 3D range rings (rangeRings.ts owns the dispose helper — the mat pool
  // above was just reset, so its own splice inside is a no-op here).
  disposeRangeRings(ctx);
  ctx.selfRings = [];
  ctx.capSim.clear();
  for (const cl of ctx.smokeClusters) {
    if (cl.timeSprite) {
      scene.remove(cl.timeSprite);
      const mat = cl.timeSprite.material as THREE.SpriteMaterial;
      mat.map?.dispose();
      mat.dispose();
    }
  }
  ctx.smokeClusters = [];
  if (ctx.smokeDiscs) {
    scene.remove(ctx.smokeDiscs);
    ctx.smokeDiscs.geometry.dispose();
    (ctx.smokeDiscs.material as THREE.Material).dispose();
    ctx.smokeDiscs = null;
  }
  if (ctx.smokeFilm) {
    scene.remove(ctx.smokeFilm);
    ctx.smokeFilm.geometry.dispose();
    ctx.smokeFilm.material.dispose();
    ctx.smokeFilm = null;
  }
  ctx.planeAnchorAnim.clear();
  ctx.shipStatus.clear();
  ctx.firingBlooms.clear();
  ctx.visionByEntity.clear();
  for (const slot of ctx.shellTraceSlots) {
    scene.remove(slot.line);
    slot.line.geometry.dispose();
    slot.lineMat.dispose();
    // slot.shell may be a primitive mesh or a wrapped GLB group (after the
    // model swap) — dispose generically.
    scene.remove(slot.shell);
    disposeAny(slot.shell);
  }
  ctx.shellTraceSlots = [];
  ctx.shellStates = [];
  for (const w of ctx.wardRings) {
    scene.remove(w.ring);
    w.ring.geometry.dispose();
    (w.ring.material as THREE.Material).dispose();
    scene.remove(w.fill);
    w.fill.geometry.dispose();
    (w.fill.material as THREE.Material).dispose();
  }
  ctx.wardRings = [];
  for (const tm of ctx.torpedoMeshes) {
    scene.remove(tm.mesh);
    disposeAny(tm.mesh);
    scene.remove(tm.wake);
    tm.wake.geometry.dispose();
    (tm.wake.material as THREE.Material).dispose();
  }
  ctx.torpedoMeshes = [];
  for (const dc of ctx.depthCharges) {
    scene.remove(dc.dot);
    dc.dot.geometry.dispose();
    (dc.dot.material as THREE.Material).dispose();
    scene.remove(dc.line);
    dc.line.geometry.dispose();
    (dc.line.material as THREE.Material).dispose();
  }
  ctx.depthCharges = [];
  for (const z of ctx.strikeZones) {
    scene.remove(z.loop);
    z.loop.geometry.dispose();
    (z.loop.material as THREE.Material).dispose();
    scene.remove(z.sprite);
    z.sprite.material.map?.dispose();
    (z.sprite.material as THREE.SpriteMaterial).dispose();
  }
  ctx.strikeZones = [];
  for (const pool of ctx.planeMeshes.values()) {
    for (const g of pool) {
      scene.remove(g);
      disposeAny(g);
    }
  }
  ctx.planeMeshes.clear();
  ctx.planeFormations.clear();
  // 3D movement-advice arrows (E18): pool + GPU resources.
  disposeMoveAdviceArrows(ctx);
  if (ctx.lockLine) {
    scene.remove(ctx.lockLine);
    ctx.lockLine.geometry.dispose();
    ctx.lockLine.material.dispose();
    ctx.lockLine = null;
  }
  if (ctx.planeCloud) {
    scene.remove(ctx.planeCloud);
    ctx.planeCloud.geometry.dispose();
    (ctx.planeCloud.material as THREE.Material).dispose();
    ctx.planeCloud = null;
  }
  ctx.planeTrails = [];
  ctx.planeSmoothState.clear();
  ctx.planeCarrierOf.clear();
  ctx.allyAlive.value = ctx.allyTotal.value;
  ctx.enemyAlive.value = ctx.enemyTotal.value;
  ctx.capStatus.value = [0, 0, 0];
  ctx.capDisplay.value = [];
  // Reset the publish/change latches with the arrays they shadow: a
  // same-map replay switch replays a byte-identical t=0 cap signature, and
  // the freshly seeded labels (hp = maxHp) must not be pinned by the
  // content throttle either — every rebuild path funnels through here.
  ctx._capDisplaySig = "";
  ctx.labelContentAt = -Infinity;
  ctx.allyScore.value = 0;
  ctx.enemyScore.value = 0;
  ctx.reportedSinks.clear();
  ctx.consumedVictimRows.clear();
  ctx.feed.value = [];
  ctx.chatPtr = 0;
  ctx.achPtr = 0;
  ctx.selectedEntityId.value = null;
  ctx.rosterAssignments = new Map();
  ctx.shipEntityIds = [];
  ctx.arenaIdentities = null;
  ctx.arenaSelfTeam = 0;
}

/** Quick team-role lookup for the minimap trails, shell-arc targets and
 *  self-stats — reads the SAME roster assignments the 3D markers use
 *  (computed in rebuildActors), so trails and markers can never disagree.
 *  Ships without an assignment (older replays, decode gaps) fall back to
 *  the entity-id spawn-order heuristic: the client spawns team A first.
 *  Operation scenarios (行动) follow the same relation split — their
 *  rosters carry real side semantics, so hostile warships tint red there
 *  like anywhere else; only the LIST surfaces collapse to one team. */
export function resolveRoleQuick(ctx: MapInternals, tr: EntityTrajectory): TeamRole {
  const entry = ctx.rosterAssignments.get(tr.entityId);
  if (entry) return roleFromRelation(entry.relation);
  const identity = ctx.arenaIdentities?.get(tr.entityId);
  if (identity) {
    if (identity.isSelf) return "self";
    return identity.team === ctx.arenaSelfTeam ? "ally" : "enemy";
  }
  const idx = ctx.shipEntityIds.indexOf(tr.entityId);
  return idx >= 0 && idx < ctx.shipEntityIds.length / 2 ? "ally" : "enemy";
}

// ── Minimap base art + shared world-rect helpers ──────────────────────
/** (Re)load the base art + bounds for the current mapId. */
export function loadMinimapBase(ctx: MapInternals) {
  const epoch = ++ctx.minimapEpoch;
  ctx.minimapImage = null;
  ctx.minimapBounds = null;
  // The shared loader carries the pre-WebP-pack .png fallback; a null art
  // keeps the painter's designed dark-sea grid.
  void loadMapMinimapImage(ctx.props.mapId).then((img) => {
    if (epoch === ctx.minimapEpoch && img) ctx.minimapImage = img;
  });
  void loadMapBounds().then((all) => {
    if (epoch !== ctx.minimapEpoch) return;
    const key = ctx.props.mapId.replace(/^spaces\//, "");
    ctx.minimapBounds =
      all.get(key) ??
      all.get(key.toLowerCase()) ??
      [...all.entries()].find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1] ??
      null;
  });
}

/** True playable-map rectangle in SCENE coordinates (x, z = -worldZ).
 *  Projectile paths (shell arcs, torpedo runs) are clamped to it so they
 *  can never streak across the endless sea plane beyond the map edge.
 *  `minimaps.json` bounds are authoritative when loaded; until then (or
 *  for unknown maps) the fitted battle bounds stand in — projectiles then
 *  only leave the ships' active area, never empty space. */
export function sceneMapRect(ctx: MapInternals): {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
} | null {
  if (ctx.minimapBounds) {
    // World bounds are NOT z-mirrored; the scene is.
    return {
      minX: ctx.minimapBounds.minX,
      maxX: ctx.minimapBounds.maxX,
      minZ: -ctx.minimapBounds.maxZ,
      maxZ: -ctx.minimapBounds.minZ,
    };
  }
  return ctx.bounds;
}

/** Effective bounds in WORLD coordinates: the map's minimap bounds when
 *  known (matches the base art), else the trajectory bounds converted
 *  back from scene space (scene z = -world z) so the dots at least fit
 *  the canvas. Shared by drawMinimap and the tactical board layer so
 *  annotations and map art can never drift apart. */
export function computeFullMapBounds(ctx: MapInternals): MapBounds | null {
  return (
    ctx.minimapBounds ??
    (ctx.bounds
      ? { minX: ctx.bounds.minX, maxX: ctx.bounds.maxX, minZ: -ctx.bounds.maxZ, maxZ: -ctx.bounds.minZ }
      : null)
  );
}

/** ── Enlarged-2D viewport (pan / zoom / camera tweens) ─────────────
 *  The window keeps the map's aspect (square), never leaves `full`, and
 *  at scale 1 snaps back to the full map. `drawMinimap` paints the zoom
 *  canvas through it; the tactical board's projection uses the SAME
 *  window so annotations track the camera exactly. */
export function computeViewBounds(ctx: MapInternals, full: MapBounds): MapBounds {
  return viewWindow(ctx.mmView.value, full);
}

/** Auto-fit the orbit camera to a scene-space rect (shared by the bounds
 *  recomputation and the opening-view defaults). */
export function fitCamera(
  ctx: MapInternals,
  b: { minX: number; maxX: number; minZ: number; maxZ: number },
) {
  const ctrl = ctx.api.value?.controls;
  const cam = ctx.api.value?.camera;
  if (!ctrl || !cam) return;
  const cx = (b.minX + b.maxX) / 2;
  const cz = (b.minZ + b.maxZ) / 2;
  const w = b.maxX - b.minX;
  const d = b.maxZ - b.minZ;
  const span = Math.max(w, d, 200);
  const diagonal = Math.sqrt(w * w + d * d);
  ctrl.target.set(cx, 0, cz);
  ctrl.minDistance = span * 0.08;    // closest: see ship silhouettes
  ctrl.maxDistance = diagonal * 1.6; // farthest: whole map fits viewport
  ctrl.maxPolarAngle = Math.PI / 2.1;
  // Start closer — roughly half the default distance so islands fill
  // more of the viewport on open.
  cam.position.set(cx, span * 0.5, cz + span * 0.5);
  cam.lookAt(cx, 0, cz);
  ctrl.update();
}
