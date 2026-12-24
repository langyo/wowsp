/**
 * Probe for the settings rail's overflow edge indicator under hikari's
 * own `overflowGlow` prop: the long grouped rail is clipped by the
 * shell's fixed band, and the installed container mounts the shared
 * <HkEdgeGlow> painter on every physical edge where sensed overflow
 * still hides rows. The rail used to opt into `selectionHint` instead,
 * which only lit once the selected row had fully left the band — the
 * top band lagged behind the clip and the bottom band never lit while
 * the selection stayed in view. This pins the overflow semantics the
 * rail now relies on: bottom at the top of the list, both mid-scroll,
 * top at the end, none once everything fits, and only the rail opts in
 * (the pane container passes no prop).
 *
 * happy-dom performs no layout, so the viewport's scroll geometry is
 * stubbed and a real scroll event drives the installed container's own
 * sensing pass (the same path a user scroll takes).
 */
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick, type Component } from "vue";

import SettingsShell from "./SettingsShell";

const GROUPS = [
  {
    key: "general",
    label: "General",
    sections: [
      { key: "language", label: "Language" },
      { key: "appearance", label: "Appearance" },
    ],
  },
  {
    key: "game",
    label: "Game",
    sections: [{ key: "network", label: "Network" }],
  },
];

const SLOTS = {
  language: () => <div data-test="pane-language" />,
  appearance: () => <div data-test="pane-appearance" />,
  network: () => <div data-test="pane-network" />,
};

function mountShell() {
  return mount(SettingsShell, {
    props: { groups: GROUPS, navLabel: "Settings" },
    slots: SLOTS as Record<string, () => Component>,
  });
}

describe("SettingsShell", () => {
  it("renders the grouped rail with cluster headings and the active entry", () => {
    const wrapper = mountShell();
    const headings = wrapper.findAll(".hk-settings__rail-heading");
    expect(headings.map((h) => h.text())).toEqual(["General", "Game"]);
    const items = wrapper.findAll(".hk-settings__rail-item");
    expect(items).toHaveLength(3);
    expect(items[0].classes()).toContain("is-active");
    expect(items[0].attributes("aria-current")).toBe("true");
    expect(wrapper.find('[data-test="pane-language"]').exists()).toBe(true);
  });

  it("marks the rail's hidden-content edges through overflowGlow only", async () => {
    const wrapper = mountShell();
    const rail = wrapper.element.querySelector(".hk-settings__rail") as HTMLElement;
    expect(rail).toBeTruthy();
    expect(rail.classList.contains("hk-scroll-container")).toBe(true);
    expect(rail.tagName).toBe("NAV");
    expect(rail.getAttribute("data-overflow-glow")).toBe("true");
    expect(rail.hasAttribute("data-selection-beyond")).toBe(false);
    expect(rail.querySelector(".hk-edge-glow")).not.toBeNull();

    const viewport = rail.querySelector(
      ":scope > .hk-scroll-container-viewport",
    ) as HTMLElement;
    expect(viewport).toBeTruthy();
    const pane = wrapper.element.querySelector(".hk-settings__pane") as HTMLElement;
    expect(pane.classList.contains("hk-scroll-container")).toBe(true);
    expect(pane.hasAttribute("data-overflow-glow")).toBe(false);
    expect(pane.querySelector(".hk-edge-glow")).toBeNull();

    // Stable geometry object: the container reads these live on every
    // sensing pass, so a state change plus a scroll event is a scroll.
    const geom = { scrollHeight: 400, clientHeight: 400, scrollTop: 0 };
    const desc: PropertyDescriptorMap = {};
    for (const key of Object.keys(geom)) {
      desc[key] = {
        configurable: true,
        get: () => geom[key as keyof typeof geom],
        set: (value: number) => {
          geom[key as keyof typeof geom] = value;
        },
      };
    }
    Object.defineProperties(viewport, desc);

    const bands = () =>
      Array.from(
        rail.querySelectorAll<HTMLElement>(".hk-edge-glow-band"),
        (band) => band.getAttribute("data-edge"),
      );
    async function sense(next: Partial<typeof geom>) {
      Object.assign(geom, next);
      viewport.dispatchEvent(new Event("scroll"));
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      await nextTick();
    }

    // Parked at the top of a list taller than the band: rows hide below.
    await sense({ scrollHeight: 900, clientHeight: 400, scrollTop: 0 });
    expect(rail.getAttribute("data-v-overflow")).toBe("end");
    expect(bands()).toEqual(["bottom"]);

    // Mid-scroll: content hides on both sides of the viewport band.
    await sense({ scrollTop: 250 });
    expect(rail.getAttribute("data-v-overflow")).toBe("both");
    expect(bands()).toEqual(["top", "bottom"]);

    // At the end: only the rows above stay hidden; the bottom retires.
    await sense({ scrollTop: 500 });
    expect(rail.getAttribute("data-v-overflow")).toBe("start");
    expect(bands()).toEqual(["top"]);

    // Content that fits again: the inert painter stays, no band lights.
    await sense({ scrollHeight: 400, scrollTop: 0 });
    expect(rail.getAttribute("data-v-overflow")).toBe("none");
    expect(rail.querySelector(".hk-edge-glow")).not.toBeNull();
    expect(bands()).toEqual([]);
    wrapper.unmount();
  });

  it("switches sections on rail click and reports aria-current", async () => {
    const wrapper = mountShell();
    const items = wrapper.findAll(".hk-settings__rail-item");
    await items[2].trigger("click");
    expect(wrapper.find('[data-test="pane-network"]').exists()).toBe(true);
    expect(items[2].classes()).toContain("is-active");
    expect(items[2].attributes("aria-current")).toBe("true");
    expect(items[0].attributes("aria-current")).toBeUndefined();
  });
});
