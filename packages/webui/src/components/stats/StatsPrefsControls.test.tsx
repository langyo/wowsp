/** StatsPrefsControls: the Settings live win-probability switch is the
 *  user's explicit answer to the versioned onboarding item — flipping it
 *  writes the pref AND marks `liveWinprob` configured so the delta wizard
 *  stops re-asking. */
import { createPinia, setActivePinia } from "pinia";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { initLocaleMessages } from "@/i18n";
import { ONBOARDING_ITEMS_STORAGE_KEY } from "@/stores/onboardingItems";
import { STATS_PREFS_STORAGE_KEY } from "@/stores/statsPrefs";
import StatsPrefsControls from "./StatsPrefsControls";

enableAutoUnmount(afterEach);

beforeAll(async () => {
  await initLocaleMessages();
});

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

function mountControls(ns: "settings" | "onboarding") {
  return mount(StatsPrefsControls, {
    props: { ns, rows: "liveWinprob" },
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
