/**
 * Contract: the mod hub's status banners keep their leading icon at its
 * own size.
 *
 * hikari's reset gives every svg `max-width: 100%`. On a flex item that
 * voids the automatic minimum size, so an icon sharing the banner row with
 * a message long enough to wrap takes its share of the row's shrink: the
 * tree-version advisory (five wrapped lines in the 320px roster) drew its
 * 16px triangle about 3.5px wide — a dot beside the text (the owner's
 * screenshot complaint, 2026-12-07). Short messages never overflow the row,
 * which is why only the wrapping banner showed it. The banner's own rule
 * pins the icon unshrinkable (`flex: none`, the idiom this sheet's other
 * icon rows already carry); the reset itself is hikari's to change.
 *
 * Assertions run on the raw sheet with both comment forms stripped — the
 * prose names the rule it explains, so a comment must never satisfy one.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const sheet = readFileSync(
  join(process.cwd(), "src", "views", "ResourcesView.scss"),
  "utf8",
)
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

describe("the install plan's file ledger", () => {
  it("lets long mono paths wrap inside the phone-width card", () => {
    // The table is the standard HkTable now, so the rule must reach the
    // LIBRARY's cell class — the hand-rolled `td` selector it replaced
    // matches nothing and silently drops the wrap (a phone-width card then
    // pushes past the sheet edge: mono paths have no break opportunities of
    // their own).
    // MUT:plan-ledger-wrap-selector — retargeting the rule at `td` (the
    // pre-migration selector) reddens this.
    const ledger = sheet.match(/\.plan-card__files\s+\.hk-table-cell\s*\{([^}]*)\}/);
    expect(ledger, "the .plan-card__files .hk-table-cell rule must exist").toBeTruthy();
    expect(ledger![1]).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

describe("mod hub status-banner icon", () => {
  it("keeps the leading icon unshrinkable beside a wrapping message", () => {
    // One nesting level deep: the banner block holds its modifier blocks.
    const banner = sheet.match(
      /\.resources-banner\s*\{(?:[^{}]|\{[^{}]*\})*\}/,
    );
    expect(banner, "the .resources-banner block must exist").toBeTruthy();
    expect(banner![0]).toMatch(/> svg\s*\{[^}]*flex:\s*none;/);
  });
});
