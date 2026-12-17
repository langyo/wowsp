/** The replay rail's progressive outcome resolver — the budgeted round
 *  chain behind the list's outcome badges (fake timers; a mocked api; the
 *  real Pinia store so the merge path is exercised end to end). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { computed, defineComponent, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";

import { api, type ReplayMetaLite, type ReplayOutcome, type ReplayOutcomeResolution } from "@/api";
import { useReplayStore } from "@/stores/replay";
import { HostUnsupportedError } from "@/transport/types";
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

/** A replay container path — only container paths are ever asked for. */
const P = (name: string) => `${name}.wowsreplay`;
const lite = (name: string): ReplayMetaLite => ({ path: P(name), playerCount: 1, outcome: null });

/** `resolved` entries for the given names, nothing pending. */
const resolveAll = (names: string[], outcome: ReplayOutcome = WIN): ReplayOutcomeResolution => ({
  resolved: names.map((name) => ({ path: P(name), outcome })),
  pending: [],
});

/** The browser transport's "this host has no route for the command". */
const unsupported = () => new HostUnsupportedError("resolve_replay_outcomes", "HTTP 404");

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
 *  the store's list up to the current page. */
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
    store.list = [
      lite("a"),
      { ...lite("b"), outcome: WIN },
      { path: "", playerCount: 1, outcome: null },
      lite("c"),
      // A picked file renamed away from its container extension: never asked.
      { ...lite("d"), path: "replay.txt" },
    ];
    resolve()
      .mockResolvedValueOnce({ resolved: [{ path: P("a"), outcome: LOSS }], pending: [P("c")] })
      .mockResolvedValueOnce(resolveAll(["c"]));
    mountHost();
    expect(resolve()).toHaveBeenCalledTimes(1);
    // Decided rows, rows without a usable path and non-container paths are
    // never asked for.
    expect(resolve()).toHaveBeenCalledWith([P("a"), P("c")], OUTCOME_ROUND_BUDGET);
    await tick(OUTCOME_ROUND_YIELD_MS);
    expect(resolve()).toHaveBeenLastCalledWith([P("c")], OUTCOME_ROUND_BUDGET);
    await tick(OUTCOME_ROUND_YIELD_MS);
    expect(resolve()).toHaveBeenCalledTimes(2);
    expect(store.list.map((r) => r.outcome)).toEqual([LOSS, WIN, null, WIN, null]);
  });

  it("yields between rounds — its own merges do not restart it — and stops when nothing is pending", async () => {
    const store = useReplayStore();
    store.list = [lite("a"), lite("b")];
    resolve()
      .mockResolvedValueOnce({ resolved: [{ path: P("a"), outcome: WIN }], pending: [P("b")] })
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
    expect(resolve()).toHaveBeenLastCalledWith([P("b")], OUTCOME_ROUND_BUDGET);
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(2);
    expect(store.list[1].outcome).toEqual(LOSS);
  });

  it("caps the paths per round", async () => {
    const store = useReplayStore();
    store.list = Array.from({ length: OUTCOME_ROUND_PATH_CAP + 50 }, (_, i) => lite(`r${i}`));
    resolve().mockImplementation(async (paths: string[]) => ({
      resolved: paths.map((path) => ({ path, outcome: WIN })),
      pending: [],
    }));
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
    resolve().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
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
    expect(resolve()).toHaveBeenLastCalledWith([P("a"), P("b")], OUTCOME_ROUND_BUDGET);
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
    first.resolve({ resolved: [{ path: P("a"), outcome: WIN }], pending: [P("b")] });
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(store.list.map((r) => r.outcome)).toEqual([null, null]);
  });

  it("ends the chain when a round resolves nothing", async () => {
    const store = useReplayStore();
    store.list = [lite("a")];
    resolve().mockResolvedValueOnce({ resolved: [], pending: [P("a")] });
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(store.list[0].outcome).toBeNull();
  });

  it("ends the chain when a reply changes nothing — entries without an outcome are not re-asked forever", async () => {
    const store = useReplayStore();
    store.list = [lite("a"), lite("b")];
    // A malformed host answer: every call "resolves" a with nothing in it.
    resolve().mockResolvedValue({
      resolved: [{ path: P("a"), outcome: null as unknown as ReplayOutcome }], // ts-escape-ok: test double — a malformed host answer with no outcome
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

  it("ends the chain silently on a transient rejection — and the next input change asks again", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const store = useReplayStore();
    store.list = [lite("a")];
    resolve().mockRejectedValueOnce("transient: the IPC channel closed");
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    // One console line, no throw (an unhandled rejection would fail the test).
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0][0]).toContain("replay outcome resolution unavailable");
    expect(store.list[0].outcome).toBeNull();

    // A transient failure is no verdict on the host: the next input change
    // asks again …
    store.list = [lite("a"), lite("b")];
    resolve().mockResolvedValueOnce(resolveAll(["a", "b"]));
    await nextTick();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(2);
    // … and this time the rows get their badges.
    expect(store.list.map((r) => r.outcome)).toEqual([WIN, WIN]);
  });

  it("ends the chain silently on a synchronous throw from the api (not memoised)", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const store = useReplayStore();
    store.list = [lite("a")];
    resolve().mockImplementationOnce(() => {
      throw new Error("resolveReplayOutcomes is not a function");
    });
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledTimes(1);
    expect(store.list[0].outcome).toBeNull();
    store.list = [lite("a"), lite("b")];
    resolve().mockResolvedValueOnce(resolveAll(["a", "b"]));
    await nextTick();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(2);
    expect(store.list.map((r) => r.outcome)).toEqual([WIN, WIN]);
  });

  it("memoises an UNSUPPORTED host for the whole session — never asked again", async () => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const store = useReplayStore();
    store.list = [lite("a")];
    resolve().mockRejectedValueOnce(unsupported());
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(store.list[0].outcome).toBeNull();

    // A later input change …
    store.list = [lite("a"), lite("b"), lite("c")];
    await nextTick();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);

    // … nor a fresh mount re-asks a host that said it does not serve the command.
    mountHost();
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
  });

  it("does not issue the round that waited on a call which turned out to be unsupported", async () => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const store = useReplayStore();
    store.list = [lite("a")];
    const first = deferred<ReplayOutcomeResolution>();
    resolve().mockReturnValueOnce(first.promise);
    mountHost();
    expect(resolve()).toHaveBeenCalledTimes(1);

    // The input changes while that call is in flight: the new generation
    // waits for it …
    store.list = [...store.list, lite("b")];
    await nextTick();
    expect(resolve()).toHaveBeenCalledTimes(1);

    // … and the retired call settles as "not served by this host": the
    // waiter must not ask.
    first.reject(unsupported());
    await tick(OUTCOME_ROUND_YIELD_MS * 4);
    expect(resolve()).toHaveBeenCalledTimes(1);
    expect(store.list.map((r) => r.outcome)).toEqual([null, null]);
  });
});
