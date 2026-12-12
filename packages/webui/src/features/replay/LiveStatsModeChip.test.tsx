/**
 * Contract tests for the live stats-source chip (LiveStatsModeChip): its
 * trigger must be the STANDARD hikari HkTag face (2026-12-12 user
 * direction: the query surfaces' status pills leave AppTag for the plain
 * component) inside a bare wrapper button — never a hand-rolled pill (the
 * 显示列 chip used to restate HkTag-sm's anatomy 2.2 CSS px taller than
 * every pill beside it in the live head / post-battle toolbar,
 * 2026-11-16 review) and no AppTag overload classes anymore. The variant
 * is the neutral default at ALL times — the customized state speaks
 * through the label flip alone, never a green success face (2026-12-12
 * user direction "别整成绿色"); the wrapper div stays only as the
 * HkPopover anchor.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

import { initLocaleMessages, t } from "@/i18n";
import { DEFAULT_STATS_PREFS, statsPrefsState } from "@/stores/statsPrefs";
import LiveStatsModeChip from "./LiveStatsModeChip";

enableAutoUnmount(afterEach);

beforeAll(async () => {
  await initLocaleMessages();
});

beforeEach(() => {
  setActivePinia(createPinia());
  // The store reads this module-level ref directly, so reset it wholesale
  // (a column list left over by another case would flip the active face).
  statsPrefsState.value = {
    ...DEFAULT_STATS_PREFS,
    overlayColumns: DEFAULT_STATS_PREFS.overlayColumns.map((c) => ({ ...c })),
  };
});

describe("LiveStatsModeChip trigger face", () => {
  it("wraps the standard HkTag face in a bare button", () => {
    const wrapper = mount(LiveStatsModeChip);
    const btn = wrapper.find(".live-battle__mode-anchor button.live-battle__mode-btn");
    expect(btn.exists()).toBe(true);
    // The face is the PLAIN HkTag span: standard sm/default anatomy, no
    // AppTag overload classes left on it.
    const tag = btn.find("span.hk-tag");
    expect(tag.exists()).toBe(true);
    expect(tag.classes()).toContain("hk-tag-sm");
    expect(tag.classes()).toContain("hk-tag-default");
    expect(tag.classes().some((c) => c.startsWith("app-tag"))).toBe(false);
    // Resting face: the chip's own name as the label.
    expect(btn.text()).toContain(t("replay.live.statsSourceTitle"));
    expect(btn.attributes("aria-label")).toBe(t("replay.live.statsSourceTitle"));
  });

  it("still opens the shared column editor through the bare button", async () => {
    const wrapper = mount(LiveStatsModeChip);
    // The wrapper button is the popup's ONE opening path — the regression
    // guard for the click routing.
    await wrapper.find("button.live-battle__mode-btn").trigger("click");
    await vi.waitFor(() => {
      expect(document.body.querySelector(".overlay-columns")).toBeTruthy();
    });
  });

  it("keeps the neutral variant and flips the label once the columns leave their defaults", () => {
    statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
    const wrapper = mount(LiveStatsModeChip);
    const btn = wrapper.find(".live-battle__mode-anchor button.live-battle__mode-btn");
    const tag = btn.find("span.hk-tag");
    // The customized state NEVER wears the green success variant (2026-12-12
    // user direction "别整成绿色") — the chip stays neutral/default like
    // every pill beside it.
    expect(tag.classes()).toContain("hk-tag-default");
    expect(tag.classes()).not.toContain("hk-tag-success");
    // Customized, the chip names what it edits (显示列).
    expect(btn.text()).toContain(t("settings.overlayContent.columnsLabel"));
  });
});
