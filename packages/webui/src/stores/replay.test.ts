import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toRaw } from "vue";

import { api, type ReplayMeta, type ReplayMetaLite, type ReplayOutcome } from "@/api";
import { useReplayStore } from "./replay";
import { useReplayParser } from "@/features/replay/useReplayParser";

vi.mock("@/api", () => ({
  api: { readReplayHeader: vi.fn(), listReplaysMeta: vi.fn() },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const meta = (path: string): ReplayMeta => ({ path, vehicles: [], raw: {} });

beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
});

describe("replay selection", () => {
  it("retains the selected card across remounts while its header is pending", async () => {
    const pending = deferred<ReplayMeta>();
    vi.mocked(api.readReplayHeader).mockReturnValue(pending.promise);
    const firstView = useReplayParser();
    const opened = firstView.open("cn-match.wowsreplay");
    const remountedView = useReplayParser();
    expect(remountedView.current.value).toBeNull();
    expect(remountedView.selectedPath.value).toBe("cn-match.wowsreplay");
    pending.resolve(meta("cn-match.wowsreplay"));
    await opened;
    expect(remountedView.selectedPath.value).toBe(remountedView.current.value?.path);
    remountedView.clear();
    expect(remountedView.selectedPath.value).toBeNull();
  });

  it("keeps the newest selection when headers finish in reverse order", async () => {
    const old = deferred<ReplayMeta>();
    const latest = deferred<ReplayMeta>();
    vi.mocked(api.readReplayHeader).mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    const store = useReplayStore();
    const first = store.open("old.wowsreplay");
    const second = store.open("latest.wowsreplay");
    latest.resolve(meta("latest.wowsreplay"));
    await second;
    old.resolve(meta("old.wowsreplay"));
    await first;
    expect(store.current?.path).toBe("latest.wowsreplay");
    expect(store.loading).toBe(false);
  });

  it("keeps loading the latest selection after an older request fails", async () => {
    const old = deferred<ReplayMeta>();
    const latest = deferred<ReplayMeta>();
    vi.mocked(api.readReplayHeader).mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    const store = useReplayStore();
    store.current = meta("previous.wowsreplay");
    const first = store.open("old.wowsreplay");
    const second = store.open("latest.wowsreplay");
    expect(store.current).toBeNull();
    old.reject("old replay unreadable");
    await first;
    expect(store.loading).toBe(true);
    expect(store.error).toBeNull();
    latest.resolve(meta("latest.wowsreplay"));
    await second;
    expect(store.current?.path).toBe("latest.wowsreplay");
  });

  it("does not reopen a selection after it was cleared", async () => {
    const pending = deferred<ReplayMeta>();
    vi.mocked(api.readReplayHeader).mockReturnValue(pending.promise);
    const store = useReplayStore();
    const opened = store.open("closed.wowsreplay");
    store.clear();
    expect(store.loading).toBe(false);
    pending.resolve(meta("closed.wowsreplay"));
    await opened;
    expect(store.current).toBeNull();
  });

  it("cancels a pending selection when its external card is removed", async () => {
    const pending = deferred<ReplayMeta>();
    vi.mocked(api.readReplayHeader).mockReturnValue(pending.promise);
    const store = useReplayStore();
    store.external = [{ path: "removed.wowsreplay", playerCount: 0 }];
    const opened = store.open("removed.wowsreplay");
    store.removeExternal("removed.wowsreplay");
    pending.resolve(meta("removed.wowsreplay"));
    await opened;
    expect(store.external).toEqual([]);
    expect(store.current).toBeNull();
    expect(store.loading).toBe(false);
  });

  it("keeps a different pending selection when another card is removed", async () => {
    const pending = deferred<ReplayMeta>();
    vi.mocked(api.readReplayHeader).mockReturnValue(pending.promise);
    const store = useReplayStore();
    store.current = meta("removed.wowsreplay");
    const opened = store.open("selected.wowsreplay");
    store.removeExternal("removed.wowsreplay");
    pending.resolve(meta("selected.wowsreplay"));
    await opened;
    expect(store.current?.path).toBe("selected.wowsreplay");
  });

  it("shows string errors returned by Tauri commands", async () => {
    vi.mocked(api.readReplayHeader).mockRejectedValue("invalid replay header");
    const store = useReplayStore();
    await store.open("bad.wowsreplay");
    expect(store.error).toBe("invalid replay header");
    expect(store.current).toBeNull();
    expect(store.loading).toBe(false);
    expect(await store.addExternal(["bad.wowsreplay"])).toEqual({
      added: [], failed: [{ path: "bad.wowsreplay", error: "invalid replay header" }],
    });
  });
});

describe("replay outcome merge", () => {
  const WIN: ReplayOutcome = { result: "win", reason: "points" };
  const LOSS: ReplayOutcome = { result: "loss", reason: null };
  const DRAW: ReplayOutcome = { result: "draw", reason: "timeout" };
  const lite = (path: string): ReplayMetaLite => ({ path, playerCount: 1, outcome: null });

  it("merges resolved outcomes into the scanned list and the external picks by path", () => {
    const store = useReplayStore();
    const a = lite("a.wowsreplay");
    const b = lite("b.wowsreplay");
    const x = lite("shared.wowsreplay");
    store.list = [a, b];
    store.external = [x];
    store.applyOutcomes([
      { path: "a.wowsreplay", outcome: WIN },
      { path: "shared.wowsreplay", outcome: LOSS },
      { path: "ghost.wowsreplay", outcome: DRAW },
    ]);
    expect(store.list.map((r) => r.outcome)).toEqual([WIN, null]);
    expect(store.external.map((r) => r.outcome)).toEqual([LOSS]);
    // Immutable: the row objects handed in are left untouched, and a row
    // the merge did not change keeps its very object (cards bail out on it).
    expect(a.outcome).toBeNull();
    expect(toRaw(store.list[1])).toBe(b);
  });

  it("keeps a row that already carries the same verdict, and its array", () => {
    const store = useReplayStore();
    store.list = [{ ...lite("a.wowsreplay"), outcome: WIN }];
    const before = store.list;
    store.applyOutcomes([
      { path: "a.wowsreplay", outcome: { result: "win", reason: "points" } },
    ]);
    expect(store.list).toBe(before);
    // A different reason for the same verdict IS a change.
    store.applyOutcomes([{ path: "a.wowsreplay", outcome: { result: "win", reason: "base" } }]);
    expect(store.list).not.toBe(before);
    expect(store.list[0].outcome).toEqual({ result: "win", reason: "base" });
  });

  it("is a no-op for an empty reply or a reply without outcomes", () => {
    const store = useReplayStore();
    store.list = [lite("a.wowsreplay")];
    const before = store.list;
    store.applyOutcomes([]);
    store.applyOutcomes([{ path: "a.wowsreplay", outcome: undefined as unknown as ReplayOutcome }]); // ts-escape-ok: test double — a malformed entry without an outcome
    expect(store.list).toBe(before);
    expect(store.list[0].outcome).toBeNull();
  });
});
