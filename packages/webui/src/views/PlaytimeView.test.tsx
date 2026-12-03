/**
 * PlaytimeView's retired refresh button + the polling lane that replaced it
 * (the page-chrome ruling: list and dashboard pages keep themselves
 * current, so no page paints a manual "refresh" control any more).
 *
 * The view is heavy (charts, heatmaps, the sources popover), so this suite
 * mounts it for real with a stubbed store and pins exactly the contract the
 * retirement touched:
 *  - the toolbar renders NO refresh icon button (the aria-label the old
 *    button carried is absent from every rendered control);
 *  - the view registers exactly one visibility-aware lane, on the family
 *    period, and that lane's fetch is the store's full refresh — the same
 *    work the retired button did (overview AND battles, which plain
 *    polling skips while the game is idle).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";

import { t } from "@/i18n";
import PlaytimeView from "./PlaytimeView";

const mocks = vi.hoisted(() => ({
  poller: {
    calls: [] as {
      intervalMs: number;
      run: () => unknown;
      loading?: { value: boolean } | (() => boolean);
      visible?: unknown;
    }[],
  },
  /** Whether the store reports its own refresh in flight. */
  refreshing: false,
  refreshAll: vi.fn(async () => undefined),
  start: vi.fn(),
  stop: vi.fn(),
}));

// hikari's own polling hook is captured rather than scheduled: firing its
// callback by hand is the only way left to ask for a full re-pull now that
// the toolbar button is gone (hikari's suite owns the scheduling contract).
vi.mock("@celestia-island/hikari", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@celestia-island/hikari")>();
  return {
    ...actual,
    PAGE_POLL_INTERVAL_MS: 30_000,
    useAutoRefresh: (
      run: () => unknown,
      opts?: {
        intervalMs?: number;
        loading?: { value: boolean } | (() => boolean);
        visible?: unknown;
      },
    ) => {
      mocks.poller.calls.push({
        intervalMs: opts?.intervalMs ?? 0,
        run,
        loading: opts?.loading,
        visible: opts?.visible,
      });
    },
  };
});

vi.mock("@/stores/playtime", () => ({
  usePlaytimeStore: () => ({
    overview: null,
    battles: null,
    loaded: false,
    // A getter (not a snapshot): the lane's `loading` option must track
    // `mocks.refreshing` per test.
    get refreshing() {
      return mocks.refreshing;
    },
    fetch: vi.fn(),
    fetchBattles: vi.fn(),
    refreshAll: mocks.refreshAll,
    resetBattles: vi.fn(),
    start: mocks.start,
    stop: mocks.stop,
  }),
}));

vi.mock("@/stores/config", () => ({
  useConfigStore: () => reactive({ replayDirs: [], activeInstall: null, installs: [] }),
}));

vi.mock("@/stores/loadingTasks", () => ({
  useLoadingTasksStore: () => ({ begin: () => 1, end: vi.fn() }),
}));

vi.mock("@/api", () => ({
  api: {
    getPlaytimeOverview: vi.fn(),
    playtimeBattles: vi.fn(),
    playtimeBattlesReset: vi.fn(),
    pickReplayDir: vi.fn(),
  },
}));

enableAutoUnmount(afterEach);

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  mocks.poller.calls.length = 0;
  mocks.refreshing = false;
});

describe("PlaytimeView refresh retirement", () => {
  it("renders no manual refresh control in the toolbar", async () => {
    const view = mount(PlaytimeView);
    await flushPromises();
    // The retired icon button carried this aria-label; nothing else in the
    // view does. A real mount is required: a string match over `view.text()`
    // cannot see exactly the control that was removed (its only text was the
    // aria-label, which is not rendered as text).
    const labels = view
      .findAll("[aria-label]")
      .map((el) => el.attributes("aria-label"))
      .filter(Boolean);
    expect(labels).not.toContain(t("playtime.refresh"));
    // …and the toolbar still renders its own controls (the button left alone
    // — the row was not emptied).
    expect(view.findAll("button").length).toBeGreaterThan(0);
  });

  it("registers one polling lane whose fetch is the store's full refresh", async () => {
    mount(PlaytimeView);
    await flushPromises();
    expect(mocks.poller.calls).toHaveLength(1);
    expect(mocks.poller.calls[0].intervalMs).toBe(30_000);
    // The lane drives the SAME work the button did — overview + battles —
    // which the store's idle-gated poll deliberately skips.
    await mocks.poller.calls[0].run();
    expect(mocks.refreshAll).toHaveBeenCalledOnce();
  });

  it("gates the lane on the store's own refresh so the two polls never stack", async () => {
    // The store already polls the overview every 30 s from `store.start()`
    // and sets `refreshing` for the wider `refreshAll`. The lane shares that
    // cadence over the same store, so it must SKIP while the store reports a
    // refresh in flight — without the gate the page runs two overlapping
    // polls of the same endpoint.
    mount(PlaytimeView);
    await flushPromises();
    const lane = mocks.poller.calls[0];
    expect(lane.loading, "the lane declares a loading gate").toBeDefined();
    const read =
      typeof lane.loading === "function"
        ? lane.loading
        : () => (lane.loading as { value: boolean }).value;
    expect(read(), "idle store → the lane may run").toBe(false);
    mocks.refreshing = true;
    expect(read(), "a running store refresh → the lane must skip").toBe(true);
  });

  it("hands the lane no extra visibility source — parking is hikari's window-level job", async () => {
    // This page is always the mounted view, so it has nothing section-level
    // to gate on; passing a `visible` source would be a second, redundant
    // gate that reads as meaningful. Pin its absence: if one is ever added
    // it must arrive with a test that proves what it gates.
    mount(PlaytimeView);
    await flushPromises();
    expect(mocks.poller.calls[0].visible).toBeUndefined();
  });
});
