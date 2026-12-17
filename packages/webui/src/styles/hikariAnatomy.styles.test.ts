// @vitest-environment node
/**
 * Contract: styles/hikari-anatomy.scss — the host's secondary customization
 * of hikari's published component anatomy (glyph-vs-label optical
 * centering, the compact padding rungs, the menu-item optical retune).
 *
 * The defect class: hikari centers glyph boxes with flex, but label INK
 * hangs below its box center at compact sizes (font-metric baseline
 * placement; measured on this app's stack — Edge/WebView2 + DirectWrite +
 * Microsoft YaHei, 4x headless supersampling): +0.44px on .hk-btn-xs,
 * +0.29px on .hk-tag sm/md, +0.43px for the status pill's dot, and
 * +0.90px on menu-item rows where hikari's own --hk-menu-item-optical
 * (+0.5px label-down default) compounds the hang. The host sheet shifts
 * the glyph seats (buttons/tags/pill) or retunes the published token
 * (menu rows) so the pair reads centered; the values ride the
 * --app-*-optical tokens.
 *
 * Three things can silently break the fix, and this file pins each:
 *
 *   1. A hikari bump changes the anatomy the overrides assume — the
 *      icon-only square's padding: 0 (our :not guards), the collapse
 *      faces our glyph guard names, the tag shorthand our body-prefixed
 *      longhand must beat, the label mixin's token binding we retune.
 *   2. Upstream registers a NEW row family in _menu-item.scss's sheet-
 *      context lists — the optical retune must cover it (the divider is
 *      exempt: it labels nothing).
 *   3. The composition order drifts — hikari-anatomy.scss must load with
 *      the foundation (before theme/surfaces), and the sheet must stay
 *      free of the filter-chip (audited: normal line-height, no hang).
 *
 * Static like the house style tests (hikariModalMotion,
 * hikariScrollContract): the sheets compile, the selectors and
 * declarations are asserted inside their own rules.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compile } from "sass";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = dirname(HERE);
const req = createRequire(import.meta.url);

/** Our override sheet, compiled exactly as the app ships it. */
const css = compile(join(HERE, "hikari-anatomy.scss")).css.replace(/\r\n/g, "\n");

/** The installed hikari sheets the overrides are written against. */
const btnSheet = readFileSync(
  req.resolve("@celestia-island/hikari/components/HkButton.scss"),
  "utf8",
).replace(/\r\n/g, "\n");
const tagSheet = readFileSync(
  req.resolve("@celestia-island/hikari/components/HkTag.scss"),
  "utf8",
).replace(/\r\n/g, "\n");
const menuItemSheet = readFileSync(
  req.resolve("@celestia-island/hikari/components/_menu-item.scss"),
  "utf8",
).replace(/\r\n/g, "\n");

/** Whitespace-tolerant regex source for a selector string: escapes regex
 *  metacharacters, then lets any whitespace run match. */
