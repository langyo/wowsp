/**
 * The 2D minimap painter, extracted verbatim from HolographicMap.tsx:
 * the small battle thumbnail AND the enlarged pan/zoom overlay canvas,
 * sharing the world-rect projection helpers in mapInternals.ts. Pure
 * canvas-2D drawing over the shared map context — no state of its own:
 * the motion/inference helpers (aircraft easing, unspotted-gap links,
 * ward alive windows) are pure functions in minimapFx.ts, and their only
 * persistent state lives in the context (planeSmoothState).
 */
import { drawShipGlyph } from "./shipGlyph";
import { SMOKE_FILM_ALPHA } from "./screenOverlays";
import { planeIconTinted } from "./planeIcons";
import { planeTrailExpiry } from "./planeFormation";
import { planeReturningAt } from "./planeWarfare";
import { activeSquadronOf } from "./followTargets";
import { sampleAt, samplesUpTo, UNSEEN_GAP_S } from "./trajectoryMath";
import { TEAM_COLOR, type TeamRole } from "./teamColors";
import { frustumCorners } from "./sceneUtils";

/** Ellipsize `text` with a trailing … until it fits `maxWidth` at `font` —
 *  the label cards are fixed-width, so long names shrink instead of
 *  stretching the card (and the HP bar inside it). */
function ellipsizeToWidth(
  g: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  font: string,
): string {
  g.font = font;
  if (g.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (g.measureText(text.slice(0, mid) + "…").width <= maxWidth) lo = mid + 1;
    else hi = mid;
  }
  return text.slice(0, Math.max(0, lo - 1)) + "…";
}
import {
  activeWards,
  DEPTH_CHARGE_COLOR_CSS,
  drawDepthTag,
  isSubmergedSub,
  planeSmoothPosAt,
  STRIKE_TINT_CSS,
  TORPEDO_TRI_PX_ENLARGED,
  TORPEDO_TRI_PX_THUMB,
  torpedoPosAt,
  trailGapLinks,
} from "./minimapFx";
import { gridEdgeLabels, MAP_GRID_COLUMNS } from "./tactical/mapGrid";
import { TACTICAL_SIZE } from "./tactical/render";
import { capLetter } from "./capZones";
import {
  cycloneDriftSeed,
  cycloneZoneAt,
  weatherCoreStyle,
  weatherStateAt,
  weatherTintStyle,
  M_PER_WORLD_UNIT,
} from "./weather";
import {
  animatedRingMeters,
  dynamicRingMeters,
  metersToUnits,
  rangeRingPrefs,
  ringLabelKm,
  RING_COLOR,
} from "./rangeRings";
import type { MapBounds } from "./modelLoader";
import type { ShipLabel } from "./shipLabel";
import {
  SECOND_SECTOR_DRAW_MIN,
  adviceCssColor,
  secondBearingRad,
} from "./moveAdvisories";
import {
  computeFullMapBounds,
  computeViewBounds,
  resolveRoleQuick,
  sceneMapRect,
  type MapInternals,
} from "./mapInternals";

/** Logical (CSS-px) edge length of the small minimap canvas. All thumb
 *  drawing happens in these units; the backing store is scaled by dpr. */
export const MINIMAP_SIZE = 160;

/** The recorder's live anchor for the range rings — scene coords straight
 *  off the self marker (only while observed and afloat). */
function selfRingAnchor(
  ctx: MapInternals,
  t: number,
): { x: number; zScene: number } | null {
  const self = ctx.shipMarkers.find((m) => m.userData.role === "self");
  if (!self) return null;
  const firstT = self.userData.firstT as number | undefined;
  if (t < (firstT ?? 0)) return null;
  const deathTime = self.userData.deathTime as number | null;
  if (deathTime != null && t >= deathTime) return null;
  return { x: self.position.x, zScene: self.position.z };
}

/** Global-weather darkening for one canvas: a map-wide tint plus the slow
 *  storm-core disc (see weather.ts — deterministic, scrub-safe). `bounds`
 *  are the FULL map's world rect (the zone drifts across the whole map);
 *  `span` is the projected x-span behind `projX` so zooming scales the
 *  disc correctly. `projZ` takes a SCENE z (= -worldZ). */
function drawWeatherOverlay(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  bounds: MapBounds,
  t: number,
  size: number,
  span: number,
  projX: (x: number) => number,
  projZ: (zScene: number) => number,
): void {
  const view = weatherStateAt(
    ctx.props.weatherTransitions,
    ctx.props.weatherNotifications,
    t,
  );
  if (!view || view.badness <= 0.02) return;
  g.fillStyle = weatherTintStyle(view.badness);
  g.fillRect(0, 0, size, size);
  const geo = cycloneZoneAt(
    bounds.minX,
    bounds.maxX,
    bounds.minZ,
    bounds.maxZ,
    view.badness,
    t,
    cycloneDriftSeed(ctx.props.weatherTransitions),
  );
  const rPx = (geo.radius / (span || 1)) * size;
  g.beginPath();
  g.arc(projX(geo.cx), projZ(-geo.cz), rPx, 0, Math.PI * 2);
  g.fillStyle = weatherCoreStyle(view.badness);
  g.fill();
  g.lineWidth = 1.2;
  g.strokeStyle = `rgba(120, 140, 180, ${(0.5 * view.badness).toFixed(3)})`;
  g.stroke();
}

/** Dashed combat-range circles around the recorder's ship + the km tag
 *  riding ON each circle's 12-o'clock point (the dash opens a small gap
 *  under the number — the in-game ranges-mod presentation). Radii are LIVE
 *  and every one of them — stock kinds (main × spotter, detect → smoke)
 *  and the weather spotting cap alike — eases toward its target through
 *  animatedRingMeters. Shared by the thumb and the enlarged map through
 *  their projections. */
function drawRangeRings(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  t: number,
  mapSpan: number,
  size: number,
  projX: (x: number) => number,
  projZ: (zScene: number) => number,
  opts: { fontPx: number; linePx: number; dash: [number, number]; minR: number; rotRad: number },
): void {
  if (!rangeRingPrefs.enabled || !rangeRingPrefs.show2d) return;
  const anchor = selfRingAnchor(ctx, t);
  if (!anchor) return;
  const cx = projX(anchor.x);
  const cy = projZ(anchor.zScene);
  // Stock ranges with live modifiers (main × spotter, detect → smoke)
  // + the LIVE weather spotting cap while restrictive weather holds.
  const rings: { color: string; rPx: number; label: string }[] = [];
  const push = (color: string, radiusUnits: number, meters: number) => {
    const rPx = (radiusUnits / (mapSpan || 1)) * size;
    if (rPx < opts.minR || rPx > size * 1.6) return;
    rings.push({ color, rPx, label: ringLabelKm(meters) });
  };
  for (const def of ctx.selfRings) {
    if (!rangeRingPrefs.kinds[def.kind]) continue;
    const meters = animatedRingMeters(
      def.kind,
      dynamicRingMeters(ctx, t, def.kind, def.meters),
    );
    push(RING_COLOR[def.kind], metersToUnits(meters), meters);
  }
  if (rangeRingPrefs.kinds.vis) {
    const view = weatherStateAt(
      ctx.props.weatherTransitions,
      ctx.props.weatherNotifications,
      t,
    );
    if (view?.restrictive && view.visUnits != null && view.visUnits < 1500) {
      const meters = animatedRingMeters("vis", view.visUnits * M_PER_WORLD_UNIT);
      push(RING_COLOR.vis, metersToUnits(meters), meters);
    }
  }
  rings.sort((a, b) => a.rPx - b.rPx);
  g.save();
  g.font = `bold ${opts.fontPx}px sans-serif`;
  for (const r of rings) {
    // Open a gap in the dash at 12 o'clock sized to the km tag, then lay
    // the number ON the line (dark pill behind it for contrast over any
    // map art). Gap angle from the label's arc length, with a floor so
    // tiny circles don't dissolve entirely.
    const lw = g.measureText(r.label).width;
    const gapRad = Math.min(Math.PI * 0.8, Math.max(0.16, (lw / 2 + 5) / r.rPx));
    g.beginPath();
    g.arc(cx, cy, r.rPx, -Math.PI / 2 + gapRad / 2, -Math.PI / 2 - gapRad / 2 + Math.PI * 2);
    g.setLineDash(opts.dash);
    g.lineWidth = opts.linePx;
    g.strokeStyle = r.color;
    g.stroke();
    g.setLineDash([]);
    g.save();
    g.translate(cx, cy - r.rPx);
    if (opts.rotRad !== 0) g.rotate(-opts.rotRad);
    const pillH = opts.fontPx * 1.35;
    g.fillStyle = "rgba(5, 8, 15, 0.78)";
    g.beginPath();
    g.roundRect(-lw / 2 - 3, -pillH / 2, lw + 6, pillH, 3);
    g.fill();
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = r.color;
    g.fillText(r.label, 0, 0.5);
    g.restore();
  }
  g.restore();
}

