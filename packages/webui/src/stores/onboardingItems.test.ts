/** Onboarding-items registry: versioned configured map, corrupt-storage
 *  tolerance, registry order and the reactive Pinia surface. The
 *  module-level reactive map hydrates from localStorage at import time, so
 *  every case re-imports the module against a freshly seeded storage
 *  (vi.resetModules) — the same shape statsPrefs.test.ts uses. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ONBOARDING_ITEM_KEYS,
  ONBOARDING_ITEMS,
  ONBOARDING_ITEMS_STORAGE_KEY,
  createDeltaRaiseLatch,
  parseConfiguredItems,
  shouldRaiseDelta,
} from "./onboardingItems";

/** The shared Rust constant lives outside the webui package; resolve it from
 *  this test file so the check is independent of the process cwd. */
function rustCurrentVersionSource(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(
    resolve(here, "../../../app/tauri_shared/src/match_sharing.rs"),
    "utf8",
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
  setActivePinia(createPinia());
});

describe("ONBOARDING_ITEMS registry", () => {
  it("is keyed by item name with a numeric version, and lists its keys in order", () => {
    expect(Object.keys(ONBOARDING_ITEMS)).toEqual(["liveWinprob", "matchSharing"]);
    expect(ONBOARDING_ITEMS.liveWinprob).toBe(1);
    expect(ONBOARDING_ITEMS.matchSharing).toBe(1);
    expect(ONBOARDING_ITEM_KEYS).toEqual(["liveWinprob", "matchSharing"]);
  });

  it("pins matchSharing to the Rust MATCH_SHARING_CURRENT_VERSION (the two must move together)", () => {
    // The onboarding item version and the Rust consent version are a single
    // contract: bumping only one re-asks at the wrong version or enables an
    // old consent text. Keep these literals in lockstep in the same change.
    const source = rustCurrentVersionSource();
    const hit = source.match(/MATCH_SHARING_CURRENT_VERSION:\s*u32\s*=\s*(\d+)\s*;/);
    expect(hit, "MATCH_SHARING_CURRENT_VERSION literal in match_sharing.rs").toBeTruthy();
    expect(Number(hit![1])).toBe(ONBOARDING_ITEMS.matchSharing);
  });
});

describe("parseConfiguredItems", () => {
  it("reads an absent blob as empty", () => {
    expect(parseConfiguredItems(null)).toEqual({});
  });

  it("treats corrupt JSON as empty", () => {
    expect(parseConfiguredItems("{not json")).toEqual({});
  });

  it("treats a non-object blob as empty", () => {
    expect(parseConfiguredItems("[]")).toEqual({});
    expect(parseConfiguredItems("\"liveWinprob\"")).toEqual({});
    expect(parseConfiguredItems("42")).toEqual({});
    expect(parseConfiguredItems("null")).toEqual({});
  });

  it("keeps known keys with finite numbers and drops junk", () => {
    expect(
      parseConfiguredItems(
        JSON.stringify({ liveWinprob: 1, matchSharing: 0, unknownItem: 7 }),
      ),
    ).toEqual({ liveWinprob: 1, matchSharing: 0 });
    // Wrong-typed and non-finite values are dropped before the map (JSON has no
    // NaN literal — `null` is what one serializes to).
    expect(
      parseConfiguredItems(
        JSON.stringify({ liveWinprob: "1", matchSharing: null }),
      ),
    ).toEqual({});
  });
});

describe("pendingItems / isConfigured", () => {
  it("starts with every item pending and nothing stored", async () => {
    const mod = await import("./onboardingItems");
    expect(mod.pendingItems()).toEqual(["liveWinprob", "matchSharing"]);
    expect(mod.isConfigured("liveWinprob")).toBe(false);
    expect(localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY)).toBeNull();
  });

  it("treats a corrupt stored blob as empty — every item pending", async () => {
    localStorage.setItem(ONBOARDING_ITEMS_STORAGE_KEY, "{not json");
    const mod = await import("./onboardingItems");
    expect(mod.pendingItems()).toEqual(["liveWinprob", "matchSharing"]);
  });

  it("reads a stored version as configured once it reaches the current one", async () => {
    localStorage.setItem(
      ONBOARDING_ITEMS_STORAGE_KEY,
      JSON.stringify({ liveWinprob: 1, matchSharing: 1 }),
    );
    const mod = await import("./onboardingItems");
    expect(mod.pendingItems()).toEqual([]);
    expect(mod.isConfigured("liveWinprob")).toBe(true);
    expect(mod.isConfigured("matchSharing")).toBe(true);
  });

  it("re-asks an item whose stored version is older than the registry", async () => {
    // A bump of ONBOARDING_ITEMS[key] alone turns a configured item pending
    // again — simulate it by storing a version below the current one.
    localStorage.setItem(
      ONBOARDING_ITEMS_STORAGE_KEY,
      JSON.stringify({ liveWinprob: ONBOARDING_ITEMS.liveWinprob - 1, matchSharing: 1 }),
    );
    const mod = await import("./onboardingItems");
    expect(mod.pendingItems()).toEqual(["liveWinprob"]);
  });

  it("answers in registry order whatever the storage order", async () => {
    // Reverse registry order on disk; the pending list still follows the
    // registry.
    localStorage.setItem(
      ONBOARDING_ITEMS_STORAGE_KEY,
      JSON.stringify({ matchSharing: 1, liveWinprob: 0 }),
    );
    const mod = await import("./onboardingItems");
    expect(Object.keys(JSON.parse(localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY)!))).toEqual([
      "matchSharing",
      "liveWinprob",
    ]);
    expect(mod.pendingItems()).toEqual(["liveWinprob"]);
  });
});

