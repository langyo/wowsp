/**
 * Submarine draft gauge — the vertical leader line from the sea surface
 * down to a submerged hull, with a short waterline tick at the 0 m
 * reference: the same read a surface ship's draft marks give, drawn
 * DOWNWARD because the submarine sits below the plane (user request,
 * 2026-12-11: the dive readout belongs at the ship, not above the
 * playback bar).
 *
 * The gauge is SCENE-LEVEL geometry (like the recorder aim line), not a
 * marker child: the export god view re-scales markers up to 40×, and a
 * child line would inflate with them. Buffers are rewritten per playhead
 * tick (setXYZ + needsUpdate) exactly like the aim line; visibility is
 * fully owned by updateMarkersAt — every tick first hides every gauge,
 * then the ship loop re-shows one only while its submarine is observed,
 * alive and actually submerged, so no early-exit branch can strand one.
 *
 * The meters readout itself stays on the floating HoloLabel card (the
 * compact "N m" chip beside the HP bar) — it already follows the ship.
 */
import * as THREE from "three";

/** The translucent sea plane's render height (mapTerrain.ts) — terminate
 *  the gauge on it so the line never pokes through the visible surface. */
export const SEA_SURFACE_Y = 0.6;

/** Half-length of the waterline tick at the surface end (metres — the
 *  scene's unit is 1:1). A submarine hull is ~60–110 m, so an 18 m
 *  waterline reads clearly without dominating it. */
export const GAUGE_TICK_HALF_M = 9;

/** The per-tick marker depth clamp (markerUpdate's rule): render depth
 *  never exceeds 35 m even when a sample reports deeper — the gauge
 *  meets the hull where the hull actually sits. */
export const GAUGE_MAX_DEPTH_M = 35;

/** One gauge: a 4-point polyline [waterline-fore, waterline-aft,
 *  waterline-centre (the 0 m reference on the sea plane), hull point].
 *  Registered in ctx.trajectoryLines by the builder, so clearActors
 *  removes + disposes it with the rest of the trace pool (the pool's
 *  TrajectoryOverlay contract wants exactly one material — the concrete
 *  LineBasicMaterial generic satisfies it without a cast). */
export function buildDepthGauge(): THREE.Line<
  THREE.BufferGeometry,
  THREE.LineBasicMaterial
> {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(4 * 3), 3),
  );
  const mat = new THREE.LineBasicMaterial({
    color: 0x7dd3fc,
    transparent: true,
    opacity: 0.6,
    // The drop crosses the translucent sea plane and passes under hulls —
    // it must read from any angle, exactly like the overlay rings.
    depthWrite: false,
    depthTest: false,
  });
  const line = new THREE.Line(geom, mat);
  // Above the sea plane (renderOrder 5), below the cap/ward rings (7).
  line.renderOrder = 6;
  line.frustumCulled = false; // the position buffer is rewritten per tick
  line.visible = false;
  return line;
}

/** Rewrite one gauge for a position sample (stream coordinates: x, z
 *  world-metres with z mirrored into the scene's −z, y altitude
 *  ≤ 0 submerged, yaw the stream heading where the bow direction is
 *  (sin yaw, cos yaw)). The waterline tick lies across the hull's
 *  heading on the sea plane; the drop meets the clamped hull point. */
export function updateDepthGauge(
  line: THREE.Line,
  s: { x: number; z: number; yaw: number; y: number },
): void {
  const attr = line.geometry.getAttribute("position") as THREE.BufferAttribute;
  const depthY = Math.max(-GAUGE_MAX_DEPTH_M, Math.min(0, s.y));
  const hx = Math.sin(s.yaw);
  const hz = -Math.cos(s.yaw); // scene z mirrors stream z
  const cz = -s.z;
  attr.setXYZ(0, s.x - hx * GAUGE_TICK_HALF_M, SEA_SURFACE_Y, cz - hz * GAUGE_TICK_HALF_M);
  attr.setXYZ(1, s.x + hx * GAUGE_TICK_HALF_M, SEA_SURFACE_Y, cz + hz * GAUGE_TICK_HALF_M);
  attr.setXYZ(2, s.x, SEA_SURFACE_Y, cz);
  attr.setXYZ(3, s.x, depthY, cz);
  attr.needsUpdate = true;
}

/** Hide every gauge (the per-tick default — the ship loop re-shows the
 *  submerged ones). Guarded on visible so the common tick costs nothing. */
export function hideDepthGauges(
  markers: { userData: Record<string, unknown> }[],
): void {
  for (const m of markers) {
    const g = m.userData.depthGauge as THREE.Line | undefined;
    if (g && g.visible) g.visible = false;
  }
}
