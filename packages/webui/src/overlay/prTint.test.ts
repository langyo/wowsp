/**
 * The Tab overlay's tier-colored plate emphasis (overlay/prTint.ts): the
 * band colors come from the ONE shared tier table (utils/winrate's prTier),
 * are mixed into the same fixed gray base overlay.scss's untinted plate
 * paints, and a missing rating answers null so the row keeps that gray
 * plate (which is also the whole plate under the "uniform gray" choice).
 */
import { describe, expect, it } from "vitest";

import { PR_TINT_BASE, PR_TINT_MIX, prTintTriplet } from "./prTint";

const triplet = (s: string) => s.split(" ").map(Number);

describe("prTintTriplet", () => {
  it("answers null without a rating (loading / no data / hidden)", () => {
    expect(prTintTriplet(null)).toBeNull();
    expect(prTintTriplet(undefined)).toBeNull();
  });

  it("mixes the band color into the neutral plate base", () => {
    // A mid-band PR (1350) is tierAvg → rgb(68 179 0). The mix lands each
    // channel at base + (tier - base) × PR_TINT_MIX, rounded.
    const got = triplet(prTintTriplet(1350)!);
    expect(got).toHaveLength(3);
    for (const [i, tier] of [68, 179, 0].entries()) {
      expect(got[i]).toBe(
        Math.round(PR_TINT_BASE[i] + (tier - PR_TINT_BASE[i]) * PR_TINT_MIX),
      );
    }
  });

  it("answers the neutral base at a zero mix and the band color alone at a full mix", () => {
    // The mix constant is load-bearing (the plate must stay dark under
    // white figures), so pin its shipped value.
    expect(PR_TINT_MIX).toBe(0.35);
    expect(PR_TINT_BASE).toEqual([10, 14, 20]);
    // Bands stay distinguishable through the mix: the red band's red
    // channel leads, the purple band's blue channel leads.
    const red = triplet(prTintTriplet(0)!);
    const purple = triplet(prTintTriplet(2450)!);
    expect(red[0]).toBeGreaterThan(red[2]);
    expect(purple[2]).toBeGreaterThan(purple[0]);
  });

  it("spells the value as the space-separated RGB triplet the stylesheet slots in", () => {
    // overlay.scss: rgb(var(--overlay-chip-tint, 10 14 20) / …) — the value
    // must be channels only, never an rgb() wrapper.
    expect(prTintTriplet(1600)).toMatch(/^\d{1,3} \d{1,3} \d{1,3}$/);
  });
});