/** Fighter-patrol ward areas (receive_wardAdded): a translucent filled
 *  disc with a dashed rim at the ward's true world radius, tinted by the
 *  owning carrier's team role (green = recorder side, red = enemy). This
 *  is the 2D twin of the 3D ward rings (actorBuild): the same alive
 *  window (add → first remove after it, see activeWards) and the same
 *  60-unit fallback radius for radius-less entries. Drawn UNDER the ship
 *  glyphs / trails, so a patrol area never hides the units or paths. */
function drawWardCircles(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  t: number,
  projX: (x: number) => number,
  projZ: (zScene: number) => number,
  span: number,
  size: number,
  opts: { linePx: number; dash: [number, number]; fillAlpha: number; rimAlpha: number },
): void {
  const wards = activeWards(ctx.props.wards, ctx.props.wardRemoves, t);
  if (wards.length === 0) return;
  // The two role tints only differ in hue; build both style strings once
  // per canvas redraw instead of per ward (this runs ~16×/s per canvas).
  const fillAlly = `rgba(74, 222, 128, ${opts.fillAlpha})`;
  const fillEnemy = `rgba(204, 51, 51, ${opts.fillAlpha})`;
  const rimAlly = `rgba(74, 222, 128, ${opts.rimAlpha})`;
  const rimEnemy = `rgba(204, 51, 51, ${opts.rimAlpha})`;
  for (const w of wards) {
    // Owner role resolves exactly like the 3D ward ring's tint: the
    // trajectory lookup first, then the raw list; an unknown carrier
    // reads as enemy.
    const owner =
      ctx.trajById.get(w.ownerId) ??
      ctx.props.trajectories.find((tr) => tr.entityId === w.ownerId);
    const enemy = !owner || resolveRoleQuick(ctx, owner) === "enemy";
    const radiusWorld = Math.max(60, w.radius || 0);
    const radiusPx = (radiusWorld / (span || 1)) * size;
    const cx = projX(w.x);
    const cy = projZ(-w.z);
    g.beginPath();
    g.arc(cx, cy, radiusPx, 0, Math.PI * 2);
    g.fillStyle = enemy ? fillEnemy : fillAlly;
    g.fill();
    g.setLineDash(opts.dash);
    g.lineWidth = opts.linePx;
    g.strokeStyle = enemy ? rimEnemy : rimAlly;
    g.stroke();
    g.setLineDash([]);
  }
}

/** In-flight torpedoes on the 2D map (the in-game minimap's triangle
 *  markers): apex along the run direction, tinted by the firing side.
 *  Positions come from the shared torpedoPosAt (launch anchor + run
 *  direction × the shared torpedo speed, clamped to the playable map
 *  rect exactly like the 3D fish) and the triangle half-width is one of
 *  the shared TORPEDO_TRI_PX_* sizes — deliberately tiny, because a full
 *  salvo must not bury the fleets below it. */
function drawTorpedoes(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  t: number,
  projX: (x: number) => number,
  projZ: (zScene: number) => number,
  triPx: number,
): void {
  if (ctx.torpedoMeshes.length === 0) return;
  // Playable-map rect handed to torpedoPosAt for the same edge clamp the
  // 3D fish get: long-lived un-joined torpedoes park instead of sailing
  // off-map (and off-canvas).
  const mapRect = sceneMapRect(ctx);
  // entityId → role for the owning side's tint (self white, ally green,
  // enemy red — the ship glyph palette).
  const roleOf = new Map<number, TeamRole>();
  for (const m of ctx.shipMarkers) {
    roleOf.set(m.userData.entityId as number, m.userData.role as TeamRole);
  }
  for (const tm of ctx.torpedoMeshes) {
    if (!tm.mesh.visible) continue;
    const age = t - tm.t0;
    if (age < 0) continue;
    const p = torpedoPosAt({ base: tm.base, dir: tm.dir }, age, mapRect);
    const px = projX(p.x);
    const py = projZ(p.z);
    const color = roleOf.get(tm.ownerId);
    g.save();
    g.translate(px, py);
    // Screen angle of the run direction (scene x → px, scene z → py).
    g.rotate(Math.atan2(tm.dir.z, tm.dir.x));
    g.beginPath();
    g.moveTo(triPx, 0);
    g.lineTo(-triPx * 0.65, -triPx * 0.6);
    g.lineTo(-triPx * 0.65, triPx * 0.6);
    g.closePath();
    const tint = color ? TEAM_COLOR[color] : 0x9aa7b5;
    g.fillStyle = `#${tint.toString(16).padStart(6, "0")}`;
    g.strokeStyle = "rgba(0, 0, 0, 0.65)";
    g.lineWidth = 0.8;
    g.fill();
    g.stroke();
    g.restore();
  }
}

/** Sinking depth charges on the 2D map: a small orange dot at each
 *  charge's splash point while it lives (drop → detonation), the plan
 *  view's stand-in for the 3D leader line — the sink model is the shared
 *  minimapFx one, so the 2D dot and the 3D orange body always agree on
 *  when a charge is in the water. */
function drawDepthCharges(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  t: number,
  projX: (x: number) => number,
  projZ: (zScene: number) => number,
  dotPx: number,
): void {
  for (const dc of ctx.depthCharges) {
    const age = t - dc.t0;
    if (age < 0 || t > dc.endT) continue;
    const px = projX(dc.x);
    const py = projZ(-dc.z);
    g.beginPath();
    g.arc(px, py, dotPx, 0, Math.PI * 2);
    g.fillStyle = DEPTH_CHARGE_COLOR_CSS;
    g.strokeStyle = "rgba(0, 0, 0, 0.65)";
    g.lineWidth = 0.8;
    g.fill();
    g.stroke();
  }
}

/** Consumable strike zones on the 2D map (the 3D hollow square/circle's
 *  plan-view twin): the tinted outline at the aim area with the impact
 *  countdown beside it for timed kinds. Same lifetime as the 3D marker
 *  (t0 → endT, minimapFx), so the two views never disagree on whether a
 *  strike is inbound. */
function drawStrikeZones(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  t: number,
  projX: (x: number) => number,
  projZ: (zScene: number) => number,
): void {
  // World→canvas scale, off the (affine) projector itself.
  const pxPerUnit = projX(1) - projX(0);
  for (const z of ctx.strikeZones) {
    if (t < z.t0 - 0.3 || t > z.endT) continue;
    const px = projX(z.x);
    const py = projZ(-z.z);
    g.strokeStyle = STRIKE_TINT_CSS[z.tint];
    g.lineWidth = 1.4;
    if (z.shape === "circle") {
      g.beginPath();
      g.arc(px, py, (z.d / 2) * pxPerUnit, 0, Math.PI * 2);
      g.stroke();
    } else {
      const hw = (z.w / 2) * pxPerUnit;
      const hh = (z.d / 2) * pxPerUnit;
      g.strokeRect(px - hw, py - hh, hw * 2, hh * 2);
    }
    if (Number.isFinite(z.endT)) {
      const secs = Math.max(0, Math.ceil(z.endT - t));
      g.fillStyle = STRIKE_TINT_CSS[z.tint];
      g.font = "bold 8px sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(secs + " s", px, py - (z.d / 2) * pxPerUnit - 6);
    }
  }
}

/** Minimum fireProb for a team-0 (recorder-side) row to be drawn. The
 *  recorder row always draws (it is the flagship "what should I do"
 *  readout), even at a low probability. */
