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
    const generic = statsScss.slice(start, end);
    expect(generic).toContain("margin-inline-start: auto");
    expect(generic).not.toMatch(/flex-shrink|max-width|margin-left/);
    // The chat rows that share this grammar keep their own contracts.
    expect(chatScss).toMatch(/\.chat-settings__value\s*\{[^}]*max-width:\s*60%/);
    expect(chatScss).toMatch(/\.hk-number-input\.chat-settings__number\s*\{[^}]*flex:\s*0\s+1\s+7rem/);
  });
});

describe("bounded column strip", () => {
  it("keeps the 9rem card floor, scroller growth and touch panning", () => {
    const itemRule = columnsScss.slice(
      columnsScss.indexOf('.overlay-columns__track .hk-draggable-list[data-axis="horizontal"] .hk-draggable-list-item'),
    );
    expect(itemRule).toMatch(/min-width:\s*9rem/);
    expect(itemRule).toMatch(/flex:\s*1\s+0\s+auto/);
    expect(itemRule).toMatch(/touch-action:\s*pan-x/);
    const trackRule = columnsScss.slice(
      columnsScss.indexOf('.overlay-columns__track .hk-draggable-list[data-axis="horizontal"] {'),
    );
    expect(trackRule).toMatch(/width:\s*max-content/);
    expect(trackRule).toMatch(/min-width:\s*100%/);
  });
});

describe("calibration readout row", () => {
  it("reserves the edit gutter and takes the edit button out of the tag flow", () => {
    const classRule = calibrationScss.slice(calibrationScss.indexOf("&__class {"));
    expect(classRule).toMatch(/^&__class \{[^}]*position:\s*relative/);
    expect(classRule).toMatch(/^&__class \{[^}]*min-height:\s*1\.75rem/);
    expect(classRule).toMatch(/^&__class \{[^}]*padding-inline-end:\s*calc\(/);
    const fieldRule = calibrationScss.slice(calibrationScss.indexOf("&__field {"));
    expect(fieldRule).toMatch(/^&__field \{[^}]*flex:\s*0\s+0\s+auto/);
    const editRule = calibrationScss.slice(calibrationScss.indexOf("&__edit {"));
    expect(editRule).toMatch(/^&__edit \{[^}]*position:\s*absolute/);
    expect(editRule).toMatch(/^&__edit \{[^}]*inset-inline-end:\s*0/);
  });
});