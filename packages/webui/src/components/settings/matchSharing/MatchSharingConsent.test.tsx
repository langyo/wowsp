/** MatchSharingConsent: Rust-backed grant/revoke semantics, stale version,
 *  load failure/retry, and the markConfigured side-effect on explicit answers. */
import { createPinia, setActivePinia } from "pinia";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@/api", () => ({
  api: { matchSharingGet: mocks.get, matchSharingSetConsent: mocks.set },
}));

import { initLocaleMessages, t } from "@/i18n";
import { useMatchSharingStore } from "@/stores/matchSharing";
import MatchSharingConsent from "./MatchSharingConsent";

enableAutoUnmount(afterEach);

const off = { consentVersion: null, acceptedAt: null, revokedAt: null, currentVersion: 1, enabled: false };
const on = { consentVersion: 1, acceptedAt: "2026-12-24T00:00:00Z", revokedAt: null, currentVersion: 1, enabled: true };

beforeAll(async () => {
  await initLocaleMessages();
});

beforeEach(() => {
  localStorage.clear();
  mocks.get.mockReset();
  mocks.set.mockReset();
  setActivePinia(createPinia());
});

function mountConsent(ns: "onboarding" | "settings" = "settings") {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(MatchSharingConsent, { props: { ns }, global: { plugins: [pinia] } });
}

describe("MatchSharingConsent", () => {
  it("reads the Rust record on mount and is off when nothing is accepted", async () => {
    mocks.get.mockResolvedValue(off);
    const wrapper = mountConsent("onboarding");
    await flushPromises();
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(wrapper.attributes("data-ns")).toBe("onboarding");
    expect(wrapper.text()).toContain(t("matchshare.statusDenied"));
    expect(wrapper.find("input.hk-switch-input").attributes("checked")).toBeUndefined();
  });

  it("shows granted version and turns OFF through revoke(null), marking the item", async () => {
    mocks.get.mockResolvedValue(on);
    mocks.set.mockResolvedValue({ ...off, revokedAt: "2026-12-24T00:00:00Z" });
    const wrapper = mountConsent();
    await flushPromises();
    expect(wrapper.text()).toContain("Agreed to v1");
    const sw = wrapper.findComponent({ name: "HkSwitch" });
    sw.vm.$emit("update:modelValue", false);
    await flushPromises();
    expect(mocks.set).toHaveBeenCalledWith(null);
    expect(wrapper.text()).toContain(t("matchshare.statusRevoked"));
    expect(JSON.parse(localStorage.getItem("wowsp-onboarding-items") ?? "{}")).toMatchObject({ matchSharing: 1 });
  });

  it("grants the current version and marks matchSharing configured on explicit action", async () => {
    mocks.get.mockResolvedValue(off);
    mocks.set.mockResolvedValue(on);
    const wrapper = mountConsent();
    await flushPromises();
    expect(JSON.parse(localStorage.getItem("wowsp-onboarding-items") ?? "{}")).not.toHaveProperty("matchSharing");
    wrapper.findComponent({ name: "HkSwitch" }).vm.$emit("update:modelValue", true);
    await flushPromises();
    expect(mocks.set).toHaveBeenCalledWith(1);
    expect(wrapper.text()).toContain("Agreed to v1");
    expect(JSON.parse(localStorage.getItem("wowsp-onboarding-items") ?? "{}")).toMatchObject({ matchSharing: 1 });
  });

  it("shows an old consent version and offers re-consent for the current version", async () => {
    mocks.get.mockResolvedValue({ consentVersion: 0, acceptedAt: "2025-01-01T00:00:00Z", revokedAt: null, currentVersion: 1, enabled: false });
    mocks.set.mockResolvedValue(on);
    const wrapper = mountConsent("onboarding");
    await flushPromises();
    expect(wrapper.text()).toContain(t("matchshare.statusStale", { version: 0, current: 1 }));
    const btn = wrapper.findAll("button").find((b) => b.text().includes(t("matchshare.reconsent")));
    expect(btn).toBeTruthy();
    await btn!.trigger("click");
    await flushPromises();
    expect(mocks.set).toHaveBeenCalledWith(1);
  });

  it("surfaces a failed read, keeps the switch disabled/off and offers retry", async () => {
    mocks.get.mockRejectedValue(new Error("ipc down"));
    const wrapper = mountConsent();
    await flushPromises();
    expect(wrapper.text()).toContain(t("matchshare.loadError", { message: "ipc down" }));
    expect(wrapper.find("input.hk-switch-input").attributes("disabled")).toBeDefined();
    const retry = wrapper.findAll("button").find((b) => b.text().includes(t("matchshare.retry")));
    expect(retry).toBeTruthy();
    mocks.get.mockResolvedValue(off);
    await retry!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain(t("matchshare.statusDenied"));
    expect(wrapper.find("input.hk-switch-input").attributes("disabled")).toBeUndefined();
  });

  it("does not mark the item configured when the write fails", async () => {
    mocks.get.mockResolvedValue(off);
    mocks.set.mockRejectedValue(new Error("disk full"));
    const wrapper = mountConsent();
    await flushPromises();
    wrapper.findComponent({ name: "HkSwitch" }).vm.$emit("update:modelValue", true);
    await flushPromises();
    expect(JSON.parse(localStorage.getItem("wowsp-onboarding-items") ?? "{}")).not.toHaveProperty("matchSharing");
  });


  it("labels a failed reload as a read error, keeps the confirmed state, and offers retry", async () => {
    mocks.get.mockResolvedValue(on);
    const wrapper = mountConsent();
    await flushPromises();
    expect(wrapper.text()).toContain("Agreed to v1");
    // A later reload fails: keep the confirmed state, show the load error
    // wording (not saveError) plus a retry action.
    mocks.get.mockRejectedValue(new Error("ipc blip"));
    // Trigger the explicit reload through the same store instance the
    // control renders from (AppShell/section re-activation path).
    await useMatchSharingStore().load();
    await flushPromises();
    expect(wrapper.text()).toContain(t("matchshare.loadError", { message: "ipc blip" }));
    expect(wrapper.text()).not.toContain(t("matchshare.saveError", { message: "ipc blip" }));
    expect(wrapper.text()).toContain("Agreed to v1");
    const retry = wrapper.findAll("button").find((b) => b.text().includes(t("matchshare.retry")));
    expect(retry).toBeTruthy();
    mocks.get.mockResolvedValue(on);
    await retry!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).not.toContain(t("matchshare.loadError", { message: "ipc blip" }));
  });

  it("shows saveError wording when an explicit write fails", async () => {
    mocks.get.mockResolvedValue(off);
    mocks.set.mockRejectedValue(new Error("disk full"));
    const wrapper = mountConsent();
    await flushPromises();
    wrapper.findComponent({ name: "HkSwitch" }).vm.$emit("update:modelValue", true);
    await flushPromises();
    expect(wrapper.text()).toContain(t("matchshare.saveError", { message: "disk full" }));
    expect(wrapper.text()).not.toContain(t("matchshare.loadError", { message: "disk full" }));
  });
});