const DECISION_TEAM_PROB_MIN = 0.5;

/** One advice arrow on the 2D canvas: `rot` is the canvas rotation for the
 *  arrow's +x rest direction, `len` the pixel length, both set by the
 *  caller from the advice's confidence. Starts ~8 px off the glyph center
 *  so it never buries the ship icon. */
function drawAdviceArrow(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  rot: number,
  len: number,
  color: string,
  lineW: number,
): void {
  g.save();
  g.translate(x, y);
  g.rotate(rot);
  const head = Math.max(6, len * 0.3);
  g.strokeStyle = color;
  g.lineWidth = lineW;
  g.lineCap = "round";
  g.beginPath();
  g.moveTo(9, 0);
  g.lineTo(len - head, 0);
  g.stroke();
  g.beginPath();
  g.moveTo(len, 0);
  g.lineTo(len - head, -head * 0.55);
  g.lineTo(len - head, head * 0.55);
  g.closePath();
  g.fillStyle = color;
  g.fill();
  g.restore();
}

/** AI movement advice (E18): per ship an arrow pointing at the model's
 *  top sector (absolute bearing served by the RPC), length + colour ramped
 *  by confidence; the no-move class draws a small hold marker (hollow ring
 *  + dot) instead; a pale short second arrow rides the runner-up when it is
 *  significant. Same projection + gap semantics as the fire layer
 *  (sampleAt through trajById) so an unspotted ship renders at its
 *  last-known pose exactly like its ghost marker. Paints on the ENLARGED
 *  map only, inside the rotated world frame (arrows track the map's
 *  orientation; the frame rotation is baked into each arrow's angle). */
function drawMovementAdvice(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  t: number,
  projX: (x: number) => number,
  projZ: (zScene: number) => number,
): void {
  if (!ctx.aiAnalysisOn.value || !ctx.debugReport.value) return;
  const report = ctx.debugReport.value;
  const posOf = (entityId: number) => {
    const tr = ctx.trajById.get(entityId);
    return tr ? (sampleAt(tr, t) ?? null) : null;
  };
  for (const adv of report.movement) {
    const from = posOf(adv.entityId);
    if (!from) continue;
    const fx = projX(from.x);
    const fz = projZ(-from.z);
    const mainColor = adviceCssColor(adv.isRecorder, adv.teamId, adv.topProb);
    if (adv.topSector === 16) {
      // Hold marker: "the model says stay" — hollow ring + center dot.
      g.strokeStyle = mainColor;
      g.lineWidth = 1.8;
      g.beginPath();
      g.arc(fx, fz, 8, 0, Math.PI * 2);
      g.stroke();
      g.fillStyle = mainColor;
      g.beginPath();
      g.arc(fx, fz, 2.4, 0, Math.PI * 2);
      g.fill();
      continue;
    }
    const b = adv.mapBearingRad;
    if (b == null) continue;
    // Canvas rotation for the math-frame bearing b: the canvas x axis maps
    // world +x and the canvas y axis grows south (-worldZ), so the world
    // direction (cos b, sin b) lands at canvas angle -b.
    drawAdviceArrow(
      g,
      fx,
      fz,
      -b,
      28 + 30 * Math.min(1, Math.max(0, adv.topProb)),
      mainColor,
      2.2 + 1.4 * Math.min(1, Math.max(0, adv.topProb)),
    );
    const b2 = secondBearingRad(adv);
    if (b2 != null && adv.secondSector !== 16 && adv.secondProb >= SECOND_SECTOR_DRAW_MIN) {
      drawAdviceArrow(
        g,
        fx,
        fz,
        -b2,
        (28 + 30 * adv.secondProb) * 0.55,
        adviceCssColor(adv.isRecorder, adv.teamId, adv.secondProb, 0.5),
        1.4,
      );
    }
  }
}

/** AI fire-decision suggestions (G4-b): for every visible suggestion —
 *  the recorder row always, team-0 rows at/above the painter's probability
 *  floor — draw a probability ring around the ship glyph, a dashed
 *  "open fire" line to the suggested target and a small target reticle.
 *  Positions come from the SAME trajectories/gap semantics as the glyphs
 *  (sampleAt through trajById), so an unspotted target renders at its last
 *  known pose exactly like its ghost marker. Paints on the ENLARGED map
 *  only, inside the rotated world frame; the probability label
 *  counter-rotates to stay upright like the smoke timers. */
function drawDecisionSuggestions(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  t: number,
  projX: (x: number) => number,
  projZ: (zScene: number) => number,
  rotRad: number,
  probMin: number,
): void {
  if (!ctx.aiAnalysisOn.value || !ctx.decisionReport.value) return;
  const report = ctx.decisionReport.value;
  // Amber → red as fireProb climbs 0 → 1 (readable on both the game's
  // light-dark map art and next to team green/red glyphs).
  const probColor = (p: number): string => {
    const k = Math.min(1, Math.max(0, p));
    const r = Math.round(251 + (239 - 251) * k);
    const gg = Math.round(191 + (68 - 191) * k);
    const b = Math.round(36 + (68 - 36) * k);
    return `rgba(${r}, ${gg}, ${b}, 0.95)`;
  };
  const posOf = (entityId: number) => {
    const tr = ctx.trajById.get(entityId);
    return tr ? sampleAt(tr, t) ?? null : null;
  };
  g.font = "bold 11px sans-serif";
  g.textAlign = "center";
  for (const sug of report.suggestions) {
    if (!sug.isRecorder && !(sug.teamId === 0 && sug.fireProb >= probMin)) {
      continue;
    }
    const from = posOf(sug.entityId);
    if (!from) continue;
    const color = sug.isRecorder ? "rgba(255, 255, 255, 0.95)" : probColor(sug.fireProb);
    const fx = projX(from.x);
    const fz = projZ(-from.z);
    // Suggested target: dashed line + reticle ring at the target.
    if (sug.targetEntityId != null) {
      const to = posOf(sug.targetEntityId);
      if (to) {
        const tx = projX(to.x);
        const tz = projZ(-to.z);
        g.strokeStyle = color;
        g.lineWidth = 1.6;
        g.setLineDash([9, 7]);
        g.beginPath();
        g.moveTo(fx, fz);
        g.lineTo(tx, tz);
        g.stroke();
        g.setLineDash([]);
        g.beginPath();
        g.arc(tx, tz, 7, 0, Math.PI * 2);
        g.stroke();
      }
    }
    // Probability ring around the decider's glyph (width + colour scale
    // with fireProb; recorder ring stays white).
    const ringR = 23;
    g.strokeStyle = color;
    g.lineWidth = 1.5 + Math.min(1, sug.fireProb) * 2.5;
    g.beginPath();
    g.arc(fx, fz, ringR, 0, Math.PI * 2);
    g.stroke();
    g.save();
    g.translate(fx, fz + ringR + 4);
    // Percentage label stays upright under map rotation.
    if (rotRad !== 0) g.rotate(-rotRad);
    g.fillStyle = color;
    g.textBaseline = "top";
    g.fillText(`${Math.round(sug.fireProb * 100)}%`, 0, 0);
    g.restore();
  }
}

/** Squadron role from the carrier join (planeCarrierOf → trajById). */
function planeRoleOf(ctx: MapInternals, planeId: number): TeamRole | undefined {
  const carrierId = ctx.planeCarrierOf.get(planeId);
  const carrier = carrierId != null ? ctx.trajById.get(carrierId) : undefined;
  return carrier ? resolveRoleQuick(ctx, carrier) : undefined;
}

/** Draw one squadron marker: team-tinted class icon, a gold controlled-
 *  aircraft ring when this squadron is the followed carrier's active one,
 *  and a role-coloured dot as the pre-decode fallback. */
