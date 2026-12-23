/**
 * Page-level render regression for the CN (ship-name-order) realm's
 * exact-grade release (2026-10-18): boots the REAL main.ts under
 * `?realm=cn` the way production's window URL bakes the realm, then
 * drives the plugin-telemetry lifecycle of the name column.
 *
 * The CN road to "exact" is the calibrated name-order arrangement, not
 * the sort keys (the CN HUD renders ship-name order rather than key
 * order): full coverage of the probe-bridged localized ship NAMES on
 * every row of both sides (telemetry shipNames or the synthesized
 * record's shipName) grades the battle exact and drops the name column
 * on both sides; one missing name falls back to the inference (all
 * names return — game-true and inferred rows must not interleave); a
 * stale stream clears the telemetry shipNames, and names return where no
 * row shipName fallback remains.
 *
 * The fixture is the SINGLE-team table (co-op descriptor and roster,
 * team_split 1.0) — the layout that calibration was taken on; the shared
 * descriptor+roster classifier gates the CN name-order road to it (a
 * two-team CN battle renders the WG-family key order and is not graded
 * exact off ship names — see renderCnTwoTeam.test.ts).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { STATS_PREFS_STORAGE_KEY } from "../stores/statsPrefs";

type Handler = (e: { payload: unknown }) => void;
const handlers = new Map<string, Handler>();
let batchResponder: ((names: string[]) => unknown[]) | null = null;

const arena = {
  matchGroup: "pve",
  dateTime: "20261018_cn_exact",
  scenario: null,
  eventType: null,
  vehicles: [
    { id: 1, name: "耿鬼", relation: 1, shipId: 1 },
    { id: 2, name: "名字不长不足以让联盟看到", relation: 1, shipId: 1 },
    { id: 3, name: "槐序二十七", relation: 1, shipId: 3 },
    { id: 4, name: "红男爵A", relation: 1, shipId: 4 },
    { id: 5, name: "青春北风寒", relation: 1, shipId: 5 },
    { id: 6, name: "langyo", relation: 0, shipId: 6 },
    { id: 7, name: "敌方一", relation: 1, shipId: 7 },
    { id: 8, name: "敌方二", relation: 1, shipId: 8 },
    { id: 9, name: "敌方三", relation: 1, shipId: 9 },
    { id: 10, name: "敌方四", relation: 1, shipId: 10 },
  ],
};

// The SINGLE-team table anchor geometry: one full-width team column, ten
// ally rows, NO enemy block (the green-only header, team_split exactly
// 1.0) — the co-op shape the CN static calibration was taken on.
const anchor = {
  gameRect: { x: 0, y: 0, width: 3072, height: 1920 },
  overlayRect: { x: 0, y: 140, width: 3072, height: 911 },
  rosterRect: { x: 420, y: 91, width: 2208, height: 729 },
  rowCenters: [173, 229, 285, 342, 398, 454, 510, 566, 622, 678],
  teamSplit: 1.0,
  tableDetected: true,
  rowAlive: Array(10).fill(true),
  rosterMode: "plugin",
};

const rowChips = (): HTMLElement[] =>
  [...document.querySelectorAll<HTMLElement>(".overlay-chip")].filter(
    (el) =>
      !el.classList.contains("overlay-chip--intel") &&
      !el.classList.contains("overlay-chip--head"),
  );

beforeAll(async () => {
  // The realm the production window URL bakes: main.ts reads it once at
  // import, so it must be in place BEFORE the dynamic import below.
  window.history.replaceState(null, "", "/?realm=cn");
  vi.stubGlobal("__TAURI__", {
    core: {
      invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "lookup_players_stats_batch" && batchResponder) {
          return batchResponder((args?.names as string[]) ?? []);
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

describe("overlay page render (CN realm)", () => {
  it("grades exact on full client ship-name coverage and restores names on partial coverage", async () => {
    handlers.get("wowsp://arena-info")!({ payload: arena });
    handlers.get("wowsp://overlay-anchor")!({ payload: anchor });
    await vi.waitFor(() => expect(rowChips().length).toBe(10));
    // The inference face: every row carries its name cell.
    expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10);

    const alive = Object.fromEntries(arena.vehicles.map((v) => [v.name, true]));
    const fullNames = Object.fromEntries(
      arena.vehicles.map((v) => [v.name, `船_${v.shipId}`]),
    );
    // Full battle-wide client ship-name coverage: the calibrated
    // arrangement's inputs are the rendered strings — the whole battle
    // grades exact and drops the name column on both sides. No sort keys
    // needed: the CN single-team table renders ship-name order.
    handlers.get("wowsp://ingame-telemetry")!({
      payload: {
        t: Date.now(),
        battle: "cn_exact",
        players: alive,
        shipNames: fullNames,
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(0),
    );
    expect(rowChips()).toHaveLength(10);

    // One name missing = partial coverage: the battle falls back to the
    // inference and all rows carry their names again (game-true and
    // inferred rows must not interleave).
    const partialNames = { ...fullNames };
    delete partialNames["langyo"];
    handlers.get("wowsp://ingame-telemetry")!({
      payload: {
        t: Date.now(),
        battle: "cn_exact",
        players: alive,
        shipNames: partialNames,
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10),
    );

    // A stale stream (the plugin died) clears the names wholesale — the
    // battle returns to the inference and its names.
    handlers.get("wowsp://ingame-telemetry")!({
      payload: { t: 1, battle: "cn_exact", players: alive, shipNames: partialNames },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10),
    );
  });

  it("keeps names when a CN single-team anchor meets a two-team descriptor classifier", async () => {
    // Descriptor says pvp (not co-op/operation -> isSingleTeamTabLayout
    // false) while the anchor still says one team (teamSplit 1.0). The
    // overlay uses that shared descriptor+roster classifier for its verdict,
    // sort and static layout (singleTeamTable), matching the live panel's
    // pill: key road, and with no sort keys the battle is not exact, so
    // every name stays. A classifier-verdict or anchor-layout mutant grades
    // exact off shipNames and drops the names.
    const classifierArena = {
      ...arena,
      matchGroup: "pvp",
      dateTime: "20261018_cn_classifier",
    };
    handlers.get("wowsp://arena-info")!({ payload: classifierArena });
    handlers.get("wowsp://overlay-anchor")!({ payload: anchor });
    await vi.waitFor(() => expect(rowChips().length).toBe(10));
    const alive = Object.fromEntries(arena.vehicles.map((v) => [v.name, true]));
    const fullNames = Object.fromEntries(
      arena.vehicles.map((v) => [v.name, `船_${v.shipId}`]),
    );
    handlers.get("wowsp://ingame-telemetry")!({
      payload: {
        t: Date.now(),
        battle: "cn_classifier",
        players: alive,
        shipNames: fullNames,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10);
    // The classifier road is visible in the row order too: with the anchor
    // ignored, the offline WG-family key inference orders the chips (an
    // anchor-truth sort would permute them by client ship names instead).
    const renderedNames = [...rowChips()]
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      .map((c) => c.querySelector(".overlay-chip__name")?.textContent ?? "");
    expect(renderedNames).toEqual([
      "langyo",
      "名字不长不足以让联盟看到",
      "敌方一",
      "敌方三",
      "敌方二",
      "敌方四",
      "槐序二十七",
      "红男爵A",
      "耿鬼",
      "青春北风寒",
    ]);
    // Reset telemetry state for the next battle.
    handlers.get("wowsp://ingame-telemetry")!({
      payload: { t: 1, battle: "cn_classifier" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("uses the row shipName fallback for both the CN verdict and the row sort", async () => {
    const names = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliet"];
    const reversed = [...names].reverse();
    const namedVehicles = arena.vehicles.map((v, i) => ({
      ...v,
      // Fresh row names: tests 1-2 already armed the 250 ms stats timer for
      // the fixture names with no batchResponder, so reusing them could read
      // cached no-data rows instead of the PR fetch below.
      name: `Row${i}`,
      shipId: 1,
      shipName: reversed[i]!,
    }));
    const prByName = new Map(namedVehicles.map((v, i) => [v.name, 2000 + i] as const));
    batchResponder = (requested) =>
      requested.map((name) => ({
        accountId: 1,
        winrate: 50,
        avgDamage: 1000,
        pr: prByName.get(name) ?? 1,
        battles: 1000,
        realm: "cn",
        hidden: false,
        name,
      }));
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayColumns: [{ scope: "global", metric: "pr" }] }),
    );
    handlers.get("wowsp://stats-prefs-changed")!({ payload: null });
    try {
      handlers.get("wowsp://arena-info")!({
        payload: { ...arena, dateTime: "20261018_cn_row_shipname", vehicles: namedVehicles },
      });
      handlers.get("wowsp://overlay-anchor")!({ payload: anchor });
      await vi.waitFor(() => expect(rowChips().length).toBe(10));
      const alive = Object.fromEntries(namedVehicles.map((v) => [v.name, true]));
      handlers.get("wowsp://ingame-telemetry")!({
        payload: { t: Date.now(), battle: "cn_row_shipname", players: alive },
      });
      await vi.waitFor(() =>
        expect(document.querySelectorAll(".overlay-chip__name").length).toBe(0),
      );
      await vi.waitFor(() =>
        expect(document.querySelectorAll(".overlay-num.n-pr").length).toBe(10),
      );
      const nameByPr = new Map([...prByName].map(([n, p]) => [String(p), n] as const));
      const renderedOrder = () =>
        [...rowChips()]
          .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
          .map((c) => c.querySelector(".n-pr")?.textContent ?? "")
          .map((pr) => nameByPr.get(pr) ?? `?${pr}`);
      // Reversed Alpha..Juliet assignment: client ship-name order reads the
      // last roster row first; the DB-name fallback cannot produce this order.
      await vi.waitFor(() => {
        expect(renderedOrder()).toEqual([...namedVehicles].reverse().map((v) => v.name));
      });
      // Conflicting full-coverage sources: non-empty telemetry shipNames
      // take precedence in the resolver the row sort and verdict read.
      const telemetryNames = Object.fromEntries(
        namedVehicles.map((v, i) => [v.name, names[i]!]),
      );
      handlers.get("wowsp://ingame-telemetry")!({
        payload: {
          t: Date.now(),
          battle: "cn_row_shipname",
          players: alive,
          shipNames: telemetryNames,
        },
      });
      await vi.waitFor(() => {
        expect(renderedOrder()).toEqual(namedVehicles.map((v) => v.name));
      });
      // A stale frame clears the telemetry-sourced shipNames, while the
      // synthesized row shipName remains arena truth: the verdict and sort
      // hold the row names, so the nickname column stays dropped.
      handlers.get("wowsp://ingame-telemetry")!({
        payload: { t: 1, battle: "cn_row_shipname" },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(0);
      // With telemetry cleared, the sort falls back to the row shipName order
      // (reversed), proving the stale branch dropped the telemetry map.
      expect(renderedOrder()).toEqual([...namedVehicles].reverse().map((v) => v.name));
    } finally {
      batchResponder = null;
    }
  });
});
