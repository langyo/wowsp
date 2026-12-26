/** Stats-prefs store: defaults, persistence round-trip, corrupt-storage
 *  tolerance and the live-change broadcast the Tab overlay refreshes
 *  through. The module-level `statsPrefsState` ref initializes from
 *  localStorage at import time, so every case re-imports the module against
 *  a freshly seeded storage (vi.resetModules) instead of trying to re-seed
 *  state that already exists. */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_STATS_PREFS,
  STATS_PREFS_STORAGE_KEY,
  loadStatsPrefs,
  overlayColumnsAreDefault,
  parseOverlayBackdropPct,
  useStatsPrefsStore,
  type OverlayPlateEmphasis,
} from "./statsPrefs";

// The Tauri event bus, mocked: persist() dynamically imports the event
// module only inside a Tauri webview, and this factory answers that
// import. hoisted so the factory and the assertions share one fn.
const { emitMock } = vi.hoisted(() => ({ emitMock: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ emit: emitMock }));

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
  // The top-level import stays bound to the original module instance
  // (resetModules only affects later dynamic imports); a fresh pinia per
  // test is all the store needs.
  setActivePinia(createPinia());
});

afterEach(() => {
  delete window.__TAURI_INTERNALS__;
  emitMock.mockClear();
});

async function freshModule() {
  const mod = await import("./statsPrefs");
  setActivePinia(createPinia());
  return mod;
}

