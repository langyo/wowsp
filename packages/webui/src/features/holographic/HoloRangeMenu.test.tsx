/**
 * The range-indicator settings modal quotes the recorder's stock ranges.
 * Kinds the ship does not carry (a battleship's torpedoes, a destroyer's
 * radar) used to print a bare em dash, which read as a missing value;
 * they now state "not applicable to this ship" in the dim caption color.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { h, type VNode } from "vue";

vi.mock("@celestia-island/hikari", () => ({
  HkModal: {
    name: "HkModal",
    props: ["modelValue", "title", "width"],
    setup(
      props: { modelValue: boolean; title: string },
      { slots }: { slots: { default?: () => VNode[] } },
    ) {
      return () =>
        props.modelValue
          ? h("section", { class: "modal-stub" }, [h("h2", props.title), ...(slots.default?.() ?? [])])
          : null;
    },
  },
  HkSwitch: {
    name: "HkSwitch",
    props: ["modelValue", "size"],
    setup() {
      return () => h("span", { class: "switch-stub" });
    },
  },
}));

import { initLocaleMessages, t as i18nT } from "@/i18n";
import HoloRangeMenu from "./HoloRangeMenu";

beforeAll(async () => {
  await initLocaleMessages();
});

describe("HoloRangeMenu not-applicable rows", () => {
  it("renders the localized not-applicable caption instead of an em dash", () => {
    const w = mount(HoloRangeMenu, {
      props: {
        open: true,
        rings: [
          { kind: "main", meters: 12700 },
          { kind: "torpedo", meters: 10000 },
        ],
        onToggle: () => {},
      },
    });
    const rows = w.findAll(".holo-range__row");
    // rows: master, then one per RING_KINDS entry, then two surfaces.
    const values = w.findAll(".holo-range__value");
    const text = values.map((v) => v.text());
    expect(text).toContain("12.7 km");
    expect(text).toContain("10 km");
    expect(text.some((s) => s === "—")).toBe(false);

    const naText = i18nT("replay.ranges.notApplicable");
    expect(naText.length).toBeGreaterThan(0);
    expect(naText).not.toBe("replay.ranges.notApplicable");
    expect(naText).not.toBe("—");
    // main + torpedo rows carry values; secondary/aa/radar/hydro/detect are
    // missing from the ring set and must read as not applicable.
    const naRows = w.findAll(".holo-range__value.is-not-applicable");
    expect(naRows.length).toBe(5);
    for (const row of naRows) expect(row.text()).toBe(naText);
    // Weather visibility keeps its live-weather caption, never the NA text.
    expect(text).toContain(i18nT("replay.ranges.visValue"));
    expect(rows.length).toBe(1 + 8 + 2);
  });
});
