/**
 * Deterministic 2D-minimap motion helpers, shared by the minimap painter
 * (thumb + enlarged overlay) and the enlarged map's hover picker.
 *
 * Three jobs live here, all pure given (samples, t):
 *
 *  - Aircraft smoothing: the replay's squadron stream only emits positions
 *    every so often (and sometimes jumps), so a marker pinned to the last
 *    sample stepped across the map. planeSmoothPosAt interpolates between
 *    neighbours AND eases the marker toward that target with a frame-rate
 *    independent exponential (state per trail lives in MapInternals), which
 *    turns recorded teleports into a short glide instead of a snap.
 *  - Unspotted-gap bridging: ship trajectories freeze at the last observed
 *    sample while the ship is dark (UNSEEN_GAP_S); trailGapLinks names the
 *    short dark windows the playhead has crossed so the painter can draw a
 *    translucent dashed inference line between the two observed poses.
 *  - Fighter-patrol wards: activeWards resolves the alive window of every
 *    receive_wardAdded entry (add → first remove after it) the same way the
 *    3D overlay rings do, so the 2D circles can never drift from the 3D ones.
 *
 * Also hosts the marker-size / speed constants both painters and the hover
 * picker must agree on (torpedo triangles, torpedo run speed).
 */
import type { SquadronPlane, WardEvent, WardRemoveEvent } from "@/api";
import { angleDiff, UNSEEN_GAP_S } from "./trajectoryMath";
import { clampXZ } from "./sceneUtils";

// ── Torpedo markers ────────────────────────────────────────────────────
/** Half-width of the in-game torpedo triangle (apex-to-base units) on the
 *  ENLARGED 2D map. Deliberately small: a full salvo is a dozen markers and
 *  the old 8 px wedges buried the fleets under them. */
export const TORPEDO_TRI_PX_ENLARGED = 5.5;
/** Same half-width for the 160 px thumbnail (proportionally smaller still). */
export const TORPEDO_TRI_PX_THUMB = 3;
/** Torpedo run speed in world units per battle second (≈60 kn at the
 *  engine's ~4.5 m/unit scale — see markerUpdate's torpedo pass). */
export const TORPEDO_SPEED_UNITS_S = 7;

// ── Unspotted-gap bridges ──────────────────────────────────────────────
/** Longest un-spotted gap (battle seconds) still bridged by a translucent
 *  dashed inference line. Gaps start at UNSEEN_GAP_S (4 s — fine-grained
 *  re-spot cadence); anything beyond this window is a genuinely lost ship
 *  and its trail keeps the open pen-lift. */
export const TRAIL_GAP_LINK_MAX_S = 20;

// ── Aircraft smoothing ─────────────────────────────────────────────────
/** Exponential ease time constant (battle seconds) for aircraft markers.
 *  Small enough to stay glued to a live squadron, large enough to turn a
 *  recorded jump into a readable glide. */
export const PLANE_SMOOTH_TAU_S = 0.28;
/** Playhead jump that snaps smoothing instead of easing: larger than the
 *  normal redraw step even at 10× playback, so seeks/scrubs never leave a
 *  marker lagging behind its recorded position. */
export const PLANE_SMOOTH_SNAP_S = 0.5;

/** One smoothed aircraft pose (world XZ + heading in radians). */
export interface PlanePos {
  x: number;
  z: number;
  yaw: number;
}

/** Persistent per-trail smoothing state, owned by MapInternals. */
export interface PlaneAnimState extends PlanePos {
  /** Playhead the state was last advanced to. */
  t: number;
}

/** Raw (piecewise-linear) aircraft pose at battle time `t`. Times outside
 *  the stream clamp to its first/last sample so callers never see NaN; an
 *  empty stream answers null. */
