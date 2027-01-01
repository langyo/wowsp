/**
 * tipMapPainter — geometry invariants over a RECORDED canvas context:
 * the terrain drawImage only fires when art is passed (a fitted local
 * box must never stretch real terrain over itself — the caller gates
 * that, the painter just obeys), the 10x10 grid is ONE stroked path of
 * 18 segments, every ship gets one glyph pose (translate +
 * rotate(yaw - PI/2)) plus one bow chevron (translate + rotate(yaw) +
 * a 2-segment stroke), and the flagged own-ship ring plus the
 * nearest-enemy ring land at their recorded poses. A degenerate view
 * paints nothing.
 */
import { describe, expect, it } from "vitest";

import { paintTipMap, type TipMapColors } from "./tipMapPainter";
import type { TipPlot, TipTrack } from "./tipTracks";

interface Op {
  kind: string;
  args: unknown[];
}

function fakeCanvas() {
  const ops: Op[] = [];
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    lineCap: "",
    lineJoin: "",
    beginPath: () => ops.push({ kind: "beginPath", args: [] }),
    closePath: () => ops.push({ kind: "closePath", args: [] }),
    moveTo: (...args: unknown[]) => ops.push({ kind: "moveTo", args }),
    lineTo: (...args: unknown[]) => ops.push({ kind: "lineTo", args }),
    fill: () => ops.push({ kind: "fill", args: [] }),
    stroke: () => ops.push({ kind: "stroke", args: [] }),
    arc: (...args: unknown[]) => ops.push({ kind: "arc", args }),
    fillRect: (...args: unknown[]) => ops.push({ kind: "fillRect", args }),
    clearRect: (...args: unknown[]) => ops.push({ kind: "clearRect", args }),
    drawImage: (...args: unknown[]) => ops.push({ kind: "drawImage", args }),
    save: () => ops.push({ kind: "save", args: [] }),
    restore: () => ops.push({ kind: "restore", args: [] }),
    translate: (...args: unknown[]) => ops.push({ kind: "translate", args }),
    rotate: (...args: unknown[]) => ops.push({ kind: "rotate", args }),
    setTransform: (...args: unknown[]) => ops.push({ kind: "setTransform", args }),
  } as unknown as CanvasRenderingContext2D;
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
  } as unknown as HTMLCanvasElement;
  return { canvas, ops };
}

const COLORS: TipMapColors = {
  accent: "rgb(245, 180, 54)",
  ally: "rgb(74, 222, 128)",
  enemy: "rgb(204, 51, 51)",
  unknown: "rgb(154, 167, 181)",
  sea: "rgb(18, 26, 42)",
  grid: "rgba(255, 255, 255, 0.08)",
};

function track(entityId: number, side: TipTrack["side"], type: string, pts: { x: number; z: number; yaw: number }[]): TipTrack {
  return { entityId, side, type, points: pts };
}

const PLOT: TipPlot = {
  t: 100,
  marker: { x: 250, z: 750, yaw: Math.PI / 2 },
  enemyMarker: { x: 400, z: 500, yaw: 0 },
  tracks: [
    track(1, "self", "AirCarrier", [
      { x: 100, z: 700, yaw: 0 },
      { x: 250, z: 750, yaw: Math.PI / 2 },
    ]),
    track(2, "ally", "Destroyer", [{ x: 200, z: 200, yaw: 0 }]),
    track(3, "enemy", "Cruiser", [
      { x: 400, z: 500, yaw: 0 },
      { x: 500, z: 520, yaw: 1.2 },
    ]),
  ],
  view: { minX: 0, maxX: 1000, minZ: 0, maxZ: 1000 },
  cell: "C3",
};

/** [beginPath … stroke] batches, in paint order. */
function strokeBatches(ops: Op[]): Op[][] {
  const batches: Op[][] = [];
  let cur: Op[] | null = null;
  for (const o of ops) {
    if (o.kind === "beginPath") {
      cur = [o];
      continue;
    }
    if (cur != null) {
      cur.push(o);
      if (o.kind === "stroke") {
        batches.push(cur);
        cur = null;
      }
    }
  }
  return batches;
}

