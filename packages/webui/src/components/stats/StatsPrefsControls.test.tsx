/** StatsPrefsControls: the Settings live win-probability switch is the
 *  user's explicit answer to the versioned onboarding item — flipping it
 *  writes the pref AND marks `liveWinprob` configured so the delta wizard
 *  stops re-asking. The post-battle kudos row is the counter-example: a
 *  plain pref that records no onboarding answer. */
import { createPinia, setActivePinia } from "pinia";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { initLocaleMessages, t } from "@/i18n";
import { ONBOARDING_ITEMS_STORAGE_KEY } from "@/stores/onboardingItems";
import { STATS_PREFS_STORAGE_KEY, useStatsPrefsStore } from "@/stores/statsPrefs";
import StatsPrefsControls from "./StatsPrefsControls";

enableAutoUnmount(afterEach);

beforeAll(async () => {
  await initLocaleMessages();
});

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

function mountControls(ns: "settings" | "onboarding", rows: "all" | "liveWinprob" = "liveWinprob") {
  return mount(StatsPrefsControls, {
    props: { ns, rows },
    global: { plugins: [createPinia()] },
  });
}

describe("StatsPrefsControls liveWinprob answer", () => {
  it("flipping the estimate on in Settings persists it and marks liveWinprob configured", async () => {
    const wrapper = mountControls("settings");
    await flushPromises();
    expect(JSON.parse(localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY) ?? "{}")).not.toHaveProperty("liveWinprob");
    const toggle = wrapper.findComponent({ name: "HkSwitch" });
    expect(toggle.exists()).toBe(true);
    toggle.vm.$emit("update:modelValue", true);
    await flushPromises();
    expect(JSON.parse(localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY) ?? "{}")).toMatchObject({ liveWinprob: 1 });
    const prefs = JSON.parse(localStorage.getItem(STATS_PREFS_STORAGE_KEY) ?? "{}");
    expect(prefs.liveWinprobEnabled).toBe(true);
  });

  it("flipping it off again in Settings also records the answer", async () => {
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, JSON.stringify({ liveWinprobEnabled: true }));
    // The module-level stats pref snapshot loads before this test; the
    // switch's current state is read from the store, so flip whatever it shows.
    const wrapper = mountControls("settings");
    await flushPromises();
    const toggle = wrapper.findComponent({ name: "HkSwitch" });
    const current = Boolean(toggle.props("modelValue"));
    toggle.vm.$emit("update:modelValue", !current);
    await flushPromises();
    expect(JSON.parse(localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY) ?? "{}")).toMatchObject({ liveWinprob: 1 });
  });
});

describe("StatsPrefsControls kudos row", () => {
  it("reads the settings copy in the full set and writes the pref alone", async () => {
    const wrapper = mountControls("settings", "all");
    await flushPromises();
    const row = wrapper.find('[data-row="kudos"]');
    expect(row.exists()).toBe(true);
    expect(row.find(".stats-prefs__row-label").text()).toBe(t("settings.statsPrefs.kudosToggle"));

    // The prefs blob is module-level state: start the case from a known value.
    useStatsPrefsStore().setKudosEnabled(true);
    await flushPromises();
    const toggle = row.findComponent({ name: "HkSwitch" });
    expect(toggle.props("modelValue")).toBe(true);

    toggle.vm.$emit("update:modelValue", false);
    await flushPromises();

    expect(JSON.parse(localStorage.getItem(STATS_PREFS_STORAGE_KEY) ?? "{}").kudosEnabled).toBe(false);
    // No onboarding item stands behind the card: nothing is recorded.
    expect(localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY)).toBeNull();
  });

  it("reads the wizard copy under the onboarding namespace", async () => {
    const wrapper = mountControls("onboarding", "all");
    await flushPromises();
    const row = wrapper.find('[data-row="kudos"]');
    expect(row.find(".stats-prefs__row-label").text()).toBe(t("onboarding.kudosToggle"));
    expect(row.find(".stats-prefs__row-desc").text()).toBe(t("onboarding.kudosToggleDesc"));
  });

  it("stays out of the delta wizard's single-row set", async () => {
    const wrapper = mountControls("onboarding", "liveWinprob");
    await flushPromises();
    expect(wrapper.find('[data-row="kudos"]').exists()).toBe(false);
    expect(wrapper.find('[data-row="liveWinprob"]').exists()).toBe(true);
  });
});
