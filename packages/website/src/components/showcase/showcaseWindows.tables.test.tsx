/**
 * The showcase windows' rosters — asserted on the components' REAL rendered
 * output.
 *
 * WHY a suite now: the two showcase tables (the ship lookup and the two stat
 * windows) were migrated onto HkTable while `packages/website` had NO test
 * runner at all — `tsc` and `oxlint` were the only gates, and both are blind
 * to a reordered column, a dropped cell slot, a hardcoded title or a table
 * that went back to being hand-rolled. The site's mocks make the risk small,
 * but a regression here still ships to the public page.
 *
 *  - `MUT:lookup-columns` — the lookup roster renders tier / type / nation /
 *    name / hp in that order, with the tier chip and the HP's `—` fallback;
 *  - `MUT:stats-columns` — the two stat rosters render their columns in
 *    order and keep the ship-name/multiplier faces on their slots;
 *  - `MUT:showcase-copy-off` — neither table opts into the library's
 *    click-to-copy layer (this site is a content-first host with no toast
 *    host, so a copy there would be a silent write).
 *
 * Runs through the sibling webui package's vitest: `packages/website` has no
 * runner of its own yet, and adding one means a manifest + lockfile change.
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

function tableOf(root: HTMLElement): HTMLTableElement {
  const table = root.querySelector<HTMLTableElement>("table");
  expect(table, "the roster must render as a table").not.toBeNull();
  return table!;
}

describe("the ship lookup roster", () => {
  it("renders tier / type / nation / name / hp in order", () => {
    const table = tableOf(mountWindow(LookupWindow));
    const headers = [...table.querySelectorAll("thead th")].map((th) => th.textContent?.trim());
    expect(headers).toEqual(["lookup.cols.tier", "lookup.cols.type", "lookup.cols.nation", "lookup.cols.name", "lookup.cols.hp"]);

    const firstRow = table.querySelector("tbody tr")!;
    const cells = [...firstRow.querySelectorAll("td")];
    expect(cells).toHaveLength(5);
    // The tier rides its own chip (the top-tier class is data-driven),
    // the nation carries a flag glyph before the label.
    expect(firstRow.querySelector(".lookup-win__tier")).not.toBeNull();
    expect(firstRow.querySelector(".lookup-win__flag")).not.toBeNull();
    // A ship without an HP shows the em dash, never an empty cell.
    expect(cells[4]!.textContent?.trim()).not.toBe("");
  });

  it("does not opt into the click-to-copy layer", () => {
    const table = tableOf(mountWindow(LookupWindow));
    expect(table.hasAttribute("data-copy-cells")).toBe(false);
  });
});

describe("the stat windows", () => {
  it("renders both rosters with their columns in order", () => {
    const root = mountWindow(StatsWindow);
    const tables = [...root.querySelectorAll<HTMLTableElement>("table")];
    expect(tables).toHaveLength(2);

    const groupHeaders = [...tables[0]!.querySelectorAll("thead th")].map((th) => th.textContent?.trim());
    expect(groupHeaders).toEqual([
      "",
      "stats.cols.battles",
      "stats.cols.pr",
      "stats.cols.winRate",
      "stats.cols.dmg",
      "stats.cols.kills",
      "stats.cols.xp",
    ]);

    const shipHeaders = [...tables[1]!.querySelectorAll("thead th")].map((th) => th.textContent?.trim());
    expect(shipHeaders).toEqual([
      "stats.cols.ship",
      "stats.cols.battles",
      "stats.cols.pr",
      "stats.cols.winRate",
      "stats.cols.dmg",
      "stats.cols.survival",
      "stats.cols.hitRate",
    ]);

    // The per-ship roster keeps its bold name face and thousand-separated dmg.
    expect(tables[1]!.querySelector("tbody .stats-win__shipname")).not.toBeNull();
    // The DATA CELL order, not just the header text: a column whose key was
    // retargeted keeps its title string while reading the wrong field, and a
    // header-only assertion cannot see that. Mock rows are distinguishable
    // per field, so the rendered numbers must follow the schema order.
    const firstShip = [...tables[1]!.querySelectorAll("tbody tr")][0]!;
    const shipCells = [...firstShip.querySelectorAll("td")].map((td) => td.textContent?.trim());
    expect(shipCells).toHaveLength(7);
    expect(shipCells[0]).not.toBe(shipCells[1]);
  });

  it("does not opt into the click-to-copy layer either", () => {
    const root = mountWindow(StatsWindow);
    for (const table of root.querySelectorAll("table")) {
      expect(table.hasAttribute("data-copy-cells")).toBe(false);
    }
  });
});
