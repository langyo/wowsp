import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, shallowMount, type VueWrapper } from "@vue/test-utils";
import { h, reactive } from "vue";
import type { VNode } from "vue";
import type { InstalledMod, MigrationPlan } from "@/api";

const mocks = vi.hoisted(() => ({
  config: {} as {
    activeInstall: { path: string; kind?: string; realm?: string | null } | null;
    installs?: { path: string; kind?: string; realm?: string | null }[];
  },
  scan: vi.fn(), foreign: vi.fn(), stale: vi.fn(), treeVersion: vi.fn(), loader: vi.fn(), loaderHealth: vi.fn(), safe: vi.fn(), reconcile: vi.fn(),
  versionBaseline: vi.fn(), setVersionBaseline: vi.fn(),
  bootInstaller: vi.fn(), disarm: vi.fn(),
  adopt: vi.fn(), uninstall: vi.fn(), cleanJunk: vi.fn(), error: vi.fn(),
  success: vi.fn(), warning: vi.fn(), info: vi.fn(),
  migrationPlan: vi.fn(),
  migrationExecute: vi.fn(),
  purgeBackups: vi.fn(),
  records: vi.fn(), catalog: vi.fn(), preview: vi.fn(),
  clientUsage: vi.fn(),
  layerStack: vi.fn(), layerSetOrder: vi.fn(), layerSetEnabled: vi.fn(),
  layerRender: vi.fn(), layerPaths: vi.fn(),
  catalogInstall: vi.fn(), catalogUninstall: vi.fn(),
  catalogStage: vi.fn(), catalogList: vi.fn(), catalogRead: vi.fn(),
  parkSkip: vi.fn(),
  syncOn: true,
  /* Running game processes (the multi-instance report). Empty by default;
     the per-client scope tests seed one to prove a running ACTIVE client no
     longer aborts an all-clients rollout. */
  gameProcesses: [] as {
    running: boolean;
    matchedInstall?: { kind?: string; realm?: string | null; path: string } | null;
  }[],
  /* The viewport composable's answer: one narrow test flips this to mount the
     component's window form (the phone sheet) instead of the two-pane one. */
  mobile: false,
  /* The visibility-aware polling lane, captured instead of scheduled: the
     view under test registers exactly one, and `tick()` fires it by hand —
     the only remaining path to a forced catalog reload now that the header
     refresh icon is retired. */
  poller: {
    calls: [] as { intervalMs: number; run: () => unknown; visible?: () => boolean }[],
    tick: () => undefined as unknown,
  },
  /* The route query: a per-test seed for the `?mod=<id>` deep link. A plain
     object — the hub's IMMEDIATE watch reads it at mount, which is the only
     read these tests need (none change it after mounting). Reset per test. */
  routeQuery: {} as Record<string, unknown>,
}));
vi.mock("vue-router", () => ({
  useRoute: () => ({ query: mocks.routeQuery }),
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("@/api", () => ({ api: {
  modHubScanInstalled: mocks.scan, modHubForeignUnits: mocks.foreign, modHubStaleVersions: mocks.stale,
  modHubTreeVersion: mocks.treeVersion,
  modHubVersionBaseline: mocks.versionBaseline, modHubSetVersionBaseline: mocks.setVersionBaseline,
  modHubPnfLoaderStatus: mocks.loader, modHubLoaderHealth: mocks.loaderHealth, modHubSafeMode: mocks.safe, modHubReconcile: mocks.reconcile,
  modHubBootInstaller: mocks.bootInstaller, modHubDisarmBootInstaller: mocks.disarm,
  modHubUninstallUnit: mocks.uninstall,
  modHubCleanUnitJunk: mocks.cleanJunk,
  modHubMigrationPlan: mocks.migrationPlan,
  modHubMigrationExecute: mocks.migrationExecute,
  modHubPurgeBackups: mocks.purgeBackups,
  modCatalogRefresh: mocks.catalog,
  modCatalogPreviewFiles: mocks.preview,
  modCatalogInstall: mocks.catalogInstall,
  modCatalogUninstall: mocks.catalogUninstall,
  modCatalogStageAssets: mocks.catalogStage,
  modCatalogListAssets: mocks.catalogList,
  modCatalogReadAsset: mocks.catalogRead,
  modHubRecords: mocks.records, modTags: async () => ({ tags: [] }),
  modHubClientUsage: mocks.clientUsage,
  modHubLayerStack: mocks.layerStack,
  modHubLayerSetOrder: mocks.layerSetOrder,
  modHubLayerSetEnabled: mocks.layerSetEnabled,
  modHubLayerRender: mocks.layerRender,
  modHubLayerPaths: mocks.layerPaths,
} }));
vi.mock("@/stores/config", () => ({ useConfigStore: () => mocks.config }));
vi.mock("@/stores/gameStatus", () => ({
  useGameStatusStore: () => ({
    process: { running: false },
    processes: mocks.gameProcesses,
  }),
}));
/* The pluginUpdates mock routes the shared run entry points onto the
 * mocked api commands, so fan-out assertions observe the per-root RPCs
 * exactly like production does. */
vi.mock("@/stores/pluginUpdates", () => ({
  usePluginUpdatesStore: () => ({
    itemBusy: new Map(),
    syncFreshness: vi.fn(),
    runMod: (
      id: string,
      root: string,
      preset?: string,
      _op?: string,
      skip?: boolean,
      skipPackage?: boolean,
    ) => mocks.catalogInstall(id, root, preset, skip, skipPackage),
    runModUninstall: (id: string, root: string) => mocks.catalogUninstall(id, root),
    parkIncompatibleSkip: (path: string, id: string, version?: string, reason?: string) =>
      mocks.parkSkip(path, id, version, reason),
  }),
}));
/* The mod-sync preference: a plain getter box (not a vue ref) seeded per
 * test BEFORE mount — the computeds read it lazily, which is all the
 * assertions need. */
vi.mock("@/stores/modSync", () => ({
  modSyncState: { get value() { return mocks.syncOn; } },
  useModSyncStore: () => ({
    syncEnabled: { get value() { return mocks.syncOn; } },
    setSyncEnabled: (v: boolean) => { mocks.syncOn = v; },
    toggleSync: () => { mocks.syncOn = !mocks.syncOn; },
  }),
}));
/* The crash-suspect pins ride the crash store; the inventory tests drive
 * scan flows, so the store answers empty (no suspects, nothing pinned). */
vi.mock("@/stores/crash", () => ({
  useCrashStore: () => ({
    history: [],
    quarantined: [],
    quarantineBusy: new Set(),
    analyze: vi.fn(async () => { throw new Error("no analysis in this suite"); }),
    loadQuarantined: vi.fn(async () => []),
    quarantine: vi.fn(),
    restore: vi.fn(),
  }),
}));
vi.mock("@/stores/staleBins", () => ({ useStaleBinsStore: () => ({ adopt: mocks.adopt }) }));
/* Keys pass through, but as a SPY so parameterized calls (the server tag's
 * {servers} interpolation) are assertable — the pane's label contract
 * lives in the ARGUMENTS, not in the rendered key echo. */
vi.mock("@/i18n", () => ({ t: vi.fn((key: string) => key) }));
vi.mock("@/i18n/useLanguage", () => ({ useLanguage: () => ({ uiLocale: { value: "en" }, dataLanguage: { value: "en" } }) }));
vi.mock("@/features/modhub/AssetPreview", async () => {
  const { defineComponent } = await import("vue");
  return {
    default: defineComponent({
      name: "AssetPreview",
      // Declared so the staged-preview assertions read the pane's
      // source/mode contract straight off the stub (it renders null).
      props: [
        "source", "gameRoot", "relPath", "layerPackId", "layerVersion",
        "catalogModId", "catalogPreset", "mode", "silentEmpty", "emptyNoteKey",
      ],
      render: () => null,
    }),
  };
});
vi.mock("@/components/search/AsyncSearchCombo", () => ({ default: { name: "AsyncSearchCombo", render: () => null } }));
vi.mock("@celestia-island/hikari", () => {
  const component = (name: string) => ({
    name,
    props: ["modelValue", "open", "footerActions", "items", "tabs", "src", "message", "title", "confirmLabel", "loading"],
    render: () => null,
  });
  return {
    /* The page-chrome polling lane: captured, never scheduled — a spec fires
       its callback by hand, which is the only path left to a forced reload
       now that the header refresh icon is retired. */
    PAGE_POLL_INTERVAL_MS: 30_000,
    useAutoRefresh: (
      run: () => unknown,
      opts?: { intervalMs?: number; visible?: () => boolean },
    ) => {
      mocks.poller.calls.push({
        intervalMs: opts?.intervalMs ?? 0,
        run,
        visible: opts?.visible,
      });
      mocks.poller.tick = () => run();
    },
    HkTabs: component("HkTabs"), HkSpinner: component("HkSpinner"), HkButton: component("HkButton"),
    HkCheckbox: component("HkCheckbox"), HkConfirmDialog: component("HkConfirmDialog"),
    HkIconButton: component("HkIconButton"), HkModal: component("HkModal"), HkSwitch: component("HkSwitch"), HMenu: component("HMenu"),
    HkImagePreview: component("HkImagePreview"), HkMediaPlayer: component("HkMediaPlayer"),
    /* The layered swimlane's primitive: render its item slot for real so
       the layer rows are inspectable under shallowMount. */
    HkDraggableList: {
      name: "HkDraggableList",
      props: ["items", "lockedKeys", "label"],
      setup(
        props: { items?: { key: string }[] },
        { slots }: { slots: { item?: (scope: { item: { key: string } }) => VNode } },
      ) {
        return () =>
          h(
            "div",
            { class: "hk-draggable-list" },
            (props.items ?? []).map((item) => slots.item?.({ item })),
          );
      },
    },
    /* AppTag's hikari base — a class-merging span passthrough so the
       migrated tags render for the DOM-contract assertions. */
    HkTag: {
      name: "HkTag",
      inheritAttrs: false,
      setup(_: unknown, { slots, attrs }: { slots: { icon?: () => VNode[]; default?: () => VNode[] }; attrs: Record<string, unknown> }) {
        return () => h("span", { ...attrs, class: ["hk-tag", attrs.class] }, [slots.icon?.(), slots.default?.()]);
      },
    },
    /* The two-pane console: render both columns for real (the shape every
       roster/pane assertion was written against). The WIDE form substitutes
       the empty state while `detailOpen` is false; the narrow WINDOW form
       keeps the detail body mounted regardless (the real component's HkModal
       plays its exit motion over it), with `mocks.mobile` standing in for the
       viewport split. The modal frame itself is nulled. */
    HkMasterDetail: {
      name: "HkMasterDetail",
      props: ["detailOpen", "detailTitle", "emptyTitle", "emptyDescription", "emptyIcon", "listWidth", "splitAt", "closeLabel"],
      emits: ["close"],
      setup(
        props: { detailOpen?: boolean },
        { slots }: { slots: { list?: () => VNode[]; detail?: () => VNode[]; actions?: () => VNode[] } },
      ) {
        return () =>
          h("div", { class: "hk-master-detail", "data-split": mocks.mobile ? "single" : "two" }, [
            h("div", { class: "hk-master-detail-list" }, slots.list?.() ?? []),
            mocks.mobile || props.detailOpen
              ? h("div", { class: "hk-master-detail-detail" }, slots.detail?.() ?? [])
              : h("div", { class: "hk-master-detail-empty" }),
          ]);
      },
    },
    /* The file-list window's additions (detail ⋯ menu + tree). */
    HkTree: component("HkTree"),
    // The view's scroll regions (sidebar list, pane bodies, wizard stacks)
    // are hikari scroll containers now — render the (mocked) host for real
    // as a pass-through div wrapping the slot (same shape as LookupView's
    // mock; mountInstalled also un-stubs it, or shallowMount hides slots).
    HkScrollContainer: {
      name: "HkScrollContainer",
      setup(_: unknown, { slots }: { slots: { default?: () => VNode[] } }) {
        return () => h("div", slots.default?.() ?? []);
      },
    },
    /* DetailPane / FileListWindow ride the real HkProgressBar for their
     * staged-download and install fills; the stub renders a passive div
     * (no progress assertion drives it here yet). */
    HkProgressBar: {
      name: "HkProgressBar",
      props: ["value", "max", "size", "showLabel", "label"],
      setup() {
        return () => h("div", { class: "stub-HkProgressBar" });
      },
    },
    /* The boot strip's collapsible: a header button that toggles through
     * update:modelValue and gates its body (the row list) on modelValue —
     * the shape the boot-installer assertions drive. */
    HkExpansionPanel: {
      name: "HkExpansionPanel",
      props: ["modelValue", "disabled"],
      emits: ["update:modelValue"],
      setup(
        props: { modelValue?: boolean },
        { slots, emit }: { slots: Record<string, (() => VNode[]) | undefined>; emit: (event: string, ...args: unknown[]) => void },
      ) {
        return () =>
          h("div", { class: "hk-expansion-panel" }, [
            h(
              "button",
              {
                type: "button",
                class: "hk-expansion-panel-header",
                "aria-expanded": props.modelValue ? "true" : "false",
                onClick: () => emit("update:modelValue", !props.modelValue),
              },
              [slots.title?.(), h("span", { class: "hk-expansion-panel-chevron" }), slots.action?.()],
            ),
            props.modelValue ? h("div", { class: "hk-expansion-panel-body" }, slots.default?.()) : null,
          ]);
      },
    },
    useToast: () => ({ error: mocks.error, success: mocks.success, warning: mocks.warning, info: mocks.info }),
    /* The viewport composable behind the component's narrow split: a wide
       desktop by default (the two-pane form is the one most tests exercise);
       `mocks.mobile` mounts the narrow form instead. */
    useBreakpoint: () => ({
      width: { value: mocks.mobile ? 390 : 1280 },
      current: { value: mocks.mobile ? "xs" : "xl" },
      isMobile: { value: mocks.mobile },
      isTablet: { value: false },
      isDesktop: { value: !mocks.mobile },
    }),
  };
});

/* The mocked t, imported so parameterized calls are assertable. */
import { t } from "@/i18n";
import ResourcesView from "./ResourcesView";

enableAutoUnmount(afterEach);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const mod = (name: string): InstalledMod => ({
  name, relPath: "PnFMods/test", kind: "script", disabled: false,
  version: "1", fileCount: 1, totalBytes: 1, paths: ["test.xml"],
}) as InstalledMod;
async function mountInstalled() {
  // The sidebar list and the pane bodies are hikari scroll containers now
  // — render the (mocked) host for real so its slot content (rows, empty
  // notes, detail cards) stays visible under shallowMount.
  const view = shallowMount(ResourcesView, {
    // LoadingNote renders too: the mid-scan empty note keeps its copy (the
    // ring is the stubbed HkSpinner), and the notes below assert on it.
    global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, HkExpansionPanel: false, LoadingNote: false, AppTag: false, HkTag: false } },
  });
  view.findAllComponents({ name: "HkTabs" }).find((tabs) => tabs.props("modelValue") === "online")!
    .vm.$emit("update:modelValue", "installed");
  await flushPromises();
  return view;
}
beforeEach(() => {
  vi.resetAllMocks();
  // Plain arrays survive resetAllMocks: the lane log is per-mount state.
  mocks.poller.calls.length = 0;
  mocks.poller.tick = () => undefined;
  mocks.syncOn = true;
  mocks.mobile = false;
  mocks.gameProcesses = [];
  mocks.routeQuery = {};
  mocks.config = reactive({ activeInstall: { path: "C:/TestGameA" }, installs: [] });
  mocks.scan.mockResolvedValue([mod("Mod A")]);
  mocks.foreign.mockResolvedValue([]);
  mocks.stale.mockResolvedValue([]);
  mocks.treeVersion.mockResolvedValue({
    treeGameVersion: "15.10.0",
    gameVersion: "15.10.0",
    stale: false,
    riskyPaths: [],
  });
  mocks.versionBaseline.mockResolvedValue({
    baselineBin: "100",
    clientBin: "100",
    clientVersion: "15.10.0",
    pinnedMissing: false,
    candidates: [{ binVersion: "100", hasMods: true }],
  });
  mocks.loader.mockResolvedValue(null);
  mocks.loaderHealth.mockResolvedValue(null);
  mocks.bootInstaller.mockResolvedValue(null);
  mocks.disarm.mockResolvedValue({ removedFiles: 3, cutRows: 2 });
  mocks.safe.mockResolvedValue(false);
  mocks.reconcile.mockResolvedValue(null);
  mocks.records.mockResolvedValue([]);
  mocks.cleanJunk.mockResolvedValue({ relPath: "PnFMods/test", removedFiles: 2 });
  mocks.clientUsage.mockResolvedValue({ totalBytes: 4096, files: 4, units: 2 });
  mocks.catalog.mockResolvedValue({ mods: [], sourceVersion: "test", fetchedAt: "" });
  // The staged-payload probe: absent by default (the CTA state), so a
  // staged-category pane never silently renders an empty gallery.
  mocks.catalogList.mockRejectedValue(new Error("not staged"));
  mocks.catalogStage.mockResolvedValue([]);
  mocks.catalogRead.mockResolvedValue({ dataUrl: "" });
  mocks.purgeBackups.mockResolvedValue([]);
  mocks.layerStack.mockResolvedValue({
    layers: [], rendered: true, generation: 0, slotConflicts: [], gameVersion: null,
  });
  mocks.layerRender.mockResolvedValue({
    written: 0, removed: 0, unchanged: 0, blockedForeign: 0, warnings: [], generation: 1,
  });
  mocks.layerPaths.mockResolvedValue([]);
});

describe("catalog failure placement", () => {
  /* The online catalog's fetch failure is a PAGE-level state: on the desktop
     its card seats in the wide detail half (over the otherwise-empty half, or
     as a banner above a picked pane), while the 320px roster column keeps only
     the desktop short why; the narrow single column seats the card itself
     (2026-12-26 report — the full card squeezed the list and the detail half
     read as "pick something"). */
  it("seats the catalog error card in the detail half, not the roster column", async () => {
    mocks.catalog.mockRejectedValue(
      new Error("catalog index cannot be verified: the official digest channels disagree"),
    );
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();

    const host = view.findComponent({ name: "HkMasterDetail" });
    // Nothing is selected, yet the wide half opens ON the failure.
    expect(host.props("detailOpen")).toBe(true);
    expect(view.find(".hk-master-detail-empty").exists()).toBe(false);

    // The card lives in the detail half and carries the raw backend text.
    const detail = view.find(".hk-master-detail-detail");
    const card = detail.findComponent({ name: "ErrorCard" });
    expect(card.exists()).toBe(true);
    expect(String(card.props("error"))).toContain("digest channels disagree");
    expect(detail.find(".resources-view__main-error").exists()).toBe(true);

    // The roster column keeps its short note and never the card.
    const list = view.find(".hk-master-detail-list");
    expect(list.findComponent({ name: "ErrorCard" }).exists()).toBe(false);
    expect(list.text()).toContain("resources.catalogErrorShort");
    view.unmount();
  });

  it("never mounts the card outside the online source", async () => {
    mocks.catalog.mockRejectedValueOnce(new Error("catalog index cannot be verified"));
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    // No rows to pick (a first-ever failure) — switch to the installed source,
    // which renders rows from the scan, and prove the failure card stands down
    // outside the online source.
    view.findAllComponents({ name: "HkTabs" }).find((tabs) => tabs.props("modelValue") === "online")!
      .vm.$emit("update:modelValue", "installed");
    await flushPromises();
    expect(view.find(".resources-view__main-error").exists()).toBe(false);
    expect(view.find(".resources-view__main-error-banner").exists()).toBe(false);
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    expect(view.find(".mod-detail__name").text()).toContain("Mod A");
    view.unmount();
  });

  it("pins the picked-pane guard: a cached row keeps its pane when the refresh fails", async () => {
    // The reachable shape behind the guard: the catalog loaded once (rows stay
    // cached on failure), a row is picked, and the next refresh rejects — the
    // pane keeps its body and the banner carries the outage, never the
    // empty-half card.
    mocks.catalog.mockResolvedValue({
      mods: [{ id: "mod-a", version: "2", category: "text", nameEn: "Mod A", packages: [] }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    expect(view.find(".resources-view__main-error").exists()).toBe(false);
    // Identity, not text: a remount would render the same name on a NEW
    // element while dropping the pane's scroll offset and preview state.
    const paneEl = view.find(".resources-view__main-pane").element;

    mocks.catalog.mockRejectedValue(new Error("catalog index cannot be verified"));
    void mocks.poller.calls[0].run();
    await flushPromises();

    // The pane still owns the half — the SAME element, not a remount — and the
    // failure rides the banner above it.
    expect(view.find(".resources-view__main-pane").element).toBe(paneEl);
    expect(view.find(".resources-view__main-error").exists()).toBe(false);
    expect(view.find(".resources-view__main-error-banner").exists()).toBe(true);
    // A picked pane means the roster is not empty — no second short note.
    expect(view.find(".hk-master-detail-list").text()).not.toContain("resources.catalogErrorShort");

    // Recovery retires the banner the same way: in place, pane untouched.
    mocks.catalog.mockResolvedValue({
      mods: [{ id: "mod-a", version: "2", category: "text", nameEn: "Mod A", packages: [] }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    void mocks.poller.calls[0].run();
    await flushPromises();
    expect(view.find(".resources-view__main-error-banner").exists()).toBe(false);
    expect(view.find(".resources-view__main-pane").element).toBe(paneEl);
    view.unmount();
  });

  it("seats the card in the roster on the narrow form and drops the pointing note", async () => {
    mocks.mobile = true;
    mocks.catalog.mockRejectedValue(new Error("catalog index cannot be verified"));
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    // Nothing to pick, so the detail sheet must NOT be forced open over the list…
    expect(view.findComponent({ name: "HkMasterDetail" }).props("detailOpen")).toBe(false);
    // …and the page-level card seats in the single column instead (the base
    // behavior) with its raw text intact.
    const list = view.find(".hk-master-detail-list");
    const card = list.findComponent({ name: "ErrorCard" });
    expect(card.exists()).toBe(true);
    expect(String(card.props("error"))).toContain("cannot be verified");
    expect(view.find(".resources-view__side-error").exists()).toBe(true);
    // The card IS the detail here — a second line pointing "to the details"
    // would contradict what sits right above it (and there is no "right" side).
    expect(list.text()).not.toContain("resources.catalogErrorShort");
    view.unmount();
  });

  it("never repeats the card inside the phone sheet", async () => {
    // The roster already seats the card on the narrow form; a second copy above
    // a picked pane would squeeze the body of the sheet it covers.
    mocks.mobile = true;
    mocks.catalog.mockResolvedValue({
      mods: [{ id: "mod-a", version: "2", category: "text", nameEn: "Mod A", packages: [] }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();

    mocks.catalog.mockRejectedValue(new Error("catalog index cannot be verified"));
    void mocks.poller.calls[0].run();
    await flushPromises();
    // Exactly one card: the roster's. The open sheet keeps a bare pane.
    expect(view.findAllComponents({ name: "ErrorCard" })).toHaveLength(1);
    expect(view.find(".resources-view__side-error").exists()).toBe(true);
    expect(view.find(".resources-view__main-error-banner").exists()).toBe(false);
    expect(view.find(".mod-detail__name").text()).toContain("Mod A");
    view.unmount();
  });

  it("keeps the roster card exclusive to the online source on the narrow form", async () => {
    // A stale online failure must not follow the user into the installed
    // source, where the catalog is not what is being looked at.
    mocks.mobile = true;
    mocks.catalog.mockRejectedValue(new Error("catalog index cannot be verified"));
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    expect(view.find(".resources-view__side-error").exists()).toBe(true);

    view.findAllComponents({ name: "HkTabs" }).find((tabs) => tabs.props("modelValue") === "online")!
      .vm.$emit("update:modelValue", "installed");
    await flushPromises();
    expect(view.find(".resources-view__side-error").exists()).toBe(false);
    expect(view.findComponent({ name: "ErrorCard" }).exists()).toBe(false);
    view.unmount();
  });

  it("keeps a delisted deep link's notice under the banner, never replaced by the card", async () => {
    // Both claim the otherwise-empty half: the withdrawn-mod notice is the
    // user's actual destination (nothing to install), so it OWNS the half like
    // any pane — and the fetch failure then rides the banner above it, exactly
    // as it does over a picked row. The full-width card must never take the
    // half over: it would replace the explanation the deep link came for.
    mocks.catalog.mockResolvedValue({
      mods: [{ id: "gone", version: "1", category: "text", nameEn: "Gone Mod", delisted: true, packages: [] }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.routeQuery = { mod: "gone" };
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    expect(view.text()).toContain("resources.delistedTitle");

    mocks.catalog.mockRejectedValue(new Error("catalog index cannot be verified"));
    void mocks.poller.calls[0].run();
    await flushPromises();
    // The notice keeps the half; the failure is the banner above it — never
    // the full-width card, which would swap the explanation for the error.
    expect(view.text()).toContain("resources.delistedTitle");
    expect(view.find(".resources-view__main-error").exists()).toBe(false);
    const banner = view.find(".resources-view__main-error-banner");
    expect(banner.exists()).toBe(true);
    // The card is a shallow stub: its raw text rides the error prop.
    expect(String(banner.findComponent({ name: "ErrorCard" }).props("error"))).toContain(
      "cannot be verified",
    );
    view.unmount();
  });

  it("keeps the failure on screen while a retry is in flight", async () => {
    // The 30 s poll re-runs the fetch; a cleared-up-front error flipped every
    // failure-aware surface back to its healthy shape for the round-trip (the
    // card blinked away and the "pick a mod" half reappeared).
    mocks.catalog.mockRejectedValueOnce(new Error("catalog index cannot be verified"));
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    expect(view.find(".resources-view__main-error").exists()).toBe(true);

    const retry = deferred<{ mods: unknown[]; sourceVersion: string; fetchedAt: string }>();
    mocks.catalog.mockReturnValueOnce(retry.promise);
    const lane = mocks.poller.calls[0];
    expect(lane, "the view registers one visibility-aware lane").toBeTruthy();
    void lane.run();
    await flushPromises();
    // Mid-flight: the card still owns the half (no empty-state flash).
    expect(view.find(".resources-view__main-error").exists()).toBe(true);
    expect(view.find(".hk-master-detail-empty").exists()).toBe(false);
    retry.resolve({ mods: [], sourceVersion: "test", fetchedAt: "" });
    await flushPromises();
    // A successful retry retires it.
    expect(view.find(".resources-view__main-error").exists()).toBe(false);
    view.unmount();
  });
});

describe("mod inventory root ownership", () => {
  it("rescans after switching installs and clears old selections and confirmations", async () => {
    const view = await mountInstalled();
    await view.find(".mod-row").trigger("click");
    await view.find(".mod-detail__danger").trigger("click");
    await flushPromises();
    expect(view.findAllComponents({ name: "HkConfirmDialog" }).some((dialog) => dialog.props("open"))).toBe(true);
    const next = deferred<InstalledMod[]>();
    mocks.scan.mockReturnValueOnce(next.promise);
    mocks.config.activeInstall = { path: "C:/TestGameB" };
    await flushPromises();
    expect(mocks.scan).toHaveBeenLastCalledWith("C:/TestGameB");
    expect(view.find(".mod-row").exists()).toBe(false);
    expect(view.findAllComponents({ name: "HkConfirmDialog" }).every((dialog) => !dialog.props("open"))).toBe(true);
    next.resolve([mod("Mod B")]);
    await flushPromises();
    expect(view.find(".mod-row__name").text()).toBe("Mod B1");
    expect(mocks.uninstall).not.toHaveBeenCalled();
  });

  it("starts the new root while the previous scan is pending and discards its late result", async () => {
    const old = deferred<InstalledMod[]>();
    const latest = deferred<InstalledMod[]>();
    mocks.scan.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    const view = await mountInstalled();
    mocks.config.activeInstall = { path: "C:/TestGameB" };
    await flushPromises();
    expect(mocks.scan).toHaveBeenLastCalledWith("C:/TestGameB");
    latest.resolve([mod("Mod B")]);
    await flushPromises();
    old.resolve([mod("Mod A")]);
    await flushPromises();
    expect(view.find(".mod-row__name").text()).toBe("Mod B1");
    expect(mocks.adopt).toHaveBeenCalledExactlyOnceWith("C:/TestGameB", []);
    expect(mocks.reconcile).toHaveBeenCalledExactlyOnceWith("C:/TestGameB");
  });

  it("clears the inventory when no install remains selected", async () => {
    const view = await mountInstalled();
    expect(view.find(".mod-row").exists()).toBe(true);
    mocks.config.activeInstall = null;
    await flushPromises();
    expect(view.find(".mod-row").exists()).toBe(false);
  });

  it("does not stop the new root's spinner or show an older scan error", async () => {
    const old = deferred<InstalledMod[]>();
    const latest = deferred<InstalledMod[]>();
    mocks.scan.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    const view = await mountInstalled();
    mocks.config.activeInstall = { path: "C:/TestGameB" };
    await flushPromises();
    old.reject("old root is unavailable");
    await flushPromises();
    expect(mocks.error).not.toHaveBeenCalled();
    expect(view.find(".resources-view__empty").text()).toBe("resources.scanning");
    latest.reject("new root is unavailable");
    await flushPromises();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith("new root is unavailable");
    expect(view.find(".resources-view__empty").text()).toBe("resources.empty");
  });

  it("distinguishes the first scan from returning to the same root", async () => {
    const old = deferred<InstalledMod[]>();
    const middle = deferred<InstalledMod[]>();
    const latest = deferred<InstalledMod[]>();
    mocks.scan.mockReturnValueOnce(old.promise).mockReturnValueOnce(middle.promise).mockReturnValueOnce(latest.promise);
    const view = await mountInstalled();
    mocks.config.activeInstall = { path: "C:/TestGameB" };
    mocks.config.activeInstall = { path: "C:/TestGameA" };
    old.resolve([mod("Stale A")]);
    middle.resolve([mod("Mod B")]);
    await flushPromises();
    expect(view.find(".mod-row").exists()).toBe(false);
    expect(view.find(".resources-view__empty").text()).toBe("resources.scanning");
    latest.resolve([mod("Fresh A")]);
    await flushPromises();
    expect(view.find(".mod-row__name").text()).toBe("Fresh A1");
    expect(mocks.adopt).toHaveBeenCalledExactlyOnceWith("C:/TestGameA", []);
  });

  it("stops a pending scan's follow-up work when the view is unmounted", async () => {
    const pending = deferred<InstalledMod[]>();
    mocks.scan.mockReturnValueOnce(pending.promise);
    const view = await mountInstalled();
    view.unmount();
    pending.resolve([mod("Mod A")]);
    await flushPromises();
    expect(mocks.foreign).not.toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.adopt).not.toHaveBeenCalled();
  });


  it("warns when the mod tree was stamped by an older client", async () => {
    // The field report's shape: mods installed for 15.9, the client now on
    // 15.10, loose gui/ overrides on disk. The banner names both versions
    // and the override count — and it is ADVISORY (nothing is disabled).
    mocks.treeVersion.mockResolvedValue({
      treeGameVersion: "15.9.0",
      gameVersion: "15.10.0",
      stale: true,
      riskyPaths: ["gui/uss_settings.xml", "gui/fontconfig_scaleform.xml"],
    });
    const view = await mountInstalled();
    await flushPromises();
    const banners = view.findAll(".resources-banner--warn");
    expect(
      banners.some((b) => b.text().includes("resources.treeStale")),
      banners.map((b) => b.text()).join(" | "),
    ).toBe(true);
    expect(mocks.treeVersion).toHaveBeenCalled();
  });

  it("stays quiet when the tree matches the running client", async () => {
    const view = await mountInstalled();
    await flushPromises();
    const banners = view.findAll(".resources-banner--warn");
    expect(
      banners.some((b) => b.text().includes("resources.treeStale")),
      banners.map((b) => b.text()).join(" | "),
    ).toBe(false);
  });

  it("names the count and stays keyboard-reachable when overrides remain", async () => {
    // The count must actually reach t(), not just the key: the dead-param
    // bug this test replaces passed a {count} the locale never used.
    mocks.treeVersion.mockResolvedValue({
      treeGameVersion: "15.9.0",
      gameVersion: "15.10.0",
      stale: true,
      riskyPaths: ["gui/uss_settings.xml", "gui/fontconfig_scaleform.xml"],
    });
    const view = await mountInstalled();
    await flushPromises();
    const banner = view
      .findAll(".resources-banner--warn")
      .find((b) => b.attributes("role") === "alert");
    expect(banner, "the stale banner is an alert region").toBeTruthy();
    // The params ride the mocked t() as its second argument object.
    const calls = vi.mocked(t).mock.calls;
    const call = calls.find((c) => c[0] === "resources.treeStale");
    expect(call, "treeStale must be rendered with params").toBeTruthy();
    expect(call![1]).toMatchObject({ count: 2, tree: "15.9.0", current: "15.10.0" });
    // The hint has to be focusable: its whole explanation lives in data-hint.
    const hintHolder = banner!.find("[data-hint]");
    expect(hintHolder.attributes("tabindex")).toBe("0");
  });

  it("says there is nothing to disable when no overrides remain", async () => {
    // A tree whose only override is .bak-disabled is still stale, but with
    // an empty risk list — the banner must not claim "0 files to disable".
    mocks.treeVersion.mockResolvedValue({
      treeGameVersion: "15.9.0",
      gameVersion: "15.10.0",
      stale: true,
      riskyPaths: [],
    });
    await mountInstalled();
    await flushPromises();
    const calls = vi.mocked(t).mock.calls;
    expect(
      calls.some((c) => c[0] === "resources.treeStaleNoOverrides"),
      calls.map((c) => String(c[0])).join(", "),
    ).toBe(true);
    expect(
      calls.some((c) => c[0] === "resources.treeStale"),
      "the count-bearing variant must not render with an empty list",
    ).toBe(false);
  });
  it("carries the version-baseline submenu with the live pick checked", async () => {
    // The ⋯ menu's baseline entry mirrors the backend's VersionBaselineInfo:
    // auto and latest first, then every numeric bin ascending with its tree
    // stamp; the persisted pick carries the check (auto when no mode).
    mocks.versionBaseline.mockResolvedValue({
      mode: "13357822",
      baselineBin: "13357822",
      clientBin: "100",
      clientVersion: "15.10.0",
      baselineStamp: "15.10.0",
      pinnedMissing: false,
      candidates: [
        { binVersion: "100", stamp: "15.9.0", hasMods: true },
        { binVersion: "13357822", stamp: "15.10.0", hasMods: true },
      ],
    });
    const view = await mountInstalled();
    await flushPromises();
    const menu = view.findComponent({ name: "HMenu" });
    const items = menu.props("items") as {
      key: string;
      disabled?: boolean;
      children?: { key: string; checked?: boolean }[];
    }[];
    const baseline = items.find((i) => i.key === "baseline");
    expect(baseline, "the baseline entry sits in the tools menu").toBeTruthy();
    expect(baseline!.disabled).toBe(false);
    const keys = baseline!.children!.map((c) => c.key);
    expect(keys).toEqual([
      "baseline:auto",
      "baseline:latest",
      "baseline:bin:100",
      "baseline:bin:13357822",
    ]);
    const byKey = (k: string) => baseline!.children!.find((c) => c.key === k)!;
    expect(byKey("baseline:auto").checked).toBe(false);
    expect(byKey("baseline:bin:13357822").checked, "the persisted pick is checked").toBe(true);
  });

  it("stages the confirm and applies a bin baseline through the hub", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.setVersionBaseline.mockResolvedValue({ baseline: "300", carriedFiles: 2, skippedFiles: 1 });
    const view = await mountInstalled();
    await flushPromises();
    view.findComponent({ name: "HMenu" }).vm.$emit("select", "baseline:bin:300");
    await flushPromises();
    const dialog = view
      .findAllComponents({ name: "HkConfirmDialog" })
      .find((d) => d.props("open"));
    expect(dialog, "the baseline confirm opens").toBeTruthy();
    expect(dialog!.props("title")).toBe("resources.baselineConfirmTitle");
    // The exact-bin branch picks its own message key (the mocked t()
    // echoes keys verbatim).
    expect(dialog!.props("message")).toBe("resources.baselineConfirmBin");
    dialog!.vm.$emit("confirm");
    await flushPromises();
    expect(mocks.setVersionBaseline).toHaveBeenCalledWith("C:/TestGameA", "300");
    expect(mocks.success).toHaveBeenCalled();
    // A fresh scan republished from the new tree.
    expect(mocks.versionBaseline).toHaveBeenCalled();
  });

  it("applies the auto baseline without naming a bin", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.setVersionBaseline.mockResolvedValue({ baseline: "100", carriedFiles: 0, skippedFiles: 0 });
    const view = await mountInstalled();
    await flushPromises();
    view.findComponent({ name: "HMenu" }).vm.$emit("select", "baseline:auto");
    await flushPromises();
    const dialog = view
      .findAllComponents({ name: "HkConfirmDialog" })
      .find((d) => d.props("open"));
    expect(dialog, "the auto confirm opens").toBeTruthy();
    dialog!.vm.$emit("confirm");
    await flushPromises();
    expect(mocks.setVersionBaseline).toHaveBeenCalledWith("C:/TestGameA", "auto");
  });
  it("cannot reuse a delayed migration plan in another root's wizard", async () => {
    // The mutating-op gate resolves immediately once acknowledged; without
    // the ack the wizard stops before `migrating` can flip.
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.stale.mockResolvedValue([{ binVersion: "1", mods: ["Test mod"], fileCount: 1 }]);
    const pending = deferred<MigrationPlan>();
    mocks.migrationPlan.mockReturnValueOnce(pending.promise);
    const view = await mountInstalled();
    view.findComponent({ name: "HMenu" }).vm.$emit("select", "migrate");
    await flushPromises();
    // Multiple modals share the view now (safe mode / purge / migration):
    // the wizard is the one whose footer carries the migrate actions.
    const wizard = () =>
      view
        .findAllComponents({ name: "HkModal" })
        .find((m) => {
          const actions = m.props("footerActions") as
            | { label?: string }[]
            | undefined;
          return (
            !!actions &&
            actions.length > 0 &&
            String(actions[0]?.label ?? "").startsWith("resources.migrate")
          );
        })!;
    wizard().props("footerActions")[1].onClick();
    await flushPromises();
    expect(mocks.migrationPlan).toHaveBeenCalledExactlyOnceWith("C:/TestGameA", "1");
    mocks.config.activeInstall = { path: "C:/TestGameB" };
    await flushPromises();
    expect(wizard().props("modelValue")).toBe(false);
    view.findComponent({ name: "HMenu" }).vm.$emit("select", "migrate");
    await flushPromises();
    pending.resolve({ fromVersion: "1", toVersion: "2", duplicate: [], superseded: [], decide: [{ path: "old.xml", size: 1 }] });
    await flushPromises();
    expect(wizard().props("footerActions")[1].label).toBe("resources.migrateScanStart");
  });
});

describe("list filter chips & install lights", () => {
  it("multi-selects chips with union semantics; the empty selection shows all", async () => {
    mocks.scan.mockResolvedValue([
      { ...mod("Mod A"), relPath: "PnFMods/a" },
      { ...mod("Mod P"), relPath: "PnFMods/p", kind: "patch" },
    ]);
    const view = await mountInstalled();
    const rows = () => view.findAll(".mod-row").length;
    expect(rows()).toBe(2);
    const chips = view.findAll(".resources-chips .app-tag");
    expect(chips).toHaveLength(2);
    await chips[0].trigger("click");
    expect(rows()).toBe(1);
    expect(view.findAll(".resources-chips .app-tag--primary")).toHaveLength(1);
    await chips[1].trigger("click");
    expect(rows()).toBe(2);
    expect(view.findAll(".resources-chips .app-tag--primary")).toHaveLength(2);
    await chips[0].trigger("click");
    expect(rows()).toBe(1);
    await chips[1].trigger("click");
    expect(rows()).toBe(2);
    expect(view.findAll(".resources-chips .app-tag--primary")).toHaveLength(0);
  });

  it("marks rows with corner lights: yellow stale, blue aslain, green otherwise", async () => {
    mocks.catalog.mockResolvedValue({
      mods: [{ id: "mod-a", version: "2", category: "text", nameEn: "Mod A" }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.records.mockResolvedValue([{ id: "mod-a", version: "1", gameRoot: "C:/TestGameA" }]);
    mocks.scan.mockResolvedValue([
      { ...mod("Mod A"), relPath: "PnFMods/a", identity: "mod-a" },
      { ...mod("Aslain One"), relPath: "PnFMods/b" },
      { ...mod("Plain"), relPath: "PnFMods/c" },
    ]);
    mocks.foreign.mockResolvedValue([
      { installer: "aslain", key: "k1", name: "Aslain One", identity: "mod-b" },
    ]);
    const view = await mountInstalled();
    expect(view.findAll(".mod-row__dot--yellow")).toHaveLength(1);
    expect(view.findAll(".mod-row__dot--blue")).toHaveLength(1);
    expect(view.findAll(".mod-row__dot--green")).toHaveLength(1);
  });
});

describe("plugin file-list window", () => {
  it("opens from the catalog detail menu and starts the preview right away", async () => {
    mocks.catalog.mockResolvedValue({
      mods: [{
        id: "mod-a", version: "2", category: "text", nameEn: "Mod A",
        game: ">=15.7", title: "Mod A", nameZh: "", description: "",
        authors: [{ name: "TTaro", url: "" }],
        packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
        i18n: {}, aliases: [],
      }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.preview.mockResolvedValue({ binVersion: "1", packages: [] });
    // Same un-stub as mountInstalled: the scroll containers wrapping the
    // sidebar rows must render their slots for .mod-row to exist.
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    const menus = view.findAllComponents({ name: "HMenu" });
    menus[menus.length - 1].vm.$emit("select", "files")
    await flushPromises();
    const open = view
      .findAllComponents({ name: "HkModal" })
      .find((m) => m.props("modelValue") === true);
    expect(open).toBeTruthy();
    expect(mocks.preview).toHaveBeenCalledExactlyOnceWith("mod-a", "C:/TestGameA", undefined);
  });
});

describe("catalog detail menu", () => {
  const mountCatalogDetail = async (records: unknown[]) => {
    mocks.catalog.mockResolvedValue({
      mods: [{
        id: "mod-a", version: "2", category: "text", nameEn: "Mod A",
        game: ">=15.7", title: "Mod A", nameZh: "", description: "",
        authors: [], packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
        i18n: {}, aliases: [],
      }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.records.mockResolvedValue(records);
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    const menus = view.findAllComponents({ name: "HMenu" });
    return menus[menus.length - 1].props("items") as { key: string; disabled?: boolean }[];
  };

  it("keeps open-path grayed until the entry has an install record", async () => {
    const notInstalled = await mountCatalogDetail([]);
    expect(notInstalled.find((i) => i.key === "open-path")?.disabled).toBe(true);

    const installed = await mountCatalogDetail([
      { id: "mod-a", version: "1", gameRoot: "C:/TestGameA" },
    ]);
    expect(installed.find((i) => i.key === "open-path")?.disabled).toBeFalsy();
  });

  it("lands the preset tabs on the installed scheme and drifts on switch", async () => {
    mocks.catalog.mockResolvedValue({
      mods: [{
        id: "smi", version: "1", category: "battle", nameEn: "SMI",
        game: "*", title: "SMI", nameZh: "", description: "",
        authors: [], packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
        i18n: {}, aliases: [],
        presets: [
          { id: "classic", nameZh: "经典", nameEn: "Classic", packages: [] },
          { id: "sasagcy", nameZh: "Sasagcy", nameEn: "Sasagcy", packages: [] },
        ],
      }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.records.mockResolvedValue([
      { id: "smi", version: "1", gameRoot: "C:/TestGameA", preset: "sasagcy" },
    ]);
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();

    // The pane's preset tabs — the HkTabs whose tab list carries the
    // scheme ids (the source switcher's tabs carry view keys instead).
    const presetTabs = () =>
      view
        .findAllComponents({ name: "HkTabs" })
        .find(
          (c) =>
            (c.props("tabs") as { key: string }[] | undefined)?.some(
              (tab) => tab.key === "sasagcy",
            ),
        )!;
    // First entry shows the INSTALLED scheme, not the default first one.
    expect(presetTabs().props("modelValue")).toBe("sasagcy");

    // Switching is still a user action away from the installed scheme.
    presetTabs().vm.$emit("update:modelValue", "classic");
    await flushPromises();
    expect(presetTabs().props("modelValue")).toBe("classic");
  });

  it("folds style families: legacy record lands its scheme and the preview swaps per button", async () => {
    // A folded family (scripts/mod_hub_families.py): one card, a scheme
    // button group, per-scheme preview + note, legacy ids in supersedes.
    // The ledger record was written under the legacy one-entry-per-
    // variant id and carries no preset.
    mocks.catalog.mockResolvedValue({
      mods: [{
        id: "battle.panel", version: "1", category: "battle", nameEn: "Team Panels",
        game: "*", title: "Team Panels", nameZh: "", description: "Family intro.",
        authors: [], packages: [{ name: "classic.zip", sha256: "ab", size: 2048 }],
        i18n: {}, aliases: [],
        preview: "https://github.com/user-attachments/assets/panel-classic.png",
        supersedes: {
          "battle.panel.autospy": "classic",
          "battle.panel.ttaro": "ttaro",
        },
        presets: [
          { id: "classic", nameZh: "经典", nameEn: "Classic", packages: [],
            preview: "https://github.com/user-attachments/assets/panel-classic.png" },
          { id: "ttaro", nameZh: "TTaro", nameEn: "TTaro", packages: [],
            preview: "https://github.com/user-attachments/assets/panel-ttaro.png",
            descZh: "与剪影图标类插件不兼容。", descEn: "Incompatible with silhouette icon mods." },
        ],
      }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.records.mockResolvedValue([
      { id: "battle.panel.ttaro", version: "1", gameRoot: "C:/TestGameA", preset: null },
    ]);
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();

    const presetTabs = () =>
      view
        .findAllComponents({ name: "HkTabs" })
        .find(
          (c) =>
            (c.props("tabs") as { key: string }[] | undefined)?.some(
              (tab) => tab.key === "ttaro",
            ),
        )!;
    // The legacy record's folded scheme is the landed (and installed)
    // one — not the default first scheme, and not a drift.
    expect(presetTabs().props("modelValue")).toBe("ttaro");
    // The scheme's own preview + note are on the pane.
    const previewImg = () =>
      view.findAllComponents({ name: "HkImagePreview" })[0];
    expect(previewImg().props("src")).toBe(
      "https://github.com/user-attachments/assets/panel-ttaro.png",
    );
    expect(view.find(".mod-detail__preset-note").text()).toContain(
      "Incompatible with silhouette icon mods.",
    );
    // On the installed (folded) scheme the primary action is NOT the
    // save-and-reinstall wording — there is no drift.
    expect(view.text()).not.toContain("resources.presetApplyReinstall");

    // Flipping the button group swaps the preview image and the note;
    // away from the installed scheme the save-and-reinstall wording arms.
    presetTabs().vm.$emit("update:modelValue", "classic");
    await flushPromises();
    expect(previewImg().props("src")).toBe(
      "https://github.com/user-attachments/assets/panel-classic.png",
    );
    expect(view.find(".mod-detail__preset-note").exists()).toBe(false);
  });
});

describe("detail pane server tag + author tags", () => {
  const catEntry = (servers: string[] | undefined, author = "Ren_Zotto_prpr") => ({
    id: "text.font.east-asia", version: "1", category: "battle",
    nameEn: "East Asia Font Pack", game: ">=15.9 <15.10",
    title: "East Asia Font Pack", nameZh: "", description: "CJK filler.",
    authors: [{ name: author, url: "" }],
    packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
    i18n: {}, aliases: [], servers,
  });
  const mountEntry = async (servers?: string[]) => {
    mocks.catalog.mockResolvedValue({
      mods: [catEntry(servers)],
      sourceVersion: "test",
      fetchedAt: "",
    });
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    return view;
  };

  it("folds all-server applicability into ONE universal tag at the top", async () => {
    const view = await mountEntry(undefined);
    const tag = view.find(".mod-detail__badges [data-scope]");
    expect(tag.exists()).toBe(true);
    expect(tag.text()).toContain("resources.servers.universal");
    // The old metadata-row scatter is gone: no per-realm tags anywhere.
    expect(view.find(".mod-detail__meta-servers").exists()).toBe(false);
    expect(view.find(".mod-detail__meta-server").exists()).toBe(false);
  });

  it("keeps a server SUBSET inside the same one tag instead of scattering", async () => {
    const view = await mountEntry(["na", "asia"]);
    const tag = view.find(".mod-detail__badges [data-scope]");
    expect(tag.text()).toContain("resources.servers.list");
    expect(tag.attributes("data-scope")).toBe("exclusive");
    // The realm names are interpolated into the same tag, dot-joined (the
    // i18n mock echoes keys, so the ARGUMENTS are the assertion).
    // realmLabel falls back to the uppercased code when the echoed mock
    // has no translation, so the interpolation reads "NA·ASIA".
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.servers.list", {
      servers: "NA·ASIA",
    });
    // Still exactly one applicability tag, and no meta scatter.
    expect(view.findAll(".mod-detail__badges [data-scope]").length).toBe(1);
    expect(view.find(".mod-detail__meta-server").exists()).toBe(false);
  });

  it("renders author names in a never-wrap text span", async () => {
    const view = await mountEntry(undefined);
    // Tag texts (server label + author) all live in the never-wrap span;
    // the AUTHOR pill is the one carrying the name.
    const texts = view.findAll(".mod-detail__badges .app-tag").map((w) => w.text());
    expect(texts).toContain("Ren_Zotto_prpr");
  });

  it("keeps the span between the icons on the linked author pill", async () => {
    mocks.catalog.mockResolvedValue({
      mods: [{
        ...catEntry(undefined),
        authors: [{ name: "Linked_Author", url: "https://example.com/a" }],
      }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    const link = view
      .findAll("button.app-tag-btn")
      .find((w) => w.text().includes("Linked_Author"));
    expect(link).toBeDefined();
    expect(link!.find(".app-tag").text()).toBe("Linked_Author");
  });
});

describe("server-applicability filtering (left-sidebar client realm)", () => {
  const catEntry = (id: string, servers?: string[]) => ({
    id, version: "1", category: "battle", nameEn: id, game: "*",
    title: id, nameZh: "", description: "",
    authors: [], packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
    i18n: {}, aliases: [], servers,
  });
  const mountOnline = async (mods: unknown[], active: Record<string, unknown>) => {
    mocks.catalog.mockResolvedValue({ mods, sourceVersion: "test", fetchedAt: "" });
    mocks.config.activeInstall = active as typeof mocks.config.activeInstall;
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    return view;
  };

  it("hides entries inapplicable to the active install's realm", async () => {
    const view = await mountOnline(
      [catEntry("mod-any"), catEntry("mod-eu", ["eu"])],
      { kind: "cn360", realm: "cn", path: "C:/TestGameA" },
    );
    const rows = view.findAll(".mod-row");
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain("mod-any");
  });

  it("falls back through the kind when the install carries no realm field", async () => {
    const view = await mountOnline(
      [catEntry("mod-any"), catEntry("mod-eu", ["eu"])],
      { kind: "cn360", path: "C:/TestGameA" },
    );
    expect(view.findAll(".mod-row")).toHaveLength(1);
  });

  it("an unknown realm hides nothing (no over-filtering ambiguous clients)", async () => {
    const view = await mountOnline(
      [catEntry("mod-any"), catEntry("mod-eu", ["eu"])],
      { kind: "steam", path: "C:/TestGameA" },
    );
    expect(view.findAll(".mod-row")).toHaveLength(2);
  });

  it("keeps search scoped to the applicable catalog", async () => {
    const view = await mountOnline(
      [catEntry("mod-any"), catEntry("mod-eu", ["eu"])],
      { kind: "cn360", realm: "cn", path: "C:/TestGameA" },
    );
    // comboSearch reaches the view as the AsyncSearchCombo mock's search
    // attr: the eu-only entry must never surface as a cn candidate.
    const combo = view.getComponent({ name: "AsyncSearchCombo" });
    const search = (combo.vm.$attrs as { search: (q: string) => Promise<unknown[]> }).search;
    const hits = (await search("mod")) as { id: string }[];
    expect(hits.map((h) => h.id)).toEqual(["mod-any"]);
  });
});

describe("multi-client sync", () => {
  const catEntry = (id: string, servers?: string[]) => ({
    id, version: "1", category: "battle", nameEn: id, game: "*",
    title: id, nameZh: "", description: "",
    authors: [], packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
    i18n: {}, aliases: [], servers,
  });
  const multiInstallConfig = () => {
    // Active = the EU steam client (it can SEE an eu/ru-exclusive entry);
    // the CN client is skipped by rule, the Lesta build (kind fallback →
    // ru) receives the install too.
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [
      { kind: "steam", realm: "eu", path: "C:/EU" },
      { kind: "cn360", realm: "cn", path: "C:/CN" },
      { kind: "lesta", path: "C:/RU" },
    ];
  };
  const mountWithEntry = async (servers?: string[]) => {
    mocks.catalog.mockResolvedValue({
      mods: [catEntry("mod-x", servers)],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    // The pane's install action is the mocked HkButton carrying onClick
    // in attrs (the mock renders no DOM).
    const installBtn = view
      .findAllComponents({ name: "HkButton" })
      .find((b) => "onClick" in (b.vm.$attrs as Record<string, unknown>))!;
    (installBtn.vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
    return view;
  };

  it("fans an install out to every applicable root and skips rule-inapplicable clients", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    multiInstallConfig();
    await mountWithEntry(["eu", "ru"]);
    // Active EU client first, the Lesta build (kind fallback → ru) next;
    // the CN client is skipped by rule (cn ∉ [eu, ru]).
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(2);
    expect(mocks.catalogInstall).toHaveBeenNthCalledWith(1, "mod-x", "C:/EU", undefined, false, false);
    expect(mocks.catalogInstall).toHaveBeenNthCalledWith(2, "mod-x", "C:/RU", undefined, true, true);
    expect(mocks.info).toHaveBeenCalledWith("resources.sync.skippedByRule");
    expect(mocks.success).toHaveBeenCalledWith("resources.sync.done");
  });

  it("skips rule-incompatible fan-out targets quietly instead of failing them", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    multiInstallConfig();
    mocks.catalog.mockResolvedValue({
      mods: [catEntry("mod-x")],
      sourceVersion: "test",
      fetchedAt: "",
    });
    // The Lesta client (kind fallback -> ru) reports a foreign version
    // lineage: the backend answers report.skipped and the fan-out treats it
    // as a RULE skip — quiet per-client note, no failure, no outcome.
    // (Inline mount: the shared helper re-seeds the install mock wholesale.)
    mocks.catalogInstall.mockImplementation(async (_id: string, root: string) =>
      root === "C:/RU"
        ? {
            name: "Mod X", binVersion: "", wroteFiles: 0, warnings: [],
            skipped: "game version mismatch", skippedKind: "version",
          }
        : { name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [] },
    );
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    const installBtn = view
      .findAllComponents({ name: "HkButton" })
      .find((b) => "onClick" in (b.vm.$attrs as Record<string, unknown>))!;
    (installBtn.vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
    // Universal entry: EU + CN land, RU skips by version — three attempts.
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(3);
    // Both gates are requested for FAN-OUT targets; the ACTIVE root (EU)
    // keeps warn-and-proceed with neither gate.
    expect(mocks.catalogInstall).toHaveBeenNthCalledWith(1, "mod-x", "C:/EU", undefined, false, false);
    expect(mocks.catalogInstall).toHaveBeenNthCalledWith(3, "mod-x", "C:/RU", undefined, true, true);
    // The report's skippedKind picks the sentence: this one is the version
    // gate's.
    expect(mocks.info.mock.calls.map((c) => c[0])).toContain(
      "resources.sync.skippedByVersion",
    );
    // The rule skip PARKS the pack on that client (the shared memo) so the
    // badge stops re-offering it — the fan-out attempt cleared the row to
    // allow this explicit attempt, so it must re-park here.
    expect(mocks.parkSkip).toHaveBeenCalledWith("C:/RU", "mod-x", "1", "game version mismatch");
    // Only the landed clients count — the skip is not a partial failure.
    expect(mocks.success).toHaveBeenCalledWith("resources.sync.done");
    expect(mocks.warning).not.toHaveBeenCalledWith(expect.stringContaining("resources.sync.partial"));
  });

  it("labels a capability skip with the package sentence in the fan-out", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    multiInstallConfig();
    mocks.catalog.mockResolvedValue({
      mods: [catEntry("mod-x")],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.catalogInstall.mockImplementation(async (_id: string, root: string) =>
      root === "C:/RU"
        ? {
            name: "Mod X", binVersion: "", wroteFiles: 0, warnings: [],
            skipped: "client lacks assets", skippedKind: "package",
          }
        : { name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [] },
    );
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    const installBtn = view
      .findAllComponents({ name: "HkButton" })
      .find((b) => "onClick" in (b.vm.$attrs as Record<string, unknown>))!;
    (installBtn.vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
    // The capability gate must not borrow the version wording: the pack's
    // range is fine, the CLIENT does not ship the assets it loads.
    const infoKeys = mocks.info.mock.calls.map((c) => c[0]);
    expect(infoKeys).toContain("resources.sync.skippedIncompatible");
    expect(infoKeys).not.toContain("resources.sync.skippedByVersion");
    // Parked for the badge too, not just toasted (see the version-skip test).
    expect(mocks.parkSkip).toHaveBeenCalledWith("C:/RU", "mod-x", "1", "client lacks assets");
  });

  it("stays single-root while unified sync is off", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.syncOn = false;
    multiInstallConfig();
    await mountWithEntry();
    // Only the ACTIVE client's root is touched; the per-op toast stays.
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    expect(mocks.catalogInstall).toHaveBeenCalledWith("mod-x", "C:/EU", undefined, undefined, undefined);
    expect(mocks.success).toHaveBeenCalledWith("resources.installedDone");
  });

  it("shows the managing-individually banner only with several clients and sync off", async () => {
    const mountBanner = async () => {
      mocks.catalog.mockResolvedValue({
        mods: [catEntry("mod-x")],
        sourceVersion: "test",
        fetchedAt: "",
      });
      const view = await shallowMount(ResourcesView, {
        global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
      });
      await flushPromises();
      return view;
    };
    // The modSync mock's state box is read lazily at render time, so each
    // scenario mounts its own view (no post-mount toggling).
    mocks.syncOn = false;
    multiInstallConfig();
    const individual = await mountBanner();
    expect(individual.find(".resources-banner--sync").exists()).toBe(true);
    expect(individual.find(".resources-banner--sync").text()).toContain("resources.sync.banner");

    mocks.syncOn = true;
    const unified = await mountBanner();
    expect(unified.find(".resources-banner--sync").exists()).toBe(false);

    mocks.syncOn = false;
    mocks.config.installs = [mocks.config.installs![0]];
    const singleClient = await mountBanner();
    expect(singleClient.find(".resources-banner--sync").exists()).toBe(false);
  });

  it("reconciles every other client to the active one's ledger set", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [
      { kind: "steam", realm: "eu", path: "C:/EU" },
      { kind: "cn360", realm: "cn", path: "C:/CN" },
    ];
    mocks.catalog.mockResolvedValue({
      mods: [catEntry("mod-a"), catEntry("mod-cn", ["cn"]), catEntry("mod-extra")],
      sourceVersion: "test",
      fetchedAt: "",
    });
    // Active EU client owns mod-a (universal) + mod-cn (CN-exclusive);
    // the CN client carries only the extra mod.
    mocks.records.mockResolvedValue([
      { id: "mod-a", name: "Mod A", version: "1", source: "mod-hub", gameRoot: "C:/EU" },
      { id: "mod-cn", name: "Mod CN", version: "1", source: "mod-hub", gameRoot: "C:/EU" },
      { id: "mod-extra", name: "Mod Extra", version: "1", source: "mod-hub", gameRoot: "C:/CN" },
    ]);
    mocks.catalogInstall.mockResolvedValue({
      name: "X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    mocks.catalogUninstall.mockResolvedValue({
      id: "mod-extra", name: "Mod Extra", removedFiles: 1, restoredFiles: 0,
    });
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    view.findComponent({ name: "HMenu" }).vm.$emit("select", "sync-all");
    await flushPromises();
    // The confirm dialog opens with the reconcile summary before any RPC.
    const dialog = view
      .findAllComponents({ name: "HkConfirmDialog" })
      .find((d) => d.props("open") === true)!;
    expect(dialog.props("message")).toBe("resources.sync.confirmBody");
    dialog.vm.$emit("confirm");
    await flushPromises();
    // CN receives the two missing mods (mod-cn by its realm rule);
    // its extra mod leaves (removal is realm-agnostic).
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(2);
    // Every reconcile target is a NON-active client chosen by the rule, so
    // the installs take the package-capability gate (no version gate).
    expect(mocks.catalogInstall).toHaveBeenCalledWith("mod-a", "C:/CN", undefined, undefined, true);
    expect(mocks.catalogInstall).toHaveBeenCalledWith("mod-cn", "C:/CN", undefined, undefined, true);
    expect(mocks.catalogUninstall).toHaveBeenCalledWith("mod-extra", "C:/CN");
    expect(mocks.success).toHaveBeenCalledWith("resources.sync.done");
  });

  it("treats a capability-gated reconcile target as a quiet skip, not a failure", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [
      { kind: "steam", realm: "eu", path: "C:/EU" },
      { kind: "lesta", path: "C:/RU" },
    ];
    mocks.catalog.mockResolvedValue({
      mods: [catEntry("mod-a")],
      sourceVersion: "test",
      fetchedAt: "",
    });
    // The active EU client owns mod-a; the Lesta target carries none, so the
    // plan tries to copy it there — and the backend's capability gate skips
    // (the client does not ship the pack's font assets).
    mocks.records.mockResolvedValue([
      { id: "mod-a", name: "Mod A", version: "1", source: "mod-hub", gameRoot: "C:/EU" },
    ]);
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod A", binVersion: "", wroteFiles: 0, warnings: [],
      skipped: "client lacks assets", skippedKind: "package",
    });
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    view.findComponent({ name: "HMenu" }).vm.$emit("select", "sync-all");
    await flushPromises();
    view
      .findAllComponents({ name: "HkConfirmDialog" })
      .find((d) => d.props("open") === true)!
      .vm.$emit("confirm");
    await flushPromises();

    expect(mocks.catalogInstall).toHaveBeenCalledWith("mod-a", "C:/RU", undefined, undefined, true);
    // Rule skip, not a client failure: a per-item note says why, and the run
    // must never claim a sync that did not land. The note is the whole story
    // — a "nothing to do" claim would contradict it.
    const infoKeys = mocks.info.mock.calls.map((c) => c[0]);
    expect(infoKeys).toContain("resources.sync.skippedIncompatible");
    expect(infoKeys).not.toContain("resources.sync.nothingToDo");
    expect(mocks.success).not.toHaveBeenCalledWith("resources.sync.done");
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });


  it("exposes the sync-all tools entry disabled below two clients", async () => {
    mocks.catalog.mockResolvedValue({ mods: [catEntry("mod-x")], sourceVersion: "test", fetchedAt: "" });
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    const tools = view.findComponent({ name: "HMenu" });
    const items = tools.props("items") as { key: string; disabled?: boolean }[];
    expect(items.find((i) => i.key === "sync-all")?.disabled).toBe(true);

    multiInstallConfig();
    await flushPromises();
    const itemsAfter = tools.props("items") as { key: string; disabled?: boolean }[];
    expect(itemsAfter.find((i) => i.key === "sync-all")?.disabled).toBeFalsy();
  });
});

describe("last session plugin health strip", () => {
  const verdict = (mod: string | null, kind: string, at = "2026-10-31 15:45:34.761") => ({
    modName: mod, kind, detail: "detail", at,
  });

  it("stays hidden without error verdicts", async () => {
    mocks.loaderHealth.mockResolvedValue({
      logPath: "C:/TestGameA/profile/python.log",
      linesScanned: 4,
      lastSessionAt: "2026-10-31 15:45:34.764",
      verdicts: [verdict("ConsumablesMonitor2", "loadedOk", "2026-10-31 15:45:34.764")],
    });
    const view = await mountInstalled();
    expect(view.find(".loader-health").exists()).toBe(false);
  });

  it("renders each error verdict row with its suggestion plus the quiet summary", async () => {
    mocks.loaderHealth.mockResolvedValue({
      logPath: "C:/TestGameA/profile/python.log",
      linesScanned: 8,
      lastSessionAt: "2026-10-31 15:45:34.766",
      verdicts: [
        verdict("BattleFrame_Torpedoes", "signatureRefused"),
        verdict(null, "frameworkDataMissing", "2026-10-31 15:45:22.465"),
        verdict("ThreeDimentionalRadar", "disabledByDependency", "2026-10-31 15:45:34.766"),
        verdict("ConsumablesMonitor2", "loadedOk", "2026-10-31 15:45:34.764"),
      ],
    });
    const view = await mountInstalled();
    expect(view.find(".loader-health").exists()).toBe(true);
    // Collapsed by default: the head counts the errors, no rows yet.
    expect(view.find(".loader-health__head").text()).toContain("resources.loaderHealth.title");
    expect(view.find(".loader-health__head").text()).toContain("3");
    expect(view.find(".loader-health__row").exists()).toBe(false);
    await view.find(".loader-health__head").trigger("click");
    // One row per ERROR verdict (the loaded-OK row is the summary line).
    const rows = view.findAll(".loader-health__row");
    expect(rows).toHaveLength(3);
    expect(rows[0].text()).toContain("BattleFrame_Torpedoes");
    expect(rows[0].text()).toContain("resources.loaderHealth.kind.signatureRefused");
    expect(rows[0].text()).toContain("2026-10-31 15:45:34.761");
    // The hint line now carries the locate action, so its text is the
    // suggestion plus the action label.
    expect(rows[0].find(".loader-health__row-hint").text()).toContain(
      "resources.loaderHealth.hint.signatureRefused",
    );
    expect(rows[0].find(".loader-health__row-locate").text()).toBe(
      "resources.loaderHealth.locate",
    );
    // The shared-framework verdict names the framework label, not a mod.
    expect(rows[1].find(".loader-health__row-name").text()).toBe(
      "resources.loaderHealth.framework",
    );
    expect(rows[2].find(".loader-health__row-hint").text()).toContain(
      "resources.loaderHealth.hint.disabledByDependency",
    );
    // The quiet "N loaded OK" line closes the strip.
    expect(view.find(".loader-health__ok").text()).toBe(
      "resources.loaderHealth.loadedOkSummary",
    );
  });

  it("locates the affected unit from a row's action", async () => {
    mocks.scan.mockResolvedValue([
      mod("TTaroModUtils"),
      mod("BattleFrame_Torpedoes"),
      mod("Mod A"),
    ]);
    mocks.loaderHealth.mockResolvedValue({
      logPath: "C:/TestGameA/profile/python.log",
      linesScanned: 8,
      lastSessionAt: "2026-10-31 15:45:34.766",
      verdicts: [
        verdict("BattleFrame_Torpedoes", "signatureRefused"),
        verdict(null, "frameworkDataMissing"),
      ],
    });
    const view = await mountInstalled();
    await view.find(".loader-health__head").trigger("click");
    const rows = view.findAll(".loader-health__row");
    expect(rows).toHaveLength(2);
    expect(rows[0].find(".loader-health__row-locate").exists()).toBe(true);
    // The named verdict locates its own unit straight into the pane.
    await rows[0].find(".loader-health__row-locate").trigger("click");
    await flushPromises();
    expect(view.find(".mod-detail__name").text()).toContain(
      "BattleFrame_Torpedoes",
    );
    // The shared-framework verdict lands on the framework unit itself —
    // the probe by the name family the log carries.
    await rows[1].find(".loader-health__row-locate").trigger("click");
    await flushPromises();
    expect(view.find(".mod-detail__name").text()).toContain("TTaroModUtils");
  });
});

describe("boot re-installer strip", () => {
  it("stays hidden without a boot installer in the tree", async () => {
    mocks.bootInstaller.mockResolvedValue(null);
    const view = await mountInstalled();
    expect(view.find(".boot-installer").exists()).toBe(false);
  });

  it("stays hidden while safe mode is on (mutations refused)", async () => {
    mocks.bootInstaller.mockResolvedValue({
      unitRelPath: "PnFMods/ModsInstaller_4_3_1",
      version: "4_3_1",
      descriptors: ["Shot Timer"],
      manifestRows: ["Shot Timer"],
    });
    mocks.safe.mockResolvedValue(true);
    const view = await mountInstalled();
    expect(view.find(".boot-installer").exists()).toBe(false);
  });

  it("lists the rows collapsed, then confirm runs the disarm and rescans", async () => {
    mocks.bootInstaller.mockResolvedValue({
      unitRelPath: "PnFMods/ModsInstaller_4_3_1",
      version: "4_3_1",
      descriptors: ["Shot Timer", "TeamHP"],
      manifestRows: ["Shot Timer"],
    });
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    const view = await mountInstalled();
    expect(view.find(".boot-installer").exists()).toBe(true);
    // Collapsed by default: the head names the strip, no rows yet.
    expect(view.find(".boot-installer .hk-expansion-panel-header").text()).toContain(
      "resources.bootInstaller.title",
    );
    expect(view.find(".boot-installer__rowname").exists()).toBe(false);
    // Expanding lists the descriptor rows under the unit path.
    await view.find(".boot-installer .hk-expansion-panel-header").trigger("click");
    const rows = view.findAll(".boot-installer__rowname");
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toBe("Shot Timer");
    expect(view.find(".boot-installer__unit").text()).toContain(
      "PnFMods/ModsInstaller_4_3_1",
    );

    // DISARM opens the confirm dialog naming the unit and the row list.
    const disarmBtn = view
      .findAllComponents({ name: "HkButton" })
      .find((b) => "onClick" in (b.vm.$attrs as Record<string, unknown>))!;
    (disarmBtn.vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
    const dialog = view
      .findAllComponents({ name: "HkConfirmDialog" })
      .find((d) => d.props("open") === true)!;
    expect(dialog.props("title")).toBe("resources.bootInstaller.confirmTitle");
    expect(dialog.props("message")).toBe("resources.bootInstaller.confirmBody");

    // Confirming runs the command, toasts the report and rescans.
    dialog.vm.$emit("confirm");
    await flushPromises();
    expect(mocks.disarm).toHaveBeenCalledExactlyOnceWith("C:/TestGameA");
    expect(mocks.success).toHaveBeenCalledWith("resources.bootInstaller.done");
    // Mount's first scan + the disarm's refresh pass both hit the scan.
    expect(mocks.scan.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.records.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe("contested tree badge", () => {
  it("badges installed units the scan marks contested", async () => {
    mocks.scan.mockResolvedValue([
      { ...mod("Mod A"), relPath: "PnFMods/a", contested: true },
      { ...mod("Mod B"), relPath: "PnFMods/b" },
    ]);
    const view = await mountInstalled();
    const badges = view.findAll('.mod-row__tail [data-hint="resources.contestedTreeHint"]');
    expect(badges).toHaveLength(1);
    expect(badges[0].text()).toBe("resources.contestedTree");
    expect(badges[0].attributes("data-hint")).toBe("resources.contestedTreeHint");
  });

  it("badges contested foreign (ModStation) strip rows", async () => {
    mocks.foreign.mockResolvedValue([
      { installer: "modstation", key: "k1", name: "Station Mod", contested: true },
      { installer: "modstation", key: "k2", name: "Station Plain" },
    ]);
    const view = await mountInstalled();
    const badges = view.findAll('.mod-row__tail [data-hint="resources.contestedTreeHint"]');
    expect(badges).toHaveLength(1);
    expect(badges[0].text()).toBe("resources.contestedTree");
  });
});

describe("entry clients window", () => {
  const catEntry = () => ({
    id: "mod-x", version: "1", category: "battle", nameEn: "mod-x", game: "*",
    title: "mod-x", nameZh: "", description: "",
    authors: [], packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
    i18n: {}, aliases: [],
  });
  const recordFixture = {
    id: "mod-x", name: "Mod X", version: "1", category: "battle", source: "mod-hub",
    discussion: null, binVersion: "1", installedAt: "2026-11-02T00:00:00Z",
    files: [], gameRoot: "C:/EU",
  };
  async function mountPane() {
    mocks.catalog.mockResolvedValue({
      mods: [catEntry()], sourceVersion: "test", fetchedAt: "",
    });
    const view = shallowMount(ResourcesView, {
      // The window is a real child component with its own fetch watch —
      // keep it live under shallowMount.
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, EntryClientsWindow: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    return view;
  }

  it("merges the installed state into the scope tag with the installed clients", async () => {
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [
      { kind: "steam", realm: "eu", path: "C:/EU" },
      { kind: "lesta", path: "C:/RU" },
    ];
    mocks.records.mockResolvedValue([recordFixture]);
    const view = await mountPane();
    const tag = view.find(".mod-detail__badges [data-scope]");
    expect(tag.exists()).toBe(true);
    // Installed: the tag reads 已安装 · <installed clients>, NOT the plain
    // scope text — and the scope tag no longer appears separately.
    expect(tag.text()).toContain("resources.installedBadge");
    expect(tag.text()).toContain("EU");
    expect(tag.text()).not.toContain("resources.servers.universal");
    // The merged tag opens the window in the INSTALLED state too — the
    // usage probe runs for every configured client root.
    await tag.trigger("click");
    await flushPromises();
    expect(mocks.clientUsage).toHaveBeenCalledWith("C:/EU");
    expect(mocks.clientUsage).toHaveBeenCalledWith("C:/RU");
    const modal = view
      .findAllComponents({ name: "HkModal" })
      .find((m) => m.props("title") === "resources.entryClients.title");
    expect(modal?.props("modelValue")).toBe(true);
  });

  it("falls back to the scope text and still opens the window when nothing is installed", async () => {
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [{ kind: "steam", realm: "eu", path: "C:/EU" }];
    const view = await mountPane();
    const tag = view.find(".mod-detail__badges [data-scope]");
    expect(tag.text()).toContain("resources.servers.universal");
    await tag.trigger("click");
    await flushPromises();
    // The click-through lists every configured client: the usage probe
    // runs per client root, and the entry-clients modal is the one that
    // opened (title names the entry).
    expect(mocks.clientUsage).toHaveBeenCalledWith("C:/EU");
    const modal = view
      .findAllComponents({ name: "HkModal" })
      .find((m) => m.props("title") === "resources.entryClients.title");
    expect(modal?.props("modelValue")).toBe(true);
  });

  it("reads the state off the SELECTED client, not another client's record", async () => {
    // User report 2026-12-02: the selected (left-sidebar) EU client lacks
    // the entry, but the RU client carries it — the tag must not claim
    // "已安装" on the selected client's behalf.
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [
      { kind: "steam", realm: "eu", path: "C:/EU" },
      { kind: "lesta", realm: "ru", path: "C:/RU" },
    ];
    mocks.records.mockResolvedValue([{ ...recordFixture, gameRoot: "C:/RU" }]);
    const view = await mountPane();
    const tag = view.find(".mod-detail__badges [data-scope]");
    expect(tag.text()).toContain("resources.entryState.missingThis");
    expect(tag.text()).not.toContain("resources.installedBadge");
    // The aside still answers "where is it installed?".
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.entryState.installedElsewhere", {
      clients: expect.stringContaining("RU"),
    });
    // The same tag still opens the per-client window.
    await tag.trigger("click");
    await flushPromises();
    const modal = view
      .findAllComponents({ name: "HkModal" })
      .find((m) => m.props("title") === "resources.entryClients.title");
    expect(modal?.props("modelValue")).toBe(true);
  });

  it("marks the selected client's stale record as an update instead of hiding it", async () => {
    // A stale record on the SELECTED client used to fall through to the
    // plain scope tag (the merged list only counted CURRENT versions).
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [{ kind: "steam", realm: "eu", path: "C:/EU" }];
    mocks.records.mockResolvedValue([{ ...recordFixture, version: "0" }]);
    const view = await mountPane();
    const tag = view.find(".mod-detail__badges [data-scope]");
    expect(tag.text()).toContain("resources.entryState.stale");
    expect(tag.text()).not.toContain("resources.installedBadge");
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.entryState.stale", {
      client: expect.stringContaining("EU"),
    });
  });

  it("leads with the selected client when several clients carry the entry", async () => {
    // Detection order puts RU first; the tag must still name the SELECTED
    // client first (its own state is the headline), then the others.
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [
      { kind: "lesta", realm: "ru", path: "C:/RU" },
      { kind: "steam", realm: "eu", path: "C:/EU" },
    ];
    mocks.records.mockResolvedValue([
      { ...recordFixture, gameRoot: "C:/RU" },
      { ...recordFixture, gameRoot: "C:/EU" },
    ]);
    const view = await mountPane();
    const tag = view.find(".mod-detail__badges [data-scope]");
    const text = tag.text();
    expect(text).toContain("resources.installedBadge");
    expect(text).toContain("EU");
    expect(text).toContain("RU");
    expect(text.indexOf("EU")).toBeLessThan(text.indexOf("RU"));
  });

  it("speaks for the active root even when it is not a configured client", async () => {
    // The running client's fallback root (or a just-added install) may not
    // be in the configured list yet: the ledger record on THAT root still
    // decides the tag, named by the root folder (no install row to label).
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/RUN" };
    mocks.config.installs = [];
    mocks.records.mockResolvedValue([{ ...recordFixture, gameRoot: "C:/RUN" }]);
    const view = await mountPane();
    const tag = view.find(".mod-detail__badges [data-scope]");
    expect(tag.text()).toContain("resources.installedBadge");
    expect(tag.text()).toContain("RUN");
    expect(tag.text()).not.toContain("resources.servers.universal");
  });

  it("keeps the any-client list when no client is selected at all", async () => {
    // No active install (first launch / every install removed): there is no
    // "here" to speak for, so the tag falls back to the any-client list.
    mocks.config.activeInstall = null;
    mocks.config.installs = [{ kind: "steam", realm: "eu", path: "C:/EU" }];
    mocks.records.mockResolvedValue([{ ...recordFixture, gameRoot: "C:/EU" }]);
    const view = await mountPane();
    const tag = view.find(".mod-detail__badges [data-scope]");
    expect(tag.text()).toContain("resources.installedBadge");
    expect(tag.text()).toContain("EU");
  });
});

describe("installed-unit known-mod relations", () => {
  const relatedRecord = (init: { id: string; name: string; files: string[] }) => ({
    id: init.id,
    name: init.name,
    version: "1",
    category: "battle",
    source: "mod-hub",
    binVersion: "1",
    installedAt: "2026-11-01T00:00:00Z",
    files: init.files,
    gameRoot: "C:/TestGameA",
  });
  /** One installed unit whose tree two ledger records claim: its own
   *  record (identity match) and a catch-all extra pack. */
  async function mountRelated() {
    mocks.scan.mockResolvedValue([
      {
        ...mod("Mod A"),
        relPath: "PnFMods/a",
        paths: ["PnFMods/a"],
        identity: "mod-a",
      } as InstalledMod,
    ]);
    mocks.records.mockResolvedValue([
      relatedRecord({
        id: "mod-a",
        name: "Mod A",
        files: ["PnFMods/a/main.py", "PnFMods/a/tex.dds"],
      }),
      relatedRecord({ id: "pack.extra", name: "Extra Pack", files: ["PnFMods/a/extra.txt"] }),
    ]);
    const view = await mountInstalled();
    await view.find(".mod-row").trigger("click");
    await flushPromises();
    return view;
  }

  it("tags installed rows with the known-mod association count", async () => {
    const view = await mountRelated();
    const tags = view.findAll('.mod-row__tail [data-hint="resources.relatedTitle"]');
    expect(tags).toHaveLength(1);
    expect(tags[0].text()).toBe("resources.relatedCount");
    expect(t).toHaveBeenCalledWith("resources.relatedCount", { count: 2 });
  });

  it("keeps the association section in the pane body flow, under the head", async () => {
    const view = await mountRelated();
    // The section is part of the body scroller's own flow: a sparse unit's
    // list starts right under the pane head instead of after an empty
    // flex-grown body, and it is not a separate row pinned above the actions.
    expect(view.find(".mod-detail__scroll .mod-detail__related").exists()).toBe(true);
    // It is a direct child of the body column (not a sibling of the
    // scroller), so nothing flex-grown can open a gap above it.
    expect(view.find(".mod-detail__inner > .mod-detail__related").exists()).toBe(true);
    expect(view.find(".mod-detail__foot .mod-detail__related").exists()).toBe(false);
  });

  it("opens with the association list expanded and lists each known mod", async () => {
    const view = await mountRelated();
    expect(view.find(".mod-detail__related").exists()).toBe(true);
    // Expanded by default: the rows ride the pane body's own scroll flow.
    // The disclosure is HkExpansionPanel — its header button carries
    // aria-expanded; the styled span only keeps the face.
    expect(view.find(".mod-detail__related .hk-expansion-panel-header").attributes("aria-expanded")).toBe("true");
    const rows = view.findAll(".mod-detail__related-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].find(".mod-detail__related-name").text()).toContain("Mod A");
    expect(rows[0].text()).toContain("resources.relatedOwn");
    expect(rows[0].text()).toContain("resources.relatedSource.managed");
    expect(rows[0].text()).toContain("resources.relatedFilesHere");
    expect(rows[1].find(".mod-detail__related-name").text()).toContain("Extra Pack");
    // Managed ledger rows are removable from here; both carry the action.
    expect(view.findAll(".mod-detail__related-remove")).toHaveLength(2);

    // The header still collapses the list on request.
    await view.find(".mod-detail__related .hk-expansion-panel-header").trigger("click");
    expect(view.findAll(".mod-detail__related-row")).toHaveLength(0);
    expect(view.find(".mod-detail__related .hk-expansion-panel-header").attributes("aria-expanded")).toBe("false");
  });

  it("re-expands the list on the next selection and drops the old body", async () => {
    mocks.scan.mockResolvedValue([
      {
        ...mod("Mod A"),
        relPath: "PnFMods/a",
        paths: ["PnFMods/a"],
        identity: "mod-a",
      } as InstalledMod,
      {
        ...mod("Mod B"),
        relPath: "PnFMods/b",
        paths: ["PnFMods/b"],
        identity: "mod-b",
      } as InstalledMod,
    ]);
    mocks.records.mockResolvedValue([
      relatedRecord({ id: "mod-a", name: "Mod A", files: ["PnFMods/a/main.py"] }),
      relatedRecord({ id: "mod-b", name: "Mod B", files: ["PnFMods/b/main.py"] }),
    ]);
    const view = await mountInstalled();
    const rowOf = (name: string) =>
      view.findAll(".mod-row").find((row) => row.text().includes(name))!;
    await rowOf("Mod A").trigger("click");
    await flushPromises();
    const firstBody = view.find(".mod-detail__scroll").element;
    await view.find(".mod-detail__related .hk-expansion-panel-header").trigger("click");
    expect(view.findAll(".mod-detail__related-row")).toHaveLength(0);
    // A new selection starts expanded again (collapse is per-pane), and the
    // re-keyed pane is a fresh body — so the previous unit's scroll offset
    // cannot carry over.
    await rowOf("Mod B").trigger("click");
    await flushPromises();
    expect(view.find(".mod-detail__related .hk-expansion-panel-header").attributes("aria-expanded")).toBe("true");
    const rows = view.findAll(".mod-detail__related-row");
    expect(rows).toHaveLength(1);
    // Mod B's own relation — not a stale row left over from the old pane.
    expect(rows[0].find(".mod-detail__related-name").text()).toContain("Mod B");
    expect(view.find(".mod-detail__scroll").element).not.toBe(firstBody);
    // The old body is really detached, not merely unshadowed.
    expect(firstBody.isConnected).toBe(false);
  });

  it("removes a managed relation through the catalog uninstall and rescans", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.catalogUninstall.mockResolvedValue({
      id: "mod-a",
      name: "Mod A",
      removedFiles: 3,
      restoredFiles: 1,
    });
    const view = await mountRelated();
    // The list is expanded by default, so the remove action is already there.
    await view.findAll(".mod-detail__related-remove")[0].trigger("click");
    await flushPromises();
    const dialog = view
      .findAllComponents({ name: "HkConfirmDialog" })
      .find(
        (d) =>
          d.props("open") === true &&
          d.props("message") === "resources.relatedConfirmRemove",
      );
    expect(dialog).toBeTruthy();
    // Nothing happens before the confirm.
    expect(mocks.catalogUninstall).not.toHaveBeenCalled();
    dialog!.vm.$emit("confirm");
    await flushPromises();
    expect(mocks.catalogUninstall).toHaveBeenCalledExactlyOnceWith("mod-a", "C:/TestGameA");
    expect(mocks.success).toHaveBeenCalledWith("resources.uninstalledDone");
    expect(mocks.scan.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.records.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("shows a shared runtime row without a remove action", async () => {
    mocks.scan.mockResolvedValue([
      {
        ...mod("TTaroModUtils"),
        relPath: "PnFMods/TTaroModUtils",
        paths: ["PnFMods/TTaroModUtils"],
      } as InstalledMod,
    ]);
    mocks.records.mockResolvedValue([
      relatedRecord({
        id: "shared.pnfmods.ttaromodutils",
        name: "Shared TTaro runtime",
        files: ["PnFMods/TTaroModUtils/lib.lua"],
      }),
    ]);
    const view = await mountInstalled();
    await view.find(".mod-row").trigger("click");
    await flushPromises();
    expect(view.findAll(".mod-detail__related-row")).toHaveLength(1);
    // The component record is not removable on its own; the hint explains
    // that it leaves with its last consumer.
    expect(view.findAll(".mod-detail__related-remove")).toHaveLength(0);
    expect(view.find(".mod-detail__related-hint").text()).toBe("resources.relatedSharedHint");
    expect(view.find(".mod-detail__related-name").text()).toContain("Shared TTaro runtime");
  });

  it("routes a foreign relation's remove through the owning unit's uninstall", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.scan.mockResolvedValue([
      {
        ...mod("Aslain One"),
        relPath: "PnFMods/AslainOne",
        paths: ["PnFMods/AslainOne"],
      } as InstalledMod,
    ]);
    mocks.records.mockResolvedValue([]);
    mocks.foreign.mockResolvedValue([
      { installer: "aslain", key: "aslain-one", name: "Aslain One", version: "2" },
    ]);
    mocks.uninstall.mockResolvedValue({
      name: "Aslain One",
      removedFiles: 1,
      restoredFiles: 0,
    });
    const view = await mountInstalled();
    await view.find(".mod-row").trigger("click");
    await flushPromises();
    const remove = view.findAll(".mod-detail__related-remove");
    expect(remove).toHaveLength(1);
    await remove[0].trigger("click");
    await flushPromises();
    // Foreign rows have no ledger id: the remove opens the unit-uninstall
    // confirm, which also cuts the Aslain manifest row.
    const dialog = view
      .findAllComponents({ name: "HkConfirmDialog" })
      .find(
        (d) =>
          d.props("open") === true &&
          d.props("message") === "resources.confirmUnitUninstall",
      );
    expect(dialog).toBeTruthy();
    dialog!.vm.$emit("confirm");
    await flushPromises();
    expect(mocks.uninstall).toHaveBeenCalledExactlyOnceWith("PnFMods/AslainOne", "C:/TestGameA");
  });
});

describe("installed-unit junk hygiene", () => {
  it("warns about preview/screenshot junk and cleans it on demand", async () => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
    mocks.scan.mockResolvedValue([
      {
        ...mod("Junk Mod"),
        relPath: "PnFMods/junk",
        paths: ["PnFMods/junk"],
        junkCount: 3,
        junkFiles: ["screenshot.png", "preview.jpg"],
      } as InstalledMod,
    ]);
    mocks.cleanJunk.mockResolvedValue({ relPath: "PnFMods/junk", removedFiles: 3 });
    const view = await mountInstalled();
    await view.find(".mod-row").trigger("click");
    await flushPromises();
    const strip = view.find(".mod-detail__junk");
    expect(strip.exists()).toBe(true);
    expect(strip.text()).toContain("resources.junkNotice");
    expect(strip.find(".mod-detail__junk-text").attributes("data-hint")).toContain(
      "screenshot.png",
    );
    // The strip's clean action rides HkButton (stubbed under shallowMount):
    // invoke the handler its attrs carry.
    const clean = view
      .findAllComponents({ name: "HkButton" })
      .find((b) => "onClick" in (b.vm.$attrs as Record<string, unknown>));
    expect(clean).toBeTruthy();
    (clean!.vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
    expect(mocks.cleanJunk).toHaveBeenCalledExactlyOnceWith("C:/TestGameA", "PnFMods/junk");
    expect(mocks.success).toHaveBeenCalledWith("resources.junkCleaned");
    expect(mocks.scan.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe("phone sheet (the component's narrow form)", () => {
  /** The listener the real component reads to choose its narrow form
   *  (`instance.vnode.props.onClose`); a declared emit is stripped from attrs,
   *  so this is the only place the binding is visible — same read the
   *  component itself performs. */
  function closeBinding(host: VueWrapper): unknown {
    return (host.vm.$ as unknown as { vnode: { props?: Record<string, unknown> } }) /* ts-escape-ok: test double — partial stand-in for the typed object */
      .vnode.props?.onClose;
  }

  it("binds the close channel only on a phone, and a dismissal keeps the pane's body", async () => {
    mocks.mobile = true;
    const view = await mountInstalled();
    const host = () => view.findComponent({ name: "HkMasterDetail" });
    // The window form is dismissal-driven: the narrow host carries a close
    // listener, and that binding is what makes the component raise the sheet.
    expect(typeof closeBinding(host())).toBe("function");
    expect(host().props("detailOpen")).toBe(false);

    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    expect(host().props("detailOpen")).toBe(true);
    expect(view.find(".mod-detail__name").text()).toContain("Mod A1");

    // Dismissing mutes detailOpen — it must NOT clear the selection, or the
    // window's exit motion would swap the mod's body for the empty pane.
    host().vm.$emit("close");
    await flushPromises();
    expect(host().props("detailOpen")).toBe(false);
    expect(view.find(".mod-detail__name").text()).toContain("Mod A1");

    // Picking a row again re-raises the sheet.
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    expect(host().props("detailOpen")).toBe(true);
    view.unmount();
  });

  it("keeps the desktop pane free of any close binding", async () => {
    const view = await mountInstalled();
    const host = view.findComponent({ name: "HkMasterDetail" });
    expect(closeBinding(host)).toBeUndefined();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    expect(host.props("detailOpen")).toBe(true);
    view.unmount();
  });
});

/** The catalog detail footer's install ACTION SCOPE: in the PARTIAL state
 *  (the entry sits on some detected clients while others lack it or run a
 *  stale version) the pane names BOTH scopes instead of leaving one hidden
 *  behind the header's 多客户端同步 switch; every other state keeps the
 *  single button. The mocked t echoes keys, so label assertions read the
 *  plan's vocabulary straight off the spy. */
describe("catalog install scope buttons", () => {
  const catEntry = (servers?: string[]) => ({
    id: "mod-x", version: "1", category: "battle", nameEn: "mod-x", game: "*",
    title: "mod-x", nameZh: "", description: "",
    authors: [], packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
    i18n: {}, aliases: [], servers,
  });
  /** One ledger record on a root; version "1" = the entry's current one. */
  const recordOn = (gameRoot: string, version = "1") => ({
    id: "mod-x", name: "Mod X", version, category: "battle", source: "mod-hub",
    discussion: null, binVersion: "1", installedAt: "2026-11-02T00:00:00Z",
    files: [], gameRoot,
  });
  /** Active = the EU steam client; the CN(360) client is the second one. */
  const twoClients = () => {
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [
      { kind: "steam", realm: "eu", path: "C:/EU" },
      { kind: "cn360", realm: "cn", path: "C:/CN" },
    ];
  };
  async function mountPane(servers?: string[]) {
    mocks.catalog.mockResolvedValue({
      mods: [catEntry(servers)], sourceVersion: "test", fetchedAt: "",
    });
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    return view;
  }
  /** The footer action carrying one data-hint key (the t mock echoes keys,
   *  so the hint doubles as the button's test id). */
  const hintedButton = (view: VueWrapper, hint: string) =>
    view
      .findAllComponents({ name: "HkButton" })
      .find((b) => (b.vm.$attrs as Record<string, unknown>)["data-hint"] === hint);
  /** Every clickable pane action (the mocked HkButton renders no DOM, so
   *  the footer buttons are read off their attrs). */
  const paneActions = (view: VueWrapper) =>
    view
      .findAllComponents({ name: "HkButton" })
      .filter(
        (b) =>
          typeof (b.vm.$attrs as Record<string, unknown>).onClick === "function",
      );
  async function click(btn: VueWrapper) {
    (btn.vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
  }

  beforeEach(() => {
    localStorage.setItem("wowsp-modhub-disclaimer-acked", "1");
  });

  it("splits the partial state into all-clients + this-client actions", async () => {
    twoClients();
    // Installed and CURRENT on the CN client, missing on the active EU one.
    mocks.records.mockResolvedValue([recordOn("C:/CN")]);
    const view = await mountPane();
    expect(hintedButton(view, "resources.installAllClientsHint")).toBeTruthy();
    expect(hintedButton(view, "resources.installThisClientHint")).toBeTruthy();
    // Exactly two pane actions — no third single-button variant leaks in.
    expect(paneActions(view)).toHaveLength(2);
    // Labels come from the plan: something missing → install-everywhere;
    // the active client has no record → install-here. Both keys are
    // asserted through the t spy (the parsed plan's vocabulary).
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.installAllClients");
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.installThisClient");
    // Hints carry the rollout count and the active client's label.
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.installAllClientsHint", {
      count: 1,
    });
    expect(vi.mocked(t)).toHaveBeenCalledWith(
      "resources.installThisClientHint",
      expect.objectContaining({ client: expect.stringContaining("EU") }),
    );
  });

  it("installs only the missing ACTIVE root from the all-clients action", async () => {
    twoClients();
    mocks.records.mockResolvedValue([recordOn("C:/CN")]);
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await mountPane();
    await click(hintedButton(view, "resources.installAllClientsHint")!);
    // The CN client already runs the current version → it is skipped; the
    // active EU root is the one target, so the plain single-root RPC runs.
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    expect(mocks.catalogInstall.mock.calls[0][1]).toBe("C:/EU");
    expect(mocks.catalogInstall.mock.calls.map((c) => c[1])).not.toContain("C:/CN");
  });

  it("installs only the OTHER missing root from the all-clients action", async () => {
    twoClients();
    // Active EU is current, the CN client lacks the entry entirely.
    mocks.records.mockResolvedValue([recordOn("C:/EU")]);
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await mountPane();
    await click(hintedButton(view, "resources.installAllClientsHint")!);
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    // Fan-out gates are requested for a non-active target (skip + package
    // skip), and the summary toast is the fan-out's.
    expect(mocks.catalogInstall).toHaveBeenCalledWith(
      "mod-x", "C:/CN", undefined, true, true,
    );
    expect(mocks.success).toHaveBeenCalledWith("resources.sync.done");
  });

  it("installs ONLY the active root from the this-client action", async () => {
    twoClients();
    mocks.records.mockResolvedValue([recordOn("C:/CN")]);
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await mountPane();
    await click(hintedButton(view, "resources.installThisClientHint")!);
    // The explicit this-client button bypasses the fan-out entirely: one
    // plain install on the active root, whatever sits on the other clients.
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    expect(mocks.catalogInstall).toHaveBeenCalledWith(
      "mod-x", "C:/EU", undefined, undefined, undefined,
    );
  });

  it("offers both scopes with the sync toggle OFF (not toggle-gated)", async () => {
    // The whole point of the explicit buttons: the header switch must not
    // decide whether the user can see/choose the client scope.
    mocks.syncOn = false;
    twoClients();
    mocks.records.mockResolvedValue([recordOn("C:/CN")]);
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await mountPane();
    expect(paneActions(view)).toHaveLength(2);
    await click(hintedButton(view, "resources.installAllClientsHint")!);
    // Still rolls out to the missing applicable client (the active EU root).
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    expect(mocks.catalogInstall.mock.calls[0][1]).toBe("C:/EU");
  });

  it("names the rollout UPDATE when only versions are stale", async () => {
    twoClients();
    // Both clients carry a record; the CN one is on the older version.
    mocks.records.mockResolvedValue([recordOn("C:/EU"), recordOn("C:/CN", "0")]);
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await mountPane();
    // missing == 0 → the all-clients action is an update; the active root is
    // current → its action is a reinstall.
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.updateAllClients");
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.reinstallThisClient");
    // The update-only rollout speaks the UPDATE hint (stale count), not the
    // install hint whose sentence asks where the mod is missing.
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.updateAllClientsHint", {
      count: 1,
    });
    expect(vi.mocked(t)).not.toHaveBeenCalledWith(
      "resources.installAllClientsHint",
      expect.anything(),
    );
    // In the UPDATE state the all-clients action carries the update hint —
    // the hint is the button's test id (the t mock echoes keys).
    await click(hintedButton(view, "resources.updateAllClientsHint")!);
    // Only the stale CN client is rolled forward.
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    expect(mocks.catalogInstall.mock.calls[0][1]).toBe("C:/CN");
  });

  it("keeps the single button when every client already runs the current version", async () => {
    twoClients();
    mocks.records.mockResolvedValue([recordOn("C:/EU"), recordOn("C:/CN")]);
    const view = await mountPane();
    expect(paneActions(view)).toHaveLength(1);
    expect(hintedButton(view, "resources.installAllClientsHint")).toBeUndefined();
    expect(hintedButton(view, "resources.installThisClientHint")).toBeUndefined();
    expect(vi.mocked(t)).not.toHaveBeenCalledWith("resources.installAllClients");
    expect(vi.mocked(t)).not.toHaveBeenCalledWith("resources.installThisClient");
    // Today's single-button shape: one primary action with no scope hint.
    expect(paneActions(view)[0].vm.$attrs).toMatchObject({ variant: "primary" });
    expect((paneActions(view)[0].vm.$attrs as Record<string, unknown>)["data-hint"]).toBeUndefined();
  });

  it("keeps the single install button on a single-client machine", async () => {
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [{ kind: "steam", realm: "eu", path: "C:/EU" }];
    mocks.records.mockResolvedValue([]);
    const view = await mountPane();
    expect(paneActions(view)).toHaveLength(1);
    // No scope split on a single-client machine — the lone install button
    // keeps its today's-label chain (its slot text is not evaluated by the
    // stubbed HkButton, so absence of the scope keys is the contract here).
    expect(vi.mocked(t)).not.toHaveBeenCalledWith("resources.installThisClient");
    expect(vi.mocked(t)).not.toHaveBeenCalledWith("resources.installAllClients");
  });

  it("does nothing when a ledger refresh made every client current before the click", async () => {
    twoClients();
    // Partial at render time: the CN client is current, the active EU one
    // is missing.
    mocks.records.mockResolvedValue([recordOn("C:/CN")]);
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await mountPane();
    // Hold the all-clients action while the pane still shows the partial
    // state, then let a concurrent install land on the active root: its
    // post-install ledger reload makes BOTH clients current.
    const allClick = (
      hintedButton(view, "resources.installAllClientsHint")!.vm.$attrs as {
        onClick: () => void;
      }
    ).onClick;
    mocks.records.mockResolvedValue([recordOn("C:/EU"), recordOn("C:/CN")]);
    await click(hintedButton(view, "resources.installThisClientHint")!);
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    mocks.catalogInstall.mockClear();
    // The stale all-clients action has nothing left to roll out: it must
    // NOT fall through to the single-root branch and reinstall the (now
    // current) active root — the opposite of what the button asked.
    allClick();
    await flushPromises();
    expect(mocks.catalogInstall).not.toHaveBeenCalled();
  });

  it("rolls out to the other client while the active client is running", async () => {
    twoClients();
    // Active EU is current AND running; the CN client is the missing one.
    mocks.records.mockResolvedValue([recordOn("C:/EU")]);
    mocks.gameProcesses = [
      { running: true, matchedInstall: { kind: "steam", realm: "eu", path: "C:/EU" } },
    ];
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await mountPane();
    await click(hintedButton(view, "resources.installAllClientsHint")!);
    // The active-root running gate no longer aborts the rollout: the fan-out
    // serves the idle CN client and never writes the running one.
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    expect(mocks.catalogInstall).toHaveBeenCalledWith(
      "mod-x", "C:/CN", undefined, true, true,
    );
    expect(mocks.catalogInstall.mock.calls.map((c) => c[1])).not.toContain("C:/EU");
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("never fans the all-clients action out to a realm-unsupported client", async () => {
    // Entry exclusive to eu+cn: the Lesta (ru) client is unsupported, so the
    // rollout filter must never hand it an install RPC (the same realm rule
    // the sync fan-out skips by).
    mocks.config.activeInstall = { kind: "steam", realm: "eu", path: "C:/EU" };
    mocks.config.installs = [
      { kind: "steam", realm: "eu", path: "C:/EU" },
      { kind: "cn360", realm: "cn", path: "C:/CN" },
      { kind: "lesta", path: "C:/RU" },
    ];
    mocks.records.mockResolvedValue([recordOn("C:/EU")]);
    mocks.catalogInstall.mockResolvedValue({
      name: "Mod X", binVersion: "1", wroteFiles: 1, warnings: [],
    });
    const view = await mountPane(["eu", "cn"]);
    await click(hintedButton(view, "resources.installAllClientsHint")!);
    expect(mocks.catalogInstall).toHaveBeenCalledTimes(1);
    expect(mocks.catalogInstall).toHaveBeenCalledWith(
      "mod-x", "C:/CN", undefined, true, true,
    );
    expect(mocks.catalogInstall.mock.calls.map((c) => c[1])).not.toContain("C:/RU");
  });

  it("speaks the save-&-reinstall voice on BOTH scope buttons when the scheme drifted", async () => {
    twoClients();
    // The active EU client carries the record on the INSTALLED scheme; the
    // pane's scheme switch then moves away from it → preset drift.
    mocks.catalog.mockResolvedValue({
      mods: [
        {
          ...catEntry(),
          presets: [
            { id: "classic", nameZh: "经典", nameEn: "Classic", packages: [] },
            { id: "sasagcy", nameZh: "Sasagcy", nameEn: "Sasagcy", packages: [] },
          ],
        },
      ],
      sourceVersion: "test",
      fetchedAt: "",
    });
    mocks.records.mockResolvedValue([{ ...recordOn("C:/EU"), preset: "sasagcy" }]);
    const view = shallowMount(ResourcesView, {
      global: {
        stubs: { HkMasterDetail: false, HkScrollContainer: false, LoadingNote: false, AppTag: false, HkTag: false },
      },
    });
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    // The scheme tabs start on the installed scheme; switching drifts.
    const presetTabs = view
      .findAllComponents({ name: "HkTabs" })
      .find((c) =>
        (c.props("tabs") as { key: string }[] | undefined)?.some(
          (tab) => tab.key === "sasagcy",
        ),
      )!;
    expect(presetTabs.props("modelValue")).toBe("sasagcy");
    presetTabs.vm.$emit("update:modelValue", "classic");
    await flushPromises();
    // The this-client label names the drift action, and BOTH scopes carry
    // the warning class (the all-clients action writes that same scheme).
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.presetApplyReinstall");
    const warnClass = (hint: string) =>
      (hintedButton(view, hint)!.vm.$attrs as Record<string, unknown>).class;
    expect(warnClass("resources.installAllClientsHint")).toContain(
      "mod-detail__action-warn",
    );
    expect(warnClass("resources.installThisClientHint")).toContain(
      "mod-detail__action-warn",
    );
  });
});

describe("catalog staged payload previews", () => {
  /** Mount one catalog entry's detail pane (single row, clicked open).
   *  The staged family lives in the beautify big category — the strip
   *  switches before the row click (battle keeps the function default). */
  const mountStagedEntry = async (
    entry: Record<string, unknown>,
    bigCat: "function" | "beautify" = "beautify",
  ) => {
    mocks.catalog.mockResolvedValue({
      mods: [{
        id: "staged-a", version: "1", nameEn: "Staged", game: "*",
        title: "Staged", nameZh: "", description: "", authors: [],
        packages: [{ name: "a.zip", sha256: "ab", size: 2048 }],
        i18n: {}, aliases: [],
        ...entry,
      }],
      sourceVersion: "test",
      fetchedAt: "",
    });
    const view = await shallowMount(ResourcesView, {
      global: { stubs: { HkMasterDetail: false, HkScrollContainer: false, AppTag: false, HkTag: false } },
    });
    await flushPromises();
    view
      .findAllComponents({ name: "HkTabs" })
      .find((tabs) => tabs.props("modelValue") === "function")!
      .vm.$emit("update:modelValue", bigCat);
    await flushPromises();
    await view.findAll(".mod-row")[0].trigger("click");
    await flushPromises();
    return view;
  };
  /** The section's CTA — the mocked HkButton carrying the size hint (the
   *  t mock echoes keys, so the hint doubles as the button's test id). */
  const stageCta = (view: VueWrapper) =>
    view
      .findAllComponents({ name: "HkButton" })
      .find((b) => (b.vm.$attrs as Record<string, unknown>)["data-hint"] === "resources.fileListPreviewSize");
  const hasCta = (view: VueWrapper) => stageCta(view) !== undefined;

  it("gates a voice entry's staged preview behind the download CTA", async () => {
    mocks.catalogList.mockRejectedValue(new Error("not staged"));
    const pending = deferred<unknown[]>();
    mocks.catalogStage.mockReturnValueOnce(pending.promise);
    const view = await mountStagedEntry({ id: "voice-a", category: "voice" });
    // The selection probe classified the entry as staged-absent — the
    // probe now carries the entry's active scheme for the backend gate.
    expect(mocks.catalogList).toHaveBeenCalledExactlyOnceWith("voice-a", "");
    const cta = stageCta(view);
    expect(cta, "the CTA is the pane action carrying the size hint").toBeTruthy();
    // Staging shows the building note before the answer lands.
    (cta!.vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
    expect(mocks.catalogStage).toHaveBeenCalledExactlyOnceWith("voice-a", "");
    expect(
      view.findAll(".mod-detail__hint").some((p) => p.text() === "resources.fileListBuilding"),
    ).toBe(true);
    pending.resolve([
      { rel: "banks/mods/MyBank/line.wem", size: 10, kind: "audio", ext: "wem", playable: true },
    ]);
    await flushPromises();
    // Ready flips the section onto the shared catalog-source preview —
    // the voice list, not the gallery.
    const preview = view.findComponent({ name: "AssetPreview" });
    expect(preview.exists()).toBe(true);
    expect(preview.props("source")).toBe("catalog");
    expect(preview.props("catalogModId")).toBe("voice-a");
    expect(preview.props("catalogPreset")).toBe("");
    expect(preview.props("mode")).toBe("audio");
  });

  it("stages a ui entry to the image gallery and skips the CTA when staged", async () => {
    mocks.catalogList.mockResolvedValue([
      { rel: "gui/ribbon.png", size: 10, kind: "image", ext: "png", playable: false },
    ]);
    const view = await mountStagedEntry({ id: "ui-a", category: "ui" });
    // The probe found the payload staged → the gallery mounts with no CTA.
    const preview = view.findComponent({ name: "AssetPreview" });
    expect(preview.exists()).toBe(true);
    expect(preview.props("source")).toBe("catalog");
    expect(preview.props("catalogModId")).toBe("ui-a");
    expect(preview.props("catalogPreset")).toBe("");
    expect(preview.props("mode")).toBe("image");
    expect(hasCta(view)).toBe(false);
    expect(mocks.catalogStage).not.toHaveBeenCalled();
  });

  it("leaves battle and video entries without a staging section", async () => {
    const battle = await mountStagedEntry(
      { id: "battle-a", category: "battle" },
      "function",
    );
    expect(mocks.catalogList).not.toHaveBeenCalled();
    expect(battle.findComponent({ name: "AssetPreview" }).exists()).toBe(false);
    expect(battle.findComponent({ name: "CatalogPreviewMedia" }).exists()).toBe(false);
    expect(hasCta(battle)).toBe(false);

    // A video entry keeps the play-gated standard clip, still no staging.
    const video = await mountStagedEntry({
      id: "video-a", category: "video",
      previewVideo: "https://hub.example/clip.mp4",
    });
    expect(mocks.catalogList).not.toHaveBeenCalled();
    expect(video.findComponent({ name: "CatalogPreviewMedia" }).exists()).toBe(true);
    expect(video.findComponent({ name: "AssetPreview" }).exists()).toBe(false);
    expect(hasCta(video)).toBe(false);
  });

  it("shows the error card with the CTA again when staging fails, then recovers", async () => {
    mocks.catalogList.mockRejectedValue(new Error("not staged"));
    mocks.catalogStage
      .mockRejectedValueOnce(new Error("mirror 503"))
      .mockResolvedValueOnce([
        { rel: "gui/ribbon.png", size: 10, kind: "image", ext: "png", playable: false },
      ]);
    const view = await mountStagedEntry({ id: "skin-a", category: "skin" });
    const cta = () => stageCta(view)!;
    (cta().vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
    // The failure parks the section on the standard error card — the raw
    // backend message rides the card — and the CTA seats again for retry.
    const card = view.findComponent({ name: "ErrorCard" });
    expect(card.exists()).toBe(true);
    expect(card.props("error")).toBe("mirror 503");
    expect(hasCta(view), "the CTA returns beside the error card").toBe(true);
    // The retry (the same CTA) succeeds → the gallery mounts, card gone.
    (cta().vm.$attrs as { onClick: () => void }).onClick();
    await flushPromises();
    expect(mocks.catalogStage).toHaveBeenCalledTimes(2);
    expect(view.findComponent({ name: "ErrorCard" }).exists()).toBe(false);
    expect(view.findComponent({ name: "AssetPreview" }).props("mode")).toBe("image");
  });

  it("flips a staged entry back to the CTA on a scheme switch", async () => {
    // The staged marker carries the "classic" scheme: the probe answers
    // per scheme, so switching to the other scheme lands on the mismatch
    // error (idle) and the CTA — no state beyond the map needed.
    mocks.catalogList.mockImplementation(
      (_id: string, preset: string | null | undefined) =>
        (preset ?? "") === "classic"
          ? Promise.resolve([
              { rel: "gui/ribbon.png", size: 10, kind: "image", ext: "png", playable: false },
            ])
          : Promise.reject(new Error("staged for another scheme")),
    );
    mocks.catalogStage.mockResolvedValue([]);
    const view = await mountStagedEntry({
      id: "ui-b", category: "ui",
      presets: [
        { id: "classic", nameZh: "", nameEn: "Classic", packages: [] },
        { id: "alt", nameZh: "", nameEn: "Alt", packages: [] },
      ],
    });
    // Opened on the default (first) scheme: staged → gallery, no CTA.
    const preview = () => view.findComponent({ name: "AssetPreview" });
    expect(preview().exists()).toBe(true);
    expect(preview().props("catalogPreset")).toBe("classic");
    expect(hasCta(view)).toBe(false);
    // Switch schemes → the probe re-answers "not staged for alt" → CTA.
    const presetTabs = () =>
      view
        .findAllComponents({ name: "HkTabs" })
        .find((c) =>
          (c.props("tabs") as { key: string }[] | undefined)?.some(
            (tab) => tab.key === "alt",
          ),
        )!;
    presetTabs().vm.$emit("update:modelValue", "alt");
    await flushPromises();
    expect(mocks.catalogList).toHaveBeenLastCalledWith("ui-b", "alt");
    expect(preview().exists()).toBe(false);
    expect(hasCta(view), "the CTA returns for the unstaged scheme").toBe(true);
    // Back to the staged scheme → ready again with no second download.
    presetTabs().vm.$emit("update:modelValue", "classic");
    await flushPromises();
    expect(preview().exists()).toBe(true);
    expect(preview().props("catalogPreset")).toBe("classic");
    expect(mocks.catalogStage).not.toHaveBeenCalled();
  });

  it("re-probes the open entry when the catalog index refreshes", async () => {
    mocks.catalogList.mockResolvedValue([
      { rel: "gui/ribbon.png", size: 10, kind: "image", ext: "png", playable: false },
    ]);
    const view = await mountStagedEntry({ id: "ui-c", category: "ui" });
    expect(view.findComponent({ name: "AssetPreview" }).exists()).toBe(true);
    const callCount = mocks.catalogList.mock.calls.length;
    // The header refresh icon is RETIRED (the page-chrome ruling): the
    // index refresh now arrives from the view's visibility-aware polling
    // lane. Fire that lane's tick by hand — it is the only remaining path
    // to a forced catalog reload — and pin that the reload still
    // invalidates the staged map and re-probes the OPEN entry so the pane
    // keeps telling the truth.
    mocks.poller.tick();
    await flushPromises();
    expect(mocks.catalog).toHaveBeenCalledWith(true);
    expect(mocks.catalogList.mock.calls.length).toBeGreaterThan(callCount);
    expect(mocks.catalogList).toHaveBeenLastCalledWith("ui-c", "");
    expect(view.findComponent({ name: "AssetPreview" }).exists()).toBe(true);
  });

  it("the polling lane runs the retired button's WHOLE refresh, layer stack included", async () => {
    // `hub.refresh()` has two halves: the source reload AND — on the
    // installed beautify view — the layered stack's order/winning counts. A
    // lane that retypes the two source branches instead of calling the same
    // entry point silently drops the second half, so this spec asserts the
    // stack read happens on the lane's tick.
    const view = await mountInstalled();
    // Land on the layered (beautify) big category.
    view
      .findAllComponents({ name: "HkTabs" })
      .filter((tabs) => !tabs.props("block"))
      .find((tabs) => Array.isArray(tabs.props("tabs")) && (tabs.props("tabs") as { key: string }[]).some((t) => t.key === "beautify"))!
      .vm.$emit("update:modelValue", "beautify");
    await flushPromises();

    const stackCallsBefore = mocks.layerStack.mock.calls.length;
    mocks.poller.tick();
    await flushPromises();

    // The lane did BOTH: re-read the tree and the layered stack.
    expect(mocks.scan.mock.calls.length).toBeGreaterThan(0);
    expect(
      mocks.layerStack.mock.calls.length,
      "the lane refreshed the layered stack too (hub.refresh()'s second half)",
    ).toBeGreaterThan(stackCallsBefore);
  });

  it("mounts exactly one tool icon in the row — the refresh/rescan one is gone", async () => {
    // The retired button was an ICON control between the search combo and
    // the import trigger, so the row's shape is what pins it: a hint string
    // proves nothing once the control itself is removed (and a mutant that
    // re-adds the icon under a different hint would sail past a name check).
    const installed = await mountInstalled();
    const row = installed.find(".resources-view__row");
    expect(row.exists(), "the tool row renders").toBe(true);
    const icons = row.findAllComponents({ name: "HkIconButton" });
    expect(icons).toHaveLength(1);
    // …and the survivor is the import wizard's own trigger, not a re-homed
    // refresh: the row was not emptied, only the refresh/rescan icon left.
    expect((icons[0].vm.$attrs as Record<string, unknown>)["data-hint"]).toBe(
      "resources.importWizard.title",
    );
    // Nothing anywhere in the view still names the retired affordances.
    const allHints = installed
      .findAllComponents({ name: "HkIconButton" })
      .map((b) => (b.vm.$attrs as Record<string, unknown>)["data-hint"]);
    expect(allHints).not.toContain("resources.refresh");
    expect(allHints).not.toContain("resources.scan");
    // The lane is what keeps the list current: the view registers exactly
    // one, on the family period, over the active source.
    expect(mocks.poller.calls).toHaveLength(1);
    expect(mocks.poller.calls[0].intervalMs).toBe(30_000);
  });

  it("parks the lane while a mod operation owns the tree", async () => {
    // The gate is load bearing, so pinning "a source exists" is not enough:
    // it must OPEN at rest and CLOSE while an operation writes files. A
    // `visible: () => true` regression has to fail here.
    mocks.stale.mockResolvedValue([{ binVersion: "1", mods: ["Test mod"], fileCount: 1 }]);
    // The real MigrationPlan shape: the wizard's review step reads these
    // buckets, and one decide row is what keeps its Start action enabled.
    mocks.migrationPlan.mockResolvedValue({
      fromVersion: "1",
      toVersion: "2",
      duplicate: [],
      superseded: [],
      decide: [
        {
          path: "bin/1/res_mods/PnFMods/test/test.xml",
          relPath: "PnFMods/test/test.xml",
          name: "Test mod",
          kind: "script",
          sizeBytes: 1,
        },
      ],
    });
    // The migration pass stays in flight until this settles, which is what
    // keeps `migrating` true for the assertion below. It rides the EXECUTE
    // command, not the tree scan.
    const migrationRun = deferred<unknown>();
    mocks.migrationExecute.mockReturnValue(migrationRun.promise);

    const view = await mountInstalled();
    const source = () => {
      const gate = mocks.poller.calls[mocks.poller.calls.length - 1].visible;
      return typeof gate === "function"
        ? (gate as () => boolean)
        : () => (gate as { value: boolean } | undefined)?.value === true;
    };
    expect(source()(), "idle → the lane may run").toBe(true);

    // Arm the wizard, then run it — the same HMenu entry the migration
    // specs use.
    view.findComponent({ name: "HMenu" }).vm.$emit("select", "migrate");
    await flushPromises();
    const wizard = view
      .findAllComponents({ name: "HkModal" })
      .find((m) => {
        const actions = m.props("footerActions") as { label?: string }[] | undefined;
        return (
          !!actions &&
          actions.length > 0 &&
          String(actions[0]?.label ?? "").startsWith("resources.migrate")
        );
      })!;
    expect(wizard, "the migration wizard opened").toBeTruthy();
    // The wizard opens on its SCAN step (the plan is not read yet); start
    // that pass, then the footer swaps to the review pair whose second
    // action is the real execute.
    const scanStart = wizard.props("footerActions")[1] as { onClick: () => void };
    expect(scanStart).toBeTruthy();
    scanStart.onClick();
    await flushPromises();
    await vi.waitFor(() => {
      expect(
        (wizard.props("footerActions") as { label?: string }[]).some((a) =>
          String(a.label ?? "").includes("migrateStart"),
        ),
        "the wizard reached its review step",
      ).toBe(true);
    });
    (wizard.props("footerActions") as { onClick: () => void }[])[1].onClick();
    await flushPromises();
    expect(mocks.migrationExecute, "the migration pass actually started").toHaveBeenCalled();

    expect(source()(), "a migration in flight parks the lane").toBe(false);

    migrationRun.resolve([]);
    await flushPromises();
  });
});