describe("loadStatsPrefs", () => {
  it("returns the defaults when nothing is stored", () => {
    expect(loadStatsPrefs()).toEqual(DEFAULT_STATS_PREFS);
    // The PR rating and the four shipped stat columns (global winrate /
    // PR / battles / avg damage) ship on; the fun wording, seals and the
    // tier-weighted team winrate ship on. The team-averages line ships
    // off (dense already); the consumable-intel line above it has no
    // switch at all. Compact rows on the live panel ship on; compact rows
    // post-battle (the full-card override off) stay the default; the
    // post-battle AI confidence column ships ON (the switch owns the
    // weighted sort too). The
    // PR-tier row wash ships on, and so do both karma (业力) superscripts
    // — the roster lists' and the stats cards' switches ship ON: the
    // figures ride answers the surfaces already pay for. The post-battle
    // kudos card ships ON as well: it is local and compares the player
    // with no one else.
    expect(DEFAULT_STATS_PREFS).toEqual({
      prEnabled: true,
      prAlgo: "winrate",
      sealsEnabled: true,
      localizedTiers: true,
      weightedTeamWr: true,
      liveRosterCompact: true,
      liveRosterPrTint: true,
      rosterKarmaEnabled: true,
      cardKarmaEnabled: true,
      postbattleRosterFull: false,
      postbattleAiScore: true,
      teamAvgEnabled: false,
      // The live win-probability estimate is OPT-IN and ships off.
      liveWinprobEnabled: false,
      kudosEnabled: true,
      overlayPlateEmphasis: "color",
      sealDisabled: {},
      sealLabels: {},
      overlayColumns: [
        { scope: "global", metric: "winrate" },
        { scope: "global", metric: "pr" },
        { scope: "global", metric: "battles" },
        { scope: "global", metric: "damage" },
      ],
      overlayBattleScope: "follow",
      overlayBackdropPct: 80,
    });
  });

  it("keeps the post-battle kudos card on unless the blob opted out", () => {
    // An old blob (written before the card shipped) carries no key — the
    // card is local, so its default is ON where the opt-in estimate's is off.
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, JSON.stringify({ prEnabled: true }));
    expect(loadStatsPrefs().kudosEnabled).toBe(true);

    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_STATS_PREFS, kudosEnabled: false }),
    );
    expect(loadStatsPrefs().kudosEnabled).toBe(false);

    // Junk resets to the default like every other boolean knob.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_STATS_PREFS, kudosEnabled: "no" }),
    );
    expect(loadStatsPrefs().kudosEnabled).toBe(true);
  });

  it("keeps the live win-probability estimate off unless the blob opted in", () => {
    // An old blob (written before the estimate shipped) carries no key — the
    // opt-in default is OFF, unlike the PR rating's "on" migration shape.
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, JSON.stringify({ prEnabled: true }));
    expect(loadStatsPrefs().liveWinprobEnabled).toBe(false);

    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_STATS_PREFS, liveWinprobEnabled: true }),
    );
    expect(loadStatsPrefs().liveWinprobEnabled).toBe(true);

    // Junk resets to the default like every other boolean knob.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_STATS_PREFS, liveWinprobEnabled: "yes" }),
    );
    expect(loadStatsPrefs().liveWinprobEnabled).toBe(false);
  });

  it("falls back to defaults on corrupt JSON — and heals it onto disk", () => {
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, "{not json");
    expect(loadStatsPrefs()).toEqual(DEFAULT_STATS_PREFS);
    // Heal-write: the corrupt blob is replaced by the defaults so the fix
    // sticks instead of re-defaulting on every boot.
    expect(localStorage.getItem(STATS_PREFS_STORAGE_KEY)).toBe(
      JSON.stringify(DEFAULT_STATS_PREFS),
    );
  });

  it("rewrites a partially-invalid blob in its normalized form", () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ prAlgo: "voodoo", sealDisabled: { rat: true, junk: true } }),
    );
    expect(loadStatsPrefs()).toEqual({
      ...DEFAULT_STATS_PREFS,
      sealDisabled: { rat: true },
    });
    expect(localStorage.getItem(STATS_PREFS_STORAGE_KEY)).toBe(
      JSON.stringify({ ...DEFAULT_STATS_PREFS, sealDisabled: { rat: true } }),
    );
  });

  it("reads the karma superscript switches, defaulting absent keys on", () => {
    // A blob written by a pre-karma build carries neither switch — both
    // default ON (the figures ride answers the surfaces already fetch).
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, JSON.stringify({ prEnabled: true }));
    expect(loadStatsPrefs().rosterKarmaEnabled).toBe(true);
    expect(loadStatsPrefs().cardKarmaEnabled).toBe(true);

    // A stored opt-out sticks for each switch independently.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ rosterKarmaEnabled: false, cardKarmaEnabled: true }),
    );
    expect(loadStatsPrefs().rosterKarmaEnabled).toBe(false);
    expect(loadStatsPrefs().cardKarmaEnabled).toBe(true);
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ rosterKarmaEnabled: true, cardKarmaEnabled: false }),
    );
    expect(loadStatsPrefs().rosterKarmaEnabled).toBe(true);
    expect(loadStatsPrefs().cardKarmaEnabled).toBe(false);

    // Junk values reset to the defaults like every other boolean knob.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ rosterKarmaEnabled: "voodoo" }),
    );
    expect(loadStatsPrefs().rosterKarmaEnabled).toBe(true);
  });

  it("migrates the legacy avg-stats switch into empty columns when off", () => {
    // A pre-overlayChips blob: avgStatsEnabled seeded the whole shipped
    // chip set, and the normalized rewrite drops the legacy key so it
    // never comes back.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ prEnabled: true, avgStatsEnabled: false }),
    );
    expect(loadStatsPrefs()).toEqual({
      ...DEFAULT_STATS_PREFS,
      prEnabled: true,
      overlayColumns: [],
    });
    expect(localStorage.getItem(STATS_PREFS_STORAGE_KEY)).not.toContain(
      "avgStatsEnabled",
    );

    // The ON legacy value keeps the shipped columns.
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, JSON.stringify({ avgStatsEnabled: true }));
    expect(loadStatsPrefs().overlayColumns).toEqual(
      DEFAULT_STATS_PREFS.overlayColumns,
    );
  });

  it("migrates the retired chip toggles + ship/solo dims into scoped columns", () => {
    // A pre-columns blob: every enabled chip becomes a column of the scope
    // the retired dims mapped onto, in that build's render order.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        overlayChips: { winrate: true, pr: true, battles: true, damage: false },
        overlayShipScope: "ship",
        overlaySoloScope: "all",
      }),
    );
    expect(loadStatsPrefs().overlayColumns).toEqual([
      { scope: "ship", metric: "winrate" },
      { scope: "ship", metric: "pr" },
      { scope: "ship", metric: "battles" },
    ]);
    // The normalized rewrite drops the retired keys so they never come
    // back.
    expect(localStorage.getItem(STATS_PREFS_STORAGE_KEY)).not.toContain(
      "overlayChips",
    );

    // Solo wins over the ship dim (the retired model's precedence, kept).
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        overlayChips: { winrate: true, pr: false, battles: false, damage: true },
        overlayShipScope: "tier",
        overlaySoloScope: "solo",
      }),
    );
    expect(loadStatsPrefs().overlayColumns).toEqual([
      { scope: "solo", metric: "winrate" },
      { scope: "solo", metric: "damage" },
    ]);

    // "tier" has no column scope — it falls back to the account career.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayChips: { battles: true } }),
    );
    expect(loadStatsPrefs().overlayColumns).toEqual([
      { scope: "global", metric: "battles" },
    ]);

    // An explicit columns list always wins over the legacy seed.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        overlayChips: { winrate: true },
        overlayColumns: [{ scope: "class", metric: "damage" }],
      }),
    );
    expect(loadStatsPrefs().overlayColumns).toEqual([
      { scope: "class", metric: "damage" },
    ]);
  });

  it("drops junk entries, duplicates and over-limit tails in the column list", () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        overlayColumns: [
          { scope: "global", metric: "winrate" },
          { scope: "voodoo", metric: "pr" },
          { scope: "ship", metric: "bogus" },
          "junk",
          null,
          { scope: "solo", metric: "winrate" },
          { scope: "global", metric: "winrate" },
          { scope: "ship", metric: "winrate" },
          { scope: "class", metric: "winrate" },
          { scope: "global", metric: "pr" },
          { scope: "global", metric: "battles" },
          { scope: "global", metric: "damage" },
        ],
      }),
    );
    expect(loadStatsPrefs().overlayColumns).toEqual([
      { scope: "global", metric: "winrate" },
      { scope: "solo", metric: "winrate" },
      { scope: "ship", metric: "winrate" },
      { scope: "class", metric: "winrate" },
      { scope: "global", metric: "pr" },
    ]);
  });

  it("keeps the K/D metric the column editor can write", () => {
    // The 击杀比 column parses like every other metric — a blob written by
    // this build round-trips instead of falling back.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        overlayColumns: [
          { scope: "global", metric: "winrate" },
          { scope: "global", metric: "kd" },
          { scope: "ship", metric: "kd" },
        ],
      }),
    );
    expect(loadStatsPrefs().overlayColumns).toEqual([
      { scope: "global", metric: "winrate" },
      { scope: "global", metric: "kd" },
      { scope: "ship", metric: "kd" },
    ]);
  });

  it("keeps the ship-solo scope the column editor can write", () => {
    // The ship × solo column scope parses like every other scope — a blob
    // written by this build round-trips instead of falling back.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        overlayColumns: [{ scope: "shipSolo", metric: "battles" }],
      }),
    );
    expect(loadStatsPrefs().overlayColumns).toEqual([
      { scope: "shipSolo", metric: "battles" },
    ]);
  });

  it("fills missing fields with defaults instead of dropping the blob", () => {
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, JSON.stringify({ prEnabled: true }));
    const prefs = loadStatsPrefs();
    expect(prefs.prEnabled).toBe(true);
    expect(prefs.prAlgo).toBe("winrate");
    expect(prefs.sealsEnabled).toBe(true);
    expect(prefs.localizedTiers).toBe(true);
    expect(prefs.weightedTeamWr).toBe(true);
    expect(prefs.teamAvgEnabled).toBe(false);
    expect(prefs.sealDisabled).toEqual({});
    expect(prefs.overlayColumns).toEqual(DEFAULT_STATS_PREFS.overlayColumns);
    expect(prefs.overlayBattleScope).toBe("follow");
  });

  it("keeps only known boolean keys in sealDisabled", () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        sealDisabled: { rat: true, air: false, voodoo: true, miracle: "yes" },
      }),
    );
    expect(loadStatsPrefs().sealDisabled).toEqual({ rat: true, air: false });
  });

  it("migrates the retired per-item team-average toggles onto the single switch", () => {
    // A pre-`teamAvgEnabled` blob carried `overlayTeamAvg` as three
    // booleans: ANY of them on means the user had averages showing, and
    // keeps them on under the single switch.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayTeamAvg: { pr: true } }),
    );
    expect(loadStatsPrefs().teamAvgEnabled).toBe(true);
    // The normalized rewrite drops the legacy key so it never comes back.
    expect(localStorage.getItem(STATS_PREFS_STORAGE_KEY)).not.toContain(
      "overlayTeamAvg",
    );

    // All-false toggles stay off.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        overlayTeamAvg: { winrate: false, pr: false, damage: false },
      }),
    );
    expect(loadStatsPrefs().teamAvgEnabled).toBe(false);

    // Junk keys are not on-toggles — only the three known booleans count.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayTeamAvg: { karma: true } }),
    );
    expect(loadStatsPrefs().teamAvgEnabled).toBe(false);

    // An explicit boolean always wins over the legacy seed.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ teamAvgEnabled: false, overlayTeamAvg: { pr: true } }),
    );
    expect(loadStatsPrefs().teamAvgEnabled).toBe(false);
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ teamAvgEnabled: true, overlayTeamAvg: { pr: false } }),
    );
    expect(loadStatsPrefs().teamAvgEnabled).toBe(true);
  });

  it("rejects an unknown algorithm value", () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ prEnabled: true, prAlgo: "voodoo" }),
    );
    expect(loadStatsPrefs().prAlgo).toBe("winrate");
  });

  it("rejects an unknown battle-scope value", () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayBattleScope: "solo" }),
    );
    expect(loadStatsPrefs().overlayBattleScope).toBe("follow");
  });

  it("migrates the legacy single-enum stats mode onto the battle dimension", () => {
    // A pre-split blob carries only the retired `overlayStatsMode`; each
    // value seeds the battle scope, and the normalized rewrite drops the
    // legacy key so it never comes back.
    const cases: [string, "follow" | "random" | "ranked" | "all"][] = [
      ["auto", "follow"],
      ["random", "random"],
      ["ranked", "ranked"],
      ["global", "all"],
    ];
    for (const [legacy, battle] of cases) {
      localStorage.setItem(
        STATS_PREFS_STORAGE_KEY,
        JSON.stringify({ overlayStatsMode: legacy }),
      );
      const prefs = loadStatsPrefs();
      expect(prefs.overlayBattleScope).toBe(battle);
      expect(localStorage.getItem(STATS_PREFS_STORAGE_KEY)).not.toContain(
        "overlayStatsMode",
      );
    }
  });

  it("an explicit battle scope wins over the legacy seed", () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayStatsMode: "ranked", overlayBattleScope: "all" }),
    );
    expect(loadStatsPrefs().overlayBattleScope).toBe("all");
  });

  it("migrates the retired plate-tint switch onto the emphasis choice", () => {
    // A blob from the switch-era build carries the boolean `overlayPrTint`:
    // true was the tier-colored plate, false the fixed gray one. The healed
    // rewrite drops the legacy key so the migration never runs twice.
    const cases: [boolean, "color" | "neutral"][] = [
      [true, "color"],
      [false, "neutral"],
    ];
    for (const [legacy, emphasis] of cases) {
      localStorage.setItem(
        STATS_PREFS_STORAGE_KEY,
        JSON.stringify({ overlayPrTint: legacy }),
      );
      expect(loadStatsPrefs().overlayPlateEmphasis).toBe(emphasis);
      expect(localStorage.getItem(STATS_PREFS_STORAGE_KEY)).not.toContain(
        "overlayPrTint",
      );
    }
    // An explicit choice wins over the legacy seed, and an unknown string
    // falls back to the shipped tier-colored plates instead of sticking.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayPrTint: false, overlayPlateEmphasis: "color" }),
    );
    expect(loadStatsPrefs().overlayPlateEmphasis).toBe("color");
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayPlateEmphasis: "voodoo" }),
    );
    expect(loadStatsPrefs().overlayPlateEmphasis).toBe("color");
  });
});

