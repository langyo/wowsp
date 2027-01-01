/**
 * Tip map painter (失误复盘态势图绘制) — paints one situation card's
 * canvas with the replay renderer's OWN 2D facilities: the game's map
 * art as the terrain layer (when the baked bounds give a real viewport),
 * the 10x10 game grid on top, every rostered ship's last-minute motion
 * track, and the ships themselves drawn through `drawShipGlyph` — the
 * SAME traced HUD class glyph the 2D minimap paints, rotated to the
 * hull's yaw, each bow carrying a small heading arrow. The own ship's
 * flagged position gets the accent ring; the nearest-enemy snapshot a
 * hollow outline.
 *
 * Pure canvas — no Vue, no i18n. Colors come in as a plain record so
 * tests can pin geometry without a DOM; the component resolves the app's
 * theme variables at paint time.
 */
import { drawShipGlyph } from "@wowsp/holo";
import { TEAM_COLOR, type TeamRole } from "@/features/holographic/teamColors";
import type { TipPlot, TipTrack } from "./tipTracks";

/** Theme-resolved palette (css color strings). */
export interface TipMapColors {
  accent: string;
  ally: string;
  enemy: string;
  unknown: string;
  sea: string;
  grid: string;
}

/** Fallback palette — matches the dark card look; the component passes
 *  the theme-resolved accent at paint time. */
const FALLBACK: TipMapColors = {
  accent: "#f5b436",
  ally: "#4ade80",
  enemy: "#cc3333",
  unknown: "#9aa7b5",
  sea: "#121a2a",
  grid: "rgba(255, 255, 255, 0.08)",
};

function sideColor(side: TipTrack["side"], c: TipMapColors): string {
  return side === "self" ? c.accent : side === "ally" ? c.ally : side === "enemy" ? c.enemy : c.unknown;
}

/** Paint `plot` into `canvas` at `css` logical px (square). `art` is the
 *  game's own minimap bitmap — the caller only passes it when the plot's
 *  view is the REAL map rectangle (a fitted local box must never stretch
 *  real terrain over itself). */
