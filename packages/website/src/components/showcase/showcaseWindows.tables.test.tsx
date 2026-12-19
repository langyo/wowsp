/**
 * The showcase windows' rosters — asserted on the components' REAL rendered
 * output, cell by cell.
 *
 * WHY a suite now: the two showcase tables (the ship lookup and the two stat
 * windows) were migrated onto HkTable while `packages/website` had NO test
 * runner at all — `tsc` and `oxlint` were the only gates, and both are blind
 * to a reordered column, a retargeted column key, a hardcoded title, or a table
 * that went back to being hand-rolled.
 *
 * The pins are EXACT CELL VALUES, not shapes: a length check plus "the first
 * two cells differ" was tried first and let six key-retargeting mutations and
 * the pre-migration hand-rolled components through with every test green.
 *
 *  - `MUT:lookup-cells` — the lookup roster renders tier / type / nation /
 *    name / hp in that order with the mock's own values (千分位 HP included);
 *  - `MUT:stats-cells` — the two stat rosters render their columns in order
 *    with the mock's own values (group row + per-ship row);
 *  - `MUT:showcase-copy-off` — none of the three tables carries the library's
 *    click-to-copy marker (this site is a content-first host with no toast
 *    host, so a copy there would be a silent write);
 *  - `MUT:showcase-standard-table` — each roster IS the standard table: the
 *    `hk-table` library class is present on a real `<table>`.
 *
 * Not pinned here (out of this suite's scope, recorded): the HP `—` fallback
 * (no mock row has a null HP, so the branch never runs), `is-top` gold, the
 * sub-name line and thousand separators outside these cells.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, type App } from "vue";
import { createI18n } from "vue-i18n";

import LookupWindow from "@/components/showcase/LookupWindow";
import StatsWindow from "@/components/showcase/StatsWindow";

const mounts: Array<{ app: App; container: HTMLElement }> = [];

afterEach(() => {
  while (mounts.length) {
    const { app, container } = mounts.pop()!;
    app.unmount();
    container.remove();
  }
});

/** The site's i18n shape: key-echo, so a dead key cannot pass as prose. */
function i18n() {
  return createI18n({
    legacy: false,
    locale: "en",
    missingWarn: false,
    fallbackWarn: false,
    messages: { en: {} },
  });
}

function mountWindow(component: unknown): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp({ render: () => h(component as never) });
  app.use(i18n());
  app.mount(container);
  mounts.push({ app, container });
  return container;
}

/** The table grid as text: header row, then each body row. */
function grid(table: HTMLTableElement): string[][] {
  const head = [...table.querySelectorAll("thead th")].map((th) => th.textContent?.trim() ?? "");
  const body = [...table.querySelectorAll("tbody tr")].map((tr) =>
    [...tr.querySelectorAll("td")].map((td) => td.textContent?.trim() ?? ""),
  );
  return [head, ...body];
}

function tables(root: HTMLElement): HTMLTableElement[] {
  return [...root.querySelectorAll<HTMLTableElement>("table")];
}

/** A roster that went back to a hand-rolled `<table>` renders the same
 *  cells; only the library's own markers tell the two apart. */
function expectStandardTable(table: HTMLTableElement, label: string): void {
  expect(table.classList.contains("hk-table"), `${label} must be the standard HkTable`).toBe(true);
  // MUT:showcase-copy-off — the copy layer would write to the clipboard with no
  // toast to say so (this site mounts no HkToast).
  expect(table.hasAttribute("data-copy-cells"), `${label} must not opt into click-to-copy`).toBe(false);
}

describe("the ship lookup roster", () => {
  it("renders the mock's cells in the column order", () => {
    const root = mountWindow(LookupWindow);
    const found = tables(root);
    expect(found.length, "the lookup window must render a roster").toBeGreaterThan(0);
    const [table, ...extra] = found;
    expect(extra, "the lookup window renders exactly one roster").toHaveLength(0);
    expectStandardTable(table!, "the lookup roster");
    // MUT:lookup-cells — a swapped / retargeted column moves a value to the
    // wrong position; a hardcoded title or type changes the text itself.
    expect(grid(table!)).toEqual([      ["lookup.cols.tier", "lookup.cols.type", "lookup.cols.nation", "lookup.cols.name", "lookup.cols.hp"],
      ["10", "lookup.types.Battleship", "🇺🇸lookup.nations.usa", "Montana", "96,300"],
      ["10", "lookup.types.Battleship", "🇯🇵lookup.nations.japan", "Yamato", "97,200"],
      ["10", "lookup.types.Destroyer", "🇯🇵lookup.nations.japan", "Shimakaze", "17,900"],
      ["10", "lookup.types.AirCarrier", "🇯🇵lookup.nations.japan", "Hakuryū", "63,100"],
      ["10", "lookup.types.Cruiser", "🇺🇸lookup.nations.usa", "Des Moines", "50,600"],
      ["10", "lookup.types.Submarine", "🇺🇸lookup.nations.usa", "Gato", "20,200"],
    ]);
    // The tier rides its own chip, the nation a flag glyph before the label.
    expect(table!.querySelector("tbody .lookup-win__tier")).not.toBeNull();
    expect(table!.querySelector("tbody .lookup-win__flag")).not.toBeNull();
  });
});

describe("the stat windows", () => {
  it("renders the group roster and the per-ship roster, cell by cell", () => {
    const root = mountWindow(StatsWindow);
    const found = tables(root);
    expect(found.length, "the stats window must render its rosters").toBeGreaterThan(0);
    const [group, ship, ...extra] = found;
    expect(extra, "the stats window renders exactly two rosters").toHaveLength(0);
    expectStandardTable(group!, "the group roster");
    expectStandardTable(ship!, "the per-ship roster");

    // MUT:stats-cells — group row: the solo line + the two `-` placeholder rows
    // (modes with no battles); ship row: the bold name, thousand-separated damage.
    expect(grid(group!)).toEqual([
      ["", "stats.cols.battles", "stats.cols.pr", "stats.cols.winRate", "stats.cols.dmg", "stats.cols.kills", "stats.cols.xp"],
      ["stats.groups.solo", "2", "神佬平均", "100.00%", "128,055", "3.50", "2,157"],
      ["stats.groups.div2", "-", "-", "-", "-", "-", "-"],
      ["stats.groups.div3", "-", "-", "-", "-", "-", "-"],
    ]);
    expect(grid(ship!)).toEqual([
      ["stats.cols.ship", "stats.cols.battles", "stats.cols.pr", "stats.cols.winRate", "stats.cols.dmg", "stats.cols.survival", "stats.cols.hitRate"],
      ["天城", "2", "神佬平均", "100.00%", "128,055", "50.00%", "33.89%"],
      ["Montana", "412", "1821", "58.7%", "118,920", "41.0%", "31.20%"],
      ["Shimakaze", "388", "1974", "61.2%", "74,210", "47.5%", "12.40%"],
    ]);
    expect(ship!.querySelector("tbody .stats-win__shipname")).not.toBeNull();
    // The group key rides an HkTag chip; `grid()` only reads text, so the
    // chip could vanish without a single pinned value changing.
    expect(group!.querySelector("tbody .hk-tag")).not.toBeNull();
  });
});
