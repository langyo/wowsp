/** The replay rail's progressive outcome resolver — the budgeted round
 *  chain behind the list's outcome badges (fake timers; a mocked api; the
 *  real Pinia store so the merge path is exercised end to end). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { computed, defineComponent, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";

import { api, type ReplayMetaLite, type ReplayOutcome, type ReplayOutcomeResolution } from "@/api";
import { useReplayStore } from "@/stores/replay";
import {
  OUTCOME_ROUND_BUDGET,
  OUTCOME_ROUND_PATH_CAP,
  OUTCOME_ROUND_YIELD_MS,
  resetOutcomeResolverFailureForTests,
  useReplayOutcomeResolver,
} from "./useReplayOutcomeResolver";

vi.mock("@/api", () => ({
  api: { resolveReplayOutcomes: vi.fn() },
}));

enableAutoUnmount(afterEach);

const WIN: ReplayOutcome = { result: "win", reason: "points" };
const LOSS: ReplayOutcome = { result: "loss", reason: "timeout" };

const lite = (path: string): ReplayMetaLite => ({ path, playerCount: 1, outcome: null });

/** `resolved` entries for the given paths, nothing pending. */
const resolveAll = (paths: string[], outcome: ReplayOutcome = WIN): ReplayOutcomeResolution => ({
  resolved: paths.map((path) => ({ path, outcome })),
  pending: [],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const resolve = () => vi.mocked(api.resolveReplayOutcomes);

/** Flush microtasks and run the timers due within `ms`. */
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

/** A host like the view: feeds the resolver the rows it currently shows —
 *  the store's list up to the current page (external picks included by the
 *  store's merge, see the store suite). */
function mountHost() {
  const store = useReplayStore();
  const shown = ref(Number.POSITIVE_INFINITY);
  const rows = computed(() => store.list.slice(0, shown.value));
  const Host = defineComponent({
    setup() {
      useReplayOutcomeResolver(rows);
      return () => null;
    },
  });
  return { wrapper: mount(Host), shown };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  resetOutcomeResolverFailureForTests();
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useReplayOutcomeResolver", () => {
  it("asks at once for the shown rows still lacking an outcome, and merges the reply through the store", async () => {
    const store = useReplayStore();
    store.list = [lite("a"), { ...lite("b"), outcome: WIN }, lite(""), lite("c")];
    resolve()
      .mockResolvedValueOnce({ resolved: [{ path: "a", outcome: LOSS }], pending: ["c"] })
      .mockResolvedValueOnce(resolveAll(["c"]));
    mountHost();
    expect(resolve()).toHaveBeenCalledTimes(1);
    // Decided rows and rows without a usable path are never asked for.
    expect(resolve()).toHaveBeenCalledWith(["a", "c"], OUTCOME_ROUND_BUDGET);
    await tick(OUTCOME_ROUND_YIELD_MS);
    expect(resolve()).toHaveBeenLastCalledWith(["c"], OUTCOME_ROUND_BUDGET);
    await tick(OUTCOME_ROUND_YIELD_MS);
    expect(resolve()).toHaveBeenCalledTimes(2);
    expect(store.list.map((r) => r.outcome)).toEqual([LOSS, WIN, null, WIN]);
  });

  it("yields between rounds — its own merges do not restart it — and stops when nothing is pending", async () => {
    const store = useReplayStore();
    store.list = [lite("a"), lite("b")];
    resolve()
      .mockResolvedValueOnce({ resolved: [{ path: "a", outcome: WIN }], pending: ["b"] })
      .mockResolvedValueOnce(resolveAll(["b"], LOSS));
    mountHost();
    await tick();
    expect(resolve()).toHaveBeenCalledTimes(1);
    // The merge replaced the store's rows (a fresh input array for the
    // watcher) yet no second round fired — the chain keeps its yield.
    expect(store.list[0].outcome).toEqual(WIN);
    await tick(OUTCOME_ROUND_YIELD_MS - 1);
    expect(resolve()).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(resolve()).toHaveBeenCalledTimes(2);
    // Only what is still pending is asked again.
    expect(resolve()).toHaveBeenLastCalledWith(["b"], OUTCOME_ROUND_BUDGET);
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(2);
    expect(store.list[1].outcome).toEqual(LOSS);
  });

  it("caps the paths per round", async () => {
    const store = useReplayStore();
    store.list = Array.from({ length: OUTCOME_ROUND_PATH_CAP + 50 }, (_, i) => lite(`r${i}`));
    resolve().mockImplementation(async (paths: string[]) => resolveAll(paths));
    mountHost();
    await tick();
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(resolve().mock.calls[0][0]).toHaveLength(OUTCOME_ROUND_PATH_CAP);
    await tick(OUTCOME_ROUND_YIELD_MS);
    expect(resolve()).toHaveBeenCalledTimes(2);
    expect(resolve().mock.calls[1][0]).toHaveLength(50);
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(2);
    expect(store.list.every((r) => r.outcome)).toBe(true);
  });

  it("drops a retired round's reply when the input changes mid-flight, then asks afresh once it settles", async () => {
    const store = useReplayStore();
    store.list = [lite("a")];
    const first = deferred<ReplayOutcomeResolution>();
    const second = deferred<ReplayOutcomeResolution>();
    resolve()
     .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    mountHost();
    expect(resolve()).toHaveBeenCalledTimes(1);

    // The player scrolls: a new row enters the shown page → a new sequence.
    store.list = [...store.list, lite("b")];
    await nextTick();
    // The retired round's call is still in flight; the new one waits for it
    // rather than stacking a second decode batch.
    expect(resolve()).toHaveBeenCalledTimes(1);

    first.resolve(resolveAll(["a"], WIN));
    await tick();
    // Stale: never applied …
    expect(store.list[0].outcome).toBeNull();
    // … and the fresh round asks for both shown rows.
    expect(resolve()).toHaveBeenCalledTimes(2);
    expect(resolve()).toHaveBeenLastCalledWith(["a", "b"], OUTCOME_ROUND_BUDGET);
    second.resolve(resolveAll(["a", "b"], LOSS));
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(store.list.map((r) => r.outcome)).toEqual([LOSS, LOSS]);
  });

  it("cancels the chain on unmount — a late reply is dropped and no further round starts", async () => {
    const store = useReplayStore();
    store.list = [lite("a"), lite("b")];
    const first = deferred<ReplayOutcomeResolution>();
    resolve().mockReturnValueOnce(first.promise);
    const { wrapper } = mountHost();
    expect(resolve()).toHaveBeenCalledTimes(1);
    wrapper.unmount();
    first.resolve({ resolved: [{ path: "a", outcome: WIN }], pending: ["b"] });
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(store.list.map((r) => r.outcome)).toEqual([null, null]);
  });

  it("ends the chain when a round resolves nothing", async () => {
    const store = useReplayStore();
    store.list = [lite("a")];
    resolve().mockResolvedValueOnce({ resolved: [], pending: ["a"] });
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(store.list[0].outcome).toBeNull();
  });

 it("stops silently when the host rejects, and never asks again this session", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const store = useReplayStore();
    store.list = [lite("a")];
    resolve().mockRejectedValueOnce("not served by this host (HTTP 404)");
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    // One console line, no throw (an unhandled rejection would fail the test).
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0][0]).toContain("replay outcome resolution unavailable");
    expect(store.list[0].outcome).toBeNull();

    // A later input change …
    store.list = [lite("a"), lite("b"), lite("c")];
    await nextTick();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);

    // … nor a fresh mount re-asks a host that already said no.
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
  });

  it("ends the chain when a reply changes nothing — entries without an outcome are not re-asked forever", async () => {
    const store = useReplayStore();
    store.list = [lite("a"), lite("b")];
    // A malformed host answer: every call "resolves" a with nothing in it.
    resolve().mockResolvedValue({
      resolved: [{ path: "a", outcome: null as unknown as ReplayOutcome }],
      pending: [],
    });
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 10);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(store.list.map((r) => r.outcome)).toEqual([null, null]);
  });

  it("restarts when a reload drops a known outcome back to unknown", async () => {
    const store = useReplayStore();
    store.list = [{ ...lite("a"), outcome: WIN }];
    resolve().mockResolvedValueOnce(resolveAll(["a"], LOSS));
    mountHost();
    // Nothing is pending, so no round runs at all …
    await tick(OUTCOME_ROUND_YIELD_MS * 2);
    expect(resolve()).not.toHaveBeenCalled();
    // … until a reload hands the same path back with the outcome unknown.
    store.list = [lite("a")];
    await nextTick();
    expect(resolve()).toHaveBeenCalledTimes(1);
    await tick(OUTCOME_ROUND_YIELD_MS * 2);
    expect(store.list[0].outcome).toEqual(LOSS);
  });

 it("also treats a synchronous throw from the api as a host rejection", async () => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const store = useReplayStore();
    store.list = [lite("a")];
   resolve().mockImplementation(() => {
     throw new Error("resolveReplayOutcomes is not a function");
    });
   mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(store.list[0].outcome).toBeNull();
  });
});
