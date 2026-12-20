/**
 * The install plan's file ledger — asserted on the detail pane's REAL
 * rendered output (server-side rendered, so the assertion reads the markup
 * the app ships, not a copy of the JSX).
 *
 * WHY: the pane's existing suite (`ResourcesView.test.tsx`) shallow-mounts
 * the view everywhere and never un-stubs HkTable, so none of its 19 mounts
 * execute the ledger's columns / rowKey / copyCells / cell slots. A review
 * round proved that hole: flipping `copyCells`, swapping the two path
 * columns, or hard-coding the header keys all left the suite green.
 *
 * Every pin below is verified red on the mutation it names.
 *
 *  - `MUT:plan-ledger-columns` — the three columns render in order (source
 *    path, arrow, target path) with the `/` suffix the hand-rolled cells
 *    carried, and the arrow column is a glyph, not a path;
 *  - `MUT:plan-ledger-copy-off` — `copyCells` stays OFF: these cells are file
 *    PATHS that theme.scss declares user-select: text, so the table must not
 *    carry the library's copy-cells marker;
 *  - `MUT:plan-ledger-caption` — the caption names the ledger, and the two
 *    path columns carry DISTINCT screen-reader names (`planFrom` / `planTo`:
 *    the hand-rolled table drew no header row, so `headerLabel` is the only
 *    name, and two identical ones read the same column twice);
 *  - `MUT:plan-ledger-rowkey` — two entries that share a source path but map
 *    to different targets carry DISTINCT row keys, asserted on the row
 *    builder (Vue never serializes a key into markup, SSR or DOM);
 *  - `MUT:plan-ledger-rowkey-binding` — the table is BOUND to the field the
 *    builder mints under (a `rowKey` typed elsewhere silently falls back to
 *    the row index, which no rendered markup can show — a source pin);
 *  - `MUT:plan-ledger-thead-hidden` — the empty header band is hidden by the
 *    sheet (HkTable always draws a thead; the hand-rolled table had none);
 *  - `MUT:plan-ledger-visible-label` — the ledger's visible label renders
 *    above the table (the library clips the caption to screen readers).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";

// Key-echo i18n (the suite convention): the header labels below are
// asserted as their keys, so a dead key cannot pass as prose.
vi.mock("@/i18n", () => ({ t: (key: string) => key, te: () => false }));
// The suite convention for the language composable the display helpers read
// at import time (DashboardView / LookupView tests pin the same shape).
vi.mock("@/i18n/useLanguage", () => ({ useLanguage: () => ({ uiLocale: { value: "en" } }) }));
// The pane's heavy children (asset previews, the mod-hub chrome) read the
// real i18n module and real stores at import time; this suite is about the
// ledger's markup, so they render nothing.
vi.mock("@/features/modhub/AssetPreview", () => ({
  default: { name: "AssetPreview", render: () => null },
}));

import { PLAN_LEDGER_ROW_KEY, planLedgerRows, renderPane } from "./DetailPane";
import type { ResourcesCtx } from "./context";

const ENTRIES = [
  { fromRel: ".", toRel: "res_mods/PnF Mods" },
  { fromRel: "cameras", toRel: "bin/res_mods/cameras" },
];

/** The smallest ctx `renderLocalDetail` reads: one ref per field, the
 *  install plan populated, everything else idle. */
function localCtxWithEntries(entries: typeof ENTRIES): ResourcesCtx {
  const ref = <T,>(value: T) => ({ value });
  const ctx = {
    selection: ref({ mode: "local" }),
    delistedHit: ref(null),
    sourcePath: ref("/tmp/mod"),
    analyzing: ref(false),
    gameRoot: ref("/games/wows"),
    installing: ref(false),
    planError: ref(null),
    report: ref(null),
    plan: ref({
      kind: "script",
      name: "PnF Mods",
      detail: null,
      entries,
      warnings: [],
      textureAnalysis: null,
    }),
    pickAndAnalyze: vi.fn(),
    confirmInstall: vi.fn(),
  };
  return ctx as unknown as ResourcesCtx; /* ts-escape-ok: test double — ctx holding only the slice under test */
}

/** The pane's whole rendered markup (the label above the table lives
 *  outside the ledger slice the helper below returns). */
async function renderPaneHtml(): Promise<string> {
  const app = createSSRApp(
    defineComponent({
      render: () => h(defineComponent({ render: () => renderPane(localCtxWithEntries(ENTRIES)) })),
    }),
  );
  return renderToString(app);
}