export function planeRawPosAt(
  samples: SquadronPlane[],
  t: number,
): PlanePos | null {
  const n = samples.length;
  if (n === 0) return null;
  if (t <= samples[0].time) {
    return { x: samples[0].x, z: samples[0].z, yaw: samples[0].yaw };
  }
  const last = samples[n - 1];
  if (t >= last.time) return { x: last.x, z: last.z, yaw: last.yaw };
  // Binary search for the segment containing t (samples are time-sorted).
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].time < t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const span = b.time - a.time;
  if (span <= 1e-6) return { x: b.x, z: b.z, yaw: b.yaw };
  const f = (t - a.time) / span;
  return {
    x: a.x + (b.x - a.x) * f,
    z: a.z + (b.z - a.z) * f,
    yaw: a.yaw + angleDiff(a.yaw, b.yaw) * f,
  };
}

/** Smooth aircraft pose at `t`: the raw pose eased toward with an
 *  exponential decay state. The FIRST call for a trail (and any seek, which
 *  shows up as a playhead step beyond PLANE_SMOOTH_SNAP_S) snaps to the raw
 *  pose; every later call advances one redraw step. Two passes over the same
 *  `t` in one frame (thumb, then the enlarged canvas) return the cached
 *  pose instead of easing twice. */
export function planeSmoothPosAt(
  id: number,
  samples: SquadronPlane[],
  t: number,
  state: Map<number, PlaneAnimState>,
): PlanePos | null {
  const raw = planeRawPosAt(samples, t);
  if (!raw) return null;
  const prev = state.get(id);
  // Same playhead (the second canvas of one frame): reuse the eased pose.
  if (prev && t === prev.t) return { x: prev.x, z: prev.z, yaw: prev.yaw };
  if (!prev || t < prev.t || t - prev.t > PLANE_SMOOTH_SNAP_S) {
    const snap: PlaneAnimState = { x: raw.x, z: raw.z, yaw: raw.yaw, t };
    state.set(id, snap);
    return { x: raw.x, z: raw.z, yaw: raw.yaw };
  }
  const dt = t - prev.t;
  const alpha = 1 - Math.exp(-dt / PLANE_SMOOTH_TAU_S);
  const next: PlaneAnimState = {
    x: prev.x + (raw.x - prev.x) * alpha,
    z: prev.z + (raw.z - prev.z) * alpha,
    yaw: prev.yaw + angleDiff(prev.yaw, raw.yaw) * alpha,
    t,
  };
  state.set(id, next);
  return { x: next.x, z: next.z, yaw: next.yaw };
}

// ── Ship trail gap bridges ─────────────────────────────────────────────
/** One inferred straight run across a short un-spotted window (world XZ). */
export interface TrailGapLink {
  fromX: number;
  fromZ: number;
  toX: number;
  toZ: number;
  /** Dark window length in battle seconds. */
  gapS: number;
}

/** Short unspotted gaps the playhead has fully crossed: both the last
 *  observed sample and the re-detection sample sit at/before `t`. Gaps up
 *  to UNSEEN_GAP_S are already drawn as ordinary trail segments; gaps past
 *  `maxGapS` are genuine losses and stay open. */
export function trailGapLinks(
  samples: { time: number; x: number; z: number }[],
  t: number,
  maxGapS: number = TRAIL_GAP_LINK_MAX_S,
): TrailGapLink[] {
  const out: TrailGapLink[] = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    if (b.time > t) break;
    const gapS = b.time - a.time;
    if (gapS <= UNSEEN_GAP_S || gapS > maxGapS) continue;
    out.push({ fromX: a.x, fromZ: a.z, toX: b.x, toZ: b.z, gapS });
  }
  return out;
}

// ── Fighter-patrol wards ───────────────────────────────────────────────
/** Wards alive at battle time `t`: from an add until the FIRST remove for
 *  the same squadron AFTER that add (wards can be re-deployed under the same
 *  id — a remove in the same tick belongs to the previous deployment). The
 *  3D overlay rings (actorBuild) use the same rule. */
