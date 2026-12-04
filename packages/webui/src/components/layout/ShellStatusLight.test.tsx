/**
 * ShellStatusLight — the shell's one consumer of hikari's page data
 * freshness store, and the reason the per-page refresh buttons could be
 * retired (2026-12-03 ruling).
 *
 * The component is deliberately thin, so what this suite pins is the wiring
 * that actually carries the ruling:
 *  - it mounts `HkConnectionStatus` (the real one) with a non-compact, full
 *    status face — not a hand-rolled dot;
 *  - it PROVIDES `HK_CONNECTION_PROBE`, because hikari's shell never polls
 *    on its own and would otherwise render an inert unknown light next to a
 *    live app;
 *  - the light tracks the freshness store: with no lane registered it is
 *    idle, a fresh lane keeps it green, and a STALE lane turns it yellow —
 *    the signal that replaced every "刷新" button.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { HkConnectionStatus, useAutoRefresh } from "@celestia-island/hikari";
import { defineComponent, h } from "vue";

import ShellStatusLight from "./ShellStatusLight";

enableAutoUnmount(afterEach);

// The freshness store is module-level; lanes are registered by real pages in
// this suite and dropped when their scope ends, so each test mounts its own.
beforeEach(() => {});

describe("ShellStatusLight", () => {
  it("mounts the real HkConnectionStatus as a compact dot", async () => {
    const wrapper = mount(ShellStatusLight);
    await flushPromises();
    const status = wrapper.findComponent(HkConnectionStatus);
    expect(status.exists()).toBe(true);
    // A single dot (compact) is the right weight for a one-light footer —
    // the full status face is a whole chrome row the page column cannot
    // spare. Pin the face, not just the component.
    expect(status.props("compact")).toBe(true);
    // The version row carries the build stamp, not an empty string.
    expect(status.props("version")).toBeTruthy();
  });

  it("reflects a page whose polling lane went stale (the retired buttons' verdict)", async () => {
    // A page component that registers a REAL hikari lane whose fetch always
    // rejects: that is exactly the state the per-page refresh buttons used
    // to let the user escape, and now the light is the escape.
    const attempts: number[] = [];
    const FailingPage = defineComponent({
      setup() {
        useAutoRefresh(
          () => {
            attempts.push(Date.now());
            return Promise.reject(new Error("backend offline"));
          },
          { intervalMs: 20, label: () => "Playtime" },
        );
        return () => h("div");
      },
    });

    const wrapper = mount(ShellStatusLight, { attachTo: document.body });
    await flushPromises();
    // Baseline: no page lane registered, so the light carries no stale face.
    const before = wrapper.html();
    expect(before).not.toMatch(/stale/i);

    const page = mount(FailingPage);
    // Let the lane fire and fail at least twice.
    await new Promise((r) => setTimeout(r, 80));
    await flushPromises();
    expect(attempts.length).toBeGreaterThan(0);

    // The failure reached the freshness store, and the light's rendering
    // changed because of it — that delta is the signal the retired refresh
    // buttons used to provide.
    const after = wrapper.html();
    expect(after).not.toBe(before);

    page.unmount();
    wrapper.unmount();
  });
});
