/**
 * Page-level regression for the Tab overlay's tier-colored plate emphasis
 * (overlay/prTint.ts + main.ts's rowTint): with the `overlayPlateEmphasis`
 * choice on `"color"` (the shipped default), every row whose player has a
 * resolved PR carries `--overlay-chip-tint` — the band color pre-mixed into
 * the fixed gray plate overlay.scss paints — while rows without a rating
 * (still loading, no data, hidden profile) and every row under the
 * `"neutral"` choice keep that gray plate (no custom property at all).
 *
 * Driven the way production drives it: the real main.ts bootstrap against
 * a mocked `window.__TAURI__` whose stats batch hangs until resolved, and
 * the settings broadcast (`wowsp://stats-prefs-changed`) for the live
 * pref flips.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { STATS_PREFS_STORAGE_KEY } from "../stores/statsPrefs";

type Handler = (e: { payload: unknown }) => void;
const handlers = new Map<string, Handler>();

let resolveBatch: ((rows: unknown[]) => void) | null = null;
let batchNames: string[] = [];
let batchIds: (number | null)[] | null = null;

const arena = {
  matchGroup: "pvp",
  dateTime: "20261013_pr_tint",
  scenario: null,
  eventType: null,
  vehicles: [
    { id: 1, name: "red_band", relation: 1, shipId: 1 },
    { id: 2, name: "purple_band", relation: 1, shipId: 2 },
    { id: 3, name: "hidden_profile", relation: 2, shipId: 3 },
  ],
};

const anchor = {
  gameRect: { x: 0, y: 0, width: 3072, height: 1920 },
  overlayRect: { x: 0, y: 140, width: 3072, height: 911 },
  rosterRect: { x: 420, y: 91, width: 2208, height: 729 },
  rowCenters: [173, 229, 285],
  teamSplit: 0.66,
  tableDetected: true,
  rowAlive: Array(3).fill(true),
  rosterMode: "passive",
};

const rowChips = (): HTMLElement[] =>
  [...document.querySelectorAll<HTMLElement>(".overlay-chip")].filter(
    (el) =>
      !el.classList.contains("overlay-chip--intel") &&
      !el.classList.contains("overlay-chip--head"),
  );

const chipOf = (name: string): HTMLElement =>
  rowChips().find((c) => c.textContent?.includes(name))!;

const tintOf = (chip: HTMLElement): string =>
  chip.style.getPropertyValue("--overlay-chip-tint");

/** One batch row per requested name: red_band PR 0 (tierBad), purple_band
 *  PR 2600 (tierUnicum), hidden_profile hidden (no digits at all). */
function batchRows(): unknown[] {
  return batchNames.map((name) => ({
    accountId: 1,
    winrate: name === "red_band" ? 41.2 : 61.5,
    avgDamage: 50000,
    pr: name === "red_band" ? 0 : 2600,
    battles: 4000,
    kdRatio: null,
    rankedWinrate: null,
    rankedPr: null,
    rankedBattles: null,
    rankedAvgDamage: null,
    rankedKdRatio: null,
    globalWinrate: null,
    globalPr: null,
    globalBattles: null,
    globalAvgDamage: null,
    globalKdRatio: null,
    soloWr: null,
    soloBattles: null,
    soloKdRatio: null,
    clanId: null,
    clanTag: null,
    realm: "ru",
    hidden: name === "hidden_profile",
    name,
  }));
}

const statsPrefsChanged = () => handlers.get("wowsp://stats-prefs-changed")!({ payload: null });

beforeAll(async () => {
  history.replaceState(null, "", "?realm=ru&locale=en-US");
  vi.stubGlobal("__TAURI__", {
    core: {
      invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "lookup_players_stats_batch") {
          batchNames = (args?.names as string[]) ?? [];
          batchIds = (args?.ids as (number | null)[] | null) ?? null;
          return new Promise((resolve) => {
            resolveBatch = resolve as (rows: unknown[]) => void;
          });
        }
        if (cmd === "read_temp_arena_info") return null;
        if (cmd.startsWith("lookup_")) return [];
        return null;
      }),
    },
    event: {
      listen: vi.fn(async (ev: string, h: Handler) => {
        handlers.set(ev, h);
        return () => handlers.delete(ev);
      }),
    },
  });
  await import("./main");
  await vi.waitFor(() => expect(handlers.has("wowsp://overlay-anchor")).toBe(true));
});

describe("overlay plate-skill emphasis", () => {
  it("tints rated rows by band and leaves unrated rows neutral", async () => {
    handlers.get("wowsp://arena-info")!({ payload: arena });
    handlers.get("wowsp://overlay-anchor")!({ payload: anchor });
    await vi.waitFor(() => expect(rowChips().length).toBe(3));

    // Still loading: nothing may be tinted off a half-answer.
    for (const chip of rowChips()) expect(tintOf(chip)).toBe("");

    // The batch is debounced (250 ms) — wait for the call before resolving.
    await vi.waitFor(() => expect(resolveBatch).not.toBeNull());
    // The roster rows' account ids ride the batch, index-aligned with the
    // names it asks for (the backend's one-sweep id path).
    expect(batchIds).toEqual([1, 2, 3]);
    resolveBatch!(batchRows());
    await vi.waitFor(() => expect(tintOf(chipOf("red_band"))).not.toBe(""));

    // Red band and purple band disagree (the wash conveys the band), and
    // the hidden profile keeps the neutral plate.
    expect(tintOf(chipOf("red_band"))).toMatch(/^\d{1,3} \d{1,3} \d{1,3}$/);
    expect(tintOf(chipOf("purple_band"))).not.toBe(tintOf(chipOf("red_band")));
    expect(tintOf(chipOf("hidden_profile"))).toBe("");
    // The red band's triplet leads with its red channel; the purple
    // band's with blue — the bands read through the dark mix.
    const red = tintOf(chipOf("red_band")).split(" ").map(Number);
    expect(red[0]).toBeGreaterThan(red[2]);
    const purple = tintOf(chipOf("purple_band")).split(" ").map(Number);
    expect(purple[2]).toBeGreaterThan(purple[0]);
  });

  it("falls back to the fixed gray plate under the neutral choice, live", async () => {
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayPlateEmphasis: "neutral" }),
    );
    statsPrefsChanged();
    await vi.waitFor(() =>
      expect(rowChips().every((c) => tintOf(c) === "")).toBe(true),
    );

    // Back to the tier-colored plates — the broadcast path repaints the
    // live window.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayPlateEmphasis: "color" }),
    );
    statsPrefsChanged();
    await vi.waitFor(() => expect(tintOf(chipOf("red_band"))).not.toBe(""));
  });

  it("double-gates on the PR master switch", async () => {
    // PR off hides the PR columns and every tier color alike (the emphasis
    // alone is still "color" — the master is the AND half).
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ prEnabled: false, overlayPlateEmphasis: "color" }),
    );
    statsPrefsChanged();
    await vi.waitFor(() =>
      expect(rowChips().every((c) => tintOf(c) === "")).toBe(true),
    );
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ prEnabled: true, overlayPlateEmphasis: "color" }),
    );
    statsPrefsChanged();
    await vi.waitFor(() => expect(tintOf(chipOf("red_band"))).not.toBe(""));
  });
});
