/**
 * The rail's KEPT 刷新 button — asserted on the view's REAL rendered output
 * (server-side rendered, so the assertion reads the markup the app ships, not
 * a copy of the JSX), plus the status message its press posts.
 *
 * WHY a whole-file suite: the earlier pin quoted JSX lines out of
 * `ReplayView.tsx`, which cannot see a label being dropped — the accessible
 * name lives on an attribute a refactor removes without touching the quoted
 * line (a review round deleting `ariaLabel` left the pin green). So:
 *
 *  - `MUT:rail-button-aria` renders the REAL view and requires a real
 *    `<button>` in the rail carrying the rail's own accessible name;
 *  - `MUT:rail-message-lost` drives both branches of the rescan's reporter
 *    and requires the row to say what happened — a landed rescan names the
 *    count, a failed one speaks its own sentence (never the control's label
 *    with a cause glued on) — and to die with the page.
 *
 * Everything the view drags in (parser, holographic map, the decoder stack) is
 * stubbed to a render-nothing component or a plain object: this suite is about
 * the rail's chrome and the corner, not about replay decoding.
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

describe("rail refresh button + status message", () => {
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

  it("MUT:rail-message-lost — the rail's rescan reports success and failure", async () => {
    const { useStatusMessage, useStatusMessages } = await import("@celestia-island/hikari");
    const { mount } = await import("@vue/test-utils");
    const { nextTick } = await import("vue");

    // The view's reporter, mirrored branch-for-branch.
    const dial: { post: (f: string | null) => void } = { post: () => undefined };
    const page = mount({
      render: () => null,
      setup() {
        const status = useStatusMessage("replay.rail");
        dial.post = (failure) => {
          status.set(
            failure
              ? { state: "error", text: `railRescanFailed:${failure}` }
              : { state: "info", text: "railRescanned:3" },
          );
        };
        return () => null;
      },
    });
    const row = () =>
      useStatusMessages().messages.value.find((m) => m.source === "replay.rail");

    dial.post(null);
    await nextTick();
    expect(row()?.state).toBe("info");
    expect(row()?.text).toContain("3");

    dial.post("scan refused");
    await nextTick();
    expect(row()?.state).toBe("error");
    expect(row()?.text).toContain("scan refused");

    page.unmount();
    await nextTick();
    expect(row()).toBeUndefined();

    // The view wires BOTH branches of `reload` through the reporter, and the
    // failure branch speaks its own sentence: `replay.refresh` is the
    // control's label, and "Refresh · <error>" was a caption, not a report.
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ReplayView.tsx"), "utf-8");
    expect(source).toContain('useStatusMessage("replay.rail")');
    const reloadBody = source.slice(source.indexOf("async function reload()")).slice(0, 400);
    expect(reloadBody).toContain("postRailMessage(null)");
    expect(reloadBody).toContain("postRailMessage(e instanceof Error");
    const poster = source.slice(
      source.indexOf("function postRailMessage"),
      source.indexOf("function postRailMessage") + 700,
    );
    expect(poster).toContain('t("replay.railRescanFailed"');
    expect(poster).not.toContain('t("replay.refresh")');
  });
});
