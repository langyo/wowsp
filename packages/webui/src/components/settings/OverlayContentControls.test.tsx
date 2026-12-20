/**
 * OverlayContentControls — the 游戏内水表 content card's plate-look knobs
 * and content pickers.
 *
 * Pinned here, for the backdrop-opacity dial (settings ▸ 游戏内水表, first
 * row of the card):
 *  - the dial row is the FIRST stats-prefs row of the card and sits AHEAD of
 *    the columns editor in DOM order (the dial shapes the plates the columns
 *    fill, so it heads the card);
 *  - the slider's a11y contract carries the store's band and the live value
 *    (aria-valuemin/-max/-now/-valuetext), and the readout span shows the
 *    same percent;
 *  - a drag emits update:modelValue and commits through the store action;
 *  - a store-side change (the overlay's own broadcast path) moves the
 *    readout, so the row is genuinely reactive;
 *  - the band is NOT baked into the component: one test moves the mocked
 *    MIN/MAX exports to 40/90 and the remounted slider follows them, which
 *    is what proves the component reads @/stores/statsPrefs rather than
 *    literals (the real 50/100 band is pinned by statsPrefs.test.ts).
 *
 * And for the plate-skill emphasis directly below it: the two-segment
 * control commits through its store action, follows the store reactively,
 * asks the skill question (tier-colored vs fixed gray — not "colors on or
 * off"), and keeps its DOM slot between the dial and the columns editor.
 *
 * The i18n module is identity-mocked (keys render as text); the columns
 * editor — the sibling card and its HkDraggableList machinery — is stubbed
 * to a marker div, since this suite is about the dial row alone. The store
 * is a reactive stub; real Pinia is installed because the component is
 * mounted as it is in the settings host.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createPinia, setActivePinia, type Pinia } from "pinia";
import { enableAutoUnmount, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick, reactive } from "vue";

const mocks = vi.hoisted(() => ({
  /** The exported band the component imports — starts at the REAL exports
   *  (assigned in the store mock factory below) and one test moves it. */
  band: { min: NaN, max: NaN },
  /** The real exports, kept so afterEach can restore the override. */
  realBand: { min: NaN, max: NaN },
  stores: {} as Record<string, unknown>,
}));

vi.mock("@/i18n", () => ({ t: (key: string) => key }));

vi.mock("@/components/settings/OverlayColumnsEditor", async () => {
  // Marker div so the DOM-order assertion can locate the editor slot.
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      name: "OverlayColumnsEditor",
      props: { bounded: { type: Boolean, default: false } },
      setup: () => () => h("div", { class: "stub-columns" }),
    }),
  };
});

vi.mock("@/stores/statsPrefs", async (importOriginal) => {
  // The band comes from the REAL module exports: the mock only wraps them so
  // the literals-vs-exports question stays honest (see the band test).
  const actual = await importOriginal<typeof import("@/stores/statsPrefs")>();
  mocks.realBand.min = mocks.band.min = actual.OVERLAY_BACKDROP_PCT_MIN;
  mocks.realBand.max = mocks.band.max = actual.OVERLAY_BACKDROP_PCT_MAX;
  return {
    ...actual,
    get OVERLAY_BACKDROP_PCT_MIN() {
      return mocks.band.min;
    },
    get OVERLAY_BACKDROP_PCT_MAX() {
      return mocks.band.max;
    },
    useStatsPrefsStore: () => mocks.stores.statsPrefs,
  };
});

import OverlayContentControls from "./OverlayContentControls";
import OverlayColumnsEditor from "@/components/settings/OverlayColumnsEditor";

enableAutoUnmount(afterEach);

interface StoreStub {
  prefs: {
    overlayBackdropPct: number;
    overlayBattleScope: string;
    sealsEnabled: boolean;
    teamAvgEnabled: boolean;
    overlayPlateEmphasis: string;
    prEnabled: boolean;
  };
  setOverlayBackdropPct: Mock<(v: number) => void>;
  setOverlayBattleScope: Mock<(v: string) => void>;
  setSealsEnabled: Mock<(v: boolean) => void>;
  setTeamAvgEnabled: Mock<(v: boolean) => void>;
  setOverlayPlateEmphasis: Mock<(v: string) => void>;
}