describe("markConfigured", () => {
  it("writes the CURRENT version and drops the item from pending", async () => {
    const mod = await import("./onboardingItems");
    mod.markConfigured("liveWinprob");
    expect(mod.pendingItems()).toEqual(["matchSharing"]);
    expect(mod.isConfigured("liveWinprob")).toBe(true);
    expect(JSON.parse(localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY)!)).toEqual({
      liveWinprob: ONBOARDING_ITEMS.liveWinprob,
    });
    mod.markConfigured("matchSharing");
    expect(mod.pendingItems()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY)!)).toEqual({
      liveWinprob: 1,
      matchSharing: 1,
    });
  });

  it("keeps answering configured for the session when storage throws", async () => {
    const mod = await import("./onboardingItems");
    const spy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    try {
      expect(() => mod.markConfigured("matchSharing")).not.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(mod.isConfigured("matchSharing")).toBe(true);
    expect(mod.pendingItems()).toEqual(["liveWinprob"]);
  });

  it("keeps an earlier item's record when a later one is marked", async () => {
    const mod = await import("./onboardingItems");
    mod.markConfigured("liveWinprob");
    mod.markConfigured("matchSharing");
    // A fresh import (new module instance) reads BOTH records back.
    vi.resetModules();
    const fresh = await import("./onboardingItems");
    expect(fresh.pendingItems()).toEqual([]);
  });
});

describe("useOnboardingItemsStore", () => {
  it("exposes the reactive configured map and a pending getter that tracks it", async () => {
    const mod = await import("./onboardingItems");
    const store = mod.useOnboardingItemsStore();
    expect(store.pending).toEqual(["liveWinprob", "matchSharing"]);
    expect(store.configured.liveWinprob).toBeUndefined();

    store.mark("liveWinprob");
    expect(store.configured.liveWinprob).toBe(1);
    expect(store.pending).toEqual(["matchSharing"]);
    // The store hands out the module-level singleton: the plain helper
    // agrees with it.
    expect(mod.isConfigured("liveWinprob")).toBe(true);
  });
});

describe("shouldRaiseDelta (the delta wizard's boot rule)", () => {
  const base = {
    fullUp: false,
    deltaAskedThisBoot: false,
    fullRanThisBoot: false,
    completed: true,
    pending: 1,
  };

  it("raises for an existing user with a pending item", () => {
    expect(shouldRaiseDelta(base)).toBe(true);
  });

  it("never raises while the full wizard is up or ran this boot (full asks everything)", () => {
    expect(shouldRaiseDelta({ ...base, fullUp: true })).toBe(false);
    expect(shouldRaiseDelta({ ...base, fullRanThisBoot: true })).toBe(false);
  });

  it("raises once per boot — a delta already up or run holds the next one", () => {
    expect(shouldRaiseDelta({ ...base, deltaAskedThisBoot: true })).toBe(false);
  });

  it("stays down for a brand-new user (no completed marker) or nothing pending", () => {
    expect(shouldRaiseDelta({ ...base, completed: false })).toBe(false);
    expect(shouldRaiseDelta({ ...base, pending: 0 })).toBe(false);
  });
});
describe("createDeltaRaiseLatch (AppShell delta visibility)", () => {
  const pending = {
    fullUp: false,
    fullRanThisBoot: false,
    completed: true,
    pending: 1,
  };

  it("raises once per boot and stays down after close", () => {
    const latch = createDeltaRaiseLatch();
    expect(latch.update(pending)).toBe(true);
    expect(latch.up).toBe(true);
    expect(latch.raisedThisBoot).toBe(true);

    latch.close();
    expect(latch.up).toBe(false);
    // The closed delta is not raised again even while the item remains pending.
    expect(latch.update(pending)).toBe(false);
    expect(latch.up).toBe(false);
  });

  it("keeps up true when the last item is answered mid-run", () => {
    const latch = createDeltaRaiseLatch();
    expect(latch.update({ ...pending, pending: 1 })).toBe(true);
    // A one-item delta flipping the last switch leaves zero pending; the
    // raised window must not snap shut under the user before finish().
    expect(latch.update({ ...pending, pending: 0 })).toBe(false);
    expect(latch.up).toBe(true);
    expect(latch.raisedThisBoot).toBe(true);
  });

  it("never raises while the full wizard is up, and a full run this boot suppresses it", () => {
    const full = createDeltaRaiseLatch();
    expect(full.update({ ...pending, fullUp: true })).toBe(false);
    expect(full.up).toBe(false);
    expect(full.raisedThisBoot).toBe(false);

    const ran = createDeltaRaiseLatch();
    expect(ran.update({ ...pending, fullRanThisBoot: true })).toBe(false);
    expect(ran.up).toBe(false);
    expect(ran.raisedThisBoot).toBe(false);
  });

  it("does not raise for a new user or when nothing is pending", () => {
    const fresh = createDeltaRaiseLatch();
    expect(fresh.update({ ...pending, completed: false })).toBe(false);
    expect(fresh.update({ ...pending, pending: 0 })).toBe(false);
    expect(fresh.up).toBe(false);
  });

  it("does not re-raise for a different pending item after close", () => {
    const latch = createDeltaRaiseLatch();
    latch.update(pending);
    expect(latch.up).toBe(true);
    latch.close();
    // The latch is per boot: pending changes after close do not reopen it.
    expect(latch.update({ ...pending, pending: 1 })).toBe(false);
    expect(latch.up).toBe(false);
  });
});
