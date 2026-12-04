/**
 * Where the retired list-refresh buttons' verdict lives now (the 2026-12-03
 * ruling): the bottom-left light. This suite pins the WIRING, from the page
 * that polls to the dot the operator looks at — the page's lane reports to
 * hikari's freshness store, and the shell's light (which reads that store and
 * NOTHING else for the data verdict) turns yellow when the lane goes stale.
 *
 * Why a cross-module suite: each half is pinned on its own side already
 * (`<page>.test.tsx` for the lanes, `ShellStatusLight.test.tsx` for the
 * light), and both can pass while the seam between them is cut — a lane that
 * registers correctly but the light never sees, or a light that reads a
 * store the pages no longer write to. This is the one test that fails when
 * either half of THAT contract breaks.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";

vi.mock("@/transport", () => ({
  transport: { invoke: async () => ({ active: null, accounts: [] }) },
}));
import { useAutoRefresh } from "@celestia-island/hikari";

import ShellStatusLight from "./ShellStatusLight";

enableAutoUnmount(afterEach);

/** The dot's ink, straight off the rendered status pill. */
function dotBackground(wrapper: ReturnType<typeof mount>): string {
  const dot = wrapper.find(".s-status-bar-tag .s-status-bar-dot");
  expect(dot.exists(), "the traffic-light dot rendered").toBe(true);
  return (dot.element as HTMLElement).style.background;
}

describe("page lanes → the shell's status light", () => {
  it("MUT:light-unwired — a page whose lane goes stale turns the shell's dot yellow", async () => {
    // A page that registers hikari's REAL lane and whose fetch fails — the
    // exact state the retired refresh buttons used to let the user escape.
    const page = defineComponent({
      setup() {
        useAutoRefresh(() => Promise.reject(new Error("backend offline")), {
          intervalMs: 20,
          label: () => "Replay rail",
        });
        return () => h("div");
      },
    });

    const light = mount(ShellStatusLight, { attachTo: document.body });
    await flushPromises();
    const healthy = dotBackground(light);

    const mountedPage = mount(page);
    // Let two 20 ms beats fail before reading. This is a WALL-CLOCK wait long
    // enough for both to land, not a count of the lane's internal state: the
    // first miss is the lane's own, the second flips the freshness verdict
    // the light reads, and 120 ms is three periods of slack.
    await new Promise((r) => setTimeout(r, 120));
    await flushPromises();

    const stale = dotBackground(light);
    expect(stale, "the light followed the lane").not.toBe(healthy);
    // The stale verdict is the WARNING ink (yellow), not a link failure.
    expect(stale).toContain("warning");
    expect(stale).not.toContain("error");

    // Clicking the light re-runs the stale lane — the recovery path that
    // replaced the buttons.
    await light.find(".s-status-bar-tag").trigger("click");
    await flushPromises();

    mountedPage.unmount();
    light.unmount();
  });
});
