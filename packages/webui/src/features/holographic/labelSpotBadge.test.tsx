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
 *    longer clips it — while the HP row DOES clip, so a wide readout cannot
 *    paint past the plaque the root clipping used to protect.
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
  return { w, mark: w.find(".holo-label__spot"), secs: w.find(".holo-label__spot-secs") };
}

/** The compiled HoloLabel.scss, newline-normalized. */
const css = compile(resolve("../holo/src/HoloLabel.scss"), { style: "expanded" })
  .css.replace(/\r\n/g, "\n");

/** The body of one top-level rule (`.holo-label { … }`,
 *  `.holo-label__spot { … }`) — everything between its opening brace and the
 *  closing brace at column 0. The assertion fails loudly when the rule is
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
 *  check that must span several nested blocks (the ellipsis budget moved
 *  from the root box onto its text lines; see the clip test below). */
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

  it("hangs off the card's right edge (compiled rule contract)", () => {
    const spotRule = ruleBody(".holo-label__spot {");
    expect(spotRule).toContain("position: absolute");
    expect(spotRule).toContain("left: 100%");
    // The countdown chip rides the mark's lower-right corner.
    const secsRule = ruleBody(".holo-label__spot-secs {");
    expect(secsRule).toContain("position: absolute");
    expect(secsRule).toContain("top: 100%");
  });

  it("lets the overhanging badge survive: the root no longer clips", () => {
    // The root block runs from its opening brace to the first nested rule
    // (&--hidden); no overflow rule may appear in it — an overhanging badge
    // would be clipped away with the card.
    const root = scss.slice(
      scss.indexOf(".holo-label {"),
      scss.indexOf("&--hidden"),
    );
    expect(root).not.toContain("overflow");
    // The clipping budget lives on the text lines instead.
    expect(ruleBody(".holo-label__ship {")).toContain("overflow: hidden");
    // ...and the HP row keeps its own clip, so a wide readout cannot paint
    // past the plaque now that the root does not stop it.
    expect(ruleBody(".holo-label__hp {")).toContain("overflow: hidden");
  });
});
