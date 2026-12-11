/**
 * Tests for the floating ship label's 点亮 badge — the yellow exclamation
 * mark pinned to the card's right edge, with the 灭点 countdown under its
 * lower-right corner for an ACTIVE sighting.
 *
 * The badge's DOM lives in the shared `@wowsp/holo` HoloLabel the app's map
 * renders — the holo package has no test runner of its own, so its rendering
 * contract is pinned here, from the webui side, with a real mount.
 *
 * Contract (user spec, 2026-12-11):
 *
 *  - `spotted` renders the mark; a host that never sets it (the marketing
 *    sandbox, a dark enemy) renders nothing;
 *  - `spotRemain` adds the seconds chip, and only then — a passively
 *    observed enemy keeps the bare mark;
 *  - the mark carries the host's localized wording as its hover / a11y text;
 *  - the mark hangs OUTSIDE the card's right edge and the card root no
 *    longer clips it (the stylesheet contract the app depends on).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";

import { HoloLabel, type HoloLabelData } from "@wowsp/holo";
import { formatSpotRemain } from "./spotting";

const BASE: HoloLabelData = {
  key: 1,
  x: 0,
  y: 0,
  role: "enemy",
  name: "p01",
  shipName: "Ship",
  hp: 6_000,
  maxHp: 10_000,
};

function badge(label: Partial<HoloLabelData>) {
  const w = mount(HoloLabel, {
    props: { label: { ...BASE, ...label }, spotRemainText: formatSpotRemain },
  });
  return { w, mark: w.find(".holo-label__spot"), secs: w.find(".holo-label__spot-secs") };
}

/** HoloLabel.scss with comments stripped (the prose deliberately names the
 *  selectors and the geometry it pins). vitest runs with packages/webui as
 *  its cwd, the same base the other *.styles tests read from. */
const scss = readFileSync(
  join(process.cwd(), "..", "holo", "src", "HoloLabel.scss"),
  "utf8",
)
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

describe("HoloLabel 点亮 badge", () => {
  it("renders nothing for a ship that is not lit", () => {
    const { mark } = badge({});
    expect(mark.exists()).toBe(false);
  });

  it("renders the bare mark for a passive sighting", () => {
    const { mark, secs } = badge({ spotted: true });
    expect(mark.exists()).toBe(true);
    expect(mark.text()).toBe("!");
    expect(secs.exists()).toBe(false);
  });

  it("prints the 灭点 countdown for an active sighting", () => {
    const { mark, secs } = badge({ spotted: true, spotRemain: 18.2 });
    expect(mark.exists()).toBe(true);
    expect(secs.text()).toBe("19");
  });

  it("carries the host's localized wording as hover / a11y text", () => {
    const { mark } = badge({ spotted: true, spotText: "已点亮 · 灭点 18 s" });
    expect(mark.attributes("title")).toBe("已点亮 · 灭点 18 s");
    expect(mark.attributes("aria-label")).toBe("已点亮 · 灭点 18 s");
  });

  it("hangs off the card's right edge and survives the root's clip rules", () => {
    const block = scss.slice(scss.indexOf(".holo-label__spot"));
    const spotRule = block.slice(0, block.indexOf("}"));
    expect(spotRule).toContain("position: absolute");
    expect(spotRule).toContain("left: 100%");
    // The root must NOT clip: an overhanging badge would be cut away with it
    // (the text lines carry the ellipsis budget instead).
    const root = scss.slice(scss.indexOf(".holo-label {"), scss.indexOf("&--hidden"));
    expect(root).not.toContain("overflow: hidden");
  });
});