export function paintTipMap(
  canvas: HTMLCanvasElement,
  css: number,
  plot: TipPlot | null,
  art: HTMLImageElement | null,
  colors?: Partial<TipMapColors>,
): void {
  const c: TipMapColors = {
    accent: colors?.accent ?? FALLBACK.accent,
    ally: colors?.ally ?? FALLBACK.ally,
    enemy: colors?.enemy ?? FALLBACK.enemy,
    unknown: colors?.unknown ?? FALLBACK.unknown,
    sea: colors?.sea ?? FALLBACK.sea,
    grid: colors?.grid ?? FALLBACK.grid,
  };
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  // Clear FIRST, under the IDENTITY transform over the full backing
  // store: a degenerate view, or a null plot on an ALREADY-PAINTED canvas,
  // must never leave the previous situation stale on the glass.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!plot) return;
  const { minX, maxX, minZ, maxZ } = plot.view;
  const w = maxX - minX;
  const h = maxZ - minZ;
  if (!(w > 0) || !(h > 0)) return;
  // ONE uniform scale + letterbox centering: a fitted box whose aspect is
  // not 1:1 (unknown maps) must never stretch the world anisotropically —
  // the extra axis letterboxes, the same meet semantics the replay
  // minimap's SVG predecessor had.
  const dpr = Math.min(3, Math.max(1, (globalThis.devicePixelRatio as number | undefined) || 1));
  const px = Math.round(css * dpr);
  if (canvas.width !== px) canvas.width = px;
  if (canvas.height !== px) canvas.height = px;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const k = css / Math.max(w, h);
  const ox = (css - w * k) / 2;
  const oy = (css - h * k) / 2;
  // North up: canvas y grows downward, world z northward.
  const wx = (x: number): number => ox + (x - minX) * k;
  const wz = (z: number): number => oy + (maxZ - z) * k;

  // Terrain: the game's own map bitmap, exactly as the replay minimap
  // paints it (never theme-tinted — it is a photo, not a surface).
  ctx.fillStyle = c.sea;
  ctx.fillRect(0, 0, css, css);
  if (art) ctx.drawImage(art, ox, oy, w * k, h * k);

  // The 10x10 game grid.
  ctx.strokeStyle = c.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < 10; i++) {
    const f = i / 10;
    ctx.moveTo(css * f, 0);
    ctx.lineTo(css * f, css);
    ctx.moveTo(0, css * f);
    ctx.lineTo(css, css * f);
  }
  ctx.stroke();

  // Motion tracks: one polyline per ship, thicker for the recorder.
  for (const tr of plot.tracks) {
    if (tr.points.length === 0) continue;
    ctx.strokeStyle = sideColor(tr.side, c);
    ctx.lineWidth = tr.side === "self" ? 2.4 : 1.7;
    ctx.globalAlpha = tr.side === "self" ? 1 : 0.85;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(wx(tr.points[0]!.x), wz(tr.points[0]!.z));
    for (let i = 1; i < tr.points.length; i++) {
      ctx.lineTo(wx(tr.points[i]!.x), wz(tr.points[i]!.z));
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Ships at their window-end pose: the replay renderer's class glyph,
  // rotated to the hull's yaw (rotation 0 = north, glyph pointy end
  // faces +x at rest — rotate(yaw - PI/2), the same convention as the
  // 2D minimap), sized self 13 / others 11 like the minimap painter.
  const glyph = (tr: TipTrack): { x: number; y: number; yaw: number; size: number; color: string } | null => {
    const last = tr.points[tr.points.length - 1];
    if (!last) return null;
    return {
      x: wx(last.x),
      y: wz(last.z),
      yaw: last.yaw,
      size: tr.side === "self" ? 13 : 11,
      // The GLYPH wears the replay renderer's own TEAM_COLOR tint (white
      // recorder / green ally / red enemy) — renderer-faithful, independent
      // of the card theme. Unknown sides grey like the map's fallback.
      color:
        "#" + (TEAM_COLOR[tr.side as TeamRole] ?? 0x9aa7b5).toString(16).padStart(6, "0"),
    };
  };
  for (const tr of plot.tracks) {
    const g = glyph(tr);
    if (!g) continue;
    ctx.save();
    ctx.translate(g.x, g.y);
    ctx.rotate(g.yaw - Math.PI / 2);
    drawShipGlyph(ctx, tr.type, 0, 0, g.size, g.color);
    ctx.restore();
    // The bow arrow: a small chevron parked ahead of the bow, pointing
    // along the heading — the direction indicator the card's tracks need
    // (the glyph alone reads static at this size).
    const bow = g.size * 0.72 + 4;
    ctx.save();
    ctx.translate(g.x + Math.sin(g.yaw) * bow, g.y - Math.cos(g.yaw) * bow);
    ctx.rotate(g.yaw);
    ctx.strokeStyle = sideColor(tr.side, c);
    ctx.lineWidth = tr.side === "self" ? 2 : 1.5;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-3, 4);
    ctx.lineTo(0, -3);
    ctx.lineTo(3, 4);
    ctx.stroke();
    ctx.restore();
  }

  // The nearest-enemy snapshot: a hollow ring around THAT ship's glyph.
  if (plot.enemyMarker) {
    ctx.strokeStyle = c.enemy;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(wx(plot.enemyMarker.x), wz(plot.enemyMarker.z), 9, 0, Math.PI * 2);
    ctx.stroke();
  }

  // The own ship's problem-position marker (the flagged moment's pose):
  // a soft halo, the accent ring and a solid center dot — three reads so
  // the flagged spot survives map-art clutter and small card sizes (the
  // 2027-01-01 screenshot report: a bare 10px ring disappeared).
  if (plot.marker) {
    const mx = wx(plot.marker.x);
    const my = wz(plot.marker.z);
    ctx.globalAlpha = 0.32;
    ctx.strokeStyle = c.accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(mx, my, 17, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = c.accent;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(mx, my, 12, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = c.accent;
    ctx.beginPath();
    ctx.arc(mx, my, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
}