function drawSquadron(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  t: number,
  planeId: number,
  x: number,
  y: number,
  size: number,
  followedCarrierId: number | null | undefined,
): void {
  const role = planeRoleOf(ctx, planeId);
  const type = ctx.planeTypesById.get(planeId * 16) ?? "attack";
  const icon = planeIconTinted(type, role);
  const followPlaneId =
    followedCarrierId != null
      ? activeSquadronOf(
          ctx.planeTrails,
          ctx.planeCarrierOf,
          ctx.minimapTrailEnd,
          followedCarrierId,
          t,
        )
      : null;
  const followed = followPlaneId != null && followPlaneId === planeId;
  const ready = icon != null && (icon as HTMLImageElement).naturalWidth > 0;
  if (icon && ready) {
    g.drawImage(icon as CanvasImageSource, x - size / 2, y - size / 2, size, size);
  } else {
    // Pre-decode fallback: the team's own ink, never a neutral blue.
    g.fillStyle = role === "enemy" ? "rgba(232, 92, 92, 0.95)" : "rgba(74, 222, 128, 0.95)";
    g.beginPath();
    g.arc(x, y, Math.max(1.4, size * 0.16), 0, Math.PI * 2);
    g.fill();
  }
  if (followed) {
    // 主控 (camera-followed) aircraft: a gold edge outside the icon.
    g.strokeStyle = "rgba(245, 197, 66, 0.95)";
    g.lineWidth = Math.max(1.2, size * 0.09);
    g.beginPath();
    g.arc(x, y, size / 2 + Math.max(1.5, size * 0.12), 0, Math.PI * 2);
    g.stroke();
  }
}