export function activeWards(
  wards: WardEvent[],
  removes: WardRemoveEvent[],
  t: number,
): WardEvent[] {
  if (wards.length === 0) return [];
  const out: WardEvent[] = [];
  for (const w of wards) {
    if (t < w.time) continue;
    let end: number | null = null;
    for (const r of removes) {
      if (r.planeId !== w.squadronId || r.time <= w.time) continue;
      if (end == null || r.time < end) end = r.time;
    }
    if (end != null && t > end) continue;
    out.push(w);
  }
  return out;
}

// ── Torpedo marker position ────────────────────────────────────────────
/** Straight-run torpedo pose: launch anchor + direction × TORPEDO_SPEED ×
 *  age, clamped to the playable map rect exactly like the 3D fish (long-lived
 *  un-joined torpedoes park at the edge instead of sailing off-map). Scene
 *  coordinates (z = -worldZ), matching the 3D torpedo meshes. */
export function torpedoPosAt(
  run: { base: { x: number; z: number }; dir: { x: number; z: number } },
  age: number,
  mapRect: { minX: number; maxX: number; minZ: number; maxZ: number } | null = null,
): { x: number; z: number } {
  return clampXZ(
    run.base.x + run.dir.x * TORPEDO_SPEED_UNITS_S * age,
    run.base.z + run.dir.z * TORPEDO_SPEED_UNITS_S * age,
    mapRect,
  );
}

// ── Submarine depth tag ────────────────────────────────────────────────
/** The 2D twin of the 3D draft gauge (depthGauge.ts): a tiny cyan "N m"
 *  under a submerged submarine's glyph. The plan-view map has no vertical
 *  axis to draw the leader line on, so the meters ride the glyph instead
 *  — same threshold and same rounding as the 3D readout (markerUpdate:
 *  submerged = altitude below −0.5 m, display = rounded metres). */
export const DEPTH_TAG_SUBMERGED_Y = -0.5;
export const DEPTH_TAG_COLOR = "rgba(125, 211, 252, 0.95)";

export function isSubmergedSub(type: unknown, y: number): boolean {
  return (
    typeof type === "string" && type.toLowerCase().includes("submarine") && y < DEPTH_TAG_SUBMERGED_Y
  );
}

export function drawDepthTag(
  c2d: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  meters: number,
): void {
  c2d.fillStyle = DEPTH_TAG_COLOR;
  c2d.font = "bold 8px sans-serif";
  c2d.textAlign = "center";
  c2d.textBaseline = "middle";
  c2d.fillText(Math.round(meters) + " m", cx, cy);
}

// ── Depth charges ──────────────────────────────────────────────────────
// The decoded stream (receiveDepthChargesPacks, E29) carries ONE snapshot
// per charge — the rack-drop point and heading — with no sink timeline,
// so the motion below the surface is this module's small deterministic
// model, shared verbatim by the 3D leader-line pass (markerUpdate), the
// 3D builder (shellWarfare) and the 2D dots (minimapPainter): a charge
// sinks at a constant rate from the splash point until its fuse expires,
// or until a shot-kill joins its detonation, whichever comes first.
// (User request 2026-12-11: depth charges were never visible at all.)
/** Sink rate in metres per battle second — a real rack charge settles
 *  ~3-4 m/s; 4 keeps the descent readable against the sub's own gauge. */
export const DEPTH_CHARGE_SINK_M_S = 4;
/** Fuse lifetime in battle seconds — charges arm and detonate within a
 *  few seconds of the splash; the marker never outlives it. */
export const DEPTH_CHARGE_LIFE_S = 4.5;
/** The orange ordnance accent (the HUD fire tint #ff9f43). The 3D scene
 *  consumes 0xff9f43 (shellWarfare's numeric twin of this constant). */
export const DEPTH_CHARGE_COLOR_CSS = "rgba(255, 159, 67, 0.95)";