async function renderLedgerHtml(): Promise<string> {
  const app = createSSRApp(
    defineComponent({
      render: () => h(defineComponent({ render: () => renderPane(localCtxWithEntries(ENTRIES)) })),
    }),
  );
  const html = await renderToString(app);
  // HkTable lands the consumer class on its host root (attr fallthrough), so
  // the ledger is located by that root and read from the table onward.
  const host = html.indexOf("plan-card__files");
  expect(host, "the plan ledger table must render").toBeGreaterThan(-1);
  const table = html.indexOf("<table", host);
  expect(table, "the ledger host must wrap a real table").toBeGreaterThan(-1);
  return html.slice(table);
}

describe("the install plan's file ledger", () => {
  it("renders the source, arrow and target columns in order", async () => {
    const html = await renderLedgerHtml();
    const headerLabels = [...html.matchAll(/<th[^>]*aria-label="([^"]*)"/g)].map((m) => m[1]);
    // The hand-rolled table drew no header row; the two path columns carry
    // DISTINCT screen-reader names (the sheet hides the empty band) and the
    // arrow column none. Two identical labels would make a reader announce
    // the same column twice.
    expect(headerLabels).toEqual(["resources.planFrom", "resources.planTo"]);
    const cells = [...html.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
      m[1].replace(/<[^>]+>/g, "").trim(),
    );
    expect(cells).toEqual([
      ".",
      "→",
      "res_mods/PnF Mods/",
      "cameras/",
      "→",
      "bin/res_mods/cameras/",
    ]);
  });

  it("keeps the library's copy layer off the path cells", async () => {
    const html = await renderLedgerHtml();
    expect(html).not.toMatch(/data-copy-cells/);
    expect(html).not.toMatch(/data-copy-cell/);
  });

  it("gives entries sharing a source path distinct row keys", () => {
    // A package may map ONE source subtree to several targets, so the bare
    // fromRel is not an identity. Vue emits no duplicate-key warning in the
    // production build and never serializes a key into markup, so the
    // identity is asserted on the row builder the table feeds from.
    // MUT:plan-ledger-rowkey — reverting the key to `fromRel` reddens this.
    const built = planLedgerRows([
      { fromRel: "cameras", toRel: "bin/res_mods/cameras" },
      { fromRel: "cameras", toRel: "res_mods/cameras" },
    ]);
    expect(Object.keys(built[0]!)).toContain(PLAN_LEDGER_ROW_KEY);
    const keys = built.map((r) => r[PLAN_LEDGER_ROW_KEY]);
    expect(new Set(keys).size).toBe(2);
  });

  it("binds the table to the field the builder mints, and hides the empty header band", () => {
    // The builder above is useless if the table reads another field: a
    // `rowKey` typed elsewhere silently falls back to the row index, which no
    // rendered markup can show. So the BINDING is pinned where it lives.
    // MUT:plan-ledger-rowkey-binding — retargeting `rowKey` reddens this.
    const src = readFileSync(join(import.meta.dirname, "DetailPane.tsx"), "utf8");
    expect(src).toMatch(/rowKey=\{PLAN_LEDGER_ROW_KEY\}/);
    expect(src).not.toMatch(/rowKey="fromRel"/);
    // The hand-rolled table had no header row; HkTable always draws one and
    // every title here is empty, so the sheet must hide the band — and the
    // visible label above the table must exist, because the library clips
    // the caption to screen readers.
    // MUT:plan-ledger-thead-hidden — un-hiding the band reddens this.
    const sheet = readFileSync(join(import.meta.dirname, "../ResourcesView.scss"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // The rule is nested under the `&__files` block in source, so the block
    // is located first and the band rule read inside it.
    const filesBlock = sheet.match(/&__files\s*\{[\s\S]*?\n  \}/);
    expect(filesBlock, "the .plan-card__files block must exist").toBeTruthy();
    expect(filesBlock![0]).toMatch(/thead\s*\{[^}]*display:\s*none/);
  });

  it("keeps the ledger's visible label above the table", async () => {
    // The library clips the caption to screen readers, so the visible title
    // lives just above the table. MUT:plan-ledger-visible-label — dropping
    // the label element, emptying it, OR moving it below the table reddens
    // this (the position is part of the claim, so it is asserted too).
    const html = await renderPaneHtml();
    const labelAt = html.indexOf('class="plan-card__files-label"');
    expect(labelAt, "the visible label must render").toBeGreaterThan(-1);
    // The ledger slice begins at its table; the label must precede it.
    const tableAt = html.indexOf("<table", labelAt);
    expect(tableAt, "the ledger table must follow its label").toBeGreaterThan(labelAt);
    expect(html.slice(labelAt, tableAt)).toContain("resources.planFiles");
  });


  it("names the ledger through its caption", async () => {
    const html = await renderLedgerHtml();
    expect(html).toMatch(/<caption[^>]*>resources\.planFiles<\/caption>/);
  });
});