/** Reactive store stub: prefs is a real reactive object, so a test can nudge
 *  it the way the overlay window's broadcast does. */
function seedStore(pct = 80): StoreStub {
  const prefs = reactive({
    overlayBackdropPct: pct,
    overlayBattleScope: "follow",
    sealsEnabled: true,
    teamAvgEnabled: false,
    overlayPlateEmphasis: "color",
    prEnabled: true,
  });
  const stub: StoreStub = {
    prefs,
    setOverlayBackdropPct: vi.fn(),
    setOverlayBattleScope: vi.fn(),
    setSealsEnabled: vi.fn(),
    setTeamAvgEnabled: vi.fn(),
    setOverlayPlateEmphasis: vi.fn(),
  };
  mocks.stores.statsPrefs = stub;
  return stub;
}

let pinia: Pinia;

function mountControls(): VueWrapper {
  return mount(OverlayContentControls, { global: { plugins: [pinia] } });
}

const dialRow = (wrapper: VueWrapper) =>
  wrapper
    .findAll(".stats-prefs__row")
    .find((row) => row.find(".overlay-content__backdrop-slider").exists())!;

beforeEach(() => {
  // The host always installs the app Pinia before mounting a settings card.
  pinia = createPinia();
  setActivePinia(pinia);
  vi.clearAllMocks();
});

afterEach(() => {
  // The band override is per-test: restore the real exports so mount order
  // can never leak 40/90 into another assertion.
  mocks.band.min = mocks.realBand.min;
  mocks.band.max = mocks.realBand.max;
});

