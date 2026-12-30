/** reviewPiggy — the review card's representative piggy pick. Pins the
 *  pool mapping per card state, the deterministic per-battle rotation, and
 *  that every reachable state resolves to a bundled `/piggy/*.webp` URL. */
import { describe, expect, it } from "vitest";

import { piggyFor, piggyHash, piggyPoolKey, type PiggySlot } from "./reviewPiggy";
import type { BattleReview } from "./battleKudos";

function review(over: Partial<BattleReview> = {}): BattleReview {
  return {
    tone: "praise",
    tier: "great",
    source: "baseline",
    highlights: [],
    achievements: [],
    damage: 100_000,
    frags: 1,
    sunk: false,
    settled: true,
    ...over,
  };
}

describe("piggyPoolKey", () => {
  it("maps the loading face to its own pool", () => {
    expect(piggyPoolKey({ kind: "loading" })).toBe("loading");
  });

  it("maps praise tiers to per-tier pools", () => {
    for (const tier of ["good", "great", "stellar"] as const) {
      expect(piggyPoolKey({ kind: "review", review: review({ tier }) })).toBe(`praise:${tier}`);
    }
  });

  it("routes AI-sourced praise and every encouragement to voice pools", () => {
    expect(
      piggyPoolKey({ kind: "review", review: review({ source: "ai" }) }),
    ).toBe("praise:ai");
    for (const source of ["baseline", "ai", "default"] as const) {
      expect(
        piggyPoolKey({ kind: "review", review: review({ tone: "encourage", tier: "encourage", source }) }),
      ).toBe(`encourage:${source}`);
    }
  });
});

describe("piggyFor", () => {
  it("always returns a bundled /piggy/*.webp URL", () => {
    const slots: PiggySlot[] = [
      { kind: "loading" },
      { kind: "review", review: review() },
      { kind: "review", review: review({ tone: "encourage", tier: "encourage", source: "default" }) },
    ];
    for (const slot of slots) {
      for (const key of [null, "a.wowsreplay", "b.wowsreplay"]) {
        expect(piggyFor(slot, key)).toMatch(/^\/piggy\/[a-z-]+\.webp$/);
      }
    }
  });

  it("is deterministic per battle and rotates across battles", () => {
    const slot: PiggySlot = { kind: "review", review: review({ tone: "encourage", tier: "encourage", source: "baseline" }) };
    expect(piggyFor(slot, "same.wowsreplay")).toBe(piggyFor(slot, "same.wowsreplay"));
    const pool = new Set([
      piggyFor(slot, "a.wowsreplay"),
      piggyFor(slot, "b.wowsreplay"),
      piggyFor(slot, "c.wowsreplay"),
      piggyFor(slot, "d.wowsreplay"),
    ]);
    // The two-pig encouragement pool must actually rotate: four battles
    // cannot all land on the same sticker.
    expect(pool.size).toBeGreaterThan(1);
  });

  it("hashes stably (FNV-1a known vectors)", () => {
    expect(piggyHash("")).toBe(0x811c9dc5);
    expect(piggyHash("a")).toBe(piggyHash("a"));
    expect(piggyHash("a")).not.toBe(piggyHash("b"));
  });
});
