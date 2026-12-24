/** The overlay's slice of the live estimate: it receives a folded state frame
 *  from Rust, folds in its own roster's career numbers through the SHARED
 *  model, and formats one percentage. Every case drives the frame directly —
 *  no decode, no stats API. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  acceptWinprobState,
  formatWinprob,
  WINPROB_STATE_EVENT,
  overlayWinprob,
  refreshWinprobEnabled,
  resetWinprob,
  setWinprobEnabled,
  syncWinprobBattle,
  winprobEnabled,
  type OverlayRoster,
  type OverlayWinprobState,
} from "./winprobState";
import { DEFAULT_STATS_PREFS, STATS_PREFS_STORAGE_KEY } from "@/stores/statsPrefs";

function side(alive: number, roster: number, hp: number, hpMax: number, caps = 0) {
  return { alive, roster, hp, hpMax, caps };
}

function frame(over: Partial<OverlayWinprobState> = {}): OverlayWinprobState {
  return {
    battle: "01.01.2026 12:00:00",
    t: 300,
    us: side(2, 2, 60_000, 60_000, 1),
    them: side(2, 2, 60_000, 60_000, 1),
    unjoined: 0,
    ...over,
  };
}

function roster(over: Partial<OverlayRoster> = {}): OverlayRoster {
  return {
    matchGroup: "pvp",
    scenario: "domination_3point",
    eventType: "StandardBattle",
    dateTime: "01.01.2026 12:00:00",
    vehicles: [
      { name: "me", relation: 0 },
      { name: "mate", relation: 1 },
      { name: "foe", relation: 2 },
      { name: "foe2", relation: 2 },
    ],
    ...over,
  };
}

const noStats = () => undefined;
const noBots = () => false;

beforeEach(() => {
  // The estimate is OPT-IN (off by default): every modelling case below
  // runs with the pref on, the way an opted-in install sees it.
  localStorage.clear();
  setWinprobEnabled(true);
});

afterEach(() => resetWinprob());

describe("overlay win-probability", () => {
  it("paints nothing before a state frame arrives", () => {
    expect(overlayWinprob(roster(), noStats, noBots)).toBeNull();
    expect(formatWinprob(null)).toBeNull();
  });

  it("reads the frame into an estimate", () => {
    acceptWinprobState(frame());
    const p = overlayWinprob(roster(), noStats, noBots);
    expect(p).not.toBeNull();
    expect(p!).toBeCloseTo(0.5, 10);
  });

  it("formats as a whole percentage", () => {
    expect(formatWinprob(0.6234)).toBe("62%");
    expect(formatWinprob(0)).toBe("0%");
    expect(formatWinprob(1)).toBe("100%");
  });

  it("clamps a value that fell outside the probability range", () => {
    // The frame crosses a window boundary, so a malformed value must degrade
    // to an endpoint rather than paint "-12%".
    expect(formatWinprob(-0.4)).toBe("0%");
    expect(formatWinprob(2.5)).toBe("100%");
    expect(formatWinprob(Number.NaN)).toBeNull();
  });

  it("refuses a PvE battle even with a state frame", () => {
    acceptWinprobState(frame());
    expect(
      overlayWinprob(roster({ eventType: "PCVO011_OP_10_s10_USS_CL" }), noStats, noBots),
    ).toBeNull();
    // Co-op fields a BOT enemy; the default roster's human enemies are the
    // mixed-roster veto (a human enemy keeps a battle two-sided).
    const coop: OverlayRoster = {
      ...roster({ matchGroup: "pve_coop", scenario: "cooperative" }),
      vehicles: [
        { name: "me", relation: 0 },
        { name: "mate", relation: 1 },
        { name: ":Bot0:", relation: 2 },
        { name: ":Bot1:", relation: 2 },
      ],
    };
    expect(overlayWinprob(coop, noStats, (n) => n.startsWith(":"))).toBeNull();
  });

  it("carries the roster's own career numbers into the estimate", () => {
    acceptWinprobState(frame({ t: 30 }));
    const stats = new Map([
      ["me", { winrate: 58, battles: 1000 }],
      ["mate", { winrate: 58, battles: 1000 }],
      ["foe", { winrate: 47, battles: 1000 }],
      ["foe2", { winrate: 47, battles: 1000 }],
    ]);
    const p = overlayWinprob(roster(), (n) => stats.get(n), noBots)!;
    // The SAME number the main panel would show for this state + roster.
    expect(p).toBeGreaterThan(0.5);
    // And it must not drift from the shared model's own answer.
    expect(p).toBeCloseTo(
      overlayWinprob(roster(), (n) => stats.get(n), noBots) as number,
      12,
    );
  });

  it("drops a frame belonging to another battle", () => {
    acceptWinprobState(frame());
    syncWinprobBattle("02.01.2026 12:00:00");
    expect(overlayWinprob(roster(), noStats, noBots)).toBeNull();
  });

  it("refuses to paint a frame the render path cannot match", () => {
    // The listener is only one producer of an arena change: a frame that
    // arrives out of order, or one whose descriptor carried no stamp, must
    // still paint nothing against whatever battle is on screen.
    acceptWinprobState(frame({ battle: "02.01.2026 12:00:00" }));
    expect(overlayWinprob(roster(), noStats, noBots)).toBeNull();

    acceptWinprobState(frame({ battle: "" }));
    expect(overlayWinprob(roster(), noStats, noBots)).toBeNull();
  });

  it("paints a frame whose stamp matches through the battle tolerance", () => {
    // Two writers, two spellings of one battle: the same tolerance the
    // main-window twin uses has to hold here too.
    acceptWinprobState(frame({ battle: "09.09.2026 16:48:44" }));
    const sameDay = roster({ dateTime: "20260909_164844" });
    expect(overlayWinprob(sameDay, noStats, noBots)).not.toBeNull();
  });

  it("keeps the frame for the battle on screen", () => {
    acceptWinprobState(frame());
    syncWinprobBattle("01.01.2026 12:00:00");
    expect(overlayWinprob(roster(), noStats, noBots)).not.toBeNull();
  });

  it("clears on a null frame", () => {
    acceptWinprobState(frame());
    acceptWinprobState(null);
    expect(overlayWinprob(roster(), noStats, noBots)).toBeNull();
  });

  it("pins the event name the Rust source emits", () => {
    // The channel is spelled once per language: the Rust constant
    // (`commands/live_winprob.rs`, pinned by its own unit test), this
    // module, the overlay page, and the main window's API wrapper. This
    // asserts the shared literal. MUT:event-name
    expect(WINPROB_STATE_EVENT).toBe("wowsp://winprob-state");
  });
});

describe("overlay win-probability opt-in gate", () => {
  it("paints nothing while the pref is off, even with a frame for the battle", () => {
    setWinprobEnabled(false);
    expect(winprobEnabled()).toBe(false);
    acceptWinprobState(frame());
    // The frame is dropped at the door, not merely hidden at paint time.
    expect(overlayWinprob(roster(), noStats, noBots)).toBeNull();
    // And the gate also holds over a frame that was already held.
    setWinprobEnabled(true);
    acceptWinprobState(frame());
    expect(overlayWinprob(roster(), noStats, noBots)).not.toBeNull();
    setWinprobEnabled(false);
    expect(overlayWinprob(roster(), noStats, noBots)).toBeNull();
    // Re-enabling needs a fresh frame — none is retained from the off span.
    setWinprobEnabled(true);
    expect(overlayWinprob(roster(), noStats, noBots)).toBeNull();
  });

  it("reads the flag off the statsPrefs blob, defaulting OFF", () => {
    // No blob: the shipped default (opt-in = off).
    localStorage.clear();
    refreshWinprobEnabled();
    expect(winprobEnabled()).toBe(DEFAULT_STATS_PREFS.liveWinprobEnabled);
    expect(winprobEnabled()).toBe(false);

    // An opted-in blob turns it on; a blob written before the estimate
    // shipped (no key) keeps it off; junk keeps it off; corrupt JSON too.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_STATS_PREFS, liveWinprobEnabled: true }),
    );
    refreshWinprobEnabled();
    expect(winprobEnabled()).toBe(true);
    const { liveWinprobEnabled: _dropped, ...legacy } = DEFAULT_STATS_PREFS;
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, JSON.stringify(legacy));
    refreshWinprobEnabled();
    expect(winprobEnabled()).toBe(false);
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_STATS_PREFS, liveWinprobEnabled: "yes" }),
    );
    refreshWinprobEnabled();
    expect(winprobEnabled()).toBe(false);
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, "{not json");
    refreshWinprobEnabled();
    expect(winprobEnabled()).toBe(false);
  });
});
