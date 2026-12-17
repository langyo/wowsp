/**
 * The rail's KEPT 刷新 button — asserted on the view's REAL rendered output
 * (server-side rendered, so the assertion reads the markup the app ships, not
 * a copy of the JSX), plus the rescan wiring behind its press.
 *
 * WHY a whole-file suite: the earlier pin quoted JSX lines out of
 * `ReplayView.tsx`, which cannot see a label being dropped — the accessible
 * name lives on an attribute a refactor removes without touching the quoted
 * line (a review round deleting `ariaLabel` left the pin green). So:
 *
 *  - `MUT:rail-button-aria` renders the REAL view and requires a real
 *    `<button>` in the rail carrying the rail's own accessible name;
 *  - `MUT:rail-refresh-wiring` checks the button still calls `onRefresh`,
 *    which reloads the rail through `parser.refreshAll()` — the rescan the
 *    control exists for.
 *
 * Everything the view drags in (parser, holographic map, the decoder stack) is
 * stubbed to a render-nothing component or a plain object: this suite is about
 * the rail's chrome, not about replay decoding.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount } from "@vue/test-utils";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createPinia, setActivePinia } from "pinia";

enableAutoUnmount(afterEach);

/** A stand-in that renders nothing — every heavy child of the view. */
const Stub = defineComponent({ name: "Stub", render: () => null });

/** What the view's setup reads off its stores/composables. Nothing here has
 *  to be rich: the rail's control row only needs the client/refresh state,
 *  and the reporter only needs the rescan entry point. */
const mocks = vi.hoisted(() => ({
  refreshAll: vi.fn(async () => []),
  list: [] as unknown[],
  external: [] as unknown[],
}));

