/** Contract: the /live page's post-battle kudos dock sits over the bottom
 *  of the page BODY — centred on the body's content, a step above its
 *  bottom edge, clickable on the card alone. The body is the dock's
 *  containing block (not the viewport, not the panel): the panel clips its
 *  overflow and owns a stacking context, so a dock placed inside it would
 *  be cut off and buried. The dock's left/right insets are pinned to the
 *  two tab panels' own body insets, which is what keeps the card's centre
 *  equal to the body content's centre under either tab. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/** Comments stripped: the prose in these sheets deliberately NAMES the
 *  rules it explains, so both comment forms go before matching. */
const strip = (rel: string) =>
  readFileSync(join(process.cwd(), "src", rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

const dock = strip("features/replay/LiveBattleKudos.scss");
const page = strip("views/replay/LiveView.scss");
const roster = strip("features/replay/LiveBattlePanel.scss");
const self = strip("features/replay/LiveSelfPanel.scss");

/** `block`'s OWN declarations: the text from its opening brace to the
 *  matching close, nested rules counted for the brace balance but left out
 *  of the result. Throws when the rule is gone, so a rename fails its test
 *  by name. */
function ownBody(block: string, source: string): string {
  const rule = new RegExp(`(?:^|[\\s}])(?:${block})\\s*\\{`).exec(source);
  if (!rule) throw new Error(`rule ${block} missing`);
  let depth = 1;
  let body = "";
  for (let i = rule.index! + rule[0].length; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return body;
    }
    if (depth === 1) body += ch;
  }
  throw new Error(`rule ${block} unterminated`);
}

/** The value `prop` carries in `block`'s own body. Throws when the
 *  declaration is gone, so a removed line fails its test by name. */
function decl(block: string, source: string, prop: string): string {
  const d = new RegExp(`(?:^|;)\\s*${prop}:\\s*([^;]+);`).exec(`\n${ownBody(block, source)}`);
  if (!d) throw new Error(`${prop} missing in ${block}`);
  return d[1]!.trim();
}

/** A rem length as a number ("1.5rem" → 1.5). */
const rem = (v: string) => Number.parseFloat(v);

describe("LiveBattleKudos dock geometry", () => {
  it("makes the page body the dock's containing block", () => {
    expect(decl("&__body", page, "position")).toBe("relative");
  });

  it("anchors the dock to the body's bottom edge with a gap, centring the card", () => {
    expect(decl(".live-kudos", dock, "position")).toBe("absolute");
    expect(decl(".live-kudos", dock, "justify-content")).toBe("center");
    // "Distance from the bottom": a positive length, not zero, not auto.
    const bottom = decl(".live-kudos", dock, "bottom");
    expect(bottom).toMatch(/^[\d.]+rem$/);
    expect(rem(bottom)).toBeGreaterThan(0);
  });

  it("spans the card across the dock row's full content width", () => {
    // MUT:full-width — the card reads as part of the page, not a floating
    // pill: it fills the dock row, whose insets already match the panels'
    // body insets.
    expect(decl("&__card", dock, "width")).toBe("100%");
  });

  it("anchors the representative piggy at the card's left edge", () => {
    expect(decl("&__piggy", dock, "flex-shrink")).toBe("0");
    const width = decl("&__piggy", dock, "width");
    expect(width).toMatch(/^[\d.]+rem$/);
    expect(rem(width)).toBeGreaterThan(0);
  });

  it("matches the dock's insets to both tab panels' body insets", () => {
    // The roster panel pads its root left and nothing right; both bodies
    // pad their inner wrapper right and nothing left — so the body content
    // box is exactly [1rem, width − 1.5rem] under either tab.
    const panelPadding = decl(".live-battle", roster, "padding").split(/\s+/);
    const rosterInner = decl("&__matrix__inner", roster, "padding").split(/\s+/);
    const selfInner = decl("&__body__inner", self, "padding").split(/\s+/);
    expect(panelPadding.slice(1)).toEqual(["0", "0", panelPadding[0]]);
    expect(rosterInner[0]).toBe("0");
    expect(selfInner[0]).toBe("0");

    expect(decl(".live-kudos", dock, "left")).toBe(panelPadding[3]);
    expect(decl(".live-kudos", dock, "right")).toBe(rosterInner[1]);
    expect(selfInner.slice(0, 3)).toEqual(rosterInner.slice(0, 3));
  });

  it("lets the pointer through the dock row and onto the card alone", () => {
    expect(decl(".live-kudos", dock, "pointer-events")).toBe("none");
    expect(decl("&__card", dock, "pointer-events")).toBe("auto");
  });
});