export function drawMinimap(
  ctx: MapInternals,
  opts?: { followedCarrierId?: number | null },
) {
  const full: MapBounds | null = computeFullMapBounds(ctx);
  if (!full) return;
  // Crop to the active battle area when the match plays out in a small
  // region of the map (brawls/events with a restricted border): the
  // in-game minimap shows only that region, and a full-map view would
  // compress every ship dot into one corner. `bounds` already holds the
  // active area in scene coords (z mirrored back to world here).
  let db = full;
  if (ctx.minimapBounds && ctx.bounds) {
    const active: MapBounds = {
      minX: ctx.bounds.minX,
      maxX: ctx.bounds.maxX,
      minZ: -ctx.bounds.maxZ,
      maxZ: -ctx.bounds.minZ,
    };
    const mapArea = (full.maxX - full.minX) * (full.maxZ - full.minZ);
    const activeArea =
      (active.maxX - active.minX) * (active.maxZ - active.minZ);
    // Crop whenever the active area is smaller than the full map —
    // mode-restricted matches (duels/brawls on one side of a ridge)
    // must not render as full-map thumbnails.
    if (activeArea > 0 && activeArea < 0.95 * mapArea) {
      db = {
        minX: Math.max(active.minX, full.minX),
        maxX: Math.min(active.maxX, full.maxX),
        minZ: Math.max(active.minZ, full.minZ),
        maxZ: Math.min(active.maxZ, full.maxZ),
      };
    }
  }
  const cvs = ctx.minimapCanvas.value;
  if (!cvs) return;
  // The 2D context is cached on the shared map context (one getContext per
  // redraw is measurable at 16 Hz), but the CACHE belongs to a canvas:
  // whenever the thumbnail element is re-created (the map pane remounting
  // its template, a keep-alive restore, HMR) the cached context would keep
  // painting the DETACHED canvas while the on-screen one stays blank.
  // Rebind on element identity, not on "first use only".
  if (ctx._mmCtx?.canvas !== cvs) ctx._mmCtx = cvs.getContext("2d");
  const c2d = ctx._mmCtx!;
  // HiDPI backing store EXACTLY matching the displayed element size
  // (rect × devicePixelRatio) — a 1:1 buffer↔element mapping avoids the
  // browser resampling the canvas and softening vector edges. The base
  // transform below keeps every drawing call in 160-unit logical coords.
  const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
  const dispMm = Math.round(Math.max(1, cvs.getBoundingClientRect().width));
  const px = Math.round(dispMm * dpr);
  if (cvs.width !== px) cvs.width = px;
  if (cvs.height !== px) cvs.height = px;
  c2d.setTransform(px / MINIMAP_SIZE, 0, 0, px / MINIMAP_SIZE, 0, 0);
  const w = MINIMAP_SIZE;
  const h = MINIMAP_SIZE;

  const dbW = db.maxX - db.minX;
  const dbH = db.maxZ - db.minZ;
  // Battle clock — read once, shared by the weather/range overlays and the
  // ship markers below (scrub-safe: everything derives from t).
  const t = ctx.current.value;

  // Markers/camera live in three.js space (z = -worldZ); convert back to
  // world coordinates for the map projection. North (+worldZ) is up on
  // the game's minimap (world_to_minimap flips z).
  function wx(x: number) { return ((x - db.minX) / (dbW || 1)) * w; }
  function wz(zScene: number) { return ((db.maxZ + zScene) / (dbH || 1)) * h; }

  c2d.clearRect(0, 0, w, h);
  // The minimap art NEVER changes with the theme: it is the game's own
  // map bitmap, shown as-is in both modes (like a photo). Only the
  // surrounding HUD chrome (frame, scrims, panels) follows the theme.
  if (ctx.minimapImage) {
    if (db === full) {
      c2d.drawImage(ctx.minimapImage, 0, 0, w, h);
    } else {
      // Cropped: draw only the active-area slice of the art, scaled up.
      const img = ctx.minimapImage;
      const fullW = full.maxX - full.minX;
      const fullH = full.maxZ - full.minZ;
      const sx = ((db.minX - full.minX) / (fullW || 1)) * img.width;
      const sw = ((db.maxX - db.minX) / (fullW || 1)) * img.width;
      const sy = ((full.maxZ - db.maxZ) / (fullH || 1)) * img.height;
      const sh = ((db.maxZ - db.minZ) / (fullH || 1)) * img.height;
      c2d.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
    }
  } else {
    c2d.fillStyle = "rgba(5, 8, 15, 0.85)";
    c2d.fillRect(0, 0, w, h);
  }
  c2d.strokeStyle = "rgba(0, 170, 255, 0.3)";
  c2d.lineWidth = 1;
  c2d.strokeRect(0.5, 0.5, w - 1, h - 1);

  // Global-weather darkening (cyclone): the sea turns dark and the storm
  // core slowly drifts, exactly like the in-game minimap zone marker. The
  // disc geometry is anchored to the FULL map rect (the weather is
  // map-wide and the 3D mask derives from the same rect), while the
  // projection span stays the thumb's own rect.
  drawWeatherOverlay(c2d, ctx, full, t, w, dbW, wx, wz);
  // Recorder combat-range circles (ranges-mod style) under the ship glyphs.
  drawRangeRings(c2d, ctx, t, dbW, w, wx, wz, {
    fontPx: 8,
    linePx: 1.2,
    dash: [5, 4],
    minR: 5,
    rotRad: 0,
  });

  // Capture zones: rings at the zone's TRUE world radius, projected
  // through the same rect as the dots (a 100 m ring on a 1400 m map
  // spans ~1/14 of the thumb). Floored so a missing radius still shows
  // a visible marker — tinted by owner, letter inside.
  const capRadiusPx = (radius: number) =>
    Math.max(3, (radius / (dbW || 1)) * w);
  ctx.capZones.value.forEach((z, i) => {
    // Unborn op points (EntityCreate time ahead of the playhead) sit out.
    if (ctx.capDisplay.value[i]?.live === false) return;
    const cx = wx(z.kind!.initialX);
    const cz = wz(-z.kind!.initialZ);
    const owner = ctx.capDisplay.value[i]?.owner ?? 0;
    const radiusPx = capRadiusPx(z.kind?.radius ?? 0);
    c2d.strokeStyle =
      owner === 1 ? "rgba(74, 222, 128, 0.8)" : owner === 2 ? "rgba(204, 51, 51, 0.8)" : "rgba(255, 255, 255, 0.5)";
    c2d.lineWidth = 1.2;
    c2d.beginPath();
    c2d.arc(cx, cz, radiusPx, 0, Math.PI * 2);
    c2d.stroke();
    c2d.fillStyle = c2d.strokeStyle;
    c2d.font = "bold 8px sans-serif";
    c2d.textAlign = "center";
    c2d.textBaseline = "middle";
    c2d.fillText(capLetter(z, i), cx, cz + 0.5);
    // Capturing countdown under the letter: "xx s" to complete.
    const eta = ctx.capDisplay.value[i]?.etaSeconds;
    if (eta != null && eta > 0) {
      c2d.fillStyle = "rgba(251,191,36,0.95)";
      c2d.font = "bold 7px sans-serif";
      c2d.fillText(Math.ceil(eta) + " s", cx, cz + radiusPx + 5);
    }
  });

  // Fighter-patrol ward areas under the ship glyphs (the 2D twin of the
  // 3D ward rings): translucent team-tinted disc + dashed rim.
  drawWardCircles(c2d, ctx, t, wx, wz, dbW, w, {
    linePx: 1.2,
    dash: [5, 4],
    fillAlpha: 0.12,
    rimAlpha: 0.5,
  });

  // Ship markers: the game's own HUD class icons, tinted by team via the
  // variant (ally/enemy/sunk). Falls back to a plain dot until the icon
  // image decodes.
  for (const m of ctx.shipMarkers) {
    const role = m.userData.role as TeamRole | undefined;
    const firstT = m.userData.firstT as number | undefined;
    // Unobserved ships: enemies are NOT shown at all; allies show a
    // GREEN outline glyph (class engraving kept via the polygon gaps)
    // at their spawn — white stays reserved for the recorder.
    if (t < (firstT ?? Infinity)) {
      if (role === "enemy") continue;
      const gx = wx(m.userData.spawnX as number);
      const gz = wz(-(m.userData.spawnZ as number));
      c2d.save();
      c2d.translate(gx, gz);
      c2d.rotate((m.userData.yaw as number ?? 0) - Math.PI / 2);
      drawShipGlyph(c2d, m.userData.type as string | undefined, 0, 0, 14, TEAM_COLOR.ally, {
        outline: true,
      });
      c2d.restore();
      continue;
    }
    const dead =
      (m.userData.deathTime as number | null) != null &&
      t >= (m.userData.deathTime as number);
    const cx = wx(m.position.x);
    const cz = wz(m.position.z);
    // Solid vector class glyph (traced from the game's HUD bitmap —
    // original shape, crisp at any scale/rotation), rotated to the
    // ship's heading: rotation 0 points the glyph UP (north), yaw is
    // clockwise from north; the glyph's pointy end faces RIGHT (+x) at
    // rest, so subtract 90° for 0° = north (matching the 3D marker's
    // rotation.y = PI - yaw on the mirrored frame).
    const color = dead ? 0x8a97a5 : role ? TEAM_COLOR[role] : 0x9aa7b5;
    c2d.save();
    c2d.translate(cx, cz);
    c2d.rotate((m.userData.yaw as number ?? 0) - Math.PI / 2);
    drawShipGlyph(c2d, m.userData.type as string | undefined, 0, 0, dead ? 11 : 13, color);
    c2d.restore();
    // Submerged submarine: the 2D depth tag (the plan view's stand-in for
    // the 3D draft gauge — see minimapFx.drawDepthTag).
    if (isSubmergedSub(m.userData.type, m.position.y)) {
      drawDepthTag(c2d, cx, cz + 11, m.position.y);
    }
  }

  // Smoke screens (entityType 4): the alive puffs union-fill ONCE as one
  // uniform translucent band (per-puff fills stacked into pure white), at
  // the same global alpha as the 3D film, plus the cluster's remaining-
  // seconds tag at the band's head puff. Each puff lives [t0, endT] (90s
  // past the update that laid it, capped by the recorded leave) and pops
  // out of the union when it expires. Mirrors the 3D film at the same
  // 45 m world radius.
  {
    // World→canvas scale off the same rect the wx/wz helpers project
    // through (px per world meter), so the band tracks map crops/zoom.
    const pxPerM = w / (dbW || 1);
    const rPx = Math.max(1, 45 * pxPerM);
    for (const cl of ctx.smokeClusters) {
      if (t < cl.t0 || t > cl.endT) continue;
      // ONE fill for the whole band: canvas fills the union of the path's
      // overlapping circles exactly once, so the band reads as a single
      // uniform translucent shape — per-puff fills stack their alpha into
      // pure white (the same saturation the 3D discs had; see markerUpdate).
      c2d.beginPath();
      let any = false;
      for (const puff of cl.puffs) {
        if (t < puff.t0 || t > puff.endT) continue;
        c2d.moveTo(wx(puff.x) + rPx, wz(-puff.z));
        c2d.arc(wx(puff.x), wz(-puff.z), rPx, 0, Math.PI * 2);
        any = true;
      }
      if (!any) continue;
      c2d.fillStyle = `rgba(255,255,255,${SMOKE_FILM_ALPHA})`;
      c2d.fill();
      // Countdown once per cluster, at the band's head puff (the 3D tag
      // parks on the same point — see markerUpdate).
      const head = cl.puffs.length > 0 ? cl.puffs[0] : null;
      if (!head) continue;
      c2d.font = "bold 8px sans-serif";
      c2d.textAlign = "center";
      c2d.textBaseline = "bottom";
      c2d.fillStyle = "rgba(255,255,255,0.95)";
      c2d.fillText(`${Math.ceil(cl.endT - t)}s`, wx(head.x), wz(-head.z) - 4);
    }
  }
  // Aircraft — one in-game type icon per FORMATION (squadron centre),
  // not per plane: a full 8-plane group reads as a single moving marker.
  // The pose is the shared smoothed trail pose (planeSmoothPosAt), so a
  // coarse or jumpy squadron stream glides instead of stepping. This
  // thumb pass runs FIRST and advances the shared easing state; the
  // enlarged pass below reuses the same eased pose at this playhead.
  {
    const drawn = new Set<number>();
    for (const trail of ctx.planeTrails) {
      const planeId = Math.floor(trail.id / 16);
      if (trail.id % 16 !== 0 || drawn.has(planeId)) continue;
      const samples = trail.samples;
      if (samples.length === 0) continue;
      // Visibility window: appear with the first sample, linger until the
      // shared trail expiry (grace capped by the minimap remove event).
      if (t < samples[0].time || t > planeTrailExpiry(
        samples[samples.length - 1].time,
        ctx.minimapTrailEnd.get(planeId),
      )) continue;
      // Homeward-bound (post-strike) wings carry NO class marker here — and
      // because the enlarged overlay and the exported clip's tactical board
      // both paint through this same painter, one gate covers all three. The
      // test is PROVEN-returning only (planeFormation.squadronReturningSince),
      // so an unknown wing renders exactly as before.
      if (planeReturningAt(ctx, trail, t)) continue;
      const s = planeSmoothPosAt(trail.id, samples, t, ctx.planeSmoothState);
      if (s == null) continue;
      drawn.add(planeId);
      drawSquadron(c2d, ctx, t, planeId, wx(s.x), wz(-s.z), 10, opts?.followedCarrierId ?? null);
    }
  }

  // In-flight torpedoes: side-tinted triangles pointing along the run
  // (the in-game minimap marker), at the shared thumb half-width so a
  // salvo reads as markers instead of burying the fleet.
  drawTorpedoes(c2d, ctx, t, wx, wz, TORPEDO_TRI_PX_THUMB);
  drawDepthCharges(c2d, ctx, t, wx, wz, 2);
  drawStrikeZones(c2d, ctx, t, wx, wz);

  // Camera frustum — hidden while the enlarged 2D view covers the
  // scene: the 3D camera is not what the user is looking at (and the
  // thumb gets burned into exports, where a stale frustum is noise).
  const cam = !ctx.minimapZoom.value ? ctx.api.value?.camera : null;
  if (cam) {
    const corners = frustumCorners(cam);
    c2d.strokeStyle = "rgba(255, 255, 255, 0.45)";
    c2d.lineWidth = 1;
    c2d.beginPath();
    c2d.moveTo(wx(corners[0].x), wz(corners[0].z));
    for (let i = 1; i < 4; i++) c2d.lineTo(wx(corners[i].x), wz(corners[i].z));
    c2d.closePath();
    c2d.stroke();
  }

  // Enlarged 2D view window, boxed on the thumb: the exporters burn
  // this canvas into the corner of recordings/screenshots, so the chip
  // must say where the zoomed view is looking. The window is clamped to
  // the FULL map but the thumb may show a cropped active area (db), so
  // the box is intersected with the canvas — panned outside db it just
  // clips instead of vanishing off-thumb.
  if (ctx.minimapZoom.value) {
    const vb = computeViewBounds(ctx, full);
    const x0 = Math.max(0, wx(vb.minX));
    const y0 = Math.max(0, wz(-vb.maxZ));
    const x1 = Math.min(w, wx(vb.maxX));
    const y1 = Math.min(h, wz(-vb.minZ));
    if (x1 - x0 > 1 && y1 - y0 > 1) {
      c2d.strokeStyle = "rgba(0, 195, 255, 0.95)";
      c2d.lineWidth = 1.5;
      c2d.setLineDash([4, 3]);
      c2d.strokeRect(x0, y0, x1 - x0, y1 - y0);
      c2d.setLineDash([]);
    }
  }

  // Enlarged minimap overlay: full-map view with ship trails + glyphs.
  // Painted through the shared paintEnlargedMap below (the exporter's
  // offscreen frames run the very same code).
  const zc = ctx.zoomCanvas.value;
  if (zc) {
    const zctx = zc.getContext("2d");
    if (zctx) {
      // HiDPI backing store EXACTLY matching the displayed element
      // size: rect × devicePixelRatio device px. Matching 1:1 avoids the
      // browser's own box resampling of the canvas (a 760·dpr buffer on
      // a differently-sized element reintroduced ~3px edge softening at
      // 150% scaling). All zwx/zwz math stays in 760 logical units.
      const dprZ = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
      const rectZ = zc.getBoundingClientRect();
      const dispZ = Math.round(Math.max(1, rectZ.width));
      const pxZ = Math.round(dispZ * dprZ);
      if (zc.width !== pxZ) { zc.width = pxZ; zc.height = pxZ; }
      zctx.setTransform(pxZ / TACTICAL_SIZE, 0, 0, pxZ / TACTICAL_SIZE, 0, 0);
      // Pan/zoom viewport: everything painted projects through the view
      // window (a sub-rect of the full map with the same aspect), so
      // zooming magnifies terrain while ship glyphs/text keep their
      // logical sizes — the tactical layer projects through the SAME
      // window (computeTacticalBounds). Rotation follows the pill.
      paintEnlargedMap(zctx, ctx, {
        t,
        full,
        view: computeViewBounds(ctx, full),
        logical: TACTICAL_SIZE,
        rotation: (ctx.mmRotationDeg.value * Math.PI) / 180,
        // The camera-followed carrier's active squadron wears the gold
        // controlled-aircraft edge (主控 marker).
        followedCarrierId: opts?.followedCarrierId ?? null,
      });
    }
  }
}

