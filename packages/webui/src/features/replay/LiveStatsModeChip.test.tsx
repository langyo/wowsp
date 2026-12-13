/**
 * Contract tests for the live stats-source chip (LiveStatsModeChip): its
 * trigger must be the STANDARD hikari ghost HkButton at the xs rung
 * (2026-12-13 user direction: every clickable affordance in the query
 * surfaces is a normal-volume button — the sm-HkTag-inside-a-bare-button
 * face from the 2026-12-12 pass retired with that wave; the hand-rolled
 * pill before it restated HkTag-sm's anatomy 2.2 CSS px taller than every
 * pill beside it in the live head / post-battle toolbar, 2026-11-16
 * review). No tag face and no AppTag overload classes ride the trigger
 * anymore. The button is NEVER green — the customized state speaks
 * through the label flip alone (2026-12-12 user direction "别整成绿色");
 * the wrapper div stays only as the HkPopover anchor.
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
  it("renders the trigger as the standard ghost xs HkButton in the anchor", () => {
    const wrapper = mount(LiveStatsModeChip);
    // The ghost xs button IS the trigger: the hikari button's own anatomy
    // (hk-btn + variant + size classes), normal volume (2026-12-13 user
    // direction), never a tag face in a bare wrapper.
    const btn = wrapper.find(".live-battle__mode-anchor button.hk-btn");
    expect(btn.exists()).toBe(true);
    expect(btn.classes()).toContain("hk-btn-ghost");
    expect(btn.classes()).toContain("hk-btn-xs");
    // NO tag face rides the trigger anymore — no hk-tag span, no AppTag
    // overload classes anywhere in it.
    expect(btn.find("span.hk-tag").exists()).toBe(false);
    expect(btn.classes().some((c) => c.startsWith("app-tag"))).toBe(false);
    // Resting face: the chip's own name as the label.
    expect(btn.text()).toContain(t("replay.live.statsSourceTitle"));
    expect(btn.attributes("aria-label")).toBe(t("replay.live.statsSourceTitle"));
  });

  it("still opens the shared column editor through the ghost button", async () => {
    const wrapper = mount(LiveStatsModeChip);
    // The trigger button is the popup's ONE opening path — the regression
    // guard for the click routing.
    await wrapper.find(".live-battle__mode-anchor button.hk-btn").trigger("click");
    await vi.waitFor(() => {
      expect(document.body.querySelector(".overlay-columns")).toBeTruthy();
    });
  });

  it("keeps the ghost voice and flips the label once the columns leave their defaults", () => {
    statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
    const wrapper = mount(LiveStatsModeChip);
    const btn = wrapper.find(".live-battle__mode-anchor button.hk-btn");
    // The customized state NEVER turns green (2026-12-12 user direction
    // "别整成绿色") — the trigger stays the neutral ghost like every
    // button beside it.
    expect(btn.classes()).toContain("hk-btn-ghost");
    expect(btn.classes()).not.toContain("hk-btn-success");
    // Customized, the chip names what it edits (显示列).
    expect(btn.text()).toContain(t("settings.overlayContent.columnsLabel"));
  });
});
