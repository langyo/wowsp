/** CacheServersSection — the 缓存服务器 pane's ladder + persistence
 *  wiring: the official row renders pinned with the user rows behind it,
 *  the add row persists an https root (official pinned first), the
 *  two-step remove drops a user row, and the master toggle writes
 *  statsCacheEnabled through set_network_config.
 *
 *  The api module is mocked; the section is mounted through a host that
 *  owns the real composable, so the assertions cover the full
 *  composable → component → persist path. */
import { defineComponent } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  setConfig: vi.fn(),
  probe: vi.fn(),
  autodiscover: vi.fn(),
  matchGet: vi.fn(),
  matchSet: vi.fn(),
}));

vi.mock("@/api", () => ({
  api: {
    getNetworkConfig: mocks.getConfig,
    setNetworkConfig: mocks.setConfig,
    statsCacheProbe: mocks.probe,
    statsCacheAutodiscover: mocks.autodiscover,
    matchSharingGet: mocks.matchGet,
    matchSharingSetConsent: mocks.matchSet,
  },
  OFFICIAL_CACHE_SERVER: "https://wowsp.langyo.xyz",
}));

import { initLocaleMessages, t } from "@/i18n";
import type { SettingsBodyCtx } from "@/components/settings/useSettingsBody";
import { useSettingsCacheServersState } from "@/components/settings/useSettingsCacheServersState";
import CacheServersSection from "./CacheServersSection";

enableAutoUnmount(afterEach);

const OFFICIAL = "https://wowsp.langyo.xyz";
const USER = "https://legion.example.org";

/** The section under its real composable (the settings body normally
 *  provides this ctx; only the cacheServers slice is consumed). */
let cs: ReturnType<typeof useSettingsCacheServersState> | null = null;
let wrapper: VueWrapper | null = null;
function pinia(): ReturnType<typeof createPinia> {
  const p = createPinia();
  setActivePinia(p);
  return p;
}
const Host = defineComponent({
  name: "CacheServersHost",
  setup() {
    cs = useSettingsCacheServersState();
    return () => (
      <CacheServersSection ctx={{ cacheServers: cs! } as unknown as SettingsBodyCtx} /> /* ts-escape-ok: test double — ctx holding only the slice under test */
    );
  },
});

function mountSection(): void {
  cs = null;
  wrapper = mount(Host, { attachTo: document.body, global: { plugins: [pinia()] } });
}

async function open(): Promise<void> {
  mountSection();
  await cs!.load();
  await flushPromises();
}

/** Click the visible track of a hikari switch (its inner onClick toggles; a label click is a no-op). */
function clickSwitch(input: HTMLInputElement): void {
  const all = [...document.querySelectorAll("input.hk-switch-input")];
  const index = all.indexOf(input);
  expect(index, "switch index").toBeGreaterThanOrEqual(0);
  const sw = wrapper!.findAllComponents({ name: "HkSwitch" })[index]!;
  sw.vm.$emit("update:modelValue", !input.checked);
}

/** Click the first button whose aria-label matches. */
async function clickAria(label: string): Promise<void> {
  const btn = [...document.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === label,
  );
  expect(btn, "button with aria-label " + label).toBeTruthy();
  btn!.click();
  await flushPromises();
}

beforeAll(async () => {
  await initLocaleMessages();
});