/** One paint of the ENLARGED 2D map (trails, glyphs, caps, smoke, planes,
 *  torpedoes, AI overlays, grid labels) onto an already-transformed ctx —
 *  the body the live zoom canvas runs per frame, extracted so the
 *  replay-playback video/GIF exporter can paint the SAME map offscreen at
 *  any backing size (full-map view, no rotation) instead of rasterizing a
 *  DOM canvas. The caller owns the transform (device px ÷ `logical`), the
 *  backing store and the drawing surface's lifecycle. */
export interface EnlargedMapPaintOptions {
  /** Battle time the frame shows (drives every trail/glyph pose). */
  t: number;
  /** FULL map world bounds (grid + weather + range anchors). */
  full: MapBounds;
  /** View window to project through (pass `full` for the whole map). */
  view: MapBounds;
  /** Logical edge length the transform maps onto the backing store
   *  (TACTICAL_SIZE for the live canvas). */
  logical: number;
  /** World-frame rotation in radians (live pill; 0 for exports). */
  rotation: number;
  /** Draw a player-name + ship-name label above every observed marker —
   *  the replay clip's HUD ask (the live 3D view shows labels as DOM
   *  overlays, which have no equivalent on this canvas). */
  shipLabels?: boolean;
  /** Draw the ships' travelled-path polylines. Defaults to true (the
   *  live canvas); the replay clip turns them off. Aircraft formation
   *  icons are NOT trails — they always draw. */
  trails?: boolean;
  /** Carrier entity the camera is following — its ACTIVE squadron wears
   *  the gold controlled-aircraft edge (the 主控 marker). Live canvas only;
   *  the clip passes nothing. */
  followedCarrierId?: number | null;
  /** Clan tag by player name (rendered as `[TAG] name`), when known. */
  clanOf?: (name: string) => string | null;
  /** Numeric tier → Roman numeral ("X"), for the ship-name line. */
  romanTier?: (tier: number | null) => string | null;
}