describe("OverlayContentControls backdrop dial", () => {
  it("heads the card: first stats-prefs row, ahead of the columns editor", () => {
    seedStore();
    const wrapper = mountControls();

    // querySelector on the root element searches DESCENDANTS only, so find
    // the container through the wrapper (the root IS the stats-prefs div).
    const container = wrapper.find(".stats-prefs").element;
    const rows = wrapper.findAll(".stats-prefs__row");
    expect(rows.length).toBeGreaterThan(1);
    // The dial row IS the container's first row element.
    expect(container.firstElementChild?.classList.contains("stats-prefs__row")).toBe(true);
    expect(rows[0].find(".overlay-content__backdrop-slider").exists()).toBe(true);

    // DOM order: the editor's mount point follows the dial row.
    const editor = wrapper.findComponent(OverlayColumnsEditor);
    expect(editor.exists()).toBe(true);
    // The settings pane owns a bounded width, so the editor renders its
    // cards in the horizontal scroller instead of squeezing them.
    expect(editor.props("bounded")).toBe(true);
    const position = rows[0].element.compareDocumentPosition(editor.element);
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("carries the store band and the live value on the slider + readout", () => {
    seedStore(62);
    const wrapper = mountControls();

    const row = dialRow(wrapper);
    expect(row.text()).toContain("settings.overlayContent.backdropOpacity");
    expect(row.text()).toContain("settings.overlayContent.backdropOpacityDesc");

    const slider = row.find(".hk-slider");
    expect(slider.attributes("aria-valuemin")).toBe("50");
    expect(slider.attributes("aria-valuemax")).toBe("100");
    expect(slider.attributes("aria-valuenow")).toBe("62");
    expect(slider.attributes("aria-valuetext")).toBe("62%");
    expect(row.find(".overlay-content__backdrop-value").text()).toBe("62%");
  });

  it("commits a slider notch through the store action", () => {
    const store = seedStore(62);
    const wrapper = mountControls();

    wrapper
      .findComponent({ name: "HkSlider" })
      .vm.$emit("update:modelValue", 75);

    expect(store.setOverlayBackdropPct).toHaveBeenCalledTimes(1);
    expect(store.setOverlayBackdropPct).toHaveBeenCalledWith(75);
  });

  it("follows a store-side change (the overlay broadcast path)", async () => {
    const store = seedStore(62);
    const wrapper = mountControls();
    expect(wrapper.find(".overlay-content__backdrop-value").text()).toBe("62%");

    store.prefs.overlayBackdropPct = 100;
    await nextTick();

    expect(wrapper.find(".overlay-content__backdrop-value").text()).toBe("100%");
    expect(wrapper.find(".hk-slider").attributes("aria-valuetext")).toBe("100%");
  });

  it("takes its band from the store exports, not literals", () => {
    seedStore(70);
    mocks.band.min = 40;
    mocks.band.max = 90;
    const wrapper = mountControls();

    const slider = wrapper.find(".hk-slider");
    expect(slider.attributes("aria-valuemin")).toBe("40");
    expect(slider.attributes("aria-valuemax")).toBe("90");
    expect(slider.attributes("aria-valuenow")).toBe("70");
  });

  it("asks whether the plates emphasize skill, as two segments under the dial", async () => {
    const store = seedStore();
    const wrapper = mountControls();

    const emphasisRow = wrapper
      .findAll(".stats-prefs__row")
      .find((row) => row.text().includes("settings.overlayContent.plateEmphasis"))!;
    expect(emphasisRow.text()).toContain("settings.overlayContent.plateEmphasisDesc");
    // It REPLACED the switch: a switch beside the segments would say the
    // plate has an on/off state the two options already describe.
    expect(emphasisRow.findAllComponents({ name: "HkSwitch" })).toHaveLength(0);
    // Both faces of the choice are ON SCREEN: it is a question about which
    // plate a row gets, not an on/off switch badly named after colors.
    expect(emphasisRow.text()).toContain("settings.overlayContent.plateEmphasisColor");
    expect(emphasisRow.text()).toContain("settings.overlayContent.plateEmphasisNeutral");
    // A plate LOOK knob: it sits directly after the dial row, ahead of the
    // columns editor, and is a segmented tab strip rather than a switch.
    const elements = wrapper.findAll(".stats-prefs__row").map((r) => r.element);
    expect(elements.indexOf(emphasisRow.element)).toBe(
      elements.indexOf(dialRow(wrapper).element) + 1,
    );
    const editor = wrapper.findComponent(OverlayColumnsEditor);
    expect(
      emphasisRow.element.compareDocumentPosition(editor.element) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const tabs = wrapper.findAllComponents({ name: "HkTabs" }).find(
      (t) => t.element.closest(".stats-prefs__row") === emphasisRow.element,
    )!;
    expect(tabs.props("modelValue")).toBe("color");
    // Segmented, not the pill tab strip: a two-way plate choice reads as one
    // control, not as a pair of panels to switch between.
    expect(tabs.props("variant")).toBe("segmented");
    // The strip is a form control, so its host names the dimension it sets
    // (the same contract the backdrop slider above keeps).
    expect(tabs.props("ariaLabel")).toBe("settings.overlayContent.plateEmphasis");
    expect(tabs.props("tabs")).toEqual([
      { key: "color", label: "settings.overlayContent.plateEmphasisColor" },
      { key: "neutral", label: "settings.overlayContent.plateEmphasisNeutral" },
    ]);

    // Picking a segment commits through the store action…
    tabs.vm.$emit("update:modelValue", "neutral");
    expect(store.setOverlayPlateEmphasis).toHaveBeenCalledTimes(1);
    expect(store.setOverlayPlateEmphasis).toHaveBeenCalledWith("neutral");

    // …and a store-side change moves the selection (reactive row).
    store.prefs.overlayPlateEmphasis = "neutral";
    await nextTick();
    expect(
      wrapper
        .findAllComponents({ name: "HkTabs" })
        .find((t) => t.element.closest(".stats-prefs__row") === emphasisRow.element)!
        .props("modelValue"),
    ).toBe("neutral");
  });
});
