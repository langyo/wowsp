/**
 * One AI tip's situation map (失误复盘态势图) — the card's three-up mini
 * canvases, painted by tipMapPainter through the replay renderer's own
 * 2D facilities: the game's map art as terrain (real-bounds views only),
 * the 10x10 game grid, last-minute motion tracks, and each ship drawn as
 * the SAME traced HUD class glyph the 2D minimap paints — rotated to its
 * yaw, a small chevron at the bow pointing along the heading. The own
 * ship's flagged pose gets the accent ring; the nearest-enemy snapshot a
 * hollow ring. A null plot renders nothing (the a11y live region carries
 * the same facts as text).
 */
import { defineComponent, onMounted, onUnmounted, PropType, ref, watch } from "vue";

import { paintTipMap } from "./tipMapPainter";
import type { TipPlot } from "./tipTracks";

export default defineComponent({
  name: "LiveKudosTipMap",
  props: {
    plot: { type: Object as PropType<TipPlot | null>, default: null },
    art: { type: String as PropType<string | null>, default: null },
  },
  setup(props) {
    const cvs = ref<HTMLCanvasElement | null>(null);
    /** The decoded map art — repainted only after the image lands. */
    const artImg = ref<HTMLImageElement | null>(null);

    const paint = (): void => {
      const el = cvs.value;
      if (!el) return;
      const css = el.clientWidth > 0 ? el.clientWidth : 160;
      // Resolve the tier accent + team palette from the card's theme
      // variables (the canvas cannot inherit them the way CSS does).
      const style = window.getComputedStyle(el);
      const cssColor = (name: string): string | undefined => {
        const raw = style.getPropertyValue(name).trim();
        return raw ? `rgb(${raw.split(/\s+/).join(", ")})` : undefined;
      };
      // A null plot reaches the painter too: it clears the glass so a
      // stale situation never lingers while the next battle settles.
      paintTipMap(el, css, props.plot, artImg.value, {
        accent: cssColor("--kudos-accent"),
        ally: cssColor("--color-success"),
        enemy: cssColor("--color-error"),
        unknown: cssColor("--color-muted"),
      });
    };

    watch(
      () => props.art,
      (url) => {
        if (!url) {
          artImg.value = null;
          return;
        }
        const img = new Image();
        // Canvas-clean load — the same guarantee loadMapMinimapImage
        // maintains (the pack origin would taint drawImage targets).
        img.crossOrigin = "anonymous";
        img.onload = () => {
          // Decode token: a slow decode for a PREVIOUS url must never
          // overwrite the current one's art.
          if (props.art === url) artImg.value = img;
        };
        img.src = url;
      },
      { immediate: true },
    );
    onMounted(paint); // props.plot is fixed at mount — the watch only
    // covers LATER changes (art decode landing, a new plot).
    watch([() => props.plot, artImg], paint, { flush: "post" });
    // Repaint on window resizes (the canvas is CSS-sized; a stale backing
    // store would blur). Theme switches are rare mid-battle and the map
    // art is theme-independent by design — skipped on purpose.
    window.addEventListener("resize", paint);
    onUnmounted(() => window.removeEventListener("resize", paint));
    // HEAD-ONLY when there is no plot: the tip card collapses to its one
    // line instead of reserving a blank square (the docs' head-only rule).
    return () =>
      props.plot ? (
        <canvas ref={cvs} class="live-kudos__tipmap" aria-hidden="true" />
      ) : null;
  },
});