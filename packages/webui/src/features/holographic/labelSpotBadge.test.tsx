/**
 * Tests for the floating ship label's 点亮 badge — a yellow exclamation
 * GLYPH inline right of the ship name, with the 灭点 countdown ("Ns")
 * following it for an ACTIVE sighting.
 *
 * The badge's DOM lives in the shared `@wowsp/holo` HoloLabel the app's map
 * renders — the holo package has no test runner of its own, so its rendering
 * contract is pinned here, from the webui side, with a real mount.
 *
 * Contract (user spec, 2026-12-11 #2):
 *
 *  - `spotted` renders the mark INSIDE the ship line, after the ship name;
 *    a host that never sets it (the marketing sandbox, a dark enemy) renders
 *    nothing;
 *  - `spotRemain` adds the "Ns" countdown, and only then — a passively
 *    observed enemy keeps the bare mark;
 *  - the glyph is YELLOW INK, not a yellow chip: no background, and the
 *    label root keeps its original clipping (nothing overhangs anymore);
 *  - the mark carries the host's localized wording as its hover / a11y text.
 *
 * Stylesheet assertions run against the COMPILED sheet (sass, the same
 * convention as HolographicMap.hudBlockWidth.styles.test.ts): authoring
 * nesting cannot hide a declaration from a rule-scoped assertion.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { compile } from "sass";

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
  return { w, ship: w.find(".holo-label__ship"), mark: w.find(".holo-label__spot"), secs: w.find(".holo-label__spot-secs") };
}

/** The compiled HoloLabel.scss, newline-normalized. */
const css = compile(resolve("../holo/src/HoloLabel.scss"), { style: "expanded" })
  .css.replace(/\r\n/g, "\n");

/** The body of one top-level rule — everything between its opening brace and
 *  the closing brace at column 0. The assertion fails loudly when the rule is
 *  missing, so a renamed selector cannot silently void the contract. */
function ruleBody(name: string): string {
  const at = css.indexOf(name);
  expect(at, name + " exists in the compiled sheet").toBeGreaterThan(-1);
  const open = css.indexOf("{", at);
  const close = css.indexOf("\n}", open);
  expect(close, name + " closes").toBeGreaterThan(open);
  return css.slice(open + 1, close);
}

/** HoloLabel.scss source with comments stripped — kept for the ROOT-level
 *  check that must span several nested blocks. */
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

  it("sits in the ship line, right of the ship name", () => {
    const { ship, mark } = badge({ spotted: true });
    expect(mark.exists()).toBe(true);
    // The badge is the ship line's LAST child: icon / tier / name, then it.
    const kids = ship.element.children;
    expect(kids[kids.length - 1].classList.contains("holo-label__spot")).toBe(true);
  });

  it("renders the bare mark for a passive sighting", () => {
    const { mark, secs } = badge({ spotted: true });
    expect(mark.exists()).toBe(true);
    expect(secs.exists()).toBe(false);
  });

  it("prints the 灭点 countdown as Ns for an active sighting", () => {
    const { secs } = badge({ spotted: true, spotRemain: 18.2 });
    expect(secs.text()).toBe("19s");
  });

  it("carries the host's localized wording as hover / a11y text", () => {
    const { mark } = badge({ spotted: true, spotText: "已点亮 · 灭点 18 s" });
    expect(mark.attributes("title")).toBe("已点亮 · 灭点 18 s");
    expect(mark.attributes("aria-label")).toBe("已点亮 · 灭点 18 s");
  });

  it("is yellow INK without a chip, inline in the clipped card", () => {
    const spotRule = ruleBody(".holo-label__spot {");
    // The glyph itself is the state carrier: yellow ink, no background fill.
    expect(spotRule).toContain("color: #f5c518");
    expect(spotRule).not.toContain("background");
    expect(spotRule).not.toContain("position: absolute");
    // The countdown follows in the label's mono register, also yellow ink.
    const secsRule = ruleBody(".holo-label__spot-secs {");
    expect(secsRule).toContain("font-family");
    expect(secsRule).toContain("color: #f0c93c");
    // The root box clips again — nothing overhangs the card, so the original
    // readout protection is intact.
    const root = scss.slice(
      scss.indexOf(".holo-label {"),
      scss.indexOf("&--hidden"),
    );
    expect(root).toContain("overflow: hidden");
  });
});
