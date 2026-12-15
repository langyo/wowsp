/** The Tab overlay's display-prefs reader + the shared stat-source
 *  helpers — the bare-DOM page's whole settings surface, so the
 *  tolerant-read contract and the auto stats-source resolution are pinned
 *  here. */
import { afterEach, describe, expect, it } from "vitest";

import {
  readOverlayDisplayPrefs,
  resolveRosterBattleScope,
  rosterStatView,
  type RawStat,
} from "./overlayPrefs";

afterEach(() => {
  localStorage.clear();
});

const RAW: RawStat = {
  accountId: 52_025_252,
  winrate: 52.5,
  avgDamage: 85000,
  pr: 1600,
  battles: 12000,
  kd: 1.8,
  ranked: {
    winrate: 48,
    avgDamage: 60000,
    pr: 1100,
    battles: 300,
    kd: 1.2,
  },
  global: {
    winrate: 51.9,
    avgDamage: 82000,
    pr: 1550,
    battles: 12300,
    kd: 1.75,
  },
  clanId: null,
  clanTag: null,
  hidden: false,
};

describe("readOverlayDisplayPrefs", () => {
  it("answers the store defaults when nothing is stored", () => {
    expect(readOverlayDisplayPrefs()).toEqual({
      columns: [
        { scope: "global", metric: "winrate" },
        { scope: "global", metric: "pr" },
        { scope: "global", metric: "battles" },
        { scope: "global", metric: "damage" },
      ],
      battleScope: "follow",
      teamAvgEnabled: false, // the consumable-intel line has no switch at all
      weightedTeamWr: true,
      sealsOn: true, // PR master + seals both default on now
      sealsDisabled: new Set(),
      sealLabels: {},
      backdropOpacityPct: 80,
      prAlgo: "winrate",
      prOn: true,
      plateEmphasis: "color",
    });
  });

  it("reads the blob with the store's tolerance contract", () => {
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({
        prEnabled: true,
        prAlgo: "expected",
        sealsEnabled: true,
        sealDisabled: { rat: true, junk: true },
        weightedTeamWr: false,
        overlayColumns: [
          { scope: "global", metric: "winrate" },
          { scope: "ship", metric: "damage" },
          { scope: "voodoo", metric: "pr" },
          "junk",
        ],
        overlayBattleScope: "ranked",
        // The retired per-item toggles of a pre-`teamAvgEnabled` blob: any
        // of them on seeds the single switch on (the store's migration).
        overlayTeamAvg: { winrate: true, pr: true, damage: true },
      }),
    );
    const p = readOverlayDisplayPrefs();
    expect(p.columns).toEqual([
      { scope: "global", metric: "winrate" },
      { scope: "ship", metric: "damage" },
    ]);
    expect(p.battleScope).toBe("ranked");
    expect(p.teamAvgEnabled).toBe(true);
    expect(p.weightedTeamWr).toBe(false);
    expect(p.sealsOn).toBe(true);
    expect(p.sealsDisabled).toEqual(new Set(["rat"]));
    expect(p.prAlgo).toBe("expected");
  });

  it("reads the custom seal labels off the blob", () => {
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ sealLabels: { air: "空中仙人", voodoo: "恶魔", sub: "  " } }),
    );
    // Unknown kinds and blank strings drop out — only real labels land.
    expect(readOverlayDisplayPrefs().sealLabels).toEqual({ air: "空中仙人" });
    // No labels key → the empty map (every face keeps its default wording).
    localStorage.setItem("wowsp-stats-prefs", JSON.stringify({ prEnabled: true }));
    expect(readOverlayDisplayPrefs().sealLabels).toEqual({});
  });

  it("reads the plate-opacity dial with the store's clamp", () => {
    // The main window's store owns the write; the overlay must land on the
    // same value its settings slider shows.
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayBackdropPct: 87 }),
    );
    expect(readOverlayDisplayPrefs().backdropOpacityPct).toBe(87);
    // Out-of-band and junk values clamp/default instead of painting an
    // invalid or out-of-band fill.
    localStorage.setItem("wowsp-stats-prefs", JSON.stringify({ overlayBackdropPct: 5 }));
    expect(readOverlayDisplayPrefs().backdropOpacityPct).toBe(50);
    localStorage.setItem("wowsp-stats-prefs", JSON.stringify({ overlayBackdropPct: 500 }));
    expect(readOverlayDisplayPrefs().backdropOpacityPct).toBe(100);
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayBackdropPct: "wide" }),
    );
    expect(readOverlayDisplayPrefs().backdropOpacityPct).toBe(80);
  });

  it("reads the plate emphasis, AND-composed with the PR master", () => {
    // The stored choice sticks both ways…
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayPlateEmphasis: "neutral" }),
    );
    expect(readOverlayDisplayPrefs().plateEmphasis).toBe("neutral");
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayPlateEmphasis: "color" }),
    );
    expect(readOverlayDisplayPrefs().plateEmphasis).toBe("color");
    // …junk falls back to the shipped tier-colored plates…
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayPlateEmphasis: "voodoo" }),
    );
    expect(readOverlayDisplayPrefs().plateEmphasis).toBe("color");
    // …the retired boolean switch of the pre-emphasis builds migrates…
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayPrTint: false }),
    );
    expect(readOverlayDisplayPrefs().plateEmphasis).toBe("neutral");
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayPrTint: true }),
    );
    expect(readOverlayDisplayPrefs().plateEmphasis).toBe("color");
    // …and the PR master switch gates it: no rating, nothing to emphasize,
    // so the plates fall back to the fixed gray even mid-choice.
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ prEnabled: false, overlayPlateEmphasis: "color" }),
    );
    expect(readOverlayDisplayPrefs().plateEmphasis).toBe("neutral");
    // A blob from before the switch (no key at all) answers the default.
    localStorage.setItem("wowsp-stats-prefs", JSON.stringify({ prEnabled: true }));
    expect(readOverlayDisplayPrefs().plateEmphasis).toBe("color");
  });

  it("migrates the retired team-average toggles in parity with the store", () => {
    // Any retired toggle on → the averages line stays on; all-false (or a
    // junk-only toggles object) stays off; an explicit boolean wins over
    // the legacy seed — the SAME helper the store's parsePrefs runs.
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayTeamAvg: { pr: true } }),
    );
    expect(readOverlayDisplayPrefs().teamAvgEnabled).toBe(true);

    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({
        overlayTeamAvg: { winrate: false, pr: false, damage: false, karma: true },
      }),
    );
    expect(readOverlayDisplayPrefs().teamAvgEnabled).toBe(false);

    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ teamAvgEnabled: false, overlayTeamAvg: { pr: true } }),
    );
    expect(readOverlayDisplayPrefs().teamAvgEnabled).toBe(false);
  });

  it("migrates the retired chips + ship/solo dims into scoped columns", () => {
    // Same migration the store's parsePrefs runs — the overlay agrees with
    // the main window even before its heal-write lands.
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({
        overlayChips: { winrate: false, battles: true, voodoo: true },
        overlayShipScope: "tier",
        overlaySoloScope: "solo",
      }),
    );
    const p = readOverlayDisplayPrefs();
    // Solo wins over the ship dim; "tier" has no column scope; the junk
    // chip key drops; only the battles chip was on.
    expect(p.columns).toEqual([{ scope: "solo", metric: "battles" }]);
  });

  it("accepts the global battle scope and migrates the legacy enum", () => {
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayBattleScope: "all" }),
    );
    expect(readOverlayDisplayPrefs().battleScope).toBe("all");

    // A blob last written by a pre-split build: the retired enum seeds the
    // battle dimension ("global" WAS the merged career).
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayStatsMode: "global" }),
    );
    expect(readOverlayDisplayPrefs().battleScope).toBe("all");
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ overlayStatsMode: "auto" }),
    );
    expect(readOverlayDisplayPrefs().battleScope).toBe("follow");
  });

  it("falls back to defaults on a corrupt blob", () => {
    localStorage.setItem("wowsp-stats-prefs", "{not json");
    const p = readOverlayDisplayPrefs();
    expect(p.columns).toHaveLength(4);
    expect(p.battleScope).toBe("follow");
    expect(p.sealsOn).toBe(true);
    expect(p.prAlgo).toBe("winrate");
  });

  it("seals stay off while the PR master is off, and the algo follows it", () => {
    localStorage.setItem(
      "wowsp-stats-prefs",
      JSON.stringify({ prEnabled: false, prAlgo: "expected", sealsEnabled: true }),
    );
    const p = readOverlayDisplayPrefs();
    expect(p.sealsOn).toBe(false);
    expect(p.prAlgo).toBeUndefined();
    expect(p.prOn).toBe(false);
  });
});

