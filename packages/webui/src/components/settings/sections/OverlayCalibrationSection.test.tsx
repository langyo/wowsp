/**
 * The overlay-calibration section's read-failure signal, shared-top brace
 * display, and the screen-scheme picker.
 *
 * Read failures — the section has TWO different "it did not work" facts and
 * they are not interchangeable:
 *
 *  - `loadError` — this pane has never shown a list at all; it gates the card
 *    RENDER (install-only cards would read as "not calibrated" and their
 *    edit buttons could create entries over state the section never showed);
 *  - `lastReadFailed` — the LAST read failed while a list is on screen. The
 *    card keeps the previous list (that is the right behaviour for the card),
 *    so without this flag the status row would present stale numbers as
 *    current.
 *
 * A review round caught the row being driven off `loadError`, whose
 * `loaded ? null : msg` sentinel deliberately does NOT move after the first
 * success — and a comment claiming it kept "the last list". Both are pinned
 * here: a failure AFTER a good read must be visible in the row (`state:
 * "error"`), and the render gate must stay where it was.
 *
 * Brace display — the backend stores ONE shared header-band top per screen
 * scheme; both battle classes anchor on it and keep only their own LEFT
 * origin. The group's lead chip + arc say "shared" only while neither row
 * overrides; a hand-drawn override shows its own top chip and dims the arc.
 *
 * Scheme picker — the model mirrors the ACTIVE scheme one-way: rows carry
 * HkSelect's option anatomy, the inline delete never doubles as a
 * selection, and the active scheme's delete is disabled (the poller would
 * re-record it within one beat).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { useStatusMessages, useToast } from "@celestia-island/hikari";
import { createPinia, setActivePinia } from "pinia";

import { api } from "@/api";
import type {
  CalibrationClientInfo,
  CalibrationEntryInfo,
  CalibrationSchemeInfo,
  ScreenSchemeInfo,
  ScreenSchemesEvent,
} from "@/api";
import type { SettingsBodyCtx } from "@/components/settings/useSettingsBody";
import { t } from "@/i18n";
import { nextTick } from "vue";

vi.mock("@/api", () => ({
  api: {
    fetchOverlayCalibrationList: vi.fn(),
    // The screen-scheme store's reads (the picker + the app-wide toast).
    fetchScreenSchemes: vi.fn(async () => [] as ScreenSchemeInfo[]),
    deleteScreenScheme: vi.fn(async () => null),
    listenScreenSchemes: vi.fn(async () => () => undefined),
    // The overlay sub-section's diagnostics stream (not this suite's subject).
    listenOverlayDiag: vi.fn(async () => () => undefined),
    getOverlayDiag: vi.fn(async () => null),
  },
}));

enableAutoUnmount(afterEach);

beforeEach(() => {
  setActivePinia(createPinia());
  vi.mocked(api.fetchOverlayCalibrationList).mockReset();
  vi.mocked(api.fetchScreenSchemes).mockResolvedValue([]);
  vi.mocked(api.deleteScreenScheme).mockResolvedValue(null);
  vi.mocked(api.listenScreenSchemes).mockResolvedValue(() => undefined);
});

afterEach(() => {
  for (const slot of [...useToast().toasts]) useToast().remove(slot.id);
});

function entry(overrides: Partial<CalibrationEntryInfo> = {}): CalibrationEntryInfo {
  return {
    class: "pvp",
    gameOrigin: [100, 80],
    gameSize: [2560, 1440],
    topOverride: false,
    effectiveTop: 104,
    certified: true,
    manual: false,
    suspect: false,
    stablePresses: 12,
    rosterRect: { x: 20, y: 0, width: 800, height: 260 },
    rowCenters: Array.from({ length: 12 }, (_, i) => 30 + i * 20),
    teamSplit: 0.5,
    teamSizes: [12, 12],
    ...overrides,
  };
}

function scheme(overrides: Partial<CalibrationSchemeInfo> = {}): CalibrationSchemeInfo {
  return {
    screen: "fp-a",
    gameSize: [2560, 1440],
    styleBits: 0,
    sharedTop: 104,
    sharedHeight: 260,
    pvp: entry(),
    pve: entry({
      class: "pve",
      rosterRect: { x: 64, y: 0, width: 640, height: 260 },
      rowCenters: Array.from({ length: 9 }, (_, i) => 30 + i * 20),
      teamSizes: [9, 0],
    }),
    ...overrides,
  };
}

function client(schemes: CalibrationSchemeInfo[]): CalibrationClientInfo {
  return {
    clientKey: "C:\\Games\\wows",
    kind: "wargaming",
    schemes,
    updatedAtMs: null,
  };
}

const SCHEMES: ScreenSchemeInfo[] = [
  {
    fingerprint: "fp-active",
    active: true,
    default: false,
    createdAtMs: 1,
    lastSeenMs: 2,
    monitors: [{ left: 0, top: 0, right: 2560, bottom: 1440, dpi: 96, primary: true }],
  },
  {
    fingerprint: "fp-other",
    active: false,
    default: true,
    createdAtMs: 3,
    lastSeenMs: 4,
    monitors: [
      { left: 0, top: 0, right: 1920, bottom: 1080, dpi: 96, primary: true },
      { left: 1920, top: 0, right: 3840, bottom: 1080, dpi: 96, primary: false },
    ],
  },
];

async function mountSection(list: CalibrationClientInfo[] = []) {
  vi.mocked(api.fetchOverlayCalibrationList).mockResolvedValue(list);
  const OverlayCalibrationSection = (await import("./OverlayCalibrationSection")).default;
  // The section takes the settings body's context (its install list and the
  // overlay sub-section's own bindings); only the list read is under test
  // here, so the context is a shallow stand-in with the shapes it touches.
  const wrapper = mount(OverlayCalibrationSection, {
    attachTo: document.body,
    props: {
      ctx: {
        gamePaths: {
          ingamePluginInstalled: { value: false },
          ingamePluginDiscussion: { value: false },
        },
        installs: [],
      } as unknown as SettingsBodyCtx,
    },
  });
  await flushPromises();
  return wrapper;
}

describe("OverlayCalibrationSection read failures", () => {
  it("MUT:overlay-stale-row — a failed re-read after a good one says so", async () => {
    const listRead = vi.mocked(api.fetchOverlayCalibrationList);
    listRead.mockResolvedValueOnce([]);

    const wrapper = await mountSection();
    const row = () =>
      useStatusMessages().messages.value.find((m) => m.source === "settings.overlay-calibration");

    // A clean first read: the row counts.
    expect(row(), "the section posted a row").toBeTruthy();
    expect(row()!.state).toBe("info");

    // A later read fails while the (empty) list stays on screen: the row
    // must switch to its failure wording — the count is the PREVIOUS read's.
    listRead.mockRejectedValueOnce(new Error("backend refused"));
    // Trigger a re-read through the section's own path: a successful
    // calibration submit bumps `manualLocate.calibrationVersion`, and the
    // section watches it to re-read the list.
    const { useManualLocateStore } = await import("@/stores/manualLocate");
    const manual = useManualLocateStore();
    manual.calibrationVersion += 1;
    await flushPromises();
    await nextTick();

    expect(row()!.state, "the stale read is said out loud").toBe("error");
    expect(row()!.text).toContain("backend refused");
    wrapper.unmount();
  });
});

describe("OverlayCalibrationSection shared-top brace display", () => {
  it("MUT:brace-shared — both classes on the shared top draw the lead chip and a solid arc", async () => {
    const wrapper = await mountSection([client([scheme()])]);

    // The lead column's key chip reads the SHARED top.
    const lead = wrapper.find(".calib-sec__top");
    expect(lead.exists()).toBe(true);
    expect(lead.text()).toBe("104");
    // The arc spans the two rows and is NOT dimmed.
    const brace = wrapper.find(".calib-sec__brace");
    expect(brace.exists()).toBe(true);
    expect(brace.classes()).not.toContain("is-dim");
    // Exactly one top chip (the lead) — neither row overrides, so no row
    // carries its own.
    expect(wrapper.findAll(".calib-sec__top")).toHaveLength(1);
    // The rows keep their per-class LEFT origin + band size chips.
    expect(wrapper.text()).toContain("x=20");
    expect(wrapper.text()).toContain("x=64");
    expect(wrapper.text()).toContain("800×260");
    wrapper.unmount();
  });

  it("MUT:brace-override — a hand-drawn top shows its own chip and dims the arc", async () => {
    const s = scheme({
      pve: entry({
        class: "pve",
        topOverride: true,
        effectiveTop: 140,
        rosterRect: { x: 64, y: 0, width: 640, height: 260 },
        rowCenters: Array.from({ length: 9 }, (_, i) => 30 + i * 20),
        teamSizes: [9, 0],
      }),
    });
    const wrapper = await mountSection([client([s])]);

    // The rows no longer share the band — the arc stays in the layout but
    // dims (visibility, not display).
    const brace = wrapper.find(".calib-sec__brace");
    expect(brace.classes()).toContain("is-dim");
    // The lead keeps the scheme's shared top; the overriding row shows its
    // OWN effective top as a chip inside the row.
    expect(wrapper.find(".calib-sec__top").text()).toBe("104");
    const overrideChips = wrapper
      .findAll(".calib-sec__class .calib-sec__tag-value")
      .filter((c) => c.text() === "140");
    expect(overrideChips.length, "the override's own top chip").toBeGreaterThan(0);
    wrapper.unmount();
  });
});

describe("OverlayCalibrationSection screen-scheme picker", () => {
  it("MUT:scheme-picker-rows — rows draw the arrangement, badge active/default, check the active row", async () => {
    vi.mocked(api.fetchScreenSchemes).mockResolvedValue(SCHEMES);
    const wrapper = await mountSection();

    // The closed trigger mirrors the ACTIVE scheme's label.
    const value = wrapper.find(".calib-sec__scheme-value");
    expect(value.exists()).toBe(true);
    expect(value.text()).toContain("2560×1440");
    expect(value.text()).toContain(t("settings.screenSchemeCount", { n: 1 }));

    // Open the panel: the rows are HkSelect's option anatomy, teleported.
    await wrapper.find(".calib-sec__scheme-trigger").trigger("click");
    await flushPromises();
    const rows = () => Array.from(document.body.querySelectorAll<HTMLElement>(".calib-sec__scheme-opt"));
    expect(rows()).toHaveLength(2);
    // The ACTIVE row is the checked one and carries the 当前 badge.
    expect(rows()[0].hasAttribute("data-checked")).toBe(true);
    expect(rows()[0].textContent).toContain(t("settings.screenSchemeActive"));
    // The second row carries the 默认 badge and DRAWS its two monitors:
    // the glyph svg + per-monitor numbers exist.
    expect(rows()[1].textContent).toContain(t("settings.screenSchemeDefault"));
    expect(rows()[1].textContent).toContain("1920×1080");
    const glyphs = rows()[1].querySelectorAll(".calib-sec__glyph rect");
    expect(glyphs.length, "one rect per monitor").toBe(2);
    const nums = Array.from(rows()[1].querySelectorAll(".calib-sec__glyph-num")).map((n) => n.textContent);
    expect(nums).toContain("1");
    expect(nums).toContain("2");
    // Every row carries HkSelect's keyboard-nav contract attributes.
    expect(rows()[0].hasAttribute("data-select-index")).toBe(true);
    wrapper.unmount();
  });

  it("MUT:scheme-delete — the inline delete fires the RPC, never selects; the active row refuses", async () => {
    vi.mocked(api.fetchScreenSchemes).mockResolvedValue(SCHEMES);
    const wrapper = await mountSection();
    await wrapper.find(".calib-sec__scheme-trigger").trigger("click");
    await flushPromises();
    const rows = () => Array.from(document.body.querySelectorAll<HTMLElement>(".calib-sec__scheme-opt"));

    // The ACTIVE scheme's delete button renders disabled.
    const activeDel = rows()[0].querySelector<HTMLButtonElement>(".calib-sec__scheme-del button");
    expect(activeDel, "the active row has a delete affordance").toBeTruthy();
    expect(activeDel!.disabled).toBe(true);

    // A NON-active row's delete fires the delete RPC with its fingerprint…
    const otherDel = rows()[1].querySelector<HTMLButtonElement>(".calib-sec__scheme-del button");
    expect(otherDel!.disabled).toBe(false);
    otherDel!.click();
    await flushPromises();
    expect(vi.mocked(api.deleteScreenScheme)).toHaveBeenCalledWith("fp-other");
    // …and never doubles as a row selection: the model still mirrors the
    // ACTIVE scheme (one-way — the trigger label did not move).
    expect(wrapper.find(".calib-sec__scheme-value").text()).toContain("2560×1440");
    // The store re-read the list after the RPC's ack (post-delete refresh).
    expect(vi.mocked(api.fetchScreenSchemes).mock.calls.length).toBeGreaterThanOrEqual(2);
    wrapper.unmount();
  });
});

describe("ScreenSchemeToast", () => {
  it("MUT:scheme-added-toast — an added event raises the toast and fills the store", async () => {
    let handler: ((e: ScreenSchemesEvent) => void) | null = null;
    vi.mocked(api.listenScreenSchemes).mockImplementationOnce(async (h) => {
      handler = h as (e: ScreenSchemesEvent) => void;
      return () => undefined;
    });
    const ScreenSchemeToast = (await import("@/components/settings/ScreenSchemeToast")).default;
    const wrapper = mount(ScreenSchemeToast, { attachTo: document.body });
    await flushPromises();
    expect(handler, "the app-wide listener is mounted").toBeTruthy();

    // The backend recorded a NEW layout: the event carries the full list
    // plus the added fingerprint.
    handler!({ schemes: SCHEMES, added: "fp-new" });
    await flushPromises();
    const texts = useToast().toasts.flatMap((s) => s.messages.map((m) => m.text));
    expect(texts.some((x) => x === t("settings.screenSchemeAddedToast"))).toBe(true);
    // The store rides the event payload (the picker reads the same list).
    const { useScreenSchemesStore } = await import("@/stores/screenSchemes");
    const store = useScreenSchemesStore();
    expect(store.schemes).toHaveLength(2);
    expect(store.lastEvent?.added).toBe("fp-new");

    // A plain refresh (added = null) must NOT toast.
    const before = useToast().toasts.length;
    handler!({ schemes: SCHEMES, added: null });
    await flushPromises();
    expect(useToast().toasts.length).toBe(before);
    wrapper.unmount();
  });
});