/** Depth below the surface at "age" seconds after the splash — linear
 *  sink from 0, bounded by the fuse (4.5 s x 4 m/s = 18 m). */
export function depthChargeYAt(age: number): number {
  // "0 -" (not "-") keeps age 0 at positive zero: the dot starts exactly
  // on the surface line instead of a -0 that reads as a different value.
  return 0 - Math.min(
    DEPTH_CHARGE_SINK_M_S * Math.max(0, age),
    DEPTH_CHARGE_SINK_M_S * DEPTH_CHARGE_LIFE_S,
  );
}

/** Detonation instant: a joined shot-kill ends the marker at the hit;
 *  anything else rides out the fuse. The join can never EXTEND the
 *  marker past the fuse — a late shot-id recycle (ids reuse across
 *  salvos) must not resurrect a charge that already went off. */
export function depthChargeEndT(t0: number, killT: number | null): number {
  return killT != null && killT > t0
    ? Math.min(killT, t0 + DEPTH_CHARGE_LIFE_S)
    : t0 + DEPTH_CHARGE_LIFE_S;
}

// ── Consumable strike zones (hollow area markers) ──────────────────────
// Any consumable-projected ordnance onto a designated area renders as ONE
// marker grammar (user request, 2026-12-11): a hollow area outline — square
// or round, sized by its own ordnance spread — with a countdown to impact,
// a what-is-this label, and the firing side's tint (red enemy / green
// ally; white stays reserved for the recorder's own ordnance — the wire
// packs carry no owner id, only the squadron's team, so own vs ally cannot
// be told apart yet). Plane bomb packs (receivePlaneProjectilePack, E29)
// feed it first; minefields and special-mode missiles ride the same shape
// when their streams land.
export type StrikeZoneKind = "bomb" | "mine" | "missile";
export type StrikeZoneTint = "self" | "ally" | "enemy" | "unknown";

/** The firing side's tint from the ordnance's absolute team slot (0/1)
 *  against the recorder's own: same side = ally-green, other = enemy-red,
 *  no side known = the neutral grey. */
export function strikeZoneTint(
  teamId: number | null,
  selfTeam: number,
): StrikeZoneTint {
  if (teamId == null) return "unknown";
  return teamId === selfTeam ? "ally" : "enemy";
}

/** The firing side's tint from the ordnance's squadron role (the carrier
 *  join planeWarfare already resolves: white self / green ally / red
 *  enemy) — preferred over the raw team slot, which older replays do not
 *  carry for squadron entities. Null when the role is unknown, so the
 *  caller can fall through to the team-slot tint. */
export function strikeZoneTintFromRole(
  role: string | null | undefined,
): StrikeZoneTint | null {
  if (role === "self") return "self";
  if (role === "ally") return "ally";
  if (role === "enemy") return "enemy";
  return null;
}

/** 3D material colours, one per tint (raw hex, the 3D scene's convention). */
export const STRIKE_TINT_NUM: Record<StrikeZoneTint, number> = {
  self: 0xffffff,
  ally: 0x4ade80,
  enemy: 0xcc3333,
  unknown: 0x9aa7b5,
};

/** 2D canvas colours — the same palette in css form so the minimap's
 *  hollow zones and countdown digits can never drift from the 3D ones. */
export const STRIKE_TINT_CSS: Record<StrikeZoneTint, string> = {
  self: "rgba(255, 255, 255, 0.9)",
  ally: "rgba(74, 222, 128, 0.9)",
  enemy: "rgba(204, 51, 51, 0.9)",
  unknown: "rgba(154, 167, 181, 0.9)",
};

/** Marker lifetime: from the release broadcast until the bombs land (the
 *  pack's own timeLeft already includes the fall) plus a short linger so
 *  the splash reads. Persistent zones (minefields) use Infinity instead. */
export function strikeZoneEndT(time: number, timeLeft: number): number {
  return time + Math.max(0, timeLeft) + 0.8;
}