describe("parseOverlayBackdropPct", () => {
  it("clamps into the overlay dial's band and rounds to whole percents", () => {
    // Both band edges are real settings — 100 is FULLY opaque.
    expect(parseOverlayBackdropPct(50)).toBe(50);
    expect(parseOverlayBackdropPct(62)).toBe(62);
    expect(parseOverlayBackdropPct(100)).toBe(100);
    // Out-of-band values keep the nearest intent instead of resetting.
    expect(parseOverlayBackdropPct(49)).toBe(50);
    expect(parseOverlayBackdropPct(101)).toBe(100);
    expect(parseOverlayBackdropPct(73.4)).toBe(73);
  });

  it("answers the default for absent or non-numeric input", () => {
    expect(parseOverlayBackdropPct(undefined)).toBe(80);
    expect(parseOverlayBackdropPct(null)).toBe(80);
    expect(parseOverlayBackdropPct(Number.NaN)).toBe(80);
    expect(parseOverlayBackdropPct(Number.POSITIVE_INFINITY)).toBe(80);
    // A hand-edited blob can carry a string — no number, no dial value.
    expect(parseOverlayBackdropPct("73")).toBe(80);
  });
});

describe("overlayColumnsAreDefault", () => {
  it("matches only the shipped four global columns", () => {
    expect(overlayColumnsAreDefault(DEFAULT_STATS_PREFS.overlayColumns)).toBe(true);
    // Reordered → not default (the chip's customized face keys on this).
    const reordered = [...DEFAULT_STATS_PREFS.overlayColumns].reverse();
    expect(overlayColumnsAreDefault(reordered)).toBe(false);
    // Scoped / added / removed → not default.
    expect(
      overlayColumnsAreDefault([{ scope: "ship", metric: "winrate" }]),
    ).toBe(false);
    expect(overlayColumnsAreDefault([])).toBe(false);
    expect(
      overlayColumnsAreDefault([
        ...DEFAULT_STATS_PREFS.overlayColumns,
        { scope: "solo", metric: "battles" },
      ]),
    ).toBe(false);
  });
});

