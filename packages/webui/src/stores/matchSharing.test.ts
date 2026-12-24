/** MatchSharing store: Rust record is the source of truth. */
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@/api", () => ({
  api: { matchSharingGet: mocks.get, matchSharingSetConsent: mocks.set },
}));

import { useMatchSharingStore } from "./matchSharing";

const off = { consentVersion: null, acceptedAt: null, revokedAt: null, currentVersion: 1, enabled: false };
const on = { consentVersion: 1, acceptedAt: "2026-12-24T00:00:00Z", revokedAt: null, currentVersion: 1, enabled: true };

beforeEach(() => {
  mocks.get.mockReset();
  mocks.set.mockReset();
  localStorage.clear();
  setActivePinia(createPinia());
});

describe("useMatchSharingStore", () => {
  it("loads the Rust state; a null/unread state is disabled, and old consent is stale", async () => {
    mocks.get.mockResolvedValue(off);
    const store = useMatchSharingStore();
    expect(store.isEnabled).toBe(false);
    await store.load();
    expect(store.loaded).toBe(true);
    expect(store.isEnabled).toBe(false);
    mocks.get.mockResolvedValue({ ...off, consentVersion: 0, acceptedAt: "2025-01-01T00:00:00Z" });
    await store.load();
    expect(store.isStale).toBe(true);
    expect(store.isEnabled).toBe(false);
  });

  it("grants the current version and adopts the echoed enabled state", async () => {
    mocks.get.mockResolvedValue(off);
    mocks.set.mockResolvedValue(on);
    const store = useMatchSharingStore();
    await store.load();
    const next = await store.setConsent();
    expect(mocks.set).toHaveBeenCalledWith(1);
    expect(next).toEqual(on);
    expect(store.isEnabled).toBe(true);
    expect(store.error).toBeNull();
  });

  it("revokes with null and drops enabled immediately", async () => {
    mocks.get.mockResolvedValue(on);
    mocks.set.mockResolvedValue({ ...off, revokedAt: "2026-12-24T00:00:00Z" });
    const store = useMatchSharingStore();
    await store.load();
    expect(store.isEnabled).toBe(true);
    await store.revoke();
    expect(mocks.set).toHaveBeenCalledWith(null);
    expect(store.isEnabled).toBe(false);
    expect(store.state?.revokedAt).toBe("2026-12-24T00:00:00Z");
  });

  it("does not enable on a failed read and records the error", async () => {
    mocks.get.mockRejectedValue(new Error("ipc down"));
    const store = useMatchSharingStore();
    expect(await store.load()).toBe(false);
    expect(store.isEnabled).toBe(false);
    expect(store.error).toBe("ipc down");
    expect(store.busy).toBe(false);
  });

  it("does not optimistically enable on a failed write", async () => {
    mocks.get.mockResolvedValue(off);
    mocks.set.mockRejectedValue(new Error("disk full"));
    const store = useMatchSharingStore();
    await store.load();
    expect(await store.setConsent()).toBeNull();
    expect(store.isEnabled).toBe(false);
    expect(store.error).toBe("disk full");
  });

  it("writes after a confirmed load and ignores a slow earlier get", async () => {
    let resolveFirst: ((v: unknown) => void) | undefined;
    mocks.get.mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)));
    const store = useMatchSharingStore();
    // First get is still in flight; a second load answers and settles the state.
    void store.load();
    mocks.get.mockResolvedValue(off);
    await store.load();
    expect(store.state).toEqual(off);
    mocks.set.mockResolvedValue(on);
    const p = store.setConsent();
    resolveFirst?.(on);
    await p;
    expect(store.state).toEqual(on);
    expect(store.isEnabled).toBe(true);
  });
});