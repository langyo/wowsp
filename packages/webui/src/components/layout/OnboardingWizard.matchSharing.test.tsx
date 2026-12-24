/** OnboardingWizard keeps the match-summary sharing step in the delta flow
 *  while the versioned matchSharing item is still pending (the step
 *  snapshot is read once when the wizard opens). */
import { createPinia, setActivePinia } from "pinia";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@/api", () => ({
  api: { matchSharingGet: mocks.get, matchSharingSetConsent: mocks.set, replayPlayerCandidates: vi.fn(async () => ({ candidates: [] })) },
}));
vi.mock("@/components/layout/AnnouncementContent", () => ({ default: { name: "AnnouncementContent", render: () => null } }));
vi.mock("@/components/layout/FontSizeControl", () => ({ default: { name: "FontSizeControl", render: () => null } }));
vi.mock("@/components/stats/StatsPrefsControls", () => ({ default: { name: "StatsPrefsControls", render: () => null } }));
vi.mock("@/components/settings/matchSharing/MatchSharingConsent", () => ({
  default: { name: "MatchSharingConsent", props: ["ns"], render: () => null },
}));
vi.mock("@/utils/analytics", () => ({ initAnalytics: vi.fn() }));

import { initLocaleMessages, t } from "@/i18n";
import { markConfigured, pendingItems, resetConfiguredForTest } from "@/stores/onboardingItems";
import OnboardingWizard from "./OnboardingWizard";

beforeAll(async () => { await initLocaleMessages(); });
beforeEach(() => {
  localStorage.clear();
  // The registry hydrates once at import and mirrors storage in memory:
  // reset it through its own API, never through localStorage alone.
  resetConfiguredForTest();
  mocks.get.mockReset();
  mocks.set.mockReset();
  mocks.get.mockResolvedValue({ consentVersion: null, acceptedAt: null, revokedAt: null, currentVersion: 1, enabled: false });
  setActivePinia(createPinia());
});
enableAutoUnmount(afterEach);
afterEach(() => { document.body.innerHTML = ""; });

async function mountWizard(mode: "delta" | "full" = "delta") {
  const wrapper = mount(OnboardingWizard, { props: { modelValue: true, mode }, global: { plugins: [createPinia()] } });
  await flushPromises();
  return wrapper;
}

/** The footer primary (last step button label) — resolve the step to the last
 *  one before pressing it, then click the real HkButton in the DOM. */
async function pressFooterPrimary(wrapper: Awaited<ReturnType<typeof mountWizard>>) {
  const flow = wrapper.findComponent({ name: "HkStepFlow" });
  const steps = flow.props("steps") as { key: string }[];
  flow.vm.$emit("update:modelValue", steps[steps.length - 1]!.key);
  await flushPromises();
  const buttons = document.querySelectorAll("button");
  const primary = [...buttons].filter((b) =>
    (b.textContent ?? "").includes(t("onboarding.start")),
  ).at(-1);
  expect(primary, "footer primary button").toBeTruthy();
  primary!.click();
  await flushPromises();
}

describe("OnboardingWizard matchSharing step", () => {
  it("still includes the sharing step in the delta flow while the item is pending, and hands it ns=onboarding", async () => {
    localStorage.setItem("wowsp-onboarding-completed", "1");
    // Answer the estimate item only; matchSharing stays pending.
    markConfigured("liveWinprob");
    const wrapper = await mountWizard();
    const flow = wrapper.findComponent({ name: "HkStepFlow" });
    const steps = flow.props("steps") as { key: string }[];
    // Only matchSharing is pending, so the delta asks exactly that step.
    expect(steps.map((s) => s.key)).toEqual(["sharing"]);
    // The sharing slot is only rendered when it is the active step; reach it
    // through the step flow's model update.
    flow.vm.$emit("update:modelValue", "sharing");
    await flushPromises();
    expect(wrapper.findComponent({ name: "MatchSharingConsent" }).props("ns")).toBe("onboarding");
  });


  it("finish() in delta mode records the shown matchSharing item in localStorage", async () => {
    localStorage.setItem("wowsp-onboarding-completed", "1");
    // Both items pending: this run shows preferences + sharing.
    expect(pendingItems()).toEqual(["liveWinprob", "matchSharing"]);
    const wrapper = await mountWizard("delta");
    await pressFooterPrimary(wrapper);
    expect(pendingItems()).toEqual([]);
    const stored = JSON.parse(localStorage.getItem("wowsp-onboarding-items") ?? "{}");
    expect(stored).toMatchObject({ matchSharing: 1 });
    expect(pendingItems()).not.toContain("matchSharing");
    expect(pendingItems()).toEqual([]);
  });

  it("finish() in full mode marks only the items whose steps were shown", async () => {
    // The full wizard walks every step, so both versioned items are recorded.
    const wrapper = await mountWizard("full");
    await pressFooterPrimary(wrapper);
    expect(JSON.parse(localStorage.getItem("wowsp-onboarding-items") ?? "{}")).toEqual({
      liveWinprob: 1,
      matchSharing: 1,
    });
    expect(pendingItems()).toEqual([]);
  });
it("a one-item delta finish leaves the other item's stored version untouched", async () => {
    localStorage.setItem("wowsp-onboarding-completed", "1");
    // liveWinprob is already answered; a run that never shows its step must
    // not rewrite that record (the stored blob stays byte-identical).
    markConfigured("liveWinprob");
    const storedBefore = localStorage.getItem("wowsp-onboarding-items");
    expect(pendingItems()).toEqual(["matchSharing"]);
    const wrapper = await mountWizard("delta");
    const flow = wrapper.findComponent({ name: "HkStepFlow" });
    expect((flow.props("steps") as { key: string }[]).map((s) => s.key)).toEqual(["sharing"]);
    await pressFooterPrimary(wrapper);
    expect(JSON.parse(localStorage.getItem("wowsp-onboarding-items") ?? "{}")).toEqual({
      liveWinprob: 1,
      matchSharing: 1,
    });
    expect(storedBefore).toBe(JSON.stringify({ liveWinprob: 1 }));
    expect(pendingItems()).toEqual([]);
  });
});