describe("resolveRosterBattleScope", () => {
  it("fixed scopes speak for themselves", () => {
    expect(resolveRosterBattleScope("ranked", { matchGroup: "pvp" })).toBe("ranked");
    expect(resolveRosterBattleScope("random", { matchGroup: "ranked" })).toBe("random");
    expect(resolveRosterBattleScope("all", { matchGroup: "ranked" })).toBe("all");
  });

  it("follow tracks the battle's mode key", () => {
    expect(resolveRosterBattleScope("follow", { matchGroup: "ranked" })).toBe("ranked");
    expect(
      resolveRosterBattleScope("follow", { matchGroup: "pvp", scenario: "epic_12v12" }),
    ).toBe("random");
    // Scenario-level ranked fingerprints (modeKey's lower layers).
    expect(
      resolveRosterBattleScope("follow", { matchGroup: "pve", scenario: "ranked_arena_12" }),
    ).toBe("ranked");
  });
});

describe("rosterStatView", () => {
  it("randoms source answers the overall numbers", () => {
    expect(rosterStatView(RAW, "random")).toEqual({
      winrate: 52.5,
      pr: 1600,
      battles: 12000,
      avgDamage: 85000,
      kd: 1.8,
    });
  });

  it("ranked source answers the ranked numbers", () => {
    expect(rosterStatView(RAW, "ranked")).toEqual({
      winrate: 48,
      pr: 1100,
      battles: 300,
      avgDamage: 60000,
      kd: 1.2,
    });
  });

  it("global source answers the merged numbers", () => {
    expect(rosterStatView(RAW, "all")).toEqual({
      winrate: 51.9,
      pr: 1550,
      battles: 12300,
      avgDamage: 82000,
      kd: 1.75,
    });
  });

  it("a missing player answers all-null (renders the same dash face)", () => {
    expect(rosterStatView(undefined, "ranked")).toEqual({
      winrate: null,
      pr: null,
      battles: null,
      avgDamage: null,
      kd: null,
    });
  });

  it("a player without ranked battles answers ranked nulls", () => {
    expect(rosterStatView({ ...RAW, ranked: null }, "ranked")).toEqual({
      winrate: null,
      pr: null,
      battles: null,
      avgDamage: null,
      kd: null,
    });
  });

  it("a payload without global fields falls back to the randoms view", () => {
    expect(rosterStatView({ ...RAW, global: null }, "all")).toEqual({
      winrate: 52.5,
      pr: 1600,
      battles: 12000,
      avgDamage: 85000,
      kd: 1.8,
    });
  });
});
