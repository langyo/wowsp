/**
 * The shell's bottom-left status light — the ONE consumer of the page data
 * freshness store, and the reason the per-page refresh buttons could be
 * retired (the 2026-12-03 ruling).
 *
 * What this suite pins, and why each half is a separate promise:
 *
 *  1. the light is hikari's real `HkConnectionStatus` in its compact face —
 *     not a hand-rolled dot;
 *  2. it PROVIDES `HK_CONNECTION_PROBE`, and that probe is MEASURED, not
 *     assumed: it asks the backend (`get_session_state` over the same IPC
 *     bridge every page's data rides) and turns the dot amber when the
 *     backend stops answering;
 *  3. the light tracks the freshness store: a page whose lane goes stale
 *     changes what the light renders — the signal that replaced every
 *     刷新 button;
 *  4. a page's status message (hikari's `useStatusMessage`) lands in this
 *     light's popover — the channel's other half — and never paints the
 *     dot (a message is words, not a verdict);
 *  5. the probe answers its own recovery path: `retryNow` is a fresh check
 *     the moment it is clicked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import {
  HkConnectionStatus,
  useAutoRefresh,
  useStatusMessage,
  useStatusMessages,
} from "@celestia-island/hikari";
// The message store is module-level (a row lives until its reporting scope
// dies), and hikari's own suite resets it through this deep import — the
// store's reset seam is deliberately NOT on the package barrel.
import { defineComponent, h, nextTick } from "vue";

import ShellStatusLight from "./ShellStatusLight";

/** The transport double: the probe is the only thing in this suite that
 *  calls the backend, so the double answers exactly its one command. */
const mocks = vi.hoisted(() => ({
  invocations: [] as string[],
  /** Fail the NEXT invoke (then answer again) — one dropped call. */
  failNext: 0,
}));

vi.mock("@/transport", () => ({
  transport: {
    invoke: async (cmd: string) => {
      mocks.invocations.push(cmd);
      if (mocks.failNext > 0) {
        mocks.failNext -= 1;
        throw new Error("ipc bridge dropped the call");
      }
      return { active: null, accounts: [] };
    },
  },
}));


/** The light's own recovery hook: `HkConnectionStatus` provides `retryNow`
 *  through the probe source this component injects, and its click/`onRetry`
 *  path calls it. Reach it the way the component does — the injected source
 *  — so the test exercises the wiring, not a private field. */
async function retryNowViaLight(wrapper: VueWrapper): Promise<void> {
  const status = wrapper.findComponent(HkConnectionStatus);
  // The bar forwards `onRetry` → `HkConnectionStatus`'s `retryNow`.
  const bar = status.findComponent({ name: "HkStatusBar" });
  const onRetry = bar.props("onRetry") as (() => void) | undefined;
  expect(onRetry, "the light wires a retry hook").toBeTypeOf("function");
  onRetry!();
  await flushPromises();
}

/** The popover teleports its panel on the next frames: give it a beat, the
 *  same wait hikari's own message suite uses. */
async function settleForPopover(): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await flushPromises();
  await nextTick();
}

enableAutoUnmount(afterEach);

beforeEach(() => {
  mocks.invocations.length = 0;
  mocks.failNext = 0;
});

/** The message store's live sources. Rows are per-SCOPE (they die with the
 *  page that posted them), so the clean way to a known corner is to assert on
 *  a source that only this case's reporter registers — never to reset the
 *  module by hand. */
