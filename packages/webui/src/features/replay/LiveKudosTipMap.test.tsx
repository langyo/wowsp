/** LiveKudosTipMap — the canvas mount: the element always exists, the
 *  painter is skipped without a plot (a null plot must not touch the
 *  backing store), and with a plot the canvas is sized and handed to
 *  paintTipMap (the geometry assertions live in tipMapPainter.test.ts,
 *  against a recorded context — happy-dom has no 2D context to inspect
 *  here). */
import { describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { mount } from "@vue/test-utils";

import type { TipPlot } from "./tipTracks";
import LiveKudosTipMap from "./LiveKudosTipMap";

vi.mock("./tipMapPainter", () => ({
  paintTipMap: vi.fn(),
}));

import { paintTipMap } from "./tipMapPainter";
const paintMock = vi.mocked(paintTipMap);

const PLOT: TipPlot = {
  t: 100,
  marker: { x: 250, z: 750, yaw: 0 },
  enemyMarker: { x: 400, z: 500, yaw: 0 },
  tracks: [],
  view: { minX: 0, maxX: 1000, minZ: 0, maxZ: 1000 },
  cell: "C3",
};

describe("LiveKudosTipMap", () => {
  it("mounts the canvas and hands it to the painter", async () => {
    const w = mount(LiveKudosTipMap, { props: { plot: PLOT, art: null } });
    // The paint watch runs in the post-flush queue.
    await nextTick();
    expect(w.find("canvas").exists()).toBe(true);
    expect(paintMock).toHaveBeenCalled();
    const [canvas, css, plot] = paintMock.mock.calls[0]!;
    expect(css).toBeGreaterThan(0);
    expect(plot).toBe(PLOT);
    void canvas;
  });

  it("renders head-only without a plot (no reserved blank square)", () => {
    paintMock.mockClear();
    const w = mount(LiveKudosTipMap, { props: { plot: null, art: null } });
    // HEAD-ONLY: without a plot the component renders nothing at all —
    // the tip card collapses to its one line, no reserved blank square.
    expect(w.find("canvas").exists()).toBe(false);
    expect(paintMock).not.toHaveBeenCalled();
  });

  it("repaints once the art image decodes", async () => {
    class FakeImage {
      onload: (() => void) | null = null;
      crossOrigin = "";
      private _src = "";
      get src(): string {
        return this._src;
      }
      set src(v: string) {
        this._src = v;
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage as unknown as typeof Image);
    try {
      const w = mount(LiveKudosTipMap, { props: { plot: PLOT, art: null } });
      await nextTick();
      const callsAfterMount = paintMock.mock.calls.length;
      // The art URL arrives late (async decode): the decode landing must
      // trigger the repaint pass with the decoded image element.
      await w.setProps({ art: "/models/maps/minimaps/x.webp" });
      await nextTick();
      await nextTick();
      expect(paintMock.mock.calls.length).toBeGreaterThan(callsAfterMount);
      const lastCall = paintMock.mock.calls[paintMock.mock.calls.length - 1]!;
      expect(lastCall[3]).not.toBeNull(); // the decoded art element
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
