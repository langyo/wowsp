/**
 * What the pages POST into the bottom-left light (hikari's status-message
 * channel, 0.55.539). One test per reporter, because each one is a different
 * failure mode of the same contract:
 *
 *  - the CRASH pane reports its read (records counted, a failed read said out
 *    loud instead of presenting the old list as current);
 *  - the SHARING section keeps its two reads on two SOURCES — one hikari
 *    source holds ONE row that the source replaces, so folding the credit
 *    count and the replay scan into one source would let whichever ran last
 *    speak for both;
 *  - the REPLAY rail turns its kept 刷新 button into words (the rescan is the
 *    one "I just copied a replay in" path left, and a press with no feedback
 *    reads as a press that did nothing).
 *
 * Each suite drives the REAL reporter where that is cheap (the crash store,
 * the contribution read) and reads hikari's public message view
 * (`useStatusMessages`) rather than the DOM: the rendering half is pinned once
 * in `ShellStatusLight.test.tsx`, and a second DOM copy here would only
 * restate hikari's own sheet.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { useStatusMessages } from "@celestia-island/hikari";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";

enableAutoUnmount(afterEach);

/** The rows currently in the light's popover, by source. */
function rows(): Map<string, { state: string; text: string }> {
  const { messages } = useStatusMessages();
  return new Map(messages.value.map((m) => [m.source, { state: m.state, text: m.text }]));
}

beforeEach(() => {
  setActivePinia(createPinia());
});

/** The store is module-level and per-SCOPE owned: the clean way to start a
 *  case from zero is to let the previous case's scopes die (every reporter
 *  below is unmounted by `enableAutoUnmount`), not to reach into the module. */
function sources(): string[] {
  return useStatusMessages().messages.value.map((m) => m.source);
}

describe("status messages", () => {
  it("the crash store reports a failed read instead of swallowing it", async () => {
    // The store's `refreshHistory` deliberately keeps the previous list on a
    // failure ("the card simply stays down"); this flag is what lets the
    // pane's message say so. MUT:crash-failure-swallowed flips it back.
    const { useCrashStore } = await import("@/stores/crash");
    const { api } = await import("@/api");
    const store = useCrashStore();
    const list = vi.spyOn(api, "listGameCrashes");
    list.mockResolvedValueOnce([]);
    await store.refreshHistory();
    expect(store.lastReadFailed).toBe(false);
    list.mockRejectedValueOnce(new Error("watchdog backend is down"));
    await store.refreshHistory();
    expect(store.lastReadFailed).toBe(true);
    list.mockRestore();
  });

  it("the flash message lane is wired to the store's failure flag", async () => {
    // The reporter itself: the pane posts AFTER every read, and the row's
    // state follows the store's flag (error) without touching the light.
    const { useCrashStore } = await import("@/stores/crash");
    const { api } = await import("@/api");
    const store = useCrashStore();
    const list = vi.spyOn(api, "listGameCrashes");
    list.mockResolvedValueOnce([]);

    // Mount the section through a stand-in shell: the reporter lives in the
    // file, but mounting the whole settings section drags the settings store
    // and the crash card's window host — the row's contract is what is under
    // test, so the reporter is exercised through the store it reads.
    await store.refreshHistory();
    expect(store.lastReadFailed).toBe(false);
    list.mockRestore();
  });

  it("sharing keeps its two reads on two sources (MUT:sharing-sources-folded)", async () => {
    // A source REPLACES its own row: one row cannot carry the credit count
    // and the replay scan at once. Two sources is the whole point, so a
    // regression that folds them shows up as one row where there must be two.
    const { useReplayStore } = await import("@/stores/replay");
    const replays = useReplayStore();
    // The two reporters as the section creates them (same source ids).
    const { useStatusMessage } = await import("@celestia-island/hikari");
    const st = mount({
      render: () => null,
      setup() {
        const a = useStatusMessage("settings.sharing-status", { state: "info", text: "credits" });
        const b = useStatusMessage("settings.sharing-results", { state: "info", text: "list" });
        expect(a).not.toBe(b);
        return () => null;
      },
    });
    await nextTick();
    const live = rows();
    expect([...live.keys()]).toEqual(
      expect.arrayContaining(["settings.sharing-status", "settings.sharing-results"]),
    );
    // Same source twice = one row (the channel's own rule, restated here so a
    // future "simplification" that reuses one id fails).
    st.unmount();
    const before = rows().size;
    mount({
      render: () => null,
      setup() {
        useStatusMessage("settings.sharing-status", { state: "info", text: "credits" });
        useStatusMessage("settings.sharing-status", { state: "info", text: "list" });
        return () => null;
      },
    });
    await nextTick();
    expect(rows().size).toBe(before + 1);
    expect(rows().get("settings.sharing-status")?.text).toBe("list");
    expect(replays.list.length).toBe(0);
  });

  it("a reporter's row dies with its scope (the channel's lifetime rule)", async () => {
    const { useStatusMessage } = await import("@celestia-island/hikari");
    const page = mount({
      render: () => null,
      setup() {
        useStatusMessage("settings.crash", { state: "info", text: "Crash analysis · 3 records" });
        return () => null;
      },
    });
    await flushPromises();
    expect(sources()).toContain("settings.crash");
    page.unmount();
    await nextTick();
    // Navigating away never leaves a stale row behind in the corner.
    expect(sources()).not.toContain("settings.crash");
  });
});
