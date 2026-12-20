/**
 * Source-level layout contracts for the settings row grammar (2026-12-20).
 *
 * These pin the declarations the normal vitest gate can see; the real
 * browser geometry (wrapped control flush right, 9rem card floors, merged
 * calibration chips clear of the edit button, drag auto-scroll) is asserted
 * by scripts/e2e/test_settings_controls.py. Keep the two layers in step:
 * a mutation that removes any pinned declaration here must fail this suite
 * even when the dispatch-only Playwright lane has not run.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf-8");

/** The exact declaration block for one selector (comments stripped). */
const ruleBlock = (source: string, selector: string): string => {
  const start = source.indexOf(selector);
  if (start < 0) throw new Error(`selector not found: ${selector}`);
  const end = source.indexOf("}", start);
  if (end < 0) throw new Error(`unterminated rule: ${selector}`);
  return source
    .slice(start, end + 1)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
};

const statsScss = read("../stats/StatsPrefsControls.scss");
const chatScss = read("./chat/chat-settings.scss");
const columnsScss = read("./OverlayColumnsEditor.scss");
const calibrationScss = read("./sections/OverlayCalibrationSection.scss");

describe("settings row grammar", () => {
  it("wraps at the base row and gives the text lane a readable floor", () => {
    expect(statsScss).toMatch(/&__row\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(statsScss).toMatch(/&__row-text\s*\{[^}]*flex:\s*1\s+1\s+16rem/);
    expect(statsScss).toMatch(/&__row-text\s*\{[^}]*min-width:\s*min\(12rem,\s*100%\)/);
  });

  it("keeps segmented strips from shrinking without overriding local control lanes", () => {
    expect(statsScss).toMatch(/&__row\s*>\s*\.hk-tabs\s*\{[^}]*flex-shrink:\s*0/);
    expect(statsScss).toMatch(/&__row\s*>\s*\.hk-tabs\s*\{[^}]*max-width:\s*100%/);
    // The generic lane rule owns ONLY the flush-right margin; local flex and
    // max-width declarations (chat summary cap, numeric shrink floor) stay
    // in force instead of being silently overridden by higher specificity.
    const start = statsScss.indexOf("&__row > :not(");
    const end = statsScss.indexOf("&__row > .hk-tabs");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const generic = statsScss
      .slice(start, end)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(generic).toContain("margin-inline-start: auto");
    expect(generic).not.toMatch(/flex-shrink|max-width|margin-left/);
    // The chat rows that share this grammar keep their own contracts.
    expect(chatScss).toMatch(/\.chat-settings__value\s*\{[^}]*max-width:\s*60%/);
    expect(chatScss).toMatch(/\.hk-number-input\.chat-settings__number\s*\{[^}]*flex:\s*0\s+1\s+7rem/);
  });
});

describe("bounded column strip", () => {
  it("keeps the 9rem card floor, scroller growth and touch panning", () => {
    const itemRule = ruleBlock(
      columnsScss,
      '.overlay-columns__track .hk-draggable-list[data-axis="horizontal"] .hk-draggable-list-item',
    );
    expect(itemRule).toMatch(/min-width:\s*9rem/);
    expect(itemRule).toMatch(/flex:\s*1\s+0\s+auto/);
    expect(itemRule).toMatch(/touch-action:\s*pan-x\s+pan-y/);
    const trackRule = ruleBlock(
      columnsScss,
      '.overlay-columns__track .hk-draggable-list[data-axis="horizontal"] {',
    );
    expect(trackRule).toMatch(/width:\s*max-content/);
    expect(trackRule).toMatch(/min-width:\s*100%/);
  });
});

describe("calibration readout row", () => {
  it("reserves the edit gutter and takes the edit button out of the tag flow", () => {
    const classRule = ruleBlock(calibrationScss, "&__class {");
    expect(classRule).toContain("position: relative");
    expect(classRule).toContain("min-height: 1.75rem");
    expect(classRule).toContain("padding-inline-end: calc(");
    expect(ruleBlock(calibrationScss, "&__field {")).toContain("flex: 0 0 auto");
    const editRule = ruleBlock(calibrationScss, "&__edit {");
    expect(editRule).toContain("position: absolute");
    expect(editRule).toContain("inset-inline-end: 0");
  });
});