beforeEach(() => {
  document.body.innerHTML = "";
  for (const m of Object.values(mocks)) m.mockReset();
  localStorage.clear();
  mocks.matchGet.mockResolvedValue({
    consentVersion: 1,
    acceptedAt: null,
    revokedAt: null,
    currentVersion: 1,
    enabled: true,
  });
  mocks.matchSet.mockImplementation(async (v: number | null) => ({
    consentVersion: v,
    acceptedAt: v === 1 ? "2026-12-24T00:00:00Z" : null,
    revokedAt: v == null ? "2026-12-24T00:00:00Z" : null,
    currentVersion: 1,
    enabled: v === 1,
  }));
  mocks.getConfig.mockResolvedValue({
    mode: "system",
    proxy: null,
    resourceCdn: null,
    statsCacheEnabled: true,
    statsCacheServers: [OFFICIAL, USER],
    statsPeerAutodiscover: true,
  });
  // The shell echoes the sanitized payload — the composable adopts it.
  mocks.setConfig.mockImplementation(async (cfg: unknown) => cfg);
  mocks.probe.mockResolvedValue([]);
  mocks.autodiscover.mockResolvedValue(["https://mesh-a.example.org"]);
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("CacheServersSection", () => {
  it("renders the official row pinned with the user rows behind it", async () => {
    await open();
    const html = document.body.innerHTML;
    expect(html).toContain(OFFICIAL);
    expect(html).toContain(USER);
    expect(html).toContain(t("cacheServers.officialRow"));
    expect(html).toContain(t("cacheServers.officialTag"));
    expect(html).toContain(t("cacheServers.userTag"));
    // The official row has no remove control; the user row has one —
    // exactly ONE remove button renders for the single user row.
    const removeButtons = [...document.querySelectorAll("button")].filter(
      (b) => b.getAttribute("aria-label") === t("cacheServers.remove"),
    );
    expect(removeButtons.length).toBe(1);
  });

  it("persists an added server with the official root pinned first", async () => {
    await open();
    const input = [...document.querySelectorAll("input")].find(
      (i) => i.placeholder === t("cacheServers.addPlaceholder"),
    );
    expect(input).toBeTruthy();
    input!.value = "https://mesh.example.org";
    input!.dispatchEvent(new Event("input"));
    await flushPromises();
    // The add button carries no aria-label — match by its translated
    // caption like SelfhostWizard's helpers.
    const addBtn = [...document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes(t("cacheServers.addButton")),
    );
    expect(addBtn).toBeTruthy();
    addBtn!.click();
    await flushPromises();
    expect(mocks.setConfig).toHaveBeenCalledTimes(1);
    const payload = mocks.setConfig.mock.calls[0][0] as { statsCacheServers: string[] };
    expect(payload.statsCacheServers).toEqual([OFFICIAL, USER, "https://mesh.example.org"]);
    // The draft cleared on success.
    const draft = [...document.querySelectorAll("input")].find(
      (i) => i.placeholder === t("cacheServers.addPlaceholder"),
    );
    expect((draft as HTMLInputElement | undefined)?.value ?? "").toBe("");
  });

  it("removes a user row through the two-step confirm", async () => {
    await open();
    // Step 1 arms (the label flips to the confirm wording).
    await clickAria(t("cacheServers.remove"));
    expect(document.body.innerHTML).toContain(
      'aria-label="' + t("cacheServers.removeConfirm") + '"',
    );
    // Step 2 confirms — the ladder loses the user row, official stays.
    await clickAria(t("cacheServers.removeConfirm"));
    expect(mocks.setConfig).toHaveBeenCalledTimes(1);
    const payload = mocks.setConfig.mock.calls[0][0] as { statsCacheServers: string[] };
    expect(payload.statsCacheServers).toEqual([OFFICIAL]);
  });

  it("probes every visible row through test-all and folds the pills", async () => {
    mocks.probe.mockResolvedValue([
      {
        url: OFFICIAL,
        ok: true,
        latencyMs: 42,
        capabilities: { gateway: true, lookup: true, peers: true, blocks: true },
        error: null,
      },
      {
        url: USER,
        ok: true,
        latencyMs: 5000,
        // Alive but gateway-only: the no-lookup pill state.
        capabilities: { gateway: true, lookup: false, peers: false, blocks: false },
        error: null,
      },
    ]);
    await open();
    const testAll = [...document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes(t("cacheServers.testAll")),
    );
    expect(testAll).toBeTruthy();
    testAll!.click();
    await flushPromises();
    // The probe walked exactly the visible rows (official pinned + user).
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    expect(mocks.probe.mock.calls[0][0]).toEqual([OFFICIAL, USER]);
    const html = document.body.innerHTML;
    expect(html).toContain(t("cacheServers.probeNoLookup"));
    // A refused probe (older shell) clears the pending marks instead of
    // leaving rows spinning — the pills fall back to untested.
    mocks.probe.mockRejectedValue(new Error("command missing"));
    const testAllAgain = [...document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes(t("cacheServers.testAll")),
    );
    testAllAgain!.click();
    await flushPromises();
    expect(document.body.innerHTML).toContain(t("cacheServers.probeUntested"));
  });

  it("previews verified community nodes through discover-now", async () => {
    await open();
    const discover = [...document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes(t("cacheServers.discoverNow")),
    );
    expect(discover).toBeTruthy();
    discover!.click();
    await flushPromises();
    expect(mocks.autodiscover).toHaveBeenCalledTimes(1);
    const html = document.body.innerHTML;
    expect(html).toContain(
      t("cacheServers.discoveredCount", { count: 1 }).split(" ").slice(0, 2).join(" "),
    );
    expect(html).toContain("https://mesh-a.example.org");
    // The preview never auto-adds: no config write happened.
    expect(mocks.setConfig).not.toHaveBeenCalled();
  });

  it("rejects a non-https add draft without persisting", async () => {
    await open();
    const input = [...document.querySelectorAll("input")].find(
      (i) => i.placeholder === t("cacheServers.addPlaceholder"),
    );
    input!.value = "http://insecure.example.org";
    input!.dispatchEvent(new Event("input"));
    await flushPromises();
    const addBtn = [...document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes(t("cacheServers.addButton")),
    );
    addBtn!.click();
    await flushPromises();
    expect(mocks.setConfig).not.toHaveBeenCalled();
    // The draft stays for the user to fix.
    expect(input!.value).toBe("http://insecure.example.org");
  });

  it("persists the master toggle through set_network_config", async () => {
    await open();
    const switches = [
      ...document.querySelectorAll("input.hk-switch-input"),
    ] as HTMLInputElement[];
    expect(switches.length).toBeGreaterThanOrEqual(2);
    // Inputs: consent control, mesh preference, autodiscover. Mesh preference is second.
    const mesh = switches[1]!;
    expect(mesh.checked).toBe(true);
    clickSwitch(mesh);
    await flushPromises();
    expect(mocks.setConfig).toHaveBeenCalledTimes(1);
    const payload = mocks.setConfig.mock.calls[0][0] as { statsCacheEnabled: boolean };
    expect(payload.statsCacheEnabled).toBe(false);
  });


  it("keeps the mesh preference effectively off while consent is not granted", async () => {
    mocks.matchGet.mockResolvedValue({
      consentVersion: null,
      acceptedAt: null,
      revokedAt: null,
      currentVersion: 1,
      enabled: false,
    });
    await open();
    await flushPromises();
    expect(document.body.innerHTML).toContain(t("cacheServers.matchSharingDisabledHint"));
    const switches = [...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[];
    // Consent switch (off) + mesh effective switch (off despite saved preference true).
    expect(switches[0]!.checked).toBe(false);
    expect(switches[1]!.checked).toBe(false);
    // Turning the mesh preference on without consent leaves the config unchanged.
    clickSwitch(switches[1]!);
    await flushPromises();
    expect(mocks.setConfig).not.toHaveBeenCalled();
    expect(switches[1]!.checked).toBe(false);
  });

  it("cannot turn the mesh ON without consent when the saved preference is already off", async () => {
    // Vacuous-guard regression: preference is OFF and consent is OFF, so the
    // setEnabled(true) equality check cannot be what keeps the switch off.
    mocks.matchGet.mockResolvedValue({
      consentVersion: null,
      acceptedAt: null,
      revokedAt: null,
      currentVersion: 1,
      enabled: false,
    });
    mocks.getConfig.mockResolvedValue({
      mode: "system",
      proxy: null,
      resourceCdn: null,
      statsCacheEnabled: false,
      statsCacheServers: [OFFICIAL, USER],
      statsPeerAutodiscover: true,
    });
    await open();
    await flushPromises();
    let switches = [...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[];
    expect(switches[0]!.checked).toBe(false); // consent off
    expect(switches[1]!.checked).toBe(false); // preference off, so early return cannot explain this
    // The consent explanation is already on screen, inline at the top of
    // the pane (consent card + its switch).
    const html = document.body.innerHTML;
    expect(html).toContain(t("matchshare.title"));
    expect(html).toContain(t("matchshare.toggleLabel"));
    // With the preference off, the mesh is not active yet; the hint says
    // only consent is the missing gate when the preference is preferred on.
    expect(html).toContain(t("cacheServers.hint"));
    clickSwitch(switches[1]!);
    await flushPromises();
    expect(mocks.setConfig).not.toHaveBeenCalled();
    switches = [...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[];
    expect(switches[1]!.checked).toBe(false);
    // After trying to enable, the consent control is focused in the pane.
    expect(document.activeElement?.classList.contains("match-sharing-consent")).toBe(true);
    expect(document.body.innerHTML).toContain(t("matchshare.title"));
  });

  it("with consent granted but the mesh preference off, clicking ON persists statsCacheEnabled=true", async () => {
    // Consent ON (default beforeEach), preference starts OFF -> clicking ON
    // must write the preference, not early-return on equality.
    mocks.getConfig.mockResolvedValue({
      mode: "system",
      proxy: null,
      resourceCdn: null,
      statsCacheEnabled: false,
      statsCacheServers: [OFFICIAL, USER],
      statsPeerAutodiscover: true,
    });
    await open();
    await flushPromises();
    const switches = [...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[];
    expect(switches[0]!.checked).toBe(true); // consent
    expect(switches[1]!.checked).toBe(false); // effective off because preference off
    clickSwitch(switches[1]!);
    await flushPromises();
    expect(mocks.setConfig).toHaveBeenCalledTimes(1);
    const payload = mocks.setConfig.mock.calls[0][0] as { statsCacheEnabled: boolean };
    expect(payload.statsCacheEnabled).toBe(true);
    // Echo adopted -> effective mesh on.
    expect(([...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[])[1]!.checked).toBe(true);
  });

  it("grants consent through match_sharing_set_consent(1), marks the onboarding item and shows effective mesh", async () => {
    mocks.matchGet.mockResolvedValue({
      consentVersion: null,
      acceptedAt: null,
      revokedAt: null,
      currentVersion: 1,
      enabled: false,
    });
    await open();
    await flushPromises();
    const switches = [...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[];
    clickSwitch(switches[0]!);
    await flushPromises();
    expect(mocks.matchSet).toHaveBeenCalledWith(1);
    expect(JSON.parse(localStorage.getItem("wowsp-onboarding-items") ?? "{}")).toMatchObject({ matchSharing: 1 });
    // Effective mesh is now on (saved preference true AND consent enabled).
    expect(([...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[])[1]!.checked).toBe(true);
  });

  it("revokes consent via set_consent(null) and drops effective mesh even with the saved preference on", async () => {
    mocks.matchGet.mockResolvedValue({
      consentVersion: 1,
      acceptedAt: "2026-12-24T00:00:00Z",
      revokedAt: null,
      currentVersion: 1,
      enabled: true,
    });
    await open();
    await flushPromises();
    let switches = [...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[];
    expect(switches[0]!.checked).toBe(true);
    expect(switches[1]!.checked).toBe(true);
    mocks.matchSet.mockResolvedValue({
      consentVersion: null,
      acceptedAt: null,
      revokedAt: "2026-12-24T00:00:00Z",
      currentVersion: 1,
      enabled: false,
    });
    clickSwitch(switches[0]!);
    await flushPromises();
    expect(mocks.matchSet).toHaveBeenCalledWith(null);
    switches = [...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[];
    expect(switches[0]!.checked).toBe(false);
    expect(switches[1]!.checked).toBe(false);
    expect(document.body.innerHTML).toContain(t("cacheServers.matchSharingDisabledHint"));
  });

  it("shows a stale-version consent with a re-consent action and leaves the mesh off", async () => {
    mocks.matchGet.mockResolvedValue({
      consentVersion: 0,
      acceptedAt: "2025-01-01T00:00:00Z",
      revokedAt: null,
      currentVersion: 1,
      enabled: false,
    });
    await open();
    await flushPromises();
    expect(document.body.innerHTML).toContain(t("matchshare.statusStale", { version: 0, current: 1 }));
    const btn = [...document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes(t("matchshare.reconsent")),
    );
    expect(btn).toBeTruthy();
    (btn as HTMLButtonElement).click();
    await flushPromises();
    expect(mocks.matchSet).toHaveBeenCalledWith(1);
  });

  it("retries a failed consent read without enabling anything", async () => {
    // Every read fails until the retry; a stale-read must not hide the error.
    mocks.matchGet.mockRejectedValue(new Error("ipc down"));
    await open();
    await flushPromises();
    await new Promise((r) => setTimeout(r, 0));
    expect(document.body.innerHTML).toContain(t("matchshare.loadError", { message: "ipc down" }));
    const switches = [...document.querySelectorAll("input.hk-switch-input")] as HTMLInputElement[];
    expect(switches[0]!.disabled).toBe(true);
    expect(switches[1]!.checked).toBe(false);
    const retry = [...document.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes(t("matchshare.retry")),
    );
    expect(retry).toBeTruthy();
    mocks.matchGet.mockResolvedValue({
      consentVersion: null,
      acceptedAt: null,
      revokedAt: null,
      currentVersion: 1,
      enabled: false,
    });
    (retry as HTMLButtonElement).click();
    await flushPromises();
    expect(mocks.matchGet.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.innerHTML).not.toContain(t("matchshare.loadError", { message: "ipc down" }));
  });
});
