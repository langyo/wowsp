/** OnboardingWizard keeps the match-summary sharing step in the delta flow
 *  while the versioned matchSharing item is still pending (the step
 *  snapshot is read once when the wizard opens). */
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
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

import { initLocaleMessages } from "@/i18n";
import OnboardingWizard from "./OnboardingWizard";

beforeAll(async () => { await initLocaleMessages(); });
beforeEach(() => {
  localStorage.clear();
  mocks.get.mockReset();
  mocks.set.mockReset();
  mocks.get.mockResolvedValue({ consentVersion: null, acceptedAt: null, revokedAt: null, currentVersion: 1, enabled: false });
  setActivePinia(createPinia());
});
afterEach(() => { document.body.innerHTML = ""; });

async function mountWizard() {
  const wrapper = mount(OnboardingWizard, { props: { modelValue: true, mode: "delta" }, global: { plugins: [createPinia()] } });
  await flushPromises();
  return wrapper;
}

describe("OnboardingWizard matchSharing step", () => {
  it("still includes the sharing step in the delta flow while the item is pending, and hands it ns=onboarding", async () => {
    localStorage.setItem("wowsp-onboarding-completed", "1");
    // Answer the estimate item only; matchSharing stays pending.
    localStorage.setItem("wowsp-onboarding-items", JSON.stringify({ liveWinprob: 1 }));
    const wrapper = await mountWizard();
    const flow = wrapper.findComponent({ name: "HkStepFlow" });
    const steps = flow.props("steps") as { key: string }[];
    // Delta asks both pending items in full-flow order (estimate, then sharing).
    expect(steps.map((s) => s.key)).toEqual(["preferences", "sharing"]);
    // The sharing slot is only rendered when it is the active step; reach it
    // through the step flow's model update.
    flow.vm.$emit("update:modelValue", "sharing");
    await flushPromises();
    expect(wrapper.findComponent({ name: "MatchSharingConsent" }).props("ns")).toBe("onboarding");
  });
});