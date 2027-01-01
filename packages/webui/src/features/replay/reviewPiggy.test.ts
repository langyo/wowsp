/** reviewPiggy — the review card's representative piggy pick. Pins the
 *  pool mapping per card state, the deterministic per-battle pick, and
 *  that every reachable state resolves to a bundled `/piggy/*.webp` URL. */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { POOLS, piggyFor, piggyHash, piggyPoolKey, type PiggySlot } from "./reviewPiggy";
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
      expect(piggyPoolKey({ kind: "review", review: review({ tier, source: "baseline" }) })).toBe(
        `praise:${tier}`,
      );
    }
  });

  it("routes encouragement and the neutral report to their own pools", () => {
    expect(
      piggyPoolKey({
        kind: "review",
        review: review({ tone: "encourage", tier: "encourage", source: "baseline" }),
      }),
    ).toBe("encourage:baseline");
    expect(
      piggyPoolKey({
        kind: "review",
        review: review({ tone: "neutral", tier: "neutral", source: "default" }),
      }),
    ).toBe("neutral");
  });
});

describe("piggyFor", () => {
  it("always returns a bundled /piggy/*.webp URL (file existence pinned below)", () => {
    const slots: PiggySlot[] = [
      { kind: "loading" },
      { kind: "review", review: review() },
      { kind: "review", review: review({ tone: "encourage", tier: "encourage", source: "baseline" }) },
      { kind: "review", review: review({ tone: "neutral", tier: "neutral", source: "default" }) },
    ];
    for (const slot of slots) {
      for (const key of [null, "a.wowsreplay", "b.wowsreplay"]) {
        expect(piggyFor(slot, key)).toMatch(/^\/piggy\/[a-z-]+\.webp$/);
      }
    }
  });

  it("is deterministic per battle", () => {
    const slot: PiggySlot = { kind: "review", review: review() };
    expect(piggyFor(slot, "same.wowsreplay")).toBe(piggyFor(slot, "same.wowsreplay"));
    // Pools are deliberately curated small (often single-entry, see POOLS):
    // only verified-clean cutouts ship, so the pick is stable per battle and
    // per voice rather than rotating through unverified entries.
    expect(piggyFor(slot, "a.wowsreplay")).toBe(piggyFor(slot, "b.wowsreplay"));
  });

  it("picks the app mascot for encouragement and the neutral report", () => {
    const slots: PiggySlot[] = [
      {
        kind: "review",
        review: review({ tone: "encourage", tier: "encourage", source: "baseline" }),
      },
      {
        kind: "review",
        review: review({ tone: "neutral", tier: "neutral", source: "default" }),
      },
    ];
    for (const slot of slots) {
      expect(piggyFor(slot, "x.wowsreplay")).toBe("/piggy/pig-mascot.webp");
    }
  });

  it("hashes stably (FNV-1a known vectors)", () => {
    expect(piggyHash("")).toBe(0x811c9dc5);
    expect(piggyHash("a")).toBe(0xe40c292c);
    expect(piggyHash("a")).toBe(piggyHash("a"));
    expect(piggyHash("a")).not.toBe(piggyHash("b"));
  });
});

describe("bundled sticker assets", () => {
  it("resolves every pool entry to a real file under src/res/piggy", () => {
    // MUT:asset-exists — a renamed sticker in the pool without the matching
    // file would ship a broken <img> (404), and only this fs-level check
    // catches it: the URL-shape assertions above accept any name.
    for (const names of Object.values(POOLS)) {
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        expect(existsSync(join(process.cwd(), "src/res/piggy", name + ".webp"))).toBe(
          true,
        );
      }
    }
  });
});
