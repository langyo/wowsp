/**
 * One AI tip's situation map (失误复盘态势图) — the card's three-up mini
 * minimaps. Draws the REAL game map rectangle when the baked bounds know
 * it (the game's own minimap art underneath, the 10x10 grid on top, north
 * up), every rostered ship's last-minute track, the own ship's position
 * at the flagged moment (the ring-and-dot marker) and the nearest-enemy
 * snapshot (the small hollow dot). Pure display: the a11y live region
 * already carries the same facts as text.
 *
 * All strokes use non-scaling widths — the viewBox is world meters, so a
 * plain stroke-width would vanish at map scale.
 */
import { defineComponent, type PropType } from "vue";

import type { TipPlot } from "./tipTracks";

export default defineComponent({
  name: "LiveKudosTipMap",
  props: {
    plot: { type: Object as PropType<TipPlot | null>, default: null },
    art: { type: String as PropType<string | null>, default: null },
  },
  setup(props) {
    return () => {
      const plot = props.plot;
      if (!plot) return null;
      const { minX, maxX, minZ, maxZ } = plot.view;
      const w = maxX - minX;
      const h = maxZ - minZ;
      if (!(w > 0) || !(h > 0)) return null;
      const top = -maxZ; // north up: SVG y grows downward, world z northward
      const markerR = Math.max(w, h) * 0.028;
      const gridAt: number[] = [];
      for (let i = 1; i < 10; i++) gridAt.push(i / 10);
      return (
        <svg
          class="live-kudos__tipmap"
          viewBox={`${minX} ${top} ${w} ${h}`}
          preserveAspectRatio="xMidYMid meet"
          aria-hidden="true"
        >
          <rect x={minX} y={top} width={w} height={h} class="live-kudos__tipmap-sea" />
          {props.art ? (
            <image
              href={props.art}
              x={minX}
              y={top}
              width={w}
              height={h}
              preserveAspectRatio="none"
              class="live-kudos__tipmap-art"
            />
          ) : null}
          {gridAt.map((f) => (
            <g key={f}>
              <line x1={minX + w * f} y1={top} x2={minX + w * f} y2={top + h} class="live-kudos__tipmap-grid" />
              <line x1={minX} y1={top + h * f} x2={minX + w} y2={top + h * f} class="live-kudos__tipmap-grid" />
            </g>
          ))}
          {plot.tracks.map((tr) => (
            <polyline
              key={tr.entityId}
              class={`live-kudos__tipmap-track live-kudos__tipmap-track--${tr.side}`}
              points={tr.points.map((p) => `${p.x},${-p.z}`).join(" ")}
            />
          ))}
          {plot.enemyMarker ? (
            <circle cx={plot.enemyMarker.x} cy={-plot.enemyMarker.z} r={markerR * 0.7} class="live-kudos__tipmap-enemy" />
          ) : null}
          {plot.marker ? (
            <g class="live-kudos__tipmap-marker">
              <circle cx={plot.marker.x} cy={-plot.marker.z} r={markerR} class="live-kudos__tipmap-marker-ring" />
              <circle cx={plot.marker.x} cy={-plot.marker.z} r={markerR * 0.42} class="live-kudos__tipmap-marker-dot" />
            </g>
          ) : null}
        </svg>
      );
    };
  },
});