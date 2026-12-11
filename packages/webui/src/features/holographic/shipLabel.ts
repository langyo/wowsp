/**
 * Per-marker display info for the holographic map's floating HTML labels,
 * extracted verbatim from HolographicMap.tsx. Shared by the map component
 * (label list + per-frame screen projection) and the camera follow menu.
 */
import type { OsdTone } from "./osdContrast";
import type { TeamRole } from "./teamColors";
import type { ShipStatusSnapshot } from "./shipStatusModel";
import type { SquadronConsumableType } from "@/api";

/** Per-marker display info for the floating HTML labels. Rebuilt alongside
 *  the markers; positions are updated each frame by projecting the marker's
 *  world position into screen space. */
export interface ShipLabel {
  entityId: number;
  role: TeamRole;
  name: string;
  shipName: string;
  /** WG shipId (roster/trajectory join) — drives the hull silhouette. */
  shipId?: number;
  /** Scripted scenario NPC (`IDS_*`/`#Name` roster entry): the label shows
   *  the ship name, stats lookups sit out, and the kill feed never credits
   *  it under a raw text key. */
  scripted?: boolean;
  tier: number | null;
  type: string | null;
  hp: number | null;
  maxHp: number | null;
  /** Repair-Party recoverable pool as a fraction of maxHp (0..1), or null
   *  when the replay streamed no repair-party activation for this hull —
   *  the HP bar then renders its plain green/lost two-layer form and the
   *  grey segment never appears (see repairPool.ts). 0 means "repairs exist,
   *  pool exhausted": the bar keeps green + red only. */
  hpRecoverableFrac?: number | null;
  /** Submarine depth in meters — a POSITIVE number = meters below the
   *  surface — refreshed per playhead tick (markerUpdate reads the same
   *  PositionSample altitude that submerges the 3D marker). null/undefined
   *  for surface ships and for a surfaced submarine: no depth badge. */
  depthMeters?: number | null;
  /** "plane" renders the aircraft icon + carrier name instead of the ship glyph. */
  kind?: "ship" | "plane";
  /** Aircraft type name (fighter/dive/...) for plane labels. */
  planeType?: string | null;
  /** Active squadron consumables at the playhead (E27d semantic types, in
   *  wire-id order). Empty on pre-E27 replays / when nothing is running —
   *  the below-aircraft chip row then hides instead of showing placeholders. */
  planeConsumables?: SquadronConsumableType[];
  /** Engine boost (heal-forsage window) currently on — the row's first chip. */
  planeBoost?: boolean;
  /** True while the squadron's engine mode is the slow-down key (throttle
   *  −1) — rendered as the cool chip next to the boost chip. */
  planeSlow?: boolean;
  /** Remaining fraction (0..1) of the one-shot temporary-boost window
   *  (healForsage); null when nothing is running. Rendered as the white bar
   *  under the HP bar, next to the blue engine-boost bar. */
  planeForsageFrac?: number | null;
  /** Cached semantic signature of `planeConsumables` (change gate: the arrays
   *  are rebuilt on every label pass and must not churn the Vue render). */
  planeConsumKey?: string;
  /** Planes still flying in the label's squadron at the playhead (E27
   *  planesHealth digit count). null/undefined on pre-E27 replays — the
   *  aircraft label then omits the count instead of inventing one. */
  planeAlive?: number | null;
  /** Ghost (unseen/sunk) state: label gets a dashed border and the HP bar
   *  is replaced by a "gone for N s" countdown text. */
  ghostText?: string | null;
  /** Screen-space left/top in px (relative to the canvas). Updated per-frame. */
  x: number;
  y: number;
  visible: boolean;
  dead: boolean;
  /** Below-hull combat status rows (action chips / hit pills / dot chips).
   *  Data refreshes with the playhead; null = nothing to show. */
  status: ShipStatusSnapshot | null;
  /** Screen-space anchor for the status rows (hull's lower screen edge),
   *  refreshed per frame together with x/y. */
  belowX: number;
  belowY: number;
  /** Rows render only when the camera is close enough for them to read. */
  belowVisible: boolean;
  /** OSD auto-contrast ink tone (osdContrast.ts): the label flips between
   *  light and dark ink so it reads over whatever the scene rendered
   *  behind it. Undefined → theme-driven ink (the historical behavior). */
  tone?: OsdTone;
  /** 点亮 badge: the ship is lit at the playhead (spotting.ts). Enemies read
   *  this off their visibility window, allies / the recorder off their
   *  main-battery firing bloom. Rendered as a yellow exclamation glyph right
   *  of the ship name. */
  spotted?: boolean;
  /** 灭点 countdown in seconds for an ACTIVE (firing-bloom) sighting; null
   *  for a passively observed enemy (no predictable 灭点). */
  spotRemain?: number | null;
}