function messageSources(): string[] {
  return useStatusMessages().messages.value.map((m) => m.source);
}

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
    // standalone={false} is load-bearing, not cosmetic: hikari's standalone
    // face emits a fixed, full-width, opaque 48px <footer class="s-status-bar">
    // band that covers the sidebar's footer and makes the Account button
    // unclickable (the 2026-12-04..12-10 settings-layout E2E failures).
    // Both faces render the same .s-status-bar-tag/.s-status-bar-dot markup,
    // so the markup assertions below cannot catch a revert — pin the prop.
    expect(status.props("standalone")).toBe(false);
    // The version row carries the build stamp, not an empty string.
    expect(status.props("version")).toBeTruthy();
  });

  it("probes the backend over the IPC bridge instead of assuming it is up", async () => {
    const wrapper = mount(ShellStatusLight, { attachTo: document.body });
    await flushPromises();
    // The probe ran, and it ran the read-only session snapshot: the command
    // is harmless (no writes, no arguments) and exists on every build.
    expect(mocks.invocations).toContain("get_session_state");
    // A link that just answered reads as connected — the light is green.
    expect(wrapper.html()).toContain("s-status-bar-dot");
    expect(wrapper.emitted()).toEqual({});
    wrapper.unmount();
  });

  it("turns amber when the backend stops answering (MUT:probe-constante)", async () => {
    // The mutant this pins: #2162's injected CONSTANT `connected` probe. It
    // renders identically while the backend is healthy, so only a FAILED
    // check can tell the two apart — which is exactly the state a constant
    // probe can never show.
    //
    // The check is driven through the probe itself (the same `retryNow` the
    // light's click hands to `onRetry`): clicking a green dot deliberately
    // does NOT re-probe (hikari: "a silent retry from a healthy light looked
    // like a dead control"), so the click cannot be this test's lever.
    const wrapper = mount(ShellStatusLight, { attachTo: document.body });
    await flushPromises();
    const before = wrapper.html();
    expect(before).not.toContain("Disconnected");
    expect(before).not.toContain("--color-error");

    // One dropped call: the very next check fails.
    mocks.failNext = 1;
    const callsBefore = mocks.invocations.length;
    await retryNowViaLight(wrapper);
    expect(mocks.invocations.length, "the check re-ran").toBeGreaterThan(callsBefore);
    await flushPromises();

    // The verdict moved off "connected" — the light carries the amber face.
    // (A constant probe keeps printing the healthy verdict no matter how
    // many checks fail.)
    const html = wrapper.html();
    expect(html).not.toBe(before);
    // The dot wears the disconnect ink and the pill speaks it (colour alone
    // is not an accessible state).
    expect(html).toContain("--color-error");
    expect(html).toContain("Disconnected");

    // …and one answer clears it again: the recovery path is symmetric.
    await retryNowViaLight(wrapper);
    await flushPromises();
    const recovered = wrapper.html();
    expect(recovered).not.toContain("Disconnected");
    expect(recovered).not.toContain("--color-error");
    wrapper.unmount();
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

  it("shows a page's status message in its popover (MUT:message-lane-unwired)", async () => {
    // The other half of the 2026-12-03 ruling: pages POST words into this
    // corner. The reporter is a stand-in page (the real ones are pinned by
    // their own suites); what is under test here is that the light this
    // shell actually mounts renders the channel's rows.
    const Reporter = defineComponent({
      setup() {
        const status = useStatusMessage("test.page", {
          state: "info",
          text: "just copied a replay in",
        });
        status.set({ state: "info", text: "just copied a replay in" });
        return () => h("div");
      },
    });

    const wrapper = mount(ShellStatusLight, { attachTo: document.body });
    const page = mount(Reporter);
    await flushPromises();
    expect(messageSources()).toContain("test.page");

    // The rows live in the light's popover (the corner never nags, so the
    // popover is where a message is read), and hikari's popover TELEPORTS
    // out of this subtree — so the panel is read off the document, not off
    // the wrapper.
    await wrapper.find(".s-status-bar-tag").trigger("mouseenter");
    await settleForPopover();
    const panel = document.body.querySelector<HTMLElement>(".hk-popover-panel");
    expect(panel, "the light's popover opened").not.toBeNull();
    const rows = Array.from(panel!.querySelectorAll("[data-status-message]"));
    expect(rows.map((r) => r.getAttribute("data-status-message"))).toContain("test.page");
    expect(panel!.textContent).toContain("just copied a replay in");

    // The row is a message, never a verdict: the light's own dot keeps the
    // healthy link's ink (an error message must not paint it red) and the
    // compact pill still speaks "Connected".
    const tag = document.body.querySelector<HTMLElement>(".s-status-bar-tag");
    const dot = tag?.querySelector<HTMLElement>(".s-status-bar-dot");
    expect(dot, "the traffic-light dot rendered").not.toBeNull();
    expect(dot!.style.background).toContain("success");
    expect(dot!.style.background).not.toContain("error");
    expect(tag!.getAttribute("aria-label") ?? "").toContain("Connected");

    page.unmount();
    wrapper.unmount();
  });
});
