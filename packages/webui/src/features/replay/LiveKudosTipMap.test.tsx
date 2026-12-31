/** LiveKudosTipMap — renders the situation payload: the north-up real-map
 *  view with the 10x10 grid, one polyline per track colored by side, the
 *  own-ship marker and the nearest-enemy dot, and the real map art
 *  underneath when its URL resolved. A null plot renders nothing. */
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";

import type { TipPlot } from "./tipTracks";
import LiveKudosTipMap from "./LiveKudosTipMap";

const PLOT: TipPlot = {
  t: 100,
  marker: { x: 250, z: 750 },
  enemyMarker: { x: 400, z: 500 },
  tracks: [
    { entityId: 1, side: "self", points: [{ x: 100, z: 700 }, { x: 250, z: 750 }] },
    { entityId: 2, side: "ally", points: [{ x: 200, z: 200 }] },
    { entityId: 3, side: "enemy", points: [{ x: 400, z: 500 }, { x: 500, z: 520 }] },
  ],
  view: { minX: 0, maxX: 1000, minZ: 0, maxZ: 1000 },
  cell: "C3",
};

describe("LiveKudosTipMap", () => {
  it("renders the north-up viewBox, grid, side tracks and markers", () => {
    const w = mount(LiveKudosTipMap, {
      props: { plot: PLOT, art: "/models/maps/minimaps/x.webp" },
    });
    const svg = w.find("svg");
    expect(svg.exists()).toBe(true);
    // North up: the z range is y-negated in the viewBox.
    expect(svg.attributes("viewBox")).toBe("0 -1000 1000 1000");
    // 9 vertical + 9 horizontal grid lines.
    expect(w.findAll(".live-kudos__tipmap-grid")).toHaveLength(18);
    expect(w.find(".live-kudos__tipmap-track--self").attributes("points")).toBe("100,-700 250,-750");
    expect(w.findAll(".live-kudos__tipmap-track--ally")).toHaveLength(1);
    expect(w.findAll(".live-kudos__tipmap-track--enemy")).toHaveLength(1);
    expect(w.find(".live-kudos__tipmap-marker-dot").attributes("cy")).toBe("-750");
    expect(w.find(".live-kudos__tipmap-enemy").attributes("cx")).toBe("400");
    // The real map art rides underneath when its URL resolved.
    expect(w.find(".live-kudos__tipmap-art").attributes("href")).toBe(
      "/models/maps/minimaps/x.webp",
    );
  });

  it("renders nothing without a plot or on a degenerate view", () => {
    expect(mount(LiveKudosTipMap, { props: { plot: null, art: null } }).find("svg").exists()).toBe(
      false,
    );
    const empty = mount(LiveKudosTipMap, {
      props: { plot: { ...PLOT, view: { minX: 0, maxX: 0, minZ: 0, maxZ: 0 } }, art: null },
    });
    expect(empty.find("svg").exists()).toBe(false);
  });
});