function selectorRx(selector: string): RegExp {
  const source = selector
    .replace(/[.*+?${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s*");
  return new RegExp(source + "\\s*\\{");
}

/** Body of the first rule whose selector matches `selector`
 *  (whitespace-insensitive), never a prefix — declarations are asserted
 *  INSIDE their rule, the house scoping for style contracts. */
function ruleBody(sheet: string, selector: string): string | null {
  const m = selectorRx(selector).exec(sheet);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = sheet.indexOf("}", open);
  return close < 0 ? null : sheet.slice(open + 1, close);
}

/** Every rule as {selector, body} via brace matching — flat sheets only,
 *  which is what these are. */
function rules(sheetInput: string): { selector: string; body: string }[] {
  // Loud comments can carry prose with braces (this sheet's own "{13}" glyph
  // sizes, upstream's ".hk-modal-content" prose) — strip them first.
  const sheet = sheetInput.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: { selector: string; body: string }[] = [];
  let i = 0;
  while (i < sheet.length) {
    const open = sheet.indexOf("{", i);
    if (open < 0) break;
    const close = sheet.indexOf("}", open);
    if (close < 0) break;
    const start = Math.max(sheet.lastIndexOf("}", open), sheet.lastIndexOf("{", open - 1));
    out.push({
      selector: sheet.slice(start + 1, open).trim(),
      body: sheet.slice(open + 1, close),
    });
    i = close + 1;
  }
  return out;
}

/** Class names registered for the menu-item row grammar: the selector
 *  groups that feed @include item-sheet-tokens in the installed sheet's
 *  sheet-context lists (the text between the context block's own brace
 *  and the registered list's brace — contexts never appear). */
function registeredRowClasses(sheetInput: string): string[] {
  // Loud comments mention class names in prose (".hk-modal-content") — strip
  // them before scanning the registration preludes.
  const sheet = sheetInput.replace(/\/\*[\s\S]*?\*\//g, "");
  const classes = new Set<string>();
  for (const m of sheet.matchAll(/([^{}]+)\{\s*@include item-sheet-tokens\s*;/g)) {
    for (const c of m[1].matchAll(/\.([A-Za-z][\w-]*)/g)) classes.add(c[1]);
  }
  return [...classes].sort();
}

describe("hikari-anatomy host overrides", () => {
  it("compiles and declares the measured optical tokens", () => {
    expect(css).not.toBe("");
    const tokens = ruleBody(css, ":root") ?? "";
    expect(tokens).toContain("--app-btn-glyph-optical: 0.5px");
    expect(tokens).toContain("--app-tag-glyph-optical: 0.25px");
    expect(tokens).toContain("--app-status-dot-optical: 0.5px");
  });

  it("shifts the button glyph seats, excluding the icon-only and collapse faces", () => {
    const glyphRules = rules(css).filter((r) => r.body.includes("var(--app-btn-glyph-optical)"));
    expect(glyphRules).toHaveLength(1);
    const selector = glyphRules[0].selector;
    for (const seat of ["> svg", ".hk-btn-icon", ".hk-btn-suffix"]) {
      expect(selector).toContain(seat);
    }
    // The exclusion guards: a lone glyph must stay box-centered.
    expect(selector).toContain(":not(.hk-btn-icon-only)");
    for (const bp of ["sm", "md", "lg", "xl"]) {
      expect(selector).toContain(`:not(.hk-btn-label-collapse-${bp})`);
    }
  });
  it("widens the xs inline padding with the icon-only guard kept", () => {
    const body = ruleBody(css, ".hk-btn-xs:not(.hk-btn-icon-only)");
    expect(body).not.toBeNull();
    expect(body).toContain("padding-inline: var(--space-12)");
    // The face the guard protects — when upstream drops it, the :not()
    // guard is dead weight and this contract must be revisited.
    const iconOnly = ruleBody(btnSheet, ".hk-btn-icon-only");
    expect(iconOnly).not.toBeNull();
    expect(iconOnly).toContain("padding: 0");
  });

  it("shifts the tag glyph seats and widens the tag rungs", () => {
    const seats = ruleBody(css, ".hk-tag .hk-tag-icon, .hk-tag > svg");
    expect(seats).not.toBeNull();
    expect(seats).toContain("translate: 0 var(--app-tag-glyph-optical)");
    expect(ruleBody(css, "body .hk-tag")).toContain("padding-inline: var(--space-10)");
    expect(ruleBody(css, "body .hk-tag-sm")).toContain("padding-inline: var(--space-8)");
    // The shorthands our body-prefixed longhands must beat: HkTag.scss
    // ships them at (0,1,0) and the view chunks load it later, so the
    // body prefix is load-bearing — do not 'simplify' it away.
    expect(ruleBody(tagSheet, ".hk-tag")).toContain("padding: var(--space-2, 2px) var(--space-8, 8px)");
    expect(ruleBody(tagSheet, ".hk-tag-sm")).toContain("padding: 1px var(--space-6, 6px)");
  });

  it("shifts the status pill dot against its label", () => {
    const body = ruleBody(css, ".hk-status-pill .hk-status-pill-dot");
    expect(body).not.toBeNull();
    expect(body).toContain("translate: 0 var(--app-status-dot-optical)");
  });

  it("retunes the menu-item optical token on every registered row family", () => {
    // The mechanism must still be the published one.
    const labelMixin = menuItemSheet.slice(
      menuItemSheet.indexOf("@mixin label"),
      menuItemSheet.indexOf("@mixin divider"),
    );
    expect(labelMixin).toContain("top: var(--hk-menu-item-optical)");

    // Our override covers every label-bearing registered row (+ the nav
    // row, which carries the tokens via the mixin outside the lists).
    const covered = new Set(
      [...css.matchAll(/body \.([A-Za-z][\w-]*)/g)].map((m) => m[1]),
    );
    for (const row of registeredRowClasses(menuItemSheet)) {
      if (row === "hk-menu-divider") continue; // separator, labels nothing
      expect(covered.has(row), `optical retune covers .${row}`).toBe(true);
    }
    expect(covered.has("hk-nav-item")).toBe(true);

    const menuRule = rules(css).find((r) => r.body.includes("--hk-menu-item-optical"));
    expect(menuRule?.body).toContain("--hk-menu-item-optical: -0.5px");
  });

  it("stays out of the audited families and rides the foundation load slot", () => {
    // The filter chip was audited (normal line-height, ink aligned:
    // measured -0.25px centroid, 0 extent) — no rule here, and the
    // contract fails if one drifts in.
    expect(css).not.toContain("hk-filter-chip");

    // Composition: the anatomy sheet rides the hikari foundation slot in
    // main.ts, before the theme/surfaces layers that read the same tokens.
    const main = readFileSync(join(SRC, "main.ts"), "utf8");
    const atAnatomy = main.indexOf('"@/styles/hikari.scss"');
    const atTheme = main.indexOf('"@/theme/theme.scss"');
    expect(atAnatomy).toBeGreaterThan(-1);
    expect(atTheme).toBeGreaterThan(atAnatomy);
  });
});