vi.mock("@/features/replay/useReplayParser", () => ({
  useReplayParser: () => ({
    list: { value: mocks.list },
    external: { value: mocks.external },
    current: { value: null },
    selectedPath: { value: null },
    loading: { value: false },
    error: { value: null },
    refreshAll: mocks.refreshAll,
    open: vi.fn(),
    addExternal: vi.fn(),
    removeExternal: vi.fn(),
    clear: vi.fn(),
  }),
}));
vi.mock("@/features/replay/useReplayPositions", () => ({
  useReplayPositions: () => ({ positions: { value: null }, load: vi.fn(), clear: vi.fn() }),
}));
vi.mock("@/features/replay/useStaticReport", () => ({
  useStaticReport: () => ({ report: { value: null }, load: vi.fn(), clear: vi.fn() }),
}));
// The rail's outcome resolver is a no-op here: it fires real IPC rounds
// for the shown rows, and this suite is about the rail's markup. The badge
// itself is what the view renders for a row whose outcome is already known.
vi.mock("@/features/replay/useReplayOutcomeResolver", () => ({
  useReplayOutcomeResolver: () => {},
}));
vi.mock("@/features/gamedetect/useGameDetect", () => ({
  useGameDetect: () => ({
    detect: vi.fn(async () => undefined),
    config: { isIgnoredPath: () => false, installs: [{ path: "/game", kind: "wgc", realm: "asia" }] },
    hasClient: { value: true },
  }),
}));
vi.mock("@/features/holographic/HolographicMap", () => ({ default: Stub }));
vi.mock("@/features/replay/StaticReportModal", () => ({ default: Stub }));
vi.mock("@/features/replay/useReplayListFilter", () => ({
  useReplayListFilter: (list: { value: unknown[] }) => ({
    visibleList: list,
    filterActive: { value: false },
  }),
}));
vi.mock("@/stores/gameStatus", () => ({
  useGameStatusStore: () => ({ process: { running: false } }),
}));
vi.mock("@/stores/updater", () => ({ useUpdaterStore: () => ({ state: { value: null } }) }));
vi.mock("@/stores/markers", () => ({
  useMarkersStore: () => ({ colorOf: () => null, ensureLoaded: () => Promise.resolve() }),
}));
vi.mock("@/stores/loadingTasks", () => ({
  useLoadingTasksStore: () => ({ begin: () => 1, end: vi.fn() }),
}));
vi.mock("@/api", () => ({
  api: {
    listReplaysMeta: vi.fn(async () => []),
    readReplayHeader: vi.fn(async () => null),
    foldDamageStats: () => [],
    pickReplayFiles: vi.fn(async () => []),
    openExternal: vi.fn(async () => undefined),
  },
}));
vi.mock("@/transport", () => ({ isNative: () => false, transport: { invoke: async () => null } }));
vi.mock("vue-router", () => ({
  useRoute: () => ({ query: {}, path: "/replay", name: "replay", params: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));
vi.mock("@/i18n/useLanguage", () => ({
  useLanguage: () => ({ dataLanguage: { value: "en" }, uiLocale: { value: "en-US" } }),
}));

beforeEach(() => {
  setActivePinia(createPinia());
  mocks.refreshAll.mockClear();
  mocks.list = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The view, server-rendered. `ssrContext` is required by the popover/teleport
 *  machinery some hikari children mount; the context keeps it inert. */
async function renderView(): Promise<string> {
  const ReplayView = (await import("./ReplayView")).default;
  const app = createSSRApp({
    render: () =>
      h(ReplayView, {
        realm: "asia",
        arenaPlayers: [],
        inferredDeaths: new Set<number>(),
        statsMode: "random",
      }),
  });
  return renderToString(app, {});
}


/** The ELEMENT that renders a value-bearing `aria-label="<value>"`, for the
 *  three shapes a control can take: a native `<button aria-label=…>`, a
 *  non-button element carrying the label (a degraded control), or a wrapper
 *  element around a labelled child. Returns the element's tag name. */
function elementTagFor(html: string, label: string): string {
  const attr = `aria-label="${label}"`;
  const at = html.indexOf(attr);
  expect(at, `no element carries ${label}`).toBeGreaterThan(-1);
  // Find the nearest opening tag before the attribute.
  const open = html.lastIndexOf("<", at);
  const tag = /^<([A-Za-z][\w-]*)/.exec(html.slice(open, at))?.[1];
  return (tag ?? "").toLowerCase();
}

describe("rail refresh button", () => {
  it("MUT:rail-button-aria — the kept 刷新 control is a real button with its own accessible name", async () => {
    const html = await renderView();

    // Read the rail's OWN control row: the buttons from the first
    // `aria-label`-carrying element on. (The detail pane below the rail also
    // renders buttons; its labels are not the rail's business here.)
    const labels = [...html.matchAll(/aria-label="([^"]*)"/g)]
      .map((m) => m[1])
      .slice(0, 3);
    expect(labels, "the rail's control row renders").toEqual([
      "replay.list.openExternal",
      "replay.refresh",
      "replay.detail.title",
    ]);
    // …and the refresh control is a REAL `<button>` ELEMENT, not a bare glyph
    // that merely names a key: the assertion reads the ELEMENT that carries
    // the label and requires it to be a button. A whole-document button count
    // (the earlier shape) passed while the rail's own refresh control had
    // degraded to a `<span>` with the same `aria-label` and `onClick` — the
    // click stops being a button for keyboards and screen readers while the
    // count elsewhere in the document keeps the assertion green.
    const refreshTag = elementTagFor(html, "replay.refresh");
    expect(refreshTag, "the refresh control is a button element").toBe("button");
    // …and it sits INSIDE the rail's own control row (between its two
    // neighbours), not somewhere else in the document.
    const railRow = html.slice(
      html.indexOf('aria-label="replay.list.openExternal"'),
      html.indexOf('aria-label="replay.detail.title"'),
    );
    expect(railRow, "the refresh control belongs to the rail's row").toContain(
      'aria-label="replay.refresh"',
    );
    // …and carries its glyph inside the element (a button with no face is an
    // empty box).
    const refreshAt = railRow.indexOf('aria-label="replay.refresh"');
    const refreshOpen = railRow.lastIndexOf("<", refreshAt);
    const nextControl = railRow.indexOf('aria-label="', refreshAt + 10);
    const refreshElement = railRow.slice(refreshOpen, nextControl < 0 ? undefined : nextControl);
    expect(refreshElement).toContain("svg");
    // The rail's own labels are NOT exported kit strings (a locator copied
    // from a kit would pass while the question — "does the rail carry a
    // refresh control?" — never comes up).
    for (const label of labels) expect(label).toMatch(/^replay\./);
  });

  it("MUT:rail-refresh-wiring — the kept 刷新 control reloads the rail", async () => {
    // The refresh control is the only "I just copied a replay in" path the
    // rail keeps: its click must still reach `onRefresh`, which must still
    // run `parser.refreshAll()` in `reload`.
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ReplayView.tsx"), "utf-8");
    const buttonAt = source.indexOf('ariaLabel={t("replay.refresh")}');
    expect(buttonAt, "the refresh control exists").toBeGreaterThan(-1);
    const button = source.slice(source.lastIndexOf("<HkButton", buttonAt), buttonAt + 80);
    expect(button, "the control is wired to the rescan handler").toContain(
      "onClick={() => void onRefresh()}",
    );
    const reloadBody = source.slice(
      source.indexOf("async function reload()"),
      source.indexOf("async function reload()") + 400,
    );
    expect(reloadBody, "the reload still rescans every client's replays").toContain(
      "parser.refreshAll()",
    );
  });

  it("MUT:rail-outcome-badge — a listed replay with a known outcome wears its badge in the real view", async () => {
    mocks.list = [
      {
        path: "/replays/20260101_120000.wowsreplay",
        dateTime: "20260101_120000",
        matchGroup: "pvp",
        playerName: "Recorder",
        playerNames: ["Recorder", "Someone"],
        playerCount: 2,
        // Present only when the on-disk cache knows it — here it does.
        outcome: { result: "win", reason: "points" },
      },
    ];
    const html = await renderView();
    // The tag, its how-it-ended tooltip, and its label.
    expect(html).toContain('data-hint="replay.outcome.hint.win.points"');
    expect(html).toContain("app-tag--success");
    expect(html).toContain(">replay.outcome.win<");
  });

  it("MUT:results-truncated-badge — the post-battle caveat is a title-bar badge, not a subheader band", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ReplayView.tsx"), "utf-8");
    // The old full-width note is gone …
    expect(source).not.toContain("replay-view__results-note");
    const titleAt = source.indexOf('title={t("replay.results")}');
    expect(titleAt, "the results modal exists").toBeGreaterThan(-1);
    const modalSlots = source.slice(titleAt, source.indexOf("default: () => {", titleAt));
    // … the modal declares no `header` (subheader) slot any more …
    expect(modalSlots).not.toMatch(/\bheader:/);
    // … and mounts the badge in headerActions under the fallback-panel condition.
    expect(modalSlots).toContain("headerActions:");
    expect(modalSlots).toContain("!battleResults.value && trajectories.value.length > 0");
    expect(modalSlots).toContain("<ReplayTruncatedBadge />");
  });
});