export function paintEnlargedMap(
  g: CanvasRenderingContext2D,
  ctx: MapInternals,
  o: EnlargedMapPaintOptions,
): void {
  const t = o.t;
  const full = o.full;
  const vfull = o.view;
  const zw = o.logical;
  const rotRad = o.rotation;
  g.save();
  if (rotRad !== 0) {
    g.translate(zw / 2, zw / 2);
    g.rotate(rotRad);
    g.translate(-zw / 2, -zw / 2);
  }
  g.clearRect(0, 0, zw, zw);
  if (ctx.minimapImage) {
    g.imageSmoothingEnabled = true;
    // Crop the art to the view window (source rect in image px).
    const img = ctx.minimapImage;
    const fx = ((vfull.minX - full.minX) / (full.maxX - full.minX || 1)) * img.width;
    const fw = ((vfull.maxX - vfull.minX) / (full.maxX - full.minX || 1)) * img.width;
    const fy = ((full.maxZ - vfull.maxZ) / (full.maxZ - full.minZ || 1)) * img.height;
    const fh = ((vfull.maxZ - vfull.minZ) / (full.maxZ - full.minZ || 1)) * img.height;
    g.drawImage(img, fx, fy, fw, fh, 0, 0, zw, zw);
  } else {
    g.fillStyle = "rgba(5, 8, 15, 0.9)";
    g.fillRect(0, 0, zw, zw);
  }
  const zwx = (x: number) => ((x - vfull.minX) / (vfull.maxX - vfull.minX || 1)) * zw;
  const zwz = (zScene: number) => ((vfull.maxZ + zScene) / (vfull.maxZ - vfull.minZ || 1)) * zw;
  // Global-weather darkening (zone drifts across the FULL map; the
  // disc scales with the zoom window) + the recorder's range circles
  // with upright 12-o'clock tags under map rotation.
  drawWeatherOverlay(g, ctx, full, t, zw, vfull.maxX - vfull.minX, zwx, zwz);
  drawRangeRings(g, ctx, t, vfull.maxX - vfull.minX, zw, zwx, zwz, {
    fontPx: 12,
    linePx: 2,
    dash: [9, 7],
    minR: 12,
    rotRad,
  });
  // The game's A–J / 1–10 grid, world-anchored (full map rect, so it
  // stays put under pan/zoom).
  if (ctx.minimapShowGrid.value) {
    g.strokeStyle = "rgba(255, 255, 255, 0.22)";
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 1; i < MAP_GRID_COLUMNS; i++) {
      const x = zwx(full.minX + ((full.maxX - full.minX) * i) / MAP_GRID_COLUMNS);
      g.moveTo(x, 0);
      g.lineTo(x, zw);
    }
    for (let j = 1; j < MAP_GRID_COLUMNS; j++) {
      const y = zwz(-(full.minZ + ((full.maxZ - full.minZ) * j) / MAP_GRID_COLUMNS));
      g.moveTo(0, y);
      g.lineTo(zw, y);
    }
    g.stroke();
  }
  // Capture rings + letters (same rendering as the small thumb, at
  // the enlarged scale — true world radius through the view window).
  const zcapR = (radius: number) =>
    Math.max(6, (radius / (vfull.maxX - vfull.minX || 1)) * zw);
  ctx.capZones.value.forEach((z, i) => {
    // Unborn op points (EntityCreate time ahead of the playhead) sit out.
    if (ctx.capDisplay.value[i]?.live === false) return;
    const cx = zwx(z.kind!.initialX);
    const cz = zwz(-z.kind!.initialZ);
    const owner = ctx.capDisplay.value[i]?.owner ?? 0;
    const rPx = zcapR(z.kind?.radius ?? 0);
    g.strokeStyle =
      owner === 1 ? "rgba(74, 222, 128, 0.85)" : owner === 2 ? "rgba(204, 51, 51, 0.85)" : "rgba(255, 255, 255, 0.55)";
    g.lineWidth = 2;
    g.beginPath();
    g.arc(cx, cz, rPx, 0, Math.PI * 2);
    g.stroke();
    g.save();
    g.translate(cx, cz);
    // Ring text stays upright under map rotation.
    if (rotRad !== 0) g.rotate(-rotRad);
    g.fillStyle = g.strokeStyle;
    g.font = "bold 16px sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(capLetter(z, i), 0, 0.5);
    // Capturing countdown under the letter: "xx s" to complete.
    const eta = ctx.capDisplay.value[i]?.etaSeconds;
    if (eta != null && eta > 0) {
      g.fillStyle = "rgba(251,191,36,0.95)";
      g.font = "bold 12px sans-serif";
      g.fillText(Math.ceil(eta) + " s", 0, rPx + 9);
    }
    g.restore();
  });
  // Fighter-patrol ward areas (under the trails + glyphs): the same
  // world-radius disc as the 3D rings, tinted by the owner's role.
  drawWardCircles(g, ctx, t, zwx, zwz, vfull.maxX - vfull.minX, zw, {
    linePx: 1.6,
    dash: [8, 6],
    fillAlpha: 0.1,
    rimAlpha: 0.5,
  });
  if (o.trails !== false && ctx.minimapShowTrails.value) {
    for (const tr of ctx.props.trajectories) {
      if (tr.kind?.entityType !== 2 || tr.samples.length < 2) continue;
      const role = resolveRoleQuick(ctx, tr);
      g.strokeStyle =
        role === "enemy"
          ? "rgba(204, 51, 51, 0.5)"
          : role === "self"
            ? "rgba(255, 255, 255, 0.6)"
            : "rgba(60, 180, 120, 0.5)";
      g.lineWidth = 1.5;
      // The path travelled SO FAR, welded to the glyph: samples are
      // clipped at the playhead (the full recorded path read as trails
      // running everywhere BUT the ships), the pen lifts across
      // un-spotted gaps (>4 s — same freeze rule the marker follows,
      // so fog never draws a solid straight line to the re-spot), and
      // the tail extends to the exact interpolated pose the marker
      // sits at — line and glyph always meet. Short dark windows are
      // bridged underneath by a translucent dashed inference line
      // (below); long losses keep the open pen-lift.
      const n = samplesUpTo(tr.samples, t);
      if (n === 0) continue;
      g.beginPath();
      let started = false;
      let prevT = 0;
      for (let i = 0; i < n; i++) {
        const s = tr.samples[i];
        if (started && s.time - prevT > UNSEEN_GAP_S) started = false;
        if (started) g.lineTo(zwx(s.x), zwz(-s.z));
        else g.moveTo(zwx(s.x), zwz(-s.z));
        started = true;
        prevT = s.time;
      }
      // The tail extends the polyline only when it actually moves:
      // a frozen pose (gap hold / past the stream) and a playhead
      // parked exactly on the last sample repeat coordinates the loop
      // already drew, and re-lining a repeated point is a zero-length
      // segment at best — skip those by VALUE (sampleAt always hands
      // back a fresh normalized pose object these days, so reference
      // identity says nothing about interpolation any more).
      const tail = sampleAt(tr, t);
      const lastDrawn = tr.samples[n - 1];
      if (
        tail &&
        lastDrawn &&
        (tail.x !== lastDrawn.x || tail.z !== lastDrawn.z)
      ) {
        g.lineTo(zwx(tail.x), zwz(-tail.z));
      }
      g.stroke();
      // Short un-spotted windows the playhead has fully crossed: the
      // recorded pose froze while the ship was dark, then jumped on
      // re-detection — bridge that stretch with a translucent dashed
      // inference line (trailGapLinks keeps 4 s < gap <= 20 s; longer
      // losses are genuine and stay open). Drawn AFTER the solid trail
      // so the two read as one path and role-tinted like it.
      const links = trailGapLinks(tr.samples, t);
      if (links.length > 0) {
        g.strokeStyle =
          role === "enemy"
            ? "rgba(204, 51, 51, 0.35)"
            : role === "self"
              ? "rgba(255, 255, 255, 0.4)"
              : "rgba(60, 180, 120, 0.35)";
        g.lineWidth = 1.2;
        g.setLineDash([6, 6]);
        g.lineCap = "round";
        for (const link of links) {
          g.beginPath();
          g.moveTo(zwx(link.fromX), zwz(-link.fromZ));
          g.lineTo(zwx(link.toX), zwz(-link.toZ));
          g.stroke();
        }
        // Restore the shared world-frame state the glyph pass expects
        // (dash + cap were only borrowed by the inference lines).
        g.setLineDash([]);
        g.lineCap = "butt";
      }
    }
  }
  for (const m of ctx.shipMarkers) {
    const role = m.userData.role as TeamRole | undefined;
    const firstT = m.userData.firstT as number | undefined;
    // Unobserved ships: enemies not shown; allies get a white glyph
    // outline at spawn — the game's "last known position" marker.
    if (t < (firstT ?? Infinity)) {
      if (role === "enemy") continue;
      const gx = zwx(m.userData.spawnX as number);
      const gz = zwz(-(m.userData.spawnZ as number));
      g.save();
      g.translate(gx, gz);
      g.rotate((m.userData.yaw as number ?? 0) - Math.PI / 2);
      drawShipGlyph(g, m.userData.type as string | undefined, 0, 0, 30, TEAM_COLOR.ally, {
        outline: true,
      });
      g.restore();
      continue;
    }
    const dead =
      (m.userData.deathTime as number | null) != null &&
      t >= (m.userData.deathTime as number);
    const cx = zwx(m.position.x);
    const cz = zwz(m.position.z);
    // Solid traced vector glyph (original HUD shape, crisp at any
    // zoom/rotation); sunk ships render greyed-out, live ships in
    // their team colour.
    const color = dead ? 0x8a97a5 : role ? TEAM_COLOR[role] : 0x9aa7b5;
    g.save();
    g.translate(cx, cz);
    g.rotate((m.userData.yaw as number ?? 0) - Math.PI / 2);
    drawShipGlyph(g, m.userData.type as string | undefined, 0, 0, dead ? 26 : 34, color);
    g.restore();
    // Submerged submarine: the 2D depth tag (the plan view's stand-in for
    // the 3D draft gauge — see minimapFx.drawDepthTag).
    if (isSubmergedSub(m.userData.type, m.position.y)) {
      drawDepthTag(g, cx, cz + 22, m.position.y);
    }
  }
  // Ship labels (the replay clip's HUD): player name over ship name in a
  // rounded dark pill above every OBSERVED marker. Drawn in the world
  // frame; exports run rotation 0, so the text sits upright there. Dead
  // ships keep their label but dim, mirroring the glyph's gray.
  if (o.shipLabels) {
    const byEntity = new Map<number, ShipLabel>();
    for (const l of ctx.shipLabels.value) {
      if (l.kind !== "plane") byEntity.set(l.entityId, l);
    }
    for (const m of ctx.shipMarkers) {
      const firstT = m.userData.firstT as number | undefined;
      if (t < (firstT ?? Infinity)) continue;
      const label = byEntity.get(m.userData.entityId as number);
      if (!label) continue;
      // A sunk ship keeps its greyed glyph but drops its card entirely
      // (the 2026-11-21 explicit ask — the glyph already names the wreck).
      if (
        (m.userData.deathTime as number | null) != null &&
        t >= (m.userData.deathTime as number)
      ) {
        continue;
      }
      const lx = zwx(m.position.x);
      const ly = zwz(m.position.z) - 20;
      const ink = label.role === "enemy"
          ? "rgba(255, 138, 138, 0.95)"
          : label.role === "self"
            ? "rgba(255, 255, 255, 0.95)"
            : "rgba(126, 226, 168, 0.95)";
      const clan = o.clanOf?.(label.name) ?? null;
      const nameLine = clan ? `[${clan}] ${label.name}` : label.name;
      const tier = o.romanTier?.(label.tier) ?? "";
      const shipLine = [tier, label.shipName].filter(Boolean).join(" ");
      // Card: a FIXED width so the HP bar reads as equal for everyone
      // (血量条众生平等) and a long nickname never stretches the bar —
      // both lines ellipsize into the constant box instead.
      const boxW = 92;
      const boxH = 40;
      const bx = Math.min(Math.max(2, lx - boxW / 2), zw - boxW - 2);
      const by = Math.min(Math.max(2, ly - boxH), zw - boxH - 2);
      g.fillStyle = "rgba(5, 8, 15, 0.62)";
      g.beginPath();
      g.roundRect(bx, by, boxW, boxH, 5);
      g.fill();
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.font = "700 11px ui-sans-serif, system-ui, sans-serif";
      g.fillStyle = ink;
      g.fillText(
        ellipsizeToWidth(g, nameLine, boxW - 8, "700 11px ui-sans-serif, system-ui, sans-serif"),
        bx + boxW / 2,
        by + 9,
      );
      g.font = "500 10px ui-sans-serif, system-ui, sans-serif";
      g.fillStyle = "rgba(226, 232, 240, 0.8)";
      g.fillText(
        ellipsizeToWidth(g, shipLine, boxW - 8, "500 10px ui-sans-serif, system-ui, sans-serif"),
        bx + boxW / 2,
        by + 22,
      );
      // The HP bar: full inner width, fraction-coloured.
      const barX = bx + 6;
      const barW = boxW - 12;
      const barY = by + boxH - 8;
      g.fillStyle = "rgba(148, 163, 184, 0.22)";
      g.fillRect(barX, barY, barW, 4);
      const hp = label.hp;
      const maxHp = label.maxHp;
      if (hp != null && maxHp != null && maxHp > 0) {
        const frac = Math.min(1, Math.max(0, hp / maxHp));
        const barInk =
          frac > 0.55 ? "74, 222, 128" : frac > 0.25 ? "251, 191, 36" : "248, 92, 92";
        g.fillStyle = `rgba(${barInk}, 0.95)`;
        g.fillRect(barX, barY, barW * frac, 4);
      }
    }
  }
  // Smoke screens — the same union-filled band as the thumb pass, at
  // the view window's scale (45 m radius through zwx/zwz's rect), so
  // zooming magnifies the band with the terrain. The countdown parks
  // once per cluster at the band's head puff and stays upright under
  // map rotation.
  const zpxPerM = zw / (vfull.maxX - vfull.minX || 1);
  const zrPx = Math.max(2, 45 * zpxPerM);
  for (const cl of ctx.smokeClusters) {
    if (t < cl.t0 || t > cl.endT) continue;
    // Same union fill as the thumb pass: one path, one fill, one alpha —
    // never a stack of circles (see the 3D film note in markerUpdate).
    g.beginPath();
    let any = false;
    for (const puff of cl.puffs) {
      if (t < puff.t0 || t > puff.endT) continue;
      g.moveTo(zwx(puff.x) + zrPx, zwz(-puff.z));
      g.arc(zwx(puff.x), zwz(-puff.z), zrPx, 0, Math.PI * 2);
      any = true;
    }
    if (!any) continue;
    g.fillStyle = `rgba(255,255,255,${SMOKE_FILM_ALPHA})`;
    g.fill();
    const head = cl.puffs.length > 0 ? cl.puffs[0] : null;
    if (!head) continue;
    g.font = "bold 12px sans-serif";
    g.textAlign = "center";
    g.textBaseline = "bottom";
    g.fillStyle = "rgba(255,255,255,0.95)";
    g.save();
    g.translate(zwx(head.x), zwz(-head.z));
    // Smoke timer text stays upright under map rotation.
    if (rotRad !== 0) g.rotate(-rotRad);
    g.fillText(`${Math.ceil(cl.endT - t)}s`, 0, -7);
    g.restore();
  }
  // Aircraft — one icon per formation (squadron centre). The pose is
  // the SAME eased pose the thumb pass advanced at this playhead
  // (planeSmoothPosAt's same-t cache), so the two canvases can never
  // disagree and no easing is applied twice per frame.
  {
    const drawn = new Set<number>();
    for (const trail of ctx.planeTrails) {
      const planeId = Math.floor(trail.id / 16);
      if (trail.id % 16 !== 0 || drawn.has(planeId)) continue;
      const samples = trail.samples;
      if (samples.length === 0) continue;
      // Same visibility window as the thumb pass (shared expiry).
      if (t < samples[0].time || t > planeTrailExpiry(
        samples[samples.length - 1].time,
        ctx.minimapTrailEnd.get(planeId),
      )) continue;
      // Same suppression as the thumbnail pass above: a returning wing has no
      // formation marker on the enlarged map (or in the exported clip board).
      if (planeReturningAt(ctx, trail, t)) continue;
      const s = planeSmoothPosAt(trail.id, samples, t, ctx.planeSmoothState);
      if (s == null) continue;
      drawn.add(planeId);
      g.save();
      g.translate(zwx(s.x), zwz(-s.z));
      // Aircraft icons stay upright on the minimap (counter-rotate
      // against the map frame when the rotate buttons are used).
      if (rotRad !== 0) g.rotate(-rotRad);
      drawSquadron(g, ctx, t, planeId, 0, 0, 22, o.followedCarrierId);
      g.restore();
    }
  }
  // In-flight torpedoes at the enlarged scale (inside the rotated
  // world frame so the run direction follows the map's orientation),
  // at the shared enlarged half-width — smaller than the old 8 px
  // wedges, which buried the fleets under a full salvo.
  drawTorpedoes(g, ctx, t, zwx, zwz, TORPEDO_TRI_PX_ENLARGED);
  drawDepthCharges(g, ctx, t, zwx, zwz, 3);
  drawStrikeZones(g, ctx, t, zwx, zwz);
  // AI fire-suggestion overlay (G4-b) — rings / dashed fire lines /
  // target reticles over the glyphs, through the same projection.
  drawDecisionSuggestions(g, ctx, t, zwx, zwz, rotRad, DECISION_TEAM_PROB_MIN);
  // AI movement-advice overlay (E18) — confidence arrows + hold marks,
  // same projection, inside the same rotated world frame.
  drawMovementAdvice(g, ctx, t, zwx, zwz);
  g.restore(); // world frame (rotation)
  // Grid coordinate labels live in the SCREEN frame: pinned to the
  // top / left edges, upright at any rotation — which strip a family
  // labels swaps with the map's orientation (see gridEdgeLabels).
  if (ctx.minimapShowGrid.value) {
    const colCenters: number[] = [];
    const rowCenters: number[] = [];
    for (let i = 0; i < MAP_GRID_COLUMNS; i++) {
      colCenters.push(
        zwx(full.minX + ((full.maxX - full.minX) * (i + 0.5)) / MAP_GRID_COLUMNS),
      );
      // Row 1 is the NORTHERNMOST band (+worldZ is up), so count the
      // row centres off maxZ — minZ-first would mirror 1–10 south.
      rowCenters.push(
        zwz(-(full.maxZ - ((full.maxZ - full.minZ) * (i + 0.5)) / MAP_GRID_COLUMNS)),
      );
    }
    const { top, left } = gridEdgeLabels(zw, colCenters, rowCenters, rotRad);
    for (const l of [...top, ...left]) {
      g.save();
      g.translate(l.x, l.y);
      // Clamped = its square is off-canvas (deep zoom); it names the
      // nearest square THAT way, so it steps back visually.
      g.globalAlpha = l.clamped ? 0.45 : 1;
      g.font = "600 11px ui-sans-serif, system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = l.y === 0 ? "top" : "middle";
      const w = g.measureText(l.text).width + 8;
      g.fillStyle = "rgba(5, 8, 15, 0.6)";
      g.beginPath();
      g.roundRect(
        l.x === 0 ? 1 : -w / 2,
        l.y === 0 ? 1 : -7,
        w,
        14,
        4,
      );
      g.fill();
      g.fillStyle = "rgba(226, 232, 240, 0.92)";
      g.fillText(l.text, l.x === 0 ? 1 + w / 2 : 0, l.y === 0 ? 2 : 0);
      g.restore();
    }
  }
}