describe("paintTipMap", () => {
  it("paints terrain only when art is passed, and the 10x10 grid", () => {
    const withArt = fakeCanvas();
    paintTipMap(withArt.canvas, 160, PLOT, {} as HTMLImageElement, COLORS);
    expect(withArt.ops.filter((o) => o.kind === "drawImage")).toHaveLength(1);
    const grid = strokeBatches(withArt.ops)[0]!;
    // 9 vertical + 9 horizontal segments in ONE stroked path.
    expect(grid.filter((o) => o.kind === "moveTo")).toHaveLength(18);
    expect(grid.filter((o) => o.kind === "lineTo")).toHaveLength(18);

    const noArt = fakeCanvas();
    paintTipMap(noArt.canvas, 160, PLOT, null, COLORS);
    expect(noArt.ops.filter((o) => o.kind === "drawImage")).toHaveLength(0);
    expect(noArt.ops.some((o) => o.kind === "fillRect")).toBe(true);
  });

  it("poses every ship glyph and bow chevron from its yaw", () => {
    const { canvas, ops } = fakeCanvas();
    paintTipMap(canvas, 160, PLOT, null, COLORS);
    // Per ship: one translate+rotate for the glyph pose, one for the
    // chevron parked ahead of the bow.
    expect(ops.filter((o) => o.kind === "translate")).toHaveLength(6);
    const rotates = ops.filter((o) => o.kind === "rotate").map((o) => o.args[0] as number);
    expect(rotates).toHaveLength(6);
    // The self glyph at yaw PI/2: rotate(yaw - PI/2) = 0 (glyph north).
    expect(rotates).toContainEqual(0);
    // The self chevron: rotate(yaw) — pointing along the heading.
    expect(rotates).toContainEqual(Math.PI / 2);
    // The enemy glyph at yaw 1.2.
    expect(rotates).toContainEqual(1.2 - Math.PI / 2);
    // Bow chevrons: one 2-segment stroked path per ship.
    const batches = strokeBatches(ops).filter(
      (b) => b.filter((o) => o.kind === "lineTo").length === 2,
    );
    expect(batches).toHaveLength(3);
  });

  it("marks the flagged own pose with halo, ring and dot, and rings the enemy", () => {
    const { canvas, ops } = fakeCanvas();
    paintTipMap(canvas, 160, PLOT, null, COLORS);
    const arcs = ops.filter((o) => o.kind === "arc").map((o) => o.args);
    // Enemy snapshot: one hollow ring. Own pose: halo + ring + dot = 3.
    expect(arcs).toHaveLength(4);
    // Paint order: the enemy ring first, then the own halo/ring/dot —
    // all centred on the pose projected into the square view.
    expect(arcs[0]![0]).toBeCloseTo(400 * (160 / 1000));
    expect(arcs[1]![0]).toBeCloseTo(250 * (160 / 1000));
    expect(arcs[1]![1]).toBeCloseTo((1000 - 750) * (160 / 1000));
    expect(arcs[2]![0]).toBeCloseTo(arcs[1]![0] as number);
    expect(arcs[3]![0]).toBeCloseTo(arcs[1]![0] as number);
  });

  it("clears the glass on a null plot (painter-level contract)", () => {
    const { canvas, ops } = fakeCanvas();
    paintTipMap(canvas, 160, PLOT, null, COLORS); // a valid paint first
    const afterValid = ops.length;
    paintTipMap(canvas, 160, null, null, COLORS); // null plot = wipe only
    const fresh = ops.slice(afterValid);
    expect(fresh.some((o) => o.kind === "clearRect")).toBe(true);
    expect(fresh.some((o) => o.kind === "stroke" || o.kind === "fill" || o.kind === "drawImage")).toBe(false);
  });

  it("clears the glass on a degenerate view (no stale pixels)", () => {
    const { canvas, ops } = fakeCanvas();
    paintTipMap(canvas, 160, PLOT, null, COLORS); // a valid paint first
    const afterValid = ops.length;
    // The SAME canvas repainted with a degenerate view: everything is
    // wiped (identity-transform clearRect) and nothing else is drawn.
    paintTipMap(
      canvas,
      160,
      { ...PLOT, view: { minX: 0, maxX: 0, minZ: 0, maxZ: 0 } },
      null,
      COLORS,
    );
    const fresh = ops.slice(afterValid);
    expect(fresh.some((o) => o.kind === "clearRect")).toBe(true);
    expect(fresh.some((o) => o.kind === "stroke" || o.kind === "fill")).toBe(false);
  });

  it("letterboxes a non-square view instead of stretching it", () => {
    const { canvas, ops } = fakeCanvas();
    // View 1000x500 (wide): k = 160/1000 = 0.16, oy = (160-80)/2 = 40.
    // The ship sits at a NON-midpoint (z=100) so the letterboxed
    // projection (oy + 400*0.16 = 104) can never be confused with the
    // anisotropic one (((500-100)/500)*160 = 128).
    paintTipMap(
      canvas,
      160,
      {
        ...PLOT,
        view: { minX: 0, maxX: 1000, minZ: 0, maxZ: 500 },
        tracks: [track(1, "self", "AirCarrier", [{ x: 250, z: 100, yaw: 0 }])],
        marker: { x: 250, z: 100, yaw: 0 },
        enemyMarker: null,
      },
      { 0: "art", 1: 0, 2: 40, 3: 40, length: 4 } as unknown as HTMLImageElement,
      COLORS,
    );
    const draw = ops.find((o) => o.kind === "drawImage")!;
    // Terrain letterboxed too: full width, half height, centred.
    expect(draw.args.slice(1)).toEqual([0, 40, 160, 80]);
    // The glyph AND its flagged-position ring share the one projection.
    const translate = ops.find((o) => o.kind === "translate")!;
    expect(translate.args[0]).toBeCloseTo(40);
    expect(translate.args[1]).toBeCloseTo(104);
    const arc = ops.find((o) => o.kind === "arc")!;
    expect(arc.args[0]).toBeCloseTo(40);
    expect(arc.args[1]).toBeCloseTo(104);
  });
});