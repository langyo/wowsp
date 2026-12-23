/**
 * Page-level render regression for the overlay's row list, driven the way
 * production drives it: the real main.ts bootstrap against a mocked
 * `window.__TAURI__`, then the Lesta battle payload captured from the
 * 2026-10-08 field logs (3072x1920 client, 6 allies + a 4-vehicle enemy
 * roster — the anchor's grid carries exactly those 10 rows).
 *
 * Pins the row contract (see rowFace): every player renders ONE line — a
 * stat cell against the table's edge and, while the row order is the
 * offline inference, a NAME cell beside it carrying the game's own
 * '[TAG]nickname' display string — where the old per-row chips rendered
 * anonymous faces (a "…" waiting face, slash-joined candidate ranges) and
 * needed per-row attribution to place. The name column is also the
 * fallback face's stats-outage visibility: with the batch unable to answer
 * (a realm the window URL baked stale, an unreachable API, or lookups
 * disabled), the numbers empty but the rows still name every player. Once
 * the probe telemetry confirms the exact Tab order for the WHOLE battle
 * (battleOrderExact — the live panel's pill verdict, both sides) the name
 * column drops — the game's own table names the row at the same Y — and
 * returns on BOTH sides the moment any row loses coverage (partial key
 * coverage, a stale stream); the lifecycle test pins that, and the last
 * test replays the 2026-12-23 battle's two Tab tables (bots included in
 * the telemetry alive map) row for row against the real page.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { STATS_PREFS_STORAGE_KEY } from "../stores/statsPrefs";
import {
  ALLY_TAB_ROWS_20261223,
  BATTLE_20261223,
  ENEMY_TAB_ROWS_20261223,
  aliveMap,
  arenaVehicles,
  clientSortKeys,
  humanNames,
} from "./tabOrderBattle20261223";

type Handler = (e: { payload: unknown }) => void;
const handlers = new Map<string, Handler>();
// Set by a test that wants the stats batch to ANSWER (null: every
// lookup fails / is disabled, the default shape of this file).
let batchResponder: ((names: string[]) => unknown[]) | null = null;

const arena = {
  matchGroup: "pvp",
  dateTime: "20261008_100355",
  scenario: null,
  eventType: null,
  vehicles: [
    { id: 1, name: "[TENET]dreffk", relation: 1, shipId: 1 },
    { id: 2, name: "[WMF-1]Slon731", relation: 1, shipId: 2 },
    { id: 3, name: "[DORO]rainbowotis", relation: 1, shipId: 3 },
    { id: 4, name: "Object703", relation: 1, shipId: 4 },
    { id: 5, name: "[RURC]Crawley38", relation: 1, shipId: 5 },
    { id: 6, name: "langyo", relation: 0, shipId: 6 },
    { id: 7, name: "Vitia_Minsk", relation: 2, shipId: 7 },
    { id: 8, name: "enemy_two", relation: 2, shipId: 8 },
    { id: 9, name: "enemy_three", relation: 2, shipId: 9 },
    { id: 10, name: "enemy_four", relation: 2, shipId: 10 },
  ],
};

// The production anchor: overlay "3072x911 at (0,140)", 6 ally rows at the
// measured 56 px pitch + 4 enemy rows.
const anchor = {
  gameRect: { x: 0, y: 0, width: 3072, height: 1920 },
  overlayRect: { x: 0, y: 140, width: 3072, height: 911 },
  rosterRect: { x: 420, y: 91, width: 2208, height: 729 },
  rowCenters: [173, 229, 285, 342, 398, 454, 175, 231, 287, 343],
  teamSplit: 0.505,
  tableDetected: true,
  rowAlive: Array(10).fill(true),
  rosterMode: "passive",
};

const rowChips = (): HTMLElement[] =>
  // The intel summary cards share the overlay-chip base class; the row
  // chips are the ones carrying a side modifier only.
  [...document.querySelectorAll<HTMLElement>(".overlay-chip")].filter(
    (el) =>
      !el.classList.contains("overlay-chip--intel") &&
      !el.classList.contains("overlay-chip--head"),
  );

const nameOf = (chip: HTMLElement): string =>
  chip.querySelector(".overlay-chip__name")?.textContent ?? "";

beforeAll(async () => {
  vi.stubGlobal("__TAURI__", {
    core: {
      invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        // Every lookup silently fails / is disabled (the broken-realm
        // production shape): the page must stay informative anyway.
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

describe("overlay page render", () => {
  it("renders one named line per player when the stats lookups never answer", async () => {
    handlers.get("wowsp://arena-info")!({ payload: arena });
    handlers.get("wowsp://overlay-anchor")!({ payload: anchor });
    await vi.waitFor(() => expect(rowChips().length).toBe(10));

    const chips = rowChips();
    const text = chips.map((c) => c.textContent ?? "").join("|");
    // Ally rows: the game's own '[TAG]nickname' display string (the roster
    // carries its tags — the row list shows them verbatim).
    for (const name of [
      "[TENET]dreffk",
      "[WMF-1]Slon731",
      "[DORO]rainbowotis",
      "Object703",
      "[RURC]Crawley38",
      "langyo",
    ]) {
      expect(text).toContain(name);
    }
    // Enemy rows — every row identified, nothing renders as the anonymous
    // "…" waiting face.
    expect(text).toContain("Vitia_Minsk");
    expect(text).not.toContain("…");
    // Every row carries the two columns: a stat cell (a muted DRAWN dash
    // with no stats landed) and a name cell beside it. The placeholder
    // face rides a SPARSE cell — compact, exempt from the side's pinned
    // figure width (see chipFit's alignStatColumns).
    for (const chip of chips) {
      expect(chip.querySelectorAll(".overlay-chip__stat")).toHaveLength(1);
      expect(chip.querySelectorAll(".overlay-chip__name")).toHaveLength(1);
      expect(chip.querySelector(".overlay-chip__stat .muted .overlay-dash")).not.toBeNull();
      expect(chip.querySelector(".overlay-chip__stat")!.textContent).toBe("");
      expect(
        chip.querySelector(".overlay-chip__stat")!.classList.contains(
          "overlay-chip__stat--sparse",
        ),
      ).toBe(true);
    }
  });

  it("escapes game-controlled roster names in the name column", async () => {
    handlers.get("wowsp://arena-info")!({
      payload: {
        ...arena,
        vehicles: [{ id: 1, name: "<b>bold&</b>", relation: 0, shipId: 1 }],
      },
    });
    handlers.get("wowsp://overlay-anchor")!({
      payload: { ...anchor, rowCenters: [173], rowAlive: [true] },
    });
    await vi.waitFor(() => expect(rowChips().length).toBe(1));

    const chips = rowChips();
    // The name renders as TEXT (no injected <b> element).
    expect(chips[0]!.querySelectorAll("b")).toHaveLength(0);
    expect(chips[0]!.textContent).toContain("<b>bold&</b>");
  });

  it("re-sorts by the trusted sunk set and flags the sunk row", async () => {
    // A sink transition the solver NAMED (row index 0 of the ally pre-sink
    // alive order): the next render's ally list splits [alive] ++ [sunk] —
    // the game's own regroup — and flags the victim. The anchor's ally
    // block ends with one sunk row (the blockwise shape), so the reconcile
    // agrees and the set stays trusted.
    handlers.get("wowsp://arena-info")!({ payload: arena });
    handlers.get("wowsp://sink-attrib")!({ payload: { allyRows: [0], enemyRows: [] } });
    handlers.get("wowsp://overlay-anchor")!({
      payload: {
        ...anchor,
        rowAlive: [true, true, true, true, true, false, true, true, true, true],
      },
    });
    await vi.waitFor(() => expect(rowChips().length).toBe(10));

    const chips = rowChips();
    const allyNames = chips.slice(0, 6).map(nameOf);
    // The believed order here is the offline WG string-key order over the
    // unknown ships: all segments tie, so the '[TAG]name' display strings
    // decide byte-wise ('O' < '[' < lowercase; tags by their bracket
    // letter) — Object703, the first of it, is the victim index [0] named
    // by the solver and moves to the ally block's tail.
    expect(allyNames).toEqual([
      "[DORO]rainbowotis",
      "[RURC]Crawley38",
      "[TENET]dreffk",
      "[WMF-1]Slon731",
      "langyo",
      "Object703",
    ]);
    expect(chips[5]!.classList.contains("overlay-chip--sunk")).toBe(true);
    expect(
      chips.slice(0, 5).some((c) => c.classList.contains("overlay-chip--sunk")),
    ).toBe(false);
  });

  it("drops the name column on confirmed exact order and restores it on any degrade", async () => {
    // The plugin-telemetry lifecycle of the name column (battleOrderExact /
    // rowFace): the battle starts on the offline inference (names shown),
    // full sort-key coverage of EVERY row on BOTH sides confirms the exact
    // Tab order (names drop — the game's own table names the row at the same
    // Y), one unkeyed name on either side — ally or enemy — or an empty key
    // map returns the names on BOTH sides (the verdict is battle-level; the
    // covered side still keeps its per-side key SORT), and a stale stream
    // drops the keys wholesale (every side's names return).
    const pluginAnchor = { ...anchor, rosterMode: "plugin" };
    const alive = Object.fromEntries(arena.vehicles.map((v) => [v.name, true]));
    const fullKeys = Object.fromEntries(
      arena.vehicles.map((v, i) => [v.name, `0${i}00${v.shipId}`]),
    );
    handlers.get("wowsp://arena-info")!({
      payload: { ...arena, dateTime: "20261018_exact_order" },
    });
    handlers.get("wowsp://overlay-anchor")!({ payload: pluginAnchor });
    await vi.waitFor(() => expect(rowChips().length).toBe(10));
    expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10);

    handlers.get("wowsp://ingame-telemetry")!({
      payload: {
        t: Date.now(),
        battle: "exact_order",
        players: alive,
        sortKeys: fullKeys,
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(0),
    );
    // The rows themselves stay — one line per player, stats cell only.
    const chips = rowChips();
    expect(chips).toHaveLength(10);
    for (const chip of chips) {
      expect(chip.querySelectorAll(".overlay-chip__stat")).toHaveLength(1);
      expect(chip.querySelector(".overlay-chip__stat .muted .overlay-dash")).not.toBeNull();
    }

    // One unkeyed name = partial coverage on the ALLY side only: the side
    // falls back to the inference (game-true and inferred rows must never
    // interleave) — and the name column returns on BOTH sides: the verdict
    // is BATTLE-level, the live panel's pill grade ("order inferred" for
    // the whole battle), so the still-fully-keyed enemy side must not sit
    // nameless beside a pill that says the order is not game-true (the
    // 2026-12-23 report). The enemy rows keep the client-key order —
    // per-side coverage still decides the SORT; only the names are
    // all-or-nothing.
    const partialKeys = { ...fullKeys };
    delete partialKeys["langyo"];
    handlers.get("wowsp://ingame-telemetry")!({
      payload: {
        t: Date.now(),
        battle: "exact_order",
        players: alive,
        sortKeys: partialKeys,
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10),
    );
    for (const chip of rowChips()) {
      expect(chip.querySelectorAll(".overlay-chip__name")).toHaveLength(1);
    }
    // The enemy side still orders by the client's keys (its coverage is
    // intact): the full keys are the arena order prefixed by a rising
    // digit, so the enemy block reads Vitia_Minsk → enemy_four.
    const enemyNames = rowChips()
      .slice(6)
      .map((c) => c.querySelector(".overlay-chip__name")?.textContent ?? "")
      .map((text) => arena.vehicles.find((v) => text.includes(v.name))!.name);
    expect(enemyNames).toEqual([
      "Vitia_Minsk",
      "enemy_two",
      "enemy_three",
      "enemy_four",
    ]);

    // Mirror on the OTHER side: one unkeyed ENEMY name with the ally side
    // fully keyed returns the names on BOTH sides (the verdict covers every
    // row of both sides), while the ally rows keep the client key order —
    // per-side coverage still decides the SORT.
    const enemyPartialKeys = { ...fullKeys };
    delete enemyPartialKeys["Vitia_Minsk"];
    handlers.get("wowsp://ingame-telemetry")!({
      payload: {
        t: Date.now(),
        battle: "exact_order",
        players: alive,
        sortKeys: enemyPartialKeys,
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10),
    );
    const allyNames = rowChips()
      .slice(0, 6)
      .map((c) => c.querySelector(".overlay-chip__name")?.textContent ?? "")
      .map((text) => arena.vehicles.find((v) => text.includes(v.name))!.name);
    expect(allyNames).toEqual([
      "[TENET]dreffk",
      "[WMF-1]Slon731",
      "[DORO]rainbowotis",
      "Object703",
      "[RURC]Crawley38",
      "langyo",
    ]);

    // An EMPTY key map (the probe's sort_key_probe failure shape, `{}`) is
    // zero coverage, not a complete battle: the names return on both sides.
    handlers.get("wowsp://ingame-telemetry")!({
      payload: { t: Date.now(), battle: "exact_order", players: alive, sortKeys: {} },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10),
    );

    // A stale stream (the plugin died) clears the keys wholesale — every
    // side returns to the inference and its names.
    handlers.get("wowsp://ingame-telemetry")!({
      payload: { t: 1, battle: "exact_order", players: alive, sortKeys: partialKeys },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10),
    );

    // The frame gate's WIRING pin (not only the gate's unit test): a STALE
    // frame WITHOUT a `players` map — the probe's fail-safe body on a dead
    // stream — must still release the lock. The old players-first check
    // returned before its stale branch and kept the exact order pinned.
    handlers.get("wowsp://ingame-telemetry")!({
      payload: { t: Date.now(), battle: "exact_order", players: alive, sortKeys: fullKeys },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(0),
    );
    // A FRESH frame without its map is an outage, not a verdict: hold.
    handlers.get("wowsp://ingame-telemetry")!({
      payload: { t: Date.now(), battle: "exact_order" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelectorAll(".overlay-chip__name").length).toBe(0);
    // Stale, no map: releases all the same (every name returns).
    handlers.get("wowsp://ingame-telemetry")!({
      payload: { t: 1, battle: "exact_order" },
    });
    await vi.waitFor(() =>
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(10),
    );

    // Numbers off (and no seals under this file's en-US locale): nothing on
    // any row can render, exact or not — the rows disappear outright
    // instead of painting empty chip pills.
    localStorage.setItem(STATS_PREFS_STORAGE_KEY, JSON.stringify({ overlayColumns: [] }));
    handlers.get("wowsp://stats-prefs-changed")!({ payload: null });
    await vi.waitFor(() => expect(rowChips().length).toBe(0));
  });

  it("replays the 2026-12-23 Tab tables with the bots in the telemetry alive map", async () => {
    // The 2026-12-23 random battle (12 humans + 12 `:Name:` bots, bot fill
    // on BOTH sides — see tabOrderBattle20261223.ts). The plugin's fixed
    // build carries the bots in `players`, so every dead bot joins its
    // side's sunk block exactly where the screenshot shows a gray row, and
    // the full client-key coverage grades the whole battle exact: no name
    // column, so every chip is identified by its landed PR (a distinct
    // figure per human) or by the bot label. The row order of both blocks
    // must reproduce the observed tables row for row.
    localStorage.setItem(
      STATS_PREFS_STORAGE_KEY,
      JSON.stringify({ overlayColumns: [{ scope: "global", metric: "pr" }] }),
    );
    handlers.get("wowsp://stats-prefs-changed")!({ payload: null });
    // A distinct PR per human: the figure on the chip names the row.
    const prOf = new Map(humanNames().map((n, i) => [n, 1000 + i] as const));
    batchResponder = (names) =>
      names.map((name) => ({
        accountId: 1,
        winrate: 50,
        avgDamage: 1000,
        pr: prOf.get(name) ?? 1,
        battles: 1000,
        realm: "asia",
        hidden: false,
        name,
      }));
    try {
      const alive = aliveMap();
      handlers.get("wowsp://arena-info")!({
        payload: { ...arena, dateTime: BATTLE_20261223, vehicles: arenaVehicles() },
      });
      handlers.get("wowsp://overlay-anchor")!({
        payload: {
          ...anchor,
          rosterMode: "plugin",
          teamSplit: 0.5,
          rowCenters: [
            ...Array.from({ length: 12 }, (_, i) => 173 + i * 56),
            ...Array.from({ length: 12 }, (_, i) => 175 + i * 56),
          ],
          rowAlive: [...ALLY_TAB_ROWS_20261223, ...ENEMY_TAB_ROWS_20261223].map(
            (n) => alive[n]!,
          ),
        },
      });
      handlers.get("wowsp://ingame-telemetry")!({
        payload: {
          t: Date.now(),
          battle: BATTLE_20261223,
          players: alive,
          sortKeys: clientSortKeys(),
          // The probe's self realm unlocks the stats batch (no ?realm= in
          // this file's URL): the figures land and re-render.
          self: { name: "[HOOD]langyo", realm: "asia" },
          identity: {},
        },
      });
      // 12 humans land a PR figure (one per row of the stats batch);
      // the 12 bots carry no stat column at all.
      await vi.waitFor(() =>
        expect(document.querySelectorAll(".overlay-num.n-pr").length).toBe(12),
      );
      // Battle-level verdict: the whole battle is exact — no name column
      // on either side, 24 rows, and the 16 dead rows (12 bots + 4 humans)
      // dimmed.
      expect(document.querySelectorAll(".overlay-chip__name").length).toBe(0);
      const sideChips = (side: "ally" | "enemy"): HTMLElement[] =>
        [
          ...document.querySelectorAll<HTMLElement>(`.overlay-chip--${side}`),
        ]
          // The side's intel summary card and the column head share the
          // side modifier — only the row chips count.
          .filter(
            (el) =>
              !el.classList.contains("overlay-chip--head") &&
              !el.classList.contains("overlay-chip--intel"),
          )
          .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top));
      const ally = sideChips("ally");
      const enemy = sideChips("enemy");
      expect(ally).toHaveLength(12);
      expect(enemy).toHaveLength(12);
      expect(
        [...ally, ...enemy].filter((c) => c.classList.contains("overlay-chip--sunk")),
      ).toHaveLength(16);

      // Identify each chip: a landed PR names its human; no figure = bot.
      const nameByPr = new Map([...prOf].map(([n, v]) => [String(v), n] as const));
      const idOf = (chip: HTMLElement): string => {
        const pr = chip.querySelector(".n-pr")?.textContent ?? "";
        return pr ? (nameByPr.get(pr) ?? `?${pr}`) : "BOT";
      };
      const observed = (rows: readonly string[]) =>
        rows.map((n) => (n.startsWith(":") ? "BOT" : n));
      expect(ally.map(idOf)).toEqual(observed(ALLY_TAB_ROWS_20261223));
      expect(enemy.map(idOf)).toEqual(observed(ENEMY_TAB_ROWS_20261223));
      // The dim pass follows the true alive flag: rows 5-12 of each block.
      const sunkFlags = (chips: HTMLElement[], rows: readonly string[]) =>
        chips.map((c, i) =>
          c.classList.contains("overlay-chip--sunk") === !alive[rows[i]!],
        );
      expect(sunkFlags(ally, ALLY_TAB_ROWS_20261223).every(Boolean)).toBe(true);
      expect(sunkFlags(enemy, ENEMY_TAB_ROWS_20261223).every(Boolean)).toBe(true);

      // MUT:bot-sunk-keeps-face — bots ride the sunk sets like humans but
      // never carry a stat chip: their only face is the muted bot label in
      // a sparse stat cell.
      const bots = [...ally, ...enemy].filter((c) => !c.querySelector(".n-pr"));
      expect(bots).toHaveLength(12);
      for (const bot of bots) {
        expect(bot.querySelector(".overlay-chip__stat .muted")).not.toBeNull();
        expect(bot.querySelector(".overlay-num")).toBeNull();
        expect(
          bot.querySelector(".overlay-chip__stat")!.classList.contains(
            "overlay-chip__stat--sparse",
          ),
        ).toBe(true);
      }
    } finally {
      batchResponder = null;
    }
  });
});