describe("statsPrefs store", () => {
  it("persists every knob and round-trips through storage", async () => {
    const store = useStatsPrefsStore();
    store.setPrEnabled(true);
    store.setPrAlgo("expected");
    store.setSealsEnabled(false);
    store.setLocalizedTiers(false);
    store.setWeightedTeamWr(false);
    store.setLiveRosterCompact(true);
    store.setLiveRosterPrTint(false);
    store.setRosterKarmaEnabled(false);
    store.setCardKarmaEnabled(false);
    store.setPostbattleRosterFull(true);
    store.setPostbattleAiScore(false);
    store.setTeamAvgEnabled(true);
    store.setLiveWinprobEnabled(true);
    store.setKudosEnabled(false);
    store.setOverlayPlateEmphasis("neutral");
    store.setOverlayColumns([
      { scope: "solo", metric: "winrate" },
      { scope: "ship", metric: "pr" },
      { scope: "class", metric: "damage" },
    ]);
    store.setOverlayBattleScope("ranked");
    store.setOverlayBackdropPct(88);

    const raw = localStorage.getItem(STATS_PREFS_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const expected = {
      prEnabled: true,
      prAlgo: "expected",
      sealsEnabled: false,
      localizedTiers: false,
      weightedTeamWr: false,
      liveRosterCompact: true,
      liveRosterPrTint: false,
      rosterKarmaEnabled: false,
      cardKarmaEnabled: false,
      postbattleRosterFull: true,
      postbattleAiScore: false,
      teamAvgEnabled: true,
      liveWinprobEnabled: true,
      kudosEnabled: false,
      overlayPlateEmphasis: "neutral",
      sealDisabled: {},
      sealLabels: {},
      overlayColumns: [
        { scope: "solo", metric: "winrate" },
        { scope: "ship", metric: "pr" },
        { scope: "class", metric: "damage" },
      ],
      overlayBattleScope: "ranked",
      overlayBackdropPct: 88,
    };
    expect(JSON.parse(raw!)).toEqual(expected);
    // Same values read back through the pure loader (the round trip).
    expect(loadStatsPrefs()).toEqual(expected);
  });

  it("persists the backdrop dial, clamping and skipping unchanged writes", async () => {
    const { useStatsPrefsStore: useFresh } = await freshModule();
    const store = useFresh();
    const setItem = vi.spyOn(localStorage, "setItem");
    // An out-of-band write clamps instead of resetting.
    store.setOverlayBackdropPct(140);
    expect(store.prefs.overlayBackdropPct).toBe(100);
    expect(setItem).toHaveBeenCalledTimes(1);
    // The same clamped value AGAIN no-ops: no re-persist, so the Tab overlay
    // gets no redundant prefs broadcast + re-render for a value it paints.
    store.setOverlayBackdropPct(120);
    expect(setItem).toHaveBeenCalledTimes(1);
    setItem.mockRestore();
    // The write landed on disk and reads back through the pure loader.
    expect(loadStatsPrefs().overlayBackdropPct).toBe(100);
    store.setOverlayBackdropPct(50);
    expect(loadStatsPrefs().overlayBackdropPct).toBe(50);
  });

  it("silently rejects a duplicate or over-limit column write", async () => {
    const store = useStatsPrefsStore();
    const before = store.prefs.overlayColumns;
    // A duplicate combo never lands (the editor prevents it; this is the
    // hand-edited-state guard).
    store.setOverlayColumns([...before, before[0]]);
    expect(store.prefs.overlayColumns).toEqual(before);
  });

  it("persists the plate-emphasis choice and skips no-op writes", async () => {
    const { useStatsPrefsStore: useFresh } = await freshModule();
    const store = useFresh();
    const setItem = vi.spyOn(localStorage, "setItem");
    // The shipped default is the tier-colored plate.
    expect(store.prefs.overlayPlateEmphasis).toBe("color");
    // Re-picking the current segment no-ops: no re-persist, so the Tab
    // overlay gets no redundant prefs broadcast for a value it already
    // paints.
    store.setOverlayPlateEmphasis("color");
    expect(setItem).not.toHaveBeenCalled();
    store.setOverlayPlateEmphasis("neutral");
    expect(store.prefs.overlayPlateEmphasis).toBe("neutral");
    expect(setItem).toHaveBeenCalledTimes(1);
    // A junk value (reachable: the settings control casts its segment key)
    // is rejected outright — the choice stays where it was and nothing is
    // persisted, so a hand-edited or mistyped write can never blank it.
    store.setOverlayPlateEmphasis("voodoo" as OverlayPlateEmphasis);
    expect(store.prefs.overlayPlateEmphasis).toBe("neutral");
    expect(setItem).toHaveBeenCalledTimes(1);
    setItem.mockRestore();
    // The write landed on disk and reads back through the pure loader.
    expect(loadStatsPrefs().overlayPlateEmphasis).toBe("neutral");
    store.setOverlayPlateEmphasis("color");
    expect(loadStatsPrefs().overlayPlateEmphasis).toBe("color");
  });

  it("persists a per-seal toggle and round-trips it", async () => {
    const store = useStatsPrefsStore();
    store.setSealDisabled("air", true);
    store.setSealDisabled("rat", true);
    store.setSealDisabled("air", false);
    expect(loadStatsPrefs().sealDisabled).toEqual({ rat: true });
  });

  it("persists a custom seal label and drops it on reset", async () => {
    const store = useStatsPrefsStore();
    store.setSealLabel("air", " 空中仙人 ");
    // Trimmed on write; the cap is 8 characters.
    expect(store.prefs.sealLabels).toEqual({ air: "空中仙人" });
    expect(loadStatsPrefs().sealLabels).toEqual({ air: "空中仙人" });
    // An empty (or whitespace-only) write removes the label — the default
    // wording returns on every face.
    store.setSealLabel("air", "   ");
    expect(store.prefs.sealLabels).toEqual({});
    expect(loadStatsPrefs().sealLabels).toEqual({});
  });

  it("keeps only known kinds and sane strings in sealLabels", () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({
        sealLabels: {
          air: "空中仙人",
          voodoo: "恶魔",
          sub: "",
          miracle: "x".repeat(9),
        },
      }),
    );
    // Unknown kinds, empty strings and over-cap values drop out.
    expect(loadStatsPrefs().sealLabels).toEqual({ air: "空中仙人" });
  });

  it("initializes state from persisted storage", async () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ prEnabled: true, prAlgo: "expected" }),
    );
    const { useStatsPrefsStore: useFresh, prAlgoForRequest: prAlgoFresh } =
      await freshModule();
    const store = useFresh();
    expect(store.prefs.prEnabled).toBe(true);
    expect(store.prefs.prAlgo).toBe("expected");
    // prAlgoForRequest mirrors the enabled state for RPC injection.
    expect(prAlgoFresh()).toBe("expected");
  });

  it("omits the RPC algorithm while the PR rating is off", async () => {
    const { useStatsPrefsStore: useFresh, prAlgoForRequest: prAlgoFresh } =
      await freshModule();
    const store = useFresh();
    // The rating ships ON now — the RPC param rides until it is turned off.
    expect(store.prefs.prEnabled).toBe(true);
    expect(prAlgoFresh()).toBe("winrate");
    store.setPrEnabled(false);
    expect(prAlgoFresh()).toBeUndefined();
  });

  it("broadcasts the prefs-changed event after a write inside the Tauri shell", async () => {
    // The Tab overlay listens for exactly this event to re-read the blob
    // live (overlay/main.ts's refreshPrefs) — the one channel between the
    // windows, which share localStorage but not Pinia state.
    window.__TAURI_INTERNALS__ = {};
    const { useStatsPrefsStore: useFresh } = await freshModule();
    useFresh().setOverlayBattleScope("ranked");
    // The broadcast dynamically imports the event module — let that
    // microtask land before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(emitMock).toHaveBeenCalledWith("wowsp://stats-prefs-changed");
  });

  it("does not broadcast outside the Tauri shell", async () => {
    const { useStatsPrefsStore: useFresh } = await freshModule();
    useFresh().setOverlayBattleScope("ranked");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(emitMock).not.toHaveBeenCalled();
  });
});
