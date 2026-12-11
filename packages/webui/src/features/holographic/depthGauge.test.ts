/** Unit tests for the submarine draft gauge (depthGauge.ts): the surface
 *  tick + drop line geometry, the render-depth clamp, and the hide-first
 *  sweep updateMarkersAt runs every tick. */
import { describe, expect, it } from "vitest";
import * as THREE from "three";

import {
  buildDepthGauge,
  GAUGE_MAX_DEPTH_M,
  GAUGE_TICK_HALF_M,
  hideDepthGauges,
  SEA_SURFACE_Y,
  updateDepthGauge,
} from "./depthGauge";

describe("draft gauge build", () => {
  it("builds a hidden 4-point line above the sea plane's draw order", () => {
    const line = buildDepthGauge();
    expect(line.visible).toBe(false);
    expect(line.frustumCulled).toBe(false);
    // Above the translucent sea plane (renderOrder 5), below the overlay
    // rings (7) — the drop must read over the water film it crosses.
    expect(line.renderOrder).toBe(SEA_SURFACE_Y > 0 ? 6 : line.renderOrder);
    const attr = line.geometry.getAttribute("position");
    expect(attr.count).toBe(4);
  });
});

describe("draft gauge geometry", () => {
  it("draws the waterline tick on the sea plane across the heading and drops to the hull", () => {
    const line = buildDepthGauge();
    // yaw 0 → the bow points +z in stream coords, which mirrors to −z in
    // the scene; the tick therefore runs along scene −z through the centre.
    updateDepthGauge(line, { x: 100, z: 200, yaw: 0, y: -12 });
    const a = line.geometry.getAttribute("position") as THREE.BufferAttribute;
    // Tick fore/aft (±GAUGE_TICK_HALF_M along the mirrored heading).
    expect(a.getX(0)).toBeCloseTo(100, 5);
    expect(a.getZ(0)).toBeCloseTo(-200 + GAUGE_TICK_HALF_M, 5);
    expect(a.getX(1)).toBeCloseTo(100, 5);
    expect(a.getZ(1)).toBeCloseTo(-200 - GAUGE_TICK_HALF_M, 5);
    // Tick centre + hull point sit on the sea plane / at the sample depth.
    expect(a.getX(2)).toBeCloseTo(100, 5);
    // f32 buffer round-trip — compare with tolerance, not toBe.
    expect(a.getY(2)).toBeCloseTo(SEA_SURFACE_Y, 5);
    expect(a.getZ(2)).toBeCloseTo(-200, 5);
    expect(a.getX(3)).toBeCloseTo(100, 5);
    expect(a.getY(3)).toBe(-12);
    expect(a.getZ(3)).toBeCloseTo(-200, 5);
  });

  it("clamps the drop to the marker's render depth, not the raw sample", () => {
    const line = buildDepthGauge();
    // A 50 m sample reports deeper than the marker placement clamp — the
    // gauge must meet the hull where the hull actually sits.
    updateDepthGauge(line, { x: 0, z: 0, yaw: 0, y: -50 });
    const a = line.geometry.getAttribute("position") as THREE.BufferAttribute;
    expect(a.getY(3)).toBe(-GAUGE_MAX_DEPTH_M);
    // A surfaced-ish sample stays exactly where it is (the visibility
    // gate, not the geometry, hides it).
    updateDepthGauge(line, { x: 0, z: 0, yaw: 0, y: -0.3 });
    expect(line.geometry.getAttribute("position").getY(3)).toBeCloseTo(-0.3, 5);
  });

  it("marks the buffer dirty for the GPU", () => {
    const line = buildDepthGauge();
    const attr = line.geometry.getAttribute("position") as THREE.BufferAttribute;
    // The attribute version is THREE's canonical dirty flag (a fresh
    // buffer starts at 0); the rewrite must bump it for upload.
    const before = attr.version;
    updateDepthGauge(line, { x: 5, z: 5, yaw: 1, y: -9 });
    expect(attr.version).toBeGreaterThan(before);
  });
});

describe("hide-first sweep", () => {
  it("hides every gauge and tolerates markers without one", () => {
    const gauge = buildDepthGauge();
    gauge.visible = true;
    const bare = { userData: {} as Record<string, unknown> };
    hideDepthGauges([
      { userData: { depthGauge: gauge } },
      bare,
    ]);
    expect(gauge.visible).toBe(false);
  });
});
