/** The Mod Hub state machine (the Resources view minus rendering):
 *  installed-unit scans, the online catalog + records ledger, install /
 *  uninstall / toggle actions, safe mode and the ?mod / ?migrate deep
 *  links. The migration wizard's state lives in useMigrateWizard, which
 *  takes this composable's return value as its input. */
import { computed, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useToast } from "@celestia-island/hikari";

import {
  api,
  type BootInstallerInfo,
  type CatalogEntry,
  type CatalogProgress,
  type CatalogTag,
  type ForeignModUnit,
  type GameInstall,
  type InstalledMod,
  type LoaderHealthReport,
  type ModInstallRecord,
  type ModKind,
  type ModLayer,
  type PackagePlan,
  type PnfLoaderStatus,
  type StaleBinInfo,
  type TreeVersionInfo,
  type VersionBaselineInfo,
} from "@/api";
import {
  KIND_BIG,
  catBig,
  isCatalogCat,
  type BigCat,
  type CatalogCat,
} from "@/features/modhub/taxonomy";
import { listedEntries } from "@/features/modhub/catalogListed";
import { appliesToRealm, realmOfInstall } from "@/features/modhub/servers";
import {
  entryClientStateOf,
  entryClientStatusesOf,
} from "@/features/modhub/entryClients";
import {
  relationsByUnit,
  type UnitRelation,
} from "@/features/modhub/unitRelations";
import { requestModOpDisclaimer } from "@/features/modhub/ModOpDisclaimer";
import { useConfigStore } from "@/stores/config";
import { useGameStatusStore } from "@/stores/gameStatus";
import { useIngamePluginStore } from "@/stores/ingamePlugin";
import {
  failureDetail,
  usePluginUpdatesStore,
  type PluginItemOp,
} from "@/stores/pluginUpdates";
import { modSyncState, useModSyncStore } from "@/stores/modSync";
import { useStaleBinsStore } from "@/stores/staleBins";
import { t } from "@/i18n";
import { sameGamePath } from "@/utils/gamePath";
import { installFolderName, installLabelOf } from "@/utils/installLabel";
import { ipcErrorText } from "@/utils/refusalKey";
import {
  entryMatches,
  installedPresetOf,
  installerLabel,
  localized,
} from "./display";
import { useLayerStack } from "./useLayerStack";
import type { Selection, TextureComponent } from "./types";

/** One OTHER client's share of a "Sync all clients" reconcile plan:
 *  which applicable catalog mods it is missing (with the preset the
 *  active client's ledger record carries — a folded family's legacy
 *  record maps onto its scheme), and which of its catalog mods the
 *  active set does not carry (uninstall candidates by ledger-record id,
 *  realm-agnostic). */
export interface SyncAllClientPlan {
  install: GameInstall;
  label: string;
  installs: { entry: CatalogEntry; preset: string | null }[];
  uninstalls: { id: string; name: string }[];
}

/** The whole reconcile: per-other-client diffs plus the confirm
 *  dialog's totals. */
export interface SyncAllPlan {
  clients: SyncAllClientPlan[];
  totalInstalls: number;
  totalUninstalls: number;
}

/** Short label of a fan-out target client (kind · realm, falling back
 *  to the folder name when neither resolves). */
function syncLabelOf(install: GameInstall): string {
  return installLabelOf(install) || installFolderName(install.path);
}

/** Catalog categories whose payload previews read the staged cache (the
 *  online pane's material family). Video entries keep their play-gated
 *  standard clip; the function categories carry nothing worth staging. */
export const CATALOG_STAGED_CATS: CatalogCat[] = [
  "skin",
  "ui",
  "voice",
  "audio",
  "model",
];

/** Whether a catalog entry's pane carries a staged-payload preview section. */
export function isStagedPreviewCat(category: string): boolean {
  return (CATALOG_STAGED_CATS as string[]).includes(category);
}

/** One catalog entry's staged-payload preview state (the pane's
 *  CTA → staging → ready/error machine; "idle" = staged-absent). */
export type CatalogStagedState = {
  state: "idle" | "staging" | "ready" | "error";
  error?: string;
};

export function useModHub() {
  const config = useConfigStore();
  const toast = useToast();
  const route = useRoute();
  const router = useRouter();
  const staleStore = useStaleBinsStore();

  const source = ref<"online" | "installed">("online");
  // Chosen scheme of the catalog entry on the pane — "" = the entry's
  // default package list. Reset on every pane change (rows, folder flow,
  // delisted notice) so a stale choice never leaks across entries.
  const selectedPreset = ref("");
  const bigCat = ref<BigCat>("function");
  // Sub-division chip selections (multi-select, union semantics): an
  // EMPTY set shows everything, each clicked chip adds/removes its
  // bucket. No "all" pseudo-chip — clearing the selection is the all
  // view, which is why these reset wholesale on a big-category switch.
  const catalogCats = ref(new Set<CatalogCat>());
  const kindFilters = ref(new Set<ModKind>());
  const selection = ref<Selection | null>(null);

  const installed = ref<InstalledMod[]>([]);
  const foreignUnits = ref<ForeignModUnit[]>([]);
  const scanning = ref(false);

  const sourcePath = ref("");
  const analyzing = ref(false);
  const plan = ref<PackagePlan | null>(null);
  const planError = ref("");
  const installing = ref(false);
  const report = ref<{
    name: string;
    count: number;
    version: string;
    warnings: string[];
    mirrored: string[];
    /** Preview/screenshot junk files the installer skipped (0 = none). */
    pruned: number;
  } | null>(null);

  // ── Online catalog state ──
  const catalog = ref<CatalogEntry[]>([]);
  // Tag registry: ids on entries mean nothing without it — loaded once
  // per mount (the backend caches/refreshes its own copy).
  const tagTable = ref(new Map<string, CatalogTag>());
  const catalogSource = ref("");
  const catalogFetched = ref("");
  const catalogLoading = ref(false);
  const catalogError = ref("");
  const records = ref<ModInstallRecord[]>([]);
  // Ledger fetch in flight — gates the "Sync all clients" menu entry,
  // which needs a fresh records read to plan per-client work.
  const recordsLoading = ref(false);
  // Per-mod download-progress map (Vue instruments collection mutations,
  // so `.set`/`.delete` re-render). Only the mods currently being
  // processed appear here — every other row stays fully clickable while
  // one download runs, and parallel installs each track their own state.
  // Busy state itself is NOT local: the rows read the pluginUpdates
  // store's SHARED per-item table (the `busy` alias below), so the
  // sidebar's batch pass and the live page's probe card disable the
  // same items here, and an install started here shows up on them.
  const progresses = ref(new Map<string, CatalogProgress>());
  const confirmTarget = ref<CatalogEntry | null>(null);

  // Installed-unit actions: relPath → "toggle" | "uninstall".
  const unitBusy = ref(new Map<string, "toggle" | "uninstall">());
  const unitTarget = ref<InstalledMod | null>(null);
  // ModStation uninstall target — its trees live outside res_mods, so
  // they uninstall through their own command instead of unit_ops.
  const foreignTarget = ref<ForeignModUnit | null>(null);
  // Layered pack uninstall target — resolves through the ledger record (a
  // catalog install) or the matching installed unit (a local one).
  const layerUninstallTarget = ref<ModLayer | null>(null);
  const layerUninstallBusy = ref(false);

  // Stale-bin migration: older `bin/<version>/res_mods` leftovers the
  // game stopped loading after an update — surfaced so they can be moved
  // into the current version instead of lingering as dead weight.
  const staleBins = ref<StaleBinInfo[]>([]);
  /** Whether the LIVE tree predates the client it feeds (a game update
   *  landed over an installed tree). Advisory: it names the override
   *  files whose staleness breaks rendering and offers a one-click
   *  disable; it never blocks or deletes on its own. */
  const treeVersion = ref<TreeVersionInfo | null>(null);
  // The version baseline (the Rust mod_hub baseline module): which
  // bin the hub manages vs. which one the client loads, plus the
  // candidate list the ⋯ menu's picker renders. The switch flow asks for
  // confirmation in the view (baselineAsk), the action lives here.
  const versionBaseline = ref<VersionBaselineInfo | null>(null);
  const baselineAsk = ref<string | null>(null);
  const baselineBusy = ref(false);
  // ModAPI marker health — PnF content with a missing marker is the
  // "everything silently dead" shape (banner + one-click heal).
  const loaderStatus = ref<PnfLoaderStatus | null>(null);
  const restoringLoader = ref(false);
  // Loader/runtime mod health — the last python.log sessions' verdicts
  // (signature refusals, the shared TTaro framework's missing data,
  // dependency-disabled mods). Informational only: no auto-repair rides
  // this surface.
  const loaderHealth = ref<LoaderHealthReport | null>(null);
  // The boot re-installer (PnFMods/ModsInstaller_*) — Aslain's re-applier
  // that re-writes its descriptor XMLs at every game start, undoing WoWSP
  // rewrites of the shared trees. Detected with the same scan pass; the
  // strip's DISARM action owns its busy flag.
  const bootInstaller = ref<BootInstallerInfo | null>(null);
  const disarmBusy = ref(false);
  // `migrating` means "the wizard's execute step is in flight"; the ⋯ menu
  // entry and the stale banner button both disable on it. (Owned by the
  // wizard composable — see useMigrateWizard.)
  // Set by the sidebar prompt's deep link (?migrate=1) on mount; the
  // first completed scan consumes it by opening the wizard.
  let autoMigrateArmed = false;
  /** The wizard opener is bound by the view AFTER useMigrateWizard is
   *  created (scan runs only after setup completes, so the binding is
   *  always in place before the armed deep link can consume it). */
  let openMigrateWizard: (() => void) | null = null;
  function bindMigrateWizard(open: () => void) {
    openMigrateWizard = open;
  }

  // ── Migration wizard state (plan → review → executing → done) ──
  // lives in useMigrateWizard (it receives this composable's return).

  // Safe mode: the whole current res_mods is quarantined under a
  // `.wowsp-disabled` rename — one click to test the game with every
  // res_mods mod bypassed (the fastest crash bisect), one click to bring
  // everything back.
  const safeMode = ref(false);
  // ── Multi-client sync (统一多客户端管理) ────────────────────────────
  // The mode preference lives in stores/modSync (default ON). While ON
  // and more than one install is detected, catalog install/uninstall fan
  // out to EVERY client (the active one first, realm-filtered); while
  // OFF everything behaves single-client and the page shows the
  // "managing individually" banner.
  const modSync = useModSyncStore();
  /** The "Sync all clients" reconcile: the plan awaiting its confirm
   *  dialog (null = closed), and its execute-in-flight flag. */
  const syncAllAsk = ref<SyncAllPlan | null>(null);
  const syncAllBusy = ref(false);
  const safeModeAsk = ref<"on" | "off" | null>(null);
  const safeModeBusy = ref(false);
  // The nuclear reset: purge EVERY mod, then reinstall only the units our
  // own ledger records. Two-step like safe mode (confirm dialog first).
  // "simple" = ours-only confirm, "choice" = two-scope dialog (only when a
  // third-party installer's units are on disk).
  const purgeAsk = ref<"simple" | "choice" | null>(null);
  const purgeBusy = ref(false);

  // Header overflow menu (the ⋯ button): tool entries that used to be
  // free-floating banners — safe mode both ways, the migration wizard.
  const toolsOpen = ref(false);
  const toolsAnchor = ref<HTMLElement | null>(null);

  const gameStatus = useGameStatusStore();
  const pluginUpdates = usePluginUpdatesStore();
  // The catalog rows' busy state = the pluginUpdates store's shared
  // per-item table (probe + mod ids → op in flight). One map across
  // every update surface: a sidebar batch pass or a live-page probe op
  // disables its item here, and these rows' own installs register in
  // the same table so the other surfaces disable too. The multi-client
  // fan-outs / reconcile hold their mod ids here TOO (fanOutBusy): the
  // shared table has gaps between per-target RPCs, and a row must stay
  // disabled for the whole fan-out, not flicker clickable between
  // clients. Markers are ADD/DELETE per mod id (never a wholesale
  // replacement): a row fan-out running while the reconcile holds its
  // own markers must not clobber them, or that run's rows would flicker
  // clickable mid-flight (the shared table's single-flight still blocks
  // the duplicate RPC — the merge only keeps the UI honest).
  const fanOutBusy = ref(new Map<string, PluginItemOp>());
  const busy = computed<Map<string, PluginItemOp>>(() => {
    if (fanOutBusy.value.size === 0) return pluginUpdates.itemBusy;
    const merged = new Map(pluginUpdates.itemBusy);
    for (const [id, op] of fanOutBusy.value) {
      if (!merged.has(id)) merged.set(id, op);
    }
    return merged;
  });
  // The install every mod operation targets: the user's selection, with
  // the RUNNING client's folder as the fallback (same order the ship
  // detail uses) so the page keeps working when no selection is present.
  const gameRoot = computed(
    () => config.activeInstall?.path ?? gameStatus.process.matchedInstall?.path ?? "",
  );

  // ── Layered resource packs (美化定制分层) ────────────────────────────
  // The swimlane's stack state lives in its own composable; this module
  // keeps the catalog/installed pairing and the pane selection. The stack
  // loads lazily when the layered view is actually on screen (installed +
  // beautify) and reloads after catalog installs/uninstalls.
  const layerStack = useLayerStack(gameRoot);
  watch(
    [source, bigCat],
    () => {
      if (source.value === "installed" && bigCat.value === "beautify") {
        void layerStack.refresh();
      }
    },
    { immediate: true },
  );

  // ── Catalog staged payload previews (online material entries) ────────
  // The catalog pane previews a material entry's payload (skins, UI
  // reskins, voice packs, models) from the staged cache BEFORE any
  // install: the packages download into the app's preview cache on an
  // explicit CTA, then AssetPreview's "catalog" source reads the SAME
  // preview facility the installed/layer panes use. Per-entry state lives
  // in one map (Vue instruments the mutations) so the pane keeps it
  // across re-renders.
  const catalogStaged = ref(new Map<string, CatalogStagedState>());

  /** Cheap staged-presence probe: the listing resolves when the payload
   *  is staged FOR THE ENTRY'S ACTIVE SCHEME, errors when it is not
   *  (unstaged, or staged for another scheme — the backend compares the
   *  marker), so a scheme switch alone flips the pane between the payload
   *  and the download CTA. A staging run in flight is never clobbered. */
  async function probeCatalogStaged(entry: CatalogEntry) {
    if (catalogStaged.value.get(entry.id)?.state === "staging") return;
    try {
      await api.modCatalogListAssets(entry.id, activePreset(entry));
      catalogStaged.value.set(entry.id, { state: "ready" });
    } catch {
      catalogStaged.value.set(entry.id, { state: "idle" });
    }
  }

  /** The CTA action: download + merge the entry's packages into the
   *  staged cache (progress rides the shared download bus under
   *  `preview:<id>`, like the file-list window's pass), then flip to
   *  ready. A failure parks the entry on "error" with the raw message —
   *  the pane shows the standard error card and offers the CTA again. */
  async function stageCatalogAssets(entry: CatalogEntry) {
    if (catalogStaged.value.get(entry.id)?.state === "staging") return;
    catalogStaged.value.set(entry.id, { state: "staging" });
    try {
      await api.modCatalogStageAssets(entry.id, activePreset(entry));
      catalogStaged.value.set(entry.id, { state: "ready" });
    } catch (e) {
      catalogStaged.value.set(entry.id, {
        state: "error",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /** A refreshed index invalidates the whole map — entries may have
   *  swapped payloads, presets or left the index — and the open material
   *  entry re-probes at once so its pane keeps telling the truth. */
  function invalidateCatalogStaged() {
    catalogStaged.value = new Map();
    const sel = selection.value;
    if (sel && sel.mode === "catalog" && isStagedPreviewCat(sel.entry.category)) {
      void probeCatalogStaged(sel.entry);
    }
  }

  // Selecting a material entry — or switching its scheme — probes the
  // staged cache, so an entry staged earlier opens straight at its
  // payload and a fresh one sits at the download CTA.
  watch([selection, selectedPreset], () => {
    const sel = selection.value;
    if (sel && sel.mode === "catalog" && isStagedPreviewCat(sel.entry.category)) {
      void probeCatalogStaged(sel.entry);
    }
  });

  // ── Known-mod relations of every installed unit (关联 mod) ─────────
  // Mods are not isolated directories: catch-all trees collect several
  // packs' files and the shared runtime components are written by every
  // dependent pack. One derivation serves both the list row's count tag
  // and the detail pane's association section, so the two surfaces can
  // never disagree.
  const unitRelations = computed<Map<string, UnitRelation[]>>(() =>
    relationsByUnit(
      installed.value,
      records.value,
      foreignUnits.value,
      catalog.value,
      gameRoot.value,
    ),
  );
  // The related-mod section's open state — expanded by default so the list
  // joins the pane body's scroll flow with the unit's own content, reset on
  // every pane change so a new selection always starts expanded.
  const relatedOpen = ref(true);
  // The record relation awaiting its remove confirmation. Foreign /
  // catalog rows do not land here: they reroute into the owning unit's
  // uninstall flow (see requestRelatedRemove).
  const relationTarget = ref<UnitRelation | null>(null);
  const relationBusy = ref(false);
  // relPath of the unit whose junk-clean pass is in flight.
  const junkCleaning = ref<string | null>(null);
  watch(selection, () => {
    relatedOpen.value = true;
  });

  let scanGeneration = 0;
  onBeforeUnmount(() => {
    scanGeneration++;
  });

  /** Mutating res_mods while THAT client is running tears half-loaded
   *  mods — the backend rejects it root-scoped; this pre-check mirrors
   *  the same rule (a different client running elsewhere must not block
   *  work on the selected install) and gives the localized message.
   *  Multi-instance: ANY running client whose folder matches the target
   *  blocks it — the watched instance alone is not the whole picture.
   *  When a running process's folder is unknown, stay conservative and
   *  block (the old blanket behavior). */
  function gameRunning(): boolean {
    const roots = gameStatus.processes
      .filter((p) => p.running)
      .map((p) => p.matchedInstall?.path ?? null);
    if (roots.length === 0) return false;
    // Unknown folder → stay conservative and block (the old blanket
    // behavior); otherwise only a root match on the target blocks.
    const targetsRunningClient =
      roots.some((r) => r == null) ||
      roots.some((r) => r != null && sameGamePath(gameRoot.value, r));
    if (targetsRunningClient) {
      toast.error(t("resources.gameRunningBlock"));
      return true;
    }
    return false;
  }

  /** Whether ANY running game process belongs to `root` — the same
   *  multi-instance rule as gameRunning, parameterized for the
   *  multi-client surfaces (the reconcile targets roots the active
   *  client's own check never covers) and SILENT: the reconcile records
   *  a skip warning naming the client instead of the block toast. A
   *  running process whose folder is unknown counts conservatively. */
  function clientRunning(root: string): boolean {
    const roots = gameStatus.processes
      .filter((p) => p.running)
      .map((p) => p.matchedInstall?.path ?? null);
    if (roots.length === 0) return false;
    return roots.some((r) => r == null || sameGamePath(root, r));
  }

  let detach: (() => void) | undefined;
  onMounted(() => {
    // One subscription on the shared download bus, filtered to mod
    // installs; the package counters ride the event's `detail`.
    detach = api.listenDownloadProgress?.((p) => {
      if (p.kind !== "mod-package") return;
      if (p.phase === "done") {
        progresses.value.delete(p.id);
      } else {
        const detail = p.detail ?? {};
        progresses.value.set(p.id, {
          id: p.id,
          phase: p.phase,
          package: detail.package ?? 0,
          packages: detail.packages ?? 0,
          received: p.received,
          total: p.total,
        });
      }
    });
  });
  onUnmounted(() => detach?.());

  async function loadCatalog(force: boolean) {
    if (catalogLoading.value) return;
    catalogLoading.value = true;
    // The last failure STAYS on screen while a retry flies. Clearing it up
    // front flipped every failure-aware surface back to its healthy shape for
    // the whole round-trip — with the 30 s poll that made the catalog error
    // card blink away every tick and re-expose the "pick a mod" half it
    // replaces (2026-12-26 field report).
    try {
      const index = await api.modCatalogRefresh(force);
      catalog.value = index.mods;
      catalogSource.value = index.sourceVersion;
      catalogFetched.value = index.fetchedAt;
      invalidateCatalogStaged();
      // Only a SUCCESS retires the failure (see the note on the attempt).
      catalogError.value = "";
    } catch (e) {
      catalogError.value = e instanceof Error ? e.message : String(e);
    } finally {
      catalogLoading.value = false;
    }
  }

  // Stale-while-revalidate swap: the backend's background revalidation
  // replaced the cached index — reload SILENTLY (no spinner flip; the
  // refresh now serves the new copy instantly, so this is one fast IPC).
  // The listener handshake is async (Promise<unlisten>); when the view
  // unmounts mid-handshake the resolved unlisten is released at once (the
  // crash store's epoch-guard shape), so a lost race never leaks the
  // listener onto a dead view.
  let offCatalogSwap: (() => void) | null = null;
  let catalogSwapDead = false;
  void (async () => {
    const off =
      (await api.listenCatalogUpdated?.(() => {
        void api
          .modCatalogRefresh(false)
          .then((index) => {
            catalog.value = index.mods;
            catalogSource.value = index.sourceVersion;
            catalogFetched.value = index.fetchedAt;
            invalidateCatalogStaged();
            // A success is a success: the background swap retires a stale
            // failure too, or the card would outlive the outage until the
            // next poll (up to 30 s) for no reason.
            catalogError.value = "";
          })
          .catch(() => {});
      })) ?? null;
    if (catalogSwapDead) {
      off?.();
      return;
    }
    offCatalogSwap = off;
  })().catch(() => {});
  onUnmounted(() => {
    catalogSwapDead = true;
    offCatalogSwap?.();
  });

  async function loadRecords() {
    if (recordsLoading.value) return;
    recordsLoading.value = true;
    try {
      records.value = await api.modHubRecords();
    } catch {
      records.value = [];
    } finally {
      recordsLoading.value = false;
    }
  }

  // The shared busy table draining to empty means an update pass on
  // ANOTHER surface (sidebar batch, live probe card) just finished —
  // this page's own ops reload the ledger themselves, but the rows'
  // up-to-date badges must follow a foreign pass too, so one ledger
  // reload rides the busy→idle transition.
  watch(
    () => pluginUpdates.itemBusy.size,
    (now, was) => {
      if ((was ?? 0) > 0 && now === 0) void loadRecords();
    },
  );

  // ── Deep link (?mod=<catalog id>): the settings' roster plugin button ──
  // lands here. The query is watched REACTIVELY: the settings surface is a
  // modal stacked on top of this view, so a click while /resources is
  // already active re-uses this component instance — a mount-time read of
  // route.query would never fire. The index may still be loading on a cold
  // visit, so the pending id survives until the catalog has (or clearly
  // never has) the row; filters reset so the row is visible in the list.
  const pendingDeepLink = ref("");
  watch(
    () => route.query.mod,
    (v) => {
      if (typeof v === "string" && v) pendingDeepLink.value = v;
    },
    { immediate: true },
  );

  // ── Deep link (?migrate=1): the sidebar's game-upgrade prompt ────────
  // Reactive for the same reason as ?mod= above — the sidebar outlives
  // this view, so a prompt click while /resources is already active must
  // re-fire here. The wizard needs scan results: a cold visit leaves the
  // flag armed for the first completed scan to consume, a warm click
  // (stale bins already on screen) opens right away. Either way the
  // query is stripped at once so a refresh never re-triggers it.
  watch(
    () => route.query.migrate,
    (v) => {
      if (v !== "1") return;
      autoMigrateArmed = true;
      void router.replace({ query: { ...route.query, migrate: undefined } });
      if (!scanning.value && staleBins.value.length > 0) {
        autoMigrateArmed = false;
        openMigrateWizard?.();
      }
    },
    { immediate: true },
  );
  /** A deep link that resolved to a DELISTED entry — the pane then says
   *  so instead of opening a detail (the entry stays in the index only
   *  for this explanation; lists and search never show it). */
  const delistedHit = ref<CatalogEntry | null>(null);
  let deepLinkForced = false;
  watch(catalog, (mods) => {
    const want = pendingDeepLink.value;
    if (!want || !mods.length) return;
    // A folded style family answers deep links to its legacy
    // one-entry-per-variant ids too (old links keep working).
    const hit = mods.find(
      (m) => m.id === want || m.supersedes?.[want] !== undefined,
    );
    if (!hit) {
      // A stale cached index predates the row — force one refresh before
      // giving up (offline / genuinely absent entries stop here).
      if (!deepLinkForced) {
        deepLinkForced = true;
        void loadCatalog(true);
      }
      return;
    }
    pendingDeepLink.value = "";
    // Land on the installed scheme (a legacy record's folded preset),
    // same as a sidebar row click.
    const deepRecord = recordOfEntry(hit);
    selectedPreset.value = deepRecord
      ? installedPresetOf(hit, deepRecord)
      : "";
    if (hit.delisted) {
      // Force-opened a withdrawn mod (closed discussion thread): explain
      // instead of opening the detail — there is nothing to install. An
      // open selection would mask the notice (the pane prefers it), so
      // the deep link takes over the pane.
      selection.value = null;
      delistedHit.value = hit;
      return;
    }
    delistedHit.value = null;
    source.value = "online";
    bigCat.value = catBig(hit.category);
    catalogCats.value = new Set();
    selection.value = { mode: "catalog", entry: hit };
  });

  /** The ledger is global: only records of THIS install (or legacy
   *  unstamped ones) describe what is installed here. */
  const recordOf = (id: string) =>
    records.value.find(
      (r) => r.id === id && (!r.gameRoot || r.gameRoot === gameRoot.value),
    );

  /** The ledger record backing a catalog entry ON ONE ROOT: its exact
   *  id, or — for a folded style family — a superseded one-entry-per-
   *  variant id (the record installed under `battle.panel.ttaro` backs
   *  `battle.panel`). Legacy unstamped records count for every root
   * (same rule as `recordOf`). Root-parametrized because the multi-
   * client sync ops resolve records per TARGET client, not just the
   * active one. */
  const recordOfEntryOn = (entry: CatalogEntry, root: string) =>
    records.value.find(
      (r) =>
        (r.id === entry.id || entry.supersedes?.[r.id] !== undefined) &&
        (!r.gameRoot || sameGamePath(r.gameRoot, root)),
    );

  /** The active root's record backing a catalog entry (see
   *  recordOfEntryOn). */
  const recordOfEntry = (entry: CatalogEntry) =>
    recordOfEntryOn(entry, gameRoot.value);

  /** The clients THIS entry is installed on (a record pairs per root) —
   *  the merged install badge's server list and the entry-clients
   *  window's per-client rows both read through here. */
  const installedClientsOf = (entry: CatalogEntry) =>
    config.installs.filter((i) => recordOfEntryOn(entry, i.path) !== undefined);

  /** Per-client install statuses over every configured client (the
   *  merged tag lists only the "installed" ones; the clients window and
   *  the upcoming per-client tooltip render the full vocabulary). */
  const entryClientStatuses = (entry: CatalogEntry) =>
    entryClientStatusesOf(entry, config.installs, recordOfEntryOn);

  /** The entry-clients window: every configured client with THIS entry's
   *  install state + the client's mod-tree footprint (opened by clicking
   *  the merged install/scope tag on the detail pane). */
  const entryClientsWindow = ref<{ open: boolean; entry: CatalogEntry | null }>({
    open: false,
    entry: null,
  });
  function openEntryClients(entry: CatalogEntry) {
    entryClientsWindow.value = { open: true, entry };
  }
  function closeEntryClients() {
    entryClientsWindow.value = { ...entryClientsWindow.value, open: false };
  }

  /** Installed units are keyed by their primary path (unique per unit). */
  const unitKey = (m: InstalledMod) => m.relPath;

  // ── Multi-client fan-out targets (统一多客户端管理的目标集) ─────────
  // SCOPE: only catalog INSTALL/UNINSTALL ops fan out. The installed-
  // scan unit ops (toggle / on-disk uninstall), purge-reinstall, safe
  // mode and stale-bin migration operate on ONE client's disk by nature
  // (they walk that client's res_mods tree and manifest) and stay
  // per-client — syncing them would mean reimplementing each as a batch
  // RPC for no user-facing gain.

  /** Every detected install, the ACTIVE client first, deduped by path.
   *  NOT gated on the sync toggle: the catalog pane's explicit
   *  "all clients" action has to work while the header switch is off —
   *  that is the whole point of the explicit per-client scope buttons. */
  const allClientTargets = computed<GameInstall[]>(() => {
    const ordered = [
      ...(config.activeInstall ? [config.activeInstall] : []),
      ...(config.installs ?? []),
    ];
    const out: GameInstall[] = [];
    for (const i of ordered) {
      if (i && !out.some((o) => sameGamePath(o.path, i.path))) out.push(i);
    }
    return out;
  });

  /** Fan-out targets while unified sync is on: the detected installs
   *  above. Fewer than two entries (single-client machines, or sync off)
   *  collapse to [] — callers then keep today's single-root behavior, so
   *  the toggle-driven fan-out only ever WIDENS an op, never changes it. */
  const syncTargets = computed<GameInstall[]>(() =>
    modSyncState.value ? allClientTargets.value : [],
  );

  /** The ACTIVE client install (the left-sidebar selection) — exposed
   *  for the banner's "Managing {client} individually" label. */
  const activeInstall = computed(() => config.activeInstall);

  /** How many distinct game clients the machine has — the sync toggle's
   *  and the banner's visibility (a single-client machine has nothing
   *  to fan out to, so neither surface exists). */
  const clientCount = computed(() => {
    const seen: GameInstall[] = [];
    for (const i of [
      ...(config.activeInstall ? [config.activeInstall] : []),
      ...(config.installs ?? []),
    ]) {
      if (i && !seen.some((o) => sameGamePath(o.path, i.path))) seen.push(i);
    }
    return seen.length;
  });

  /** The "managing individually" banner's condition: more than one
   *  client detected, unified sync OFF. */
  const syncIndividual = computed(
    () => !modSyncState.value && clientCount.value > 1,
  );

  /** One target client's fan-out outcome — the per-client rollup behind
   *  the ONE summary toast (the pluginUpdates batch-pass pattern). */
  interface SyncClientOutcome {
    label: string;
    ok: boolean;
    error?: string;
  }

  /** The quiet install notes (overwrite/divergence lines) of one install
   *  pass, deduped and pushed through hikari's NATIVE same-type fold:
   *  consecutive info pushes merge into one rotating slot with a count
   *  pill — one card, no flood (a per-line toast of its own flooded the
   *  corner on every TTaro-family install: a dozen shared-runtime lines
   *  × every fan-out client — user report 2026-11-01). The backend
   *  mirrors conflicts into warnings, so the dedupe also collapses that
   *  duplication. */
  function toastReportNotes(notes: string[]): void {
    for (const note of new Set(notes)) toast.info(note);
  }

  /** One catalog op fanned out across every target, SEQUENTIALLY (the
   *  shared busy table is single-flight per mod id). Realm rule: an
   *  INSTALL skips target clients the entry does not apply to
   *  (server-exclusive mods); an UNINSTALL never filters — removal is
   *  realm-agnostic cleanup of whatever copy sits on that client. The
   *  per-mod progress UX keeps working (progress events key by mod id
   * across roots), and ONE summary toast lands at the end: all good →
   *  success with the client count, mixed → warning with the capped
   *  failure fold, nothing landed → error. */

  async function fanOutMod(
    entry: CatalogEntry,
    op: "install" | "uninstall",
    preset?: string,
    /** Explicit target list. Defaults to the sync-toggle fan-out; the
     *  catalog pane's explicit all-clients scope passes its own set (that
     *  scope is deliberately NOT gated on the toggle). */
    targets: GameInstall[] = syncTargets.value,
  ): Promise<void> {
    const outcomes: SyncClientOutcome[] = [];
    const failures: string[] = [];
    // Quiet notes across EVERY target root, deduped, one card at the end.
    const notes: string[] = [];
    // Preview/screenshot junk every target's installer skipped — one quiet
    // note for the whole fan-out (pruning is per-client, the total is not).
    let prunedTotal = 0;
    for (const target of targets) {
      const label = syncLabelOf(target);
      if (op === "install" && !appliesToRealm(entry, realmOfInstall(target))) {
        // Server-exclusive on this client — skip by rule, say so quietly.
        toast.info(
          t("resources.sync.skippedByRule", {
            mod: localized(entry).name || entry.nameEn,
            client: label,
          }),
        );
        continue;
      }
      // A running target client can't take writes (the backend refuses
      // them root-scoped) — skip it up front with the reconcile's quiet
      // warning instead of a per-target failure line in the summary.
      // (The active root was already blocked wholesale by gameRunning()
      // before the fan-out started, so this only fires for other
      // clients.)
      if (clientRunning(target.path)) {
        toast.warning(t("resources.sync.skippedRunning", { names: label }));
        continue;
      }
      try {
        if (op === "install") {
          // Fan-out gates: this CLIENT was chosen by the fan-out, the user
          // picked only the active root. A confident VERSION-range mismatch
          // skips quietly (the pack is built for another game version), and
          // so does a package whose glue loads FONT assets the client does
          // not ship (a foreign-lineage client's own font family set). The
          // ACTIVE root keeps warn-and-proceed: the user pressed Install on
          // THAT client.
          const isActive = sameGamePath(target.path, gameRoot.value);
          const r = await pluginUpdates.runMod(
            entry.id,
            target.path,
            preset,
            "install",
            !isActive,
            !isActive,
          );
          if (r.skipped) {
            // Rule skip on a client the FAN-OUT chose: park it in the
            // shared memo exactly like the one-click batch does. runMod
            // cleared the memo row to allow this explicit attempt —
            // without re-parking, the badge would rise again at once for
            // a pack this client cannot run (user report 2026-11-20),
            // and only the NEXT batch pass would park it again.
            pluginUpdates.parkIncompatibleSkip(target.path, entry.id, entry.version, r.skipped);
            toast.info(
              t(
                r.skippedKind === "package"
                  ? "resources.sync.skippedIncompatible"
                  : "resources.sync.skippedByVersion",
                {
                  mod: localized(entry).name || entry.nameEn,
                  client: label,
                },
              ),
            );
            continue;
          }
          prunedTotal += r.prunedFiles ?? 0;
          for (const v of r.mirroredBins ?? []) {
            toast.info(t("resources.mirroredBins", { version: v }));
          }
          notes.push(...(r.conflicts ?? []));
          notes.push(...(r.warnings ?? []));
        } else {
          // Uninstall only where a record actually pairs — a target that
          // never installed the entry has nothing to remove, and a raw
          // uninstall RPC there would only surface backend "not
          // installed" noise as a false per-client failure. A folded
          // family's record may sit under a legacy variant id on this
          // particular client — uninstall THAT record, per target root.
          const record = recordOfEntryOn(entry, target.path);
          if (!record) continue;
          await pluginUpdates.runModUninstall(record.id, target.path);
        }
        outcomes.push({ label, ok: true });
      } catch (e) {
        const msg = ipcErrorText(e);
        outcomes.push({ label, ok: false, error: msg });
        failures.push(`${label}: ${msg}`);
      }
    }
    toastReportNotes(notes);
    if (prunedTotal > 0) {
      toast.info(t("resources.prunedPreviewFiles", { count: prunedTotal }));
    }
    const attempted = outcomes.length;
    const okCount = outcomes.filter((o) => o.ok).length;
    // Every target skipped by rule already spoke through its own toast —
    // no empty summary on top.
    if (attempted === 0) return;
    if (okCount === attempted) {
      toast.success(t("resources.sync.done", { count: okCount }));
    } else if (okCount > 0) {
      toast.warning(
        t("resources.sync.partial", {
          ok: okCount,
          count: attempted,
          details: failureDetail(failures),
        }),
      );
    } else {
      toast.error(
        t("resources.sync.failed", {
          count: attempted,
          details: failureDetail(failures),
        }),
      );
    }
  }

  /** The catalog install, with an EXPLICIT client scope:
   *  - "auto" — the header toggle's behavior: fan out only while unified
   *    sync is on; single-client machines keep the per-op toast.
   *  - "all" — the pane's 全客户端 action: every applicable client still
   *    MISSING the current version (clients already on it are skipped —
   *    the button finishes the rollout), never gated on the sync toggle.
   *  - "this" — the pane's 本客户端 action: the active root only. */
  async function installMod(
    entry: CatalogEntry,
    preset?: string,
    scope: "auto" | "this" | "all" = "auto",
  ) {
    if (!gameRoot.value || busy.value.has(entry.id) || safeModeBlocked()) {
      return;
    }
    // The ACTIVE-root running gate must not abort an ALL-CLIENTS rollout:
    // fanOutMod already skips each running TARGET client individually
    // (clientRunning) and speaks the reconcile's quiet warning, so the
    // action can still serve the other clients while this one runs. Every
    // other scope keeps the wholesale guard — a single-root write into a
    // running client is refused by the backend anyway.
    if (scope !== "all" && gameRunning()) return;
    // The op's target set. "auto" keeps the sync-toggle fan-out; "this"
    // is the active root alone (the single-root branch below); "all" is
    // the partial-state rollout, narrowed to clients whose entry state is
    // not current (realm-inapplicable ones never qualify — the same rule
    // the fan-out skips by).
    const statuses = scope === "all" ? entryClientStatuses(entry) : [];
    const targets =
      scope === "all"
        ? allClientTargets.value.filter((target) => {
            const state =
              statuses.find((s) => sameGamePath(s.install.path, target.path))
                ?.state ??
              // The active root can be the running client's fallback root,
              // which need not be one of the configured installs — derive
              // its state straight from the ledger + realm rule.
              entryClientStateOf(entry, target, recordOfEntryOn(entry, target.path));
            return state === "notInstalled" || state === "needsUpdate";
          })
        : scope === "this"
          ? []
          : syncTargets.value;
    // The all-clients button names a ROLLOUT, so an empty target set means
    // there is nothing left to do — a refresh may have made every client
    // current between the render and the click. Returning HERE (before the
    // disclaimer, the fan-out busy marker and the single-root branch) keeps
    // that stale click from REINSTALLING the active root, the opposite of
    // the button's ask. Other scopes never get here with an empty set
    // ("this" installs the active root; "auto" falls back to the single-root
    // path).
    if (scope === "all" && targets.length === 0) return;
    // A fan-out runs when the op spans several roots — and ALWAYS when
    // "all" picked exactly one NON-active client: the single-root branch
    // writes the ACTIVE root, which is not what the user asked for.
    const fanOut =
      scope === "all"
        ? targets.length > 1 ||
          (targets.length === 1 && !sameGamePath(targets[0].path, gameRoot.value))
        : targets.length > 1;
    // A collapsed all-clients rollout (the lone ACTIVE root is the only
    // target) takes the single-root branch, where the fan-out's per-target
    // running skip does not exist — keep the localized game-running gate
    // instead of surfacing the backend's raw refusal sentence.
    if (scope === "all" && !fanOut && clientRunning(gameRoot.value)) {
      toast.error(t("resources.gameRunningBlock"));
      return;
    }
    if (!(await requestModOpDisclaimer())) return;
    // Captured before the RPC: installing over a foreign (Aslain) copy
    // is a REGISTRATION — the backend cuts the foreign installer's
    // manifest rows, the follow-up toast says ownership moved.
    const tookOverForeign = !!foreignCopyOf(entry);
    if (fanOut) fanOutBusy.value.set(entry.id, "install");
    try {
      if (fanOut) {
        await fanOutMod(entry, "install", preset, targets);
        if (tookOverForeign) {
          toast.info(
            t("resources.registeredOverForeign", {
              name: localized(entry).name || entry.nameEn,
            }),
          );
        }
      } else {
        // The shared run registers the row in the store-wide busy table
        // and fans out the freshness sync (sidebar badge + live probe)
        // when it lands.
        const r = await pluginUpdates.runMod(entry.id, gameRoot.value, preset);
        toast.success(t("resources.installedDone", { name: r.name, version: entry.version }));
        if ((r.prunedFiles ?? 0) > 0) {
          toast.info(
            t("resources.prunedPreviewFiles", { count: r.prunedFiles }),
          );
        }
        if (tookOverForeign) {
          toast.info(t("resources.registeredOverForeign", { name: r.name }));
        }
        for (const v of r.mirroredBins ?? []) {
          toast.info(t("resources.mirroredBins", { version: v }));
        }
        toastReportNotes([...(r.conflicts ?? []), ...(r.warnings ?? [])]);
      }
      await Promise.all([
        scan(),
        loadRecords(),
        pluginUpdates.syncFreshness(),
        layerStack.refresh(),
      ]);
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      fanOutBusy.value.delete(entry.id);
      progresses.value.delete(entry.id);
    }
  }

  /** The catalog pane's explicit per-client actions (the partial-state
   *  footer): "this client" installs the active root only, "everywhere"
   *  finishes the rollout on the applicable clients still missing the
   *  current version. Both ignore the header sync toggle — the button the
   *  user pressed names its scope. */
  const installModThisClient = (entry: CatalogEntry, preset?: string) =>
    installMod(entry, preset, "this");
  const installModEverywhere = (entry: CatalogEntry, preset?: string) =>
    installMod(entry, preset, "all");

  async function uninstallMod() {
    const entry = confirmTarget.value;
    if (!entry || !gameRoot.value || busy.value.has(entry.id)) return;
    if (gameRunning() || safeModeBlocked()) {
      confirmTarget.value = null;
      return;
    }
    confirmTarget.value = null;
    if (!(await requestModOpDisclaimer())) return;
    // A folded style family's pane may sit on a ledger record written
    // under a legacy one-entry-per-variant id — uninstall THAT record,
    // not the merged catalog id it now pairs with.
    const targetId = recordOfEntry(entry)?.id ?? entry.id;
    // Uninstall fans out too (unified sync on) — removal is realm-
    // agnostic, so no per-target skip rule applies here.
    const fanOut = syncTargets.value.length > 1;
    if (fanOut) fanOutBusy.value.set(entry.id, "uninstall");
    try {
      if (fanOut) {
        await fanOutMod(entry, "uninstall");
      } else {
        const r = await pluginUpdates.runModUninstall(targetId, gameRoot.value);
        toast.success(
          t("resources.uninstalledDone", {
            name: r.name,
            removed: r.removedFiles,
            restored: r.restoredFiles > 0 ? t("resources.restoredPart", { count: r.restoredFiles }) : "",
          }),
        );
      }
      await Promise.all([
        scan(),
        loadRecords(),
        pluginUpdates.syncFreshness(),
        layerStack.refresh(),
      ]);
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      fanOutBusy.value.delete(entry.id);
      progresses.value.delete(entry.id);
    }
  }

  // ── Installed-unit actions (temporary disable via `.bak`, uninstall) ──

  async function toggleUnit(mod: InstalledMod, enabled: boolean) {
    if (
      !gameRoot.value ||
      unitBusy.value.has(unitKey(mod)) ||
      gameRunning() ||
      safeModeBlocked()
    ) {
      return;
    }
    if (!(await requestModOpDisclaimer())) return;
    unitBusy.value.set(unitKey(mod), "toggle");
    try {
      await api.modHubSetUnitEnabled(mod.relPath, gameRoot.value, enabled);
      toast.success(
        enabled
          ? t("resources.unitEnabled", { name: mod.name })
          : t("resources.unitDisabled", { name: mod.name }),
      );
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      unitBusy.value.delete(unitKey(mod));
      await Promise.all([scan(), layerStack.refresh()]);
    }
  }

  async function uninstallUnit() {
    const mod = unitTarget.value;
    if (!mod || !gameRoot.value || unitBusy.value.has(unitKey(mod))) return;
    if (gameRunning() || safeModeBlocked()) {
      unitTarget.value = null;
      return;
    }
    unitTarget.value = null;
    if (!(await requestModOpDisclaimer())) return;
    unitBusy.value.set(unitKey(mod), "uninstall");
    try {
      const r = await api.modHubUninstallUnit(mod.relPath, gameRoot.value);
      toast.success(
        t("resources.uninstalledDone", {
          name: r.name,
          removed: r.removedFiles,
          restored: r.restoredFiles > 0 ? t("resources.restoredPart", { count: r.restoredFiles }) : "",
        }),
      );
      // The unit's ledger rows leave with its files — freshness sync +
      // the layer stack (its layer must disappear from the swimlane).
      await Promise.all([
        scan(),
        loadRecords(),
        pluginUpdates.syncFreshness(),
        layerStack.refresh(),
      ]);
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      unitBusy.value.delete(unitKey(mod));
    }
  }

  // ── Foreign-unit actions ──────────────────────────────────────────────
  // Aslain units are anchored in the installed list by their manifest
  // name, so their toggle / uninstall ride the SAME unit_ops handlers
  // above (the backend also syncs Aslain's manifest row). Only
  // ModStation trees — outside res_mods entirely — need their own path.
  async function uninstallModstation() {
    const unit = foreignTarget.value;
    if (!unit || !gameRoot.value) return;
    if (gameRunning() || safeModeBlocked()) {
      foreignTarget.value = null;
      return;
    }
    foreignTarget.value = null;
    if (!(await requestModOpDisclaimer())) return;
    try {
      await api.modHubUninstallModstationUnit(gameRoot.value, unit.key);
      toast.success(t("resources.modstationUninstalled", { name: unit.name }));
      await scan();
    } catch (e) {
      toast.error(ipcErrorText(e));
    }
  }

  async function scan() {
    if (!gameRoot.value || scanning.value) return;
    scanning.value = true;
    const root = gameRoot.value;
    const generation = ++scanGeneration;
    const isCurrent = () => generation === scanGeneration;
    try {
      // Publish one root's snapshot together. A root switch immediately
      // starts its own scan; the superseded scan cannot publish or launch
      // more root-scoped work after its current request settles.
      const mods = await api.modHubScanInstalled(root);
      if (!isCurrent()) return;
      const foreign = await api.modHubForeignUnits(root).catch((e) => {
        console.warn("foreign-unit detection failed", e);
        return [];
      });
      if (!isCurrent()) return;
      const stale = await api.modHubStaleVersions(root).catch((e) => {
        console.warn("stale-bin detection failed", e);
        return [];
      });
      if (!isCurrent()) return;
      const loader = await api.modHubPnfLoaderStatus(root).catch((e) => {
        console.warn("loader-marker detection failed", e);
        return null;
      });
      if (!isCurrent()) return;
      const health = await api.modHubLoaderHealth(root).catch((e) => {
        console.warn("loader-health detection failed", e);
        return null;
      });
      if (!isCurrent()) return;
      const boot = await api.modHubBootInstaller(root).catch((e) => {
        console.warn("boot-installer detection failed", e);
        return null;
      });
      if (!isCurrent()) return;
      const quarantined = await api.modHubSafeMode(root).catch(() => false);
      if (!isCurrent()) return;
      installed.value = mods;
      foreignUnits.value = foreign;
      staleBins.value = stale;
      treeVersion.value = await api.modHubTreeVersion(root).catch((e) => {
        console.warn("tree-version detection failed", e);
        return null;
      });
      if (!isCurrent()) return;
      versionBaseline.value = await api.modHubVersionBaseline(root).catch((e) => {
        console.warn("version-baseline detection failed", e);
        return null;
      });
      if (!isCurrent()) return;
      loaderStatus.value = loader;
      loaderHealth.value = health;
      bootInstaller.value = boot;
      safeMode.value = quarantined;
      // Same data the sidebar prompt polls — adopt it so the footer row
      // clears the moment a migration finishes, not on the next poll.
      staleStore.adopt(root, stale);
      // Reconcile ghost ledger records (files gone from disk) and orphaned
      // snapshot dirs; refresh the records list when something dropped.
      const rec = await api.modHubReconcile(root).catch(() => null);
      if (!isCurrent()) return;
      if (rec && (rec.droppedRecords > 0 || rec.healedNames > 0)) {
        const refreshed = await api.modHubRecords().catch(() => []);
        if (!isCurrent()) return;
        records.value = refreshed;
        if (rec.droppedRecords > 0) {
          toast.info(t("resources.reconciled", { n: rec.droppedRecords }));
        }
      }
      // Sidebar deep-link (?migrate=1): once the first scan says there is
      // something to migrate, open the wizard on its confirm step. Fired
      // once — later scans never resurrect a wizard the user closed.
      if (autoMigrateArmed) {
        autoMigrateArmed = false;
        openMigrateWizard?.();
      }
    } catch (e) {
      if (isCurrent()) toast.error(ipcErrorText(e));
    } finally {
      if (isCurrent()) scanning.value = false;
    }
  }

  /** Mutations are refused while res_mods is quarantined — pre-check so
   *  the localized message shows instead of the backend's English one. */
  function safeModeBlocked(): boolean {
    if (safeMode.value) {
      toast.error(t("resources.safeModeBlock"));
      return true;
    }
    return false;
  }

  // ── version baseline (the ⋯ menu's picker) ──────────────────────────
  /** Stage a baseline switch for confirmation ("auto" | "latest" | a bin
   *  version). The view renders the confirm dialog off `baselineAsk`. */
  function askVersionBaseline(target: string) {
    baselineAsk.value = target;
  }

  /** Apply the staged baseline: the backend re-resolves, carries the
   *  managed tree into the target bin when it differs (copy-missing
   *  only), re-points the ledger and persists the pick; a fresh scan
   *  republishes every signal from the new tree. */
  async function applyVersionBaseline() {
    const target = baselineAsk.value;
    baselineAsk.value = null;
    if (!target || !gameRoot.value || baselineBusy.value || gameRunning()) return;
    // A mutating Mod Hub operation like the rest: the disclaimer gate
    // fronts it (the carries rewrite trees, the ledger and the twins).
    if (!(await requestModOpDisclaimer())) return;
    baselineBusy.value = true;
    try {
      const report = await api.modHubSetVersionBaseline(gameRoot.value, target);
      toast.success(
        report.carriedFiles > 0
          ? t("resources.baselineCarried", {
              bin: report.baseline,
              carried: report.carriedFiles,
            })
          : t("resources.baselineApplied", { bin: report.baseline }),
      );
      await scan();
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      baselineBusy.value = false;
    }
  }

  async function doSafeMode() {
    const dir = safeModeAsk.value;
    safeModeAsk.value = null;
    if (!dir || !gameRoot.value || safeModeBusy.value || gameRunning()) return;
    if (!(await requestModOpDisclaimer())) return;
    safeModeBusy.value = true;
    try {
      const active = await api.modHubSetSafeMode(gameRoot.value, dir === "on");
      toast.success(
        active ? t("resources.safeModeOnDone") : t("resources.safeModeOffDone"),
      );
      await scan();
      // The quarantine rename flips the in-game plugin's presence: re-probe
      // so the plugin surfaces report quarantined/absent instead of riding
      // the pre-toggle snapshot.
      await useIngamePluginStore().refresh();
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      safeModeBusy.value = false;
    }
  }

  async function doPurgeReinstall(mode: "wowsp-only" | "adopt-foreign") {
    purgeAsk.value = null;
    if (!gameRoot.value || purgeBusy.value || gameRunning()) return;
    // An unfinished purge marker means the previous reset never completed —
    // resolve THAT backup (resume it or mark it done) before another
    // rename strands a second half-state. The backend refuses too; this
    // pre-check is what gives the localized message.
    try {
      const backups = await api.modHubPurgeBackups(gameRoot.value);
      const unfinished = backups.find((b) => b.hasMarker);
      if (unfinished) {
        toast.error(t("resources.purgeBackups.blocked", { name: unfinished.dirName }));
        return;
      }
    } catch {
      // Listing failed — the backend's own gate still refuses authoritatively.
    }
    purgeBusy.value = true;
    try {
      const report = await api.modHubPurgeReinstall(gameRoot.value, mode);
      toast.success(
        t("resources.purgeReinstallDone", {
          removed: report.removedFiles,
          count: report.reinstalled.length,
          adopted: report.adopted.length,
        }),
      );
      if (report.skipped.length > 0) {
        toast.warning(
          t("resources.purgeReinstallSkipped", {
            count: report.skipped.length,
          }),
        );
      }
      await scan();
      await loadRecords();
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      purgeBusy.value = false;
    }
  }

  // ── "Sync all clients" reconcile ───────────────────────────────────
  // One-click convergence: every OTHER detected client adopts the
  // ACTIVE client's WoWSP-ledger catalog mod set — missing applicable
  // mods get installed (realm-filtered per target), extras the active
  // set does not carry get uninstalled (realm-agnostic removal). The
  // active client itself is the reference and is never touched.

  /** Fold a ledger record onto its catalog entry: exact id, else the
   *  folded family a superseded legacy id belongs to (pluginUpdates'
   *  entryOfRecord rule). Null when the record predates the index. */
  function entryOfRecord(r: ModInstallRecord): CatalogEntry | null {
    return (
      catalog.value.find((m) => m.id === r.id) ??
      catalog.value.find((m) => m.supersedes?.[r.id] !== undefined) ??
      null
    );
  }

  /** The WoWSP-ledger catalog records of one root (source "mod-hub";
   *  legacy unstamped records count for every root, the pairing rule
   * pluginUpdates uses). Per-component `shared.*` records are excluded:
   * they carry source "mod-hub" too but never pair with a catalog entry —
   * left in, the sync plan would list (and uninstall) a shared runtime
   * tree whose dependents still live on the target client. Every other
   * records-driven surface pairs by catalog id and excludes them
   * naturally. */
  const catalogRecordsOn = (root: string) =>
    records.value.filter(
      (r) =>
        r.source === "mod-hub" &&
        !r.id.startsWith("shared.") &&
        (!r.gameRoot || sameGamePath(r.gameRoot, root)),
    );

  /** Build the reconcile plan off the in-memory catalog + a FRESH
   *  ledger read, then raise the confirm dialog. An empty catalog is a
   * hard stop: without entries every target record would read as
   * "extra" and the plan would offer to uninstall the world. */
  async function openSyncAll(): Promise<void> {
    if (syncAllBusy.value || clientCount.value < 2) return;
    const active = config.activeInstall;
    if (!active) return;
    if (catalog.value.length === 0) {
      toast.error(t("resources.sync.noCatalog"));
      return;
    }
    // A read FAILURE must not masquerade as an empty ledger (loadRecords
    // swallows failures into []): with no records every target record
    // would read as "extra" and the plan would offer to uninstall the
    // world — read directly so the failure can bail out here.
    try {
      records.value = await api.modHubRecords();
    } catch {
      toast.error(t("resources.sync.noLedger"));
      return;
    }
    // The active client's set: entry → backing record (preset source).
    const activeEntries = new Map<CatalogEntry, ModInstallRecord>();
    const activeEntryIds = new Set<string>();
    const activeRecordIds = new Set<string>();
    for (const r of catalogRecordsOn(active.path)) {
      activeRecordIds.add(r.id);
      const e = entryOfRecord(r);
      if (e) {
        activeEntryIds.add(e.id);
        if (!activeEntries.has(e)) activeEntries.set(e, r);
      }
    }
    const clients: SyncAllClientPlan[] = [];
    for (const install of config.installs ?? []) {
      if (sameGamePath(install.path, active.path)) continue;
      const label = syncLabelOf(install);
      const realm = realmOfInstall(install);
      const theirs = catalogRecordsOn(install.path);
      const theirEntryIds = new Set<string>();
      for (const r of theirs) {
        const e = entryOfRecord(r);
        if (e) theirEntryIds.add(e.id);
      }
      // Missing applicable mods (presence-level match: a folded
      // family's other scheme counts as present — the reconcile never
      // re-picks schemes). Preset carried over from the active record,
      // legacy folded ids mapped onto their scheme.
      const installs = [...activeEntries.entries()]
        .filter(([e]) => appliesToRealm(e, realm) && !theirEntryIds.has(e.id))
        .map(([e, r]) => ({
          entry: e,
          preset: r.preset ?? e.supersedes?.[r.id] ?? null,
        }));
      // Extra catalog mods the active set does not carry — by record id
      // (a record whose entry left the index uninstalls by id too).
      const uninstalls = theirs
        .filter((r) => {
          const e = entryOfRecord(r);
          return e ? !activeEntryIds.has(e.id) : !activeRecordIds.has(r.id);
        })
        .map((r) => ({ id: r.id, name: r.name }));
      clients.push({ install, label, installs, uninstalls });
    }
    if (clients.every((c) => c.installs.length === 0 && c.uninstalls.length === 0)) {
      toast.info(t("resources.sync.nothingToDo"));
      return;
    }
    syncAllAsk.value = {
      clients,
      totalInstalls: clients.reduce((n, c) => n + c.installs.length, 0),
      totalUninstalls: clients.reduce((n, c) => n + c.uninstalls.length, 0),
    };
  }

  /** Execute a confirmed plan: per client install-then-uninstall,
   *  sequentially (single-flight busy table), running clients skipped
   *  with a warning (Rust refuses writes into a live game tree), ONE
   *  end-of-run summary toast, then the full refresh pass. Every install
   *  here targets a NON-ACTIVE client the reconcile chose (never the user),
   *  so it takes the package-capability gate: a pack whose glue loads font
   *  assets that client does not ship skips quietly instead of hard-failing
   *  the plan (a foreign-lineage client would otherwise take WG-only packs
   *  and break on its own font set). The version RANGE is not gated here —
   *  a lagging WG client must keep receiving the active set's mods. */
  async function doSyncAll(): Promise<void> {
    const plan = syncAllAsk.value;
    syncAllAsk.value = null;
    if (!plan || syncAllBusy.value) return;
    syncAllBusy.value = true;
    // Rows of every planned mod stay disabled for the whole run — the
    // shared busy table alone has gaps between per-mod RPCs. Markers are
    // added per id (not replacing the map) so a row fan-out concurrent
    // with this run keeps its own marker; only the planned ids are
    // dropped again in the finally below.
    for (const p of plan.clients) {
      for (const i of p.installs) fanOutBusy.value.set(i.entry.id, "install");
    }
    const failures: string[] = [];
    let okClients = 0;
    /** Clients with at least one failure — the honest "failed" count (a
     *  capability-skip-only client was neither synced nor refused). */
    let failedClients = 0;
    let attempted = 0;
    /** Any planned install parked by the capability gate (its own note
     *  already spoke — the summary must not contradict it). */
    let skippedIncompatible = false;
    const skippedRunning: string[] = [];
    try {
      for (const p of plan.clients) {
        if (clientRunning(p.install.path)) {
          skippedRunning.push(p.label);
          continue;
        }
        attempted += 1;
        let ok = true;
        /** Whether this client actually changed on disk — a plan whose
         *  every install the capability gate skipped did not converge. */
        let landedSomething = false;
        for (const item of p.installs) {
          // An op busy on another surface owns the item — that op's own
          // fan-out keeps the ledger honest; skip silently.
          if (pluginUpdates.itemBusy.has(item.entry.id)) continue;
          try {
            // Package-capability gate (the version range is NOT gated here:
            // a lagging WG client must keep receiving the active set's
            // mods; a lagging version only warns). Every target is a
            // NON-active client the reconcile chose.
            const r = await pluginUpdates.runMod(
              item.entry.id,
              p.install.path,
              item.preset ?? undefined,
              "install",
              undefined,
              true,
            );
            if (r.skipped) {
              // Rule skip, not a failure: the plan does not converge on
              // this client and the note says why. The target was chosen
              // by the reconcile, so the active client's hard refusal does
              // not apply here.
              toast.info(
                t("resources.sync.skippedIncompatible", {
                  mod: localized(item.entry).name || item.entry.nameEn,
                  client: p.label,
                }),
              );
              skippedIncompatible = true;
              continue;
            }
            landedSomething = true;
          } catch (e) {
            ok = false;
            failures.push(
              `${p.label} · ${localized(item.entry).name || item.entry.nameEn}: ${ipcErrorText(e)}`,
            );
          }
        }
        for (const u of p.uninstalls) {
          try {
            await pluginUpdates.runModUninstall(u.id, p.install.path);
            landedSomething = true;
          } catch (e) {
            ok = false;
            failures.push(
              `${p.label} · ${u.name}: ${ipcErrorText(e)}`,
            );
          }
        }
        if (ok && landedSomething) okClients += 1;
        if (!ok) failedClients += 1;
      }
    } finally {
      syncAllBusy.value = false;
      for (const p of plan.clients) {
        for (const i of p.installs) fanOutBusy.value.delete(i.entry.id);
      }
      if (attempted > 0) {
        if (failures.length === 0 && okClients > 0) {
          toast.success(t("resources.sync.done", { count: okClients }));
        } else if (failures.length === 0 && skippedIncompatible) {
          // Nothing landed, nothing failed and a capability skip already
          // explained itself: no summary line — a "nothing to do" claim
          // would contradict the note that this client cannot run the pack.
        } else if (failures.length === 0) {
          // Nothing landed and nothing failed: every planned install was
          // owned by a concurrent op. Never claim a sync that did not happen.
          toast.info(t("resources.sync.nothingToDo"));
        } else if (okClients > 0) {
          toast.warning(
            t("resources.sync.partial", {
              ok: okClients,
              // Clients with a real outcome: a skip-only target is neither
              // a success nor a failure (its own note already spoke).
              count: okClients + failedClients,
              details: failureDetail(failures),
            }),
          );
        } else {
          toast.error(
            t("resources.sync.failed", {
              count: failedClients,
              details: failureDetail(failures),
            }),
          );
        }
      }
      if (skippedRunning.length > 0) {
        toast.warning(
          t("resources.sync.skippedRunning", { names: skippedRunning.join(", ") }),
        );
      }
      await Promise.all([
        scan(),
        loadRecords(),
        pluginUpdates.syncFreshness(),
        layerStack.refresh(),
      ]);
    }
  }

  // Native folder picker (audit H-3): the picked path is the only
  // install source the backend accepts — a typed path never carries a
  // grant. Pick → fill the display field → run the same analyze flow.
  async function pickAndAnalyze() {
    if (analyzing.value) return;
    try {
      const picked = await api.modHubPickSource();
      if (!picked) return;
      sourcePath.value = picked;
    } catch (e) {
      planError.value = e instanceof Error ? e.message : String(e);
      return;
    }
    await analyze();
  }

  async function analyze() {
    if (!sourcePath.value.trim() || analyzing.value) return;
    analyzing.value = true;
    plan.value = null;
    planError.value = "";
    report.value = null;
    try {
      plan.value = await api.modHubClassifyPath(sourcePath.value.trim());
    } catch (e) {
      planError.value = e instanceof Error ? e.message : String(e);
    } finally {
      analyzing.value = false;
    }
  }

  async function restoreLoaderMarker() {
    if (!gameRoot.value || restoringLoader.value || gameRunning() || safeModeBlocked()) return;
    if (!(await requestModOpDisclaimer())) return;
    restoringLoader.value = true;
    try {
      const wrote = await api.modHubRestorePnfLoaderMarker(gameRoot.value);
      if (wrote) toast.success(t("resources.pnfLoaderRestored"));
      await scan();
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      restoringLoader.value = false;
    }
  }

  // ── Boot re-installer disarm ──────────────────────────────────────────
  // Removes the PnFMods/ModsInstaller_* unit and cuts every manifest row
  // it would re-apply, so the next game start re-applies nothing (see the
  // backend's boot_installer module for the full story). Single-flight
  // with the standard mutation pre-checks; the confirm dialog lives in
  // the view.
  async function doDisarmBootInstaller() {
    if (!gameRoot.value || disarmBusy.value || gameRunning() || safeModeBlocked()) {
      return;
    }
    if (!(await requestModOpDisclaimer())) return;
    disarmBusy.value = true;
    try {
      const report = await api.modHubDisarmBootInstaller(gameRoot.value);
      toast.success(
        t("resources.bootInstaller.done", {
          files: report.removedFiles,
          rows: report.cutRows,
        }),
      );
      // The unit's files and manifest rows are gone — full refresh pass
      // (ledger records that claimed its files may have been trimmed too).
      await Promise.all([scan(), loadRecords()]);
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      disarmBusy.value = false;
    }
  }

  async function confirmInstall() {
    if (!plan.value || installing.value || gameRunning() || safeModeBlocked()) return;
    if (!(await requestModOpDisclaimer())) return;
    installing.value = true;
    try {
      const r = await api.modHubInstall(sourcePath.value.trim(), gameRoot.value);
      report.value = {
        name: r.name,
        count: r.wroteFiles,
        version: r.binVersion,
        warnings: r.warnings,
        mirrored: r.mirroredBins ?? [],
        pruned: r.prunedFiles ?? 0,
      };
      if (report.value.pruned > 0) {
        toast.info(t("resources.prunedPreviewFiles", { count: report.value.pruned }));
      }
      plan.value = null;
      // A local-package install writes ledger rows too — freshness sync +
      // the layer stack (a beautify pack joins the swimlane).
      await Promise.all([
        scan(),
        loadRecords(),
        pluginUpdates.syncFreshness(),
        layerStack.refresh(),
      ]);
    } catch (e) {
      planError.value = e instanceof Error ? e.message : String(e);
    } finally {
      installing.value = false;
    }
  }

  // ── Marketplace filtering: realm → big category → chips → query ──

  /** The ACTIVE client's realm (left-sidebar selection): the install's
   *  resolved realm, else its kind's home server, else null when the
   *  launcher says nothing about the region — a null realm never
   *  filters (an ambiguous client sees everything). */
  const activeRealm = computed(() => realmOfInstall(config.activeInstall));

  /** The online catalog filtered to entries applicable to the active
   *  client — the ONE source every list pipeline reads (rows, chip
   *  counts, search, big-category strips), composed with the delisted
   * filter at each consumer. Deep links tolerate inapplicable entries
   * (same as delisted): they open the pane, they just never list. */
  const applicableCatalog = computed(() =>
    catalog.value.filter((m) => appliesToRealm(m, activeRealm.value)),
  );

  const catalogInCat = computed(() =>
    listedEntries(applicableCatalog.value).filter(
      (m) => catBig(m.category) === bigCat.value,
    ),
  );
  const installedInCat = computed(() =>
    installed.value.filter((m) => KIND_BIG[m.kind] === bigCat.value),
  );

  // A chip picked under one big category must not leak an empty list into
  // the next one — reset both sub-filters on the category switch.
  watch(bigCat, () => {
    catalogCats.value = new Set();
    kindFilters.value = new Set();
    if (selection.value?.mode === "layer") selection.value = null;
  });

  /** The non-WoWSP copy of a catalog entry, when a foreign unit paired
   *  against it (and WoWSP itself has no record of installing it). */
  function foreignCopyOf(entry: CatalogEntry): ForeignModUnit | null {
    if (recordOfEntry(entry)) return null;
    return foreignUnits.value.find((f) => f.identity === entry.id) ?? null;
  }

  /** Aslain rows are already anchored into the installed list by the
   *  res_mods scan — badge them by name match instead of re-listing. */
  const aslainNames = computed(() => {
    const names = new Set<string>();
    for (const f of foreignUnits.value) {
      if (f.installer === "aslain") names.add(f.name);
    }
    return names;
  });

  /** The catalog entry an installed unit paired against at scan time —
   *  the backend's identity verdict first (name or Aslain-alias match
   *  against the online index), then the legacy foreign-row name match
   *  so pre-identity payloads keep pairing. */
  function pairedEntryOf(unit: InstalledMod): CatalogEntry | null {
    if (unit.identity) {
      const byId = catalog.value.find((e) => e.id === unit.identity);
      if (byId) return byId;
    }
    const hit = foreignUnits.value.find((f) => f.name === unit.name && f.identity);
    if (!hit?.identity) return null;
    return catalog.value.find((e) => e.id === hit.identity) ?? null;
  }

  /** Display name of an installed unit: the paired entry's localized
   *  catalog name once we know which registered mod this copy is (the
   *  raw directory names — `AdvancedTorpedoMarkerPy` and friends — stay
   *  in the sub line), else the raw name. */
  function unitDisplayName(unit: InstalledMod): string {
    const paired = pairedEntryOf(unit);
    return paired ? localized(paired).name || unit.name : unit.name;
  }

  /** The Aslain row backing this unit — manifest-row name match, or the
   *  row that paired to the same catalog identity. */
  function aslainRowOf(unit: InstalledMod): ForeignModUnit | null {
    return (
      foreignUnits.value.find(
        (f) => f.installer === "aslain" && f.name === unit.name,
      ) ??
      (unit.identity
        ? foreignUnits.value.find(
            (f) => f.installer === "aslain" && f.identity === unit.identity,
          ) ?? null
        : null)
    );
  }

  /** Is this unit part of an Aslain install? Rows name-match; leftover
   *  directories (files the modpack wrote but never listed) count once
   *  the install carries any Aslain manifest at all. */
  function isAslainUnit(unit: InstalledMod): boolean {
    return aslainNames.value.has(unit.name) || aslainRowOf(unit) !== null;
  }

  /** The relationship sentence under a paired installed unit: who
   *  installed the files, what the catalog entry is, and what WoWSP
   *  knows about it — the three-way identity story in one line. */
  function pairedRelationOf(unit: InstalledMod, paired: CatalogEntry): string {
    if (recordOfEntry(paired)) return t("resources.pairedRelation.managed");
    if (aslainRowOf(unit)) {
      return t("resources.pairedRelation.aslain", {
        source: installerLabel("aslain"),
      });
    }
    if (aslainNames.value.size > 0) {
      return t("resources.pairedRelation.extra", {
        source: installerLabel("aslain"),
      });
    }
    return t("resources.pairedRelation.plain");
  }

  // ── Known-mod relations of one installed unit (关联 mod 管理) ───────
  // The list row's count tag and the detail pane's section read the same
  // computed map. Removal routes split by row kind: a ledger row leaves
  // through the catalog uninstall (every recorded file in every directory,
  // snapshots restored), while a foreign / unpaired-catalog row rides the
  // owning unit's uninstall so the Aslain manifest row is cut with the
  // files.

  /** The known mods associated with one installed unit. */
  function relationsOf(unit: InstalledMod): UnitRelation[] {
    return unitRelations.value.get(unit.relPath) ?? [];
  }

  /** The association count the sidebar row's tail tag shows (0 = no tag). */
  function unitRelationCountOf(unit: InstalledMod): number {
    return relationsOf(unit).length;
  }

  /** Flip the related-files disclosure, or set it explicitly (the
   *  HkExpansionPanel head emits the target state). */
  function toggleRelated(v?: boolean) {
    relatedOpen.value = v ?? !relatedOpen.value;
  }

  /** Route one related row's remove click: ledger rows confirm in their
   *  own dialog; foreign/catalog rows reuse the owning unit's uninstall
   *  flow (unitTarget) so the Aslain manifest row goes with the files. */
  function requestRelatedRemove(rel: UnitRelation) {
    if (rel.kind === "record") {
      relationTarget.value = rel;
      return;
    }
    const owner = rel.ownerRelPath
      ? installed.value.find((m) => m.relPath === rel.ownerRelPath)
      : undefined;
    if (owner) unitTarget.value = owner;
  }

  /** Remove one ledger-backed related mod. The catalog uninstall deletes
   *  the mod's recorded files in EVERY directory and restores the
   *  originals this install overwrote — the confirm copy says so. */
  async function removeRelatedMod() {
    const rel = relationTarget.value;
    if (!rel?.recordId || !gameRoot.value) return;
    if (gameRunning() || safeModeBlocked()) {
      relationTarget.value = null;
      return;
    }
    relationTarget.value = null;
    if (!(await requestModOpDisclaimer())) return;
    relationBusy.value = true;
    try {
      const r = await pluginUpdates.runModUninstall(rel.recordId, gameRoot.value);
      toast.success(
        t("resources.uninstalledDone", {
          name: r.name,
          removed: r.removedFiles,
          restored:
            r.restoredFiles > 0
              ? t("resources.restoredPart", { count: r.restoredFiles })
              : "",
        }),
      );
      await Promise.all([
        scan(),
        loadRecords(),
        pluginUpdates.syncFreshness(),
        layerStack.refresh(),
      ]);
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      relationBusy.value = false;
    }
  }

  /** Delete the preview/screenshot junk under one installed unit. The
   *  scan surfaced it as junkCount/junkFiles; the backend removes only the
   *  junk predicate's matches and keeps every functional file. */
  async function cleanUnitJunk(mod: InstalledMod) {
    if (!gameRoot.value || junkCleaning.value || gameRunning() || safeModeBlocked()) {
      return;
    }
    if (!(await requestModOpDisclaimer())) return;
    junkCleaning.value = mod.relPath;
    try {
      const r = await api.modHubCleanUnitJunk(gameRoot.value, mod.relPath);
      toast.success(t("resources.junkCleaned", { count: r.removedFiles }));
      await Promise.all([scan(), loadRecords()]);
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      junkCleaning.value = null;
    }
  }

  /** ModStation units live in bin/<ver>/mods/ — the res_mods scan never
   *  sees them, so the installed source lists them in their own strip. */
  const modstationUnits = computed(() =>
    foreignUnits.value.filter((f) => f.installer === "modstation"),
  );

  /** Installed material units grouped by what they cover. Rows speak
   *  "which part", the detail pane gathers every pack writing there. */
  const textureComponents = computed<TextureComponent[]>(() => {
    const out: TextureComponent[] = [];
    const byKey = new Map<string, TextureComponent>();
    const push = (key: string, label: string, unit: InstalledMod) => {
      let comp = byKey.get(key);
      if (!comp) {
        comp = { key, label, units: [] };
        byKey.set(key, comp);
        out.push(comp);
      }
      comp.units.push(unit);
    };
    for (const m of installedInCat.value) {
      const analysis = m.textureAnalysis;
      // A pack can cover ship camos AND unrelated spaces at once — both
      // halves stay visible (a part covered only by spaces would vanish
      // under an else-if). No analysis at all → the directory is the
      // part.
      let pushed = false;
      if (analysis?.ships?.length) {
        for (const ship of analysis.ships) {
          push(`ship:${ship}`, ship, m);
          pushed = true;
        }
      }
      if (analysis?.spaceNames?.length) {
        for (const space of analysis.spaceNames) {
          // The ship's own space would double-list under its ship row.
          const shipHit = analysis.ships?.some((ship) =>
            space.toLowerCase().includes(ship.toLowerCase()),
          );
          if (!shipHit) {
            push(`space:${space}`, space, m);
            pushed = true;
          }
        }
      }
      if (!pushed) push(`dir:${m.relPath}`, m.name, m);
    }
    // Most-covered parts first; labels keep it stable within a count.
    out.sort((a, b) => b.units.length - a.units.length || a.label.localeCompare(b.label));
    // The kind chips keep meaning in the component view too: a chip
    // keeps the parts whose packs include that kind (any selected kind
    // qualifies — the chips' union semantics).
    if (kindFilters.value.size > 0) {
      const hits = out.filter((comp) =>
        comp.units.some((u) => kindFilters.value.has(u.kind)),
      );
      out.length = 0;
      out.push(...hits);
    }
    return out;
  });

  /** The scheme the pane shows as active: the explicit choice, else the
   *  first preset (the default scheme). */
  function activePreset(entry: CatalogEntry): string {
    const list = entry.presets ?? [];
    return list.some((p) => p.id === selectedPreset.value)
      ? selectedPreset.value
      : (list[0]?.id ?? "");
  }

  const modMatches = (m: InstalledMod, q: string) =>
    m.name.toLowerCase().includes(q) ||
    m.relPath.toLowerCase().includes(q) ||
    unitDisplayName(m).toLowerCase().includes(q);

  const kindCounts = computed(() => {
    const map = new Map<ModKind, number>();
    for (const m of installedInCat.value) map.set(m.kind, (map.get(m.kind) ?? 0) + 1);
    return map;
  });

  const catCounts = computed(() => {
    const map = new Map<string, number>();
    for (const m of catalogInCat.value) map.set(m.category, (map.get(m.category) ?? 0) + 1);
    return map;
  });

  const catalogShown = computed(() =>
    catalogInCat.value.filter(
      (m) =>
        catalogCats.value.size === 0 ||
        (isCatalogCat(m.category) && catalogCats.value.has(m.category)),
    ),
  );

  const shown = computed(() =>
    installedInCat.value.filter(
      (m) => kindFilters.value.size === 0 || kindFilters.value.has(m.kind),
    ),
  );

  /** Chip toggles: reassign a fresh Set so the reactive swap is plain. */
  function toggleCatalogCat(c: CatalogCat) {
    const next = new Set(catalogCats.value);
    if (next.has(c)) next.delete(c);
    else next.add(c);
    catalogCats.value = next;
  }

  function toggleKindFilter(k: ModKind) {
    const next = new Set(kindFilters.value);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    kindFilters.value = next;
  }

  // ── Row → pane selection (the master/detail pair) ──
  // Every real selection replaces the delisted notice (it only exists to
  // answer a deep link until the user picks something).

  function selectCatalog(entry: CatalogEntry) {
    delistedHit.value = null;
    // Entering an INSTALLED entry's pane lands the preset tabs on the
    // scheme that is actually installed — not the default first one
    // (which would read as a drifted config and arm save-&-reinstall).
    // A legacy record under a superseded id lands on its folded scheme.
    const rec = recordOfEntry(entry);
    selectedPreset.value = rec ? installedPresetOf(entry, rec) : "";
    source.value = "online";
    selection.value = { mode: "catalog", entry };
  }

  function selectInstalled(mod: InstalledMod) {
    delistedHit.value = null;
    selectedPreset.value = "";
    source.value = "installed";
    selection.value = { mode: "installed", mod };
  }

  function selectForeign(unit: ForeignModUnit) {
    delistedHit.value = null;
    selectedPreset.value = "";
    source.value = "installed";
    selection.value = { mode: "foreign", unit };
  }

  function selectComponent(comp: TextureComponent) {
    delistedHit.value = null;
    selectedPreset.value = "";
    source.value = "installed";
    selection.value = { mode: "component", comp };
  }

  /** The swimlane's row click — the pane resolves the layer by packId so a
   *  stack reload (order/render) never strands a stale snapshot. */
  function selectLayer(layer: ModLayer) {
    delistedHit.value = null;
    selectedPreset.value = "";
    source.value = "installed";
    selection.value = { mode: "layer", packId: layer.packId };
  }

  /** The catalog entry a layer pairs with (folded families via supersedes)
   *  — the update button only exists when this resolves. */
  function pairedCatalogOfLayer(layer: ModLayer): CatalogEntry | null {
    return (
      catalog.value.find(
        (entry) =>
          entry.id === layer.packId ||
          entry.supersedes?.[layer.packId] !== undefined,
      ) ?? null
    );
  }

  /** The installed unit a layer maps onto (legacy/local installs without a
   *  ledger record still uninstall through the unit path when the names
   *  match). */
  function unitOfLayer(layer: ModLayer): InstalledMod | null {
    return (
      installed.value.find(
        (mod) => mod.name === layer.name || mod.relPath === layer.packId,
      ) ?? null
    );
  }

  /** The ledger record backing a layer: an exact packId, or — through the
   *  paired catalog entry — a folded style family's superseded record. */
  function recordOfLayer(layer: ModLayer): ModInstallRecord | undefined {
    const entry = pairedCatalogOfLayer(layer);
    return (entry ? recordOfEntry(entry) : undefined) ?? recordOf(layer.packId);
  }

  /** Whether the layer's uninstall can reach a real target. */
  function canUninstallLayer(layer: ModLayer): boolean {
    return recordOfLayer(layer) !== undefined || unitOfLayer(layer) !== null;
  }

  /** The layer pane's 卸载: confirm first, then resolve the ledger record /
   *  installed unit on confirm. */
  function requestLayerUninstall(layer: ModLayer) {
    if (!canUninstallLayer(layer)) {
      toast.error(t("resources.layers.uninstallUnpaired"));
      return;
    }
    layerUninstallTarget.value = layer;
  }

  async function doLayerUninstall() {
    const layer = layerUninstallTarget.value;
    layerUninstallTarget.value = null;
    if (!layer || !gameRoot.value) return;
    if (gameRunning() || safeModeBlocked()) return;
    if (!(await requestModOpDisclaimer())) return;
    const record = recordOfLayer(layer);
    const unit = record ? null : unitOfLayer(layer);
    layerUninstallBusy.value = true;
    try {
      const r = record
        ? await pluginUpdates.runModUninstall(record.id, gameRoot.value)
        : unit
          ? await api.modHubUninstallUnit(unit.relPath, gameRoot.value)
          : null;
      if (!r) {
        toast.error(t("resources.layers.uninstallUnpaired"));
        return;
      }
      toast.success(
        t("resources.uninstalledDone", {
          name: r.name,
          removed: r.removedFiles,
          restored:
            r.restoredFiles > 0
              ? t("resources.restoredPart", { count: r.restoredFiles })
              : "",
        }),
      );
      await Promise.all([
        scan(),
        loadRecords(),
        pluginUpdates.syncFreshness(),
        layerStack.refresh(),
      ]);
      // The removed layer can no longer own the pane.
      if (!layerStack.layerById(layer.packId)) selection.value = null;
    } catch (e) {
      toast.error(ipcErrorText(e));
    } finally {
      layerUninstallBusy.value = false;
    }
  }

  /** The layer pane's 更新 — only offered when a catalog entry pairs; it
   *  runs the ordinary catalog install so the ledger/fan-out rules apply. */
  function layerUpdate(layer: ModLayer) {
    const entry = pairedCatalogOfLayer(layer);
    if (entry) void installMod(entry);
  }

  function openLocal() {
    delistedHit.value = null;
    selectedPreset.value = "";
    selection.value = { mode: "local" };
  }

  /** Source switch: the list underneath is about to be a different dataset,
   *  so a selection that belongs to the other one is dropped (picking a
   *  combo hit re-selects right after, in the same tick). The folder flow
   *  is source-independent and survives. */
  function pickSource(next: "online" | "installed") {
    if (next === source.value) return;
    source.value = next;
    delistedHit.value = null;
    selectedPreset.value = "";
    const mode = selection.value?.mode;
    if (
      mode === "catalog" ||
      mode === "installed" ||
      mode === "foreign" ||
      mode === "component" ||
      mode === "layer"
    ) {
      selection.value = null;
    }
  }

  // ── Loader/runtime health projections ──
  /** The strip's error rows: everything that is not a quiet loaded-OK
   *  verdict (the report already sorts errors ahead of the OK rows, so
   *  filtering keeps that order). */
  const loaderHealthErrors = computed(() =>
    (loaderHealth.value?.verdicts ?? []).filter((v) => v.kind !== "loadedOk"),
  );
  /** The quiet "N loaded OK" summary line's count. */
  const loaderHealthOkCount = computed(
    () =>
      (loaderHealth.value?.verdicts ?? []).filter((v) => v.kind === "loadedOk")
        .length,
  );

  /** The strip row's locate action: jump the master list's selection to
   *  the affected unit so the advice's "reinstall" has a visible target.
   *  A named verdict selects that unit outright; the shared-framework
   *  verdict (no mod name — it hits every TTaro dependent at once)
   *  selects the framework unit itself, probed by the name family the
   *  log carries ("TTaro*"). False = nothing on this install matches
   *  the verdict any more (uninstalled since the log line) — the caller
   *  leaves the list alone and the row's hint stays the explanation.
   *  WoWSP cannot itself reinstall a foreign-installed unit (no source
   *  for it), so this locates; the actual repair rides the unit's own
   *  installer, exactly what the hint says. */
  function locateLoaderHealth(modName: string | null | undefined): boolean {
    const probe = (modName ?? "ttaro").toLowerCase();
    const installedHit =
      installed.value.find((m) => m.name.toLowerCase() === probe) ??
      installed.value.find((m) => modMatches(m, probe));
    if (installedHit) {
      selectInstalled(installedHit);
      return true;
    }
    const foreignHit = foreignUnits.value.find((u) =>
      u.name.toLowerCase().includes(probe),
    );
    if (foreignHit) {
      selectForeign(foreignHit);
      return true;
    }
    return false;
  }

  /** The rows the disarm confirm dialog lists: the manifest rows a disarm
   *  will actually cut (the detection's descriptor-matching set plus the
   *  unit's own row), falling back to the raw descriptors when no
   *  manifest pairs — the copy must match the cut set. */
  const bootInstallerCutRows = computed(() => {
    const info = bootInstaller.value;
    if (!info) return [] as string[];
    return info.manifestRows.length > 0 ? info.manifestRows : info.descriptors;
  });

  const selectedRowKey = computed(() => {
    const sel = selection.value;
    if (sel?.mode === "catalog") return sel.entry.id;
    if (sel?.mode === "installed") return sel.mod.relPath;
    if (sel?.mode === "layer") return sel.packId;
    return "";
  });

  // ── Trailing search combo: jump straight into a mod ──
  // Scoped to the ACTIVE source — a popup that kept returning catalog hits
  // while the installed list is on screen would be a different list than
  // the one behind it. The combo is re-keyed on source change (see the
  // render below) so a swap drops the previous source's candidates instead
  // of re-rendering them through the other branch's row renderer.

  async function comboSearch(query: string): Promise<unknown[]> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return source.value === "online"
      ? listedEntries(applicableCatalog.value)
          .filter((m) => entryMatches(m, q))
          .slice(0, 12)
      : installed.value.filter((m) => modMatches(m, q)).slice(0, 12);
  }

  function comboSelect(raw: unknown) {
    if (source.value === "installed") selectInstalled(raw as InstalledMod);
    else selectCatalog(raw as CatalogEntry);
  }

  // ── Row 3 refresh: source decides what "refresh" means ──

  function refresh() {
    if (source.value === "online") {
      void loadCatalog(true);
      return;
    }
    void scan();
    // The layered view's stack is a second dataset: rescanning installed
    // mods must also refresh its order/winning counts.
    if (bigCat.value === "beautify") void layerStack.refresh();
  }

  /** The row's reload is IN FLIGHT. The installed side is a two-dataset
   *  pass (the tree scan plus, on the layered view, the stack's own read),
   *  so the stack's loading flag has to be part of the verdict: a bare
   *  `scanning` check reported "idle" for the whole stack read, which is
   *  what let a polling lane start a second reload underneath the first. */
  const refreshSpinning = computed(() =>
    source.value === "online"
      ? catalogLoading.value
      : scanning.value ||
        (bigCat.value === "beautify" && layerStack.loading.value),
  );
  // The online catalog works without a game install; rescanning installed
  // mods needs the res_mods root, hence the asymmetric disable.
  const refreshDisabled = computed(() => source.value === "installed" && !gameRoot.value);

  /** All installed rows, confirmations and migration plans belong to the
   *  selected install — the view's gameRoot watch calls this to
   *  invalidate them synchronously, so an old row can never invoke an
   *  action against the newly selected root, even mid-scan. */
  function invalidateRoot() {
    scanGeneration++;
    scanning.value = false;
    installed.value = [];
    foreignUnits.value = [];
    staleBins.value = [];
    treeVersion.value = null;
    versionBaseline.value = null;
    loaderStatus.value = null;
    loaderHealth.value = null;
    bootInstaller.value = null;
    safeMode.value = false;
    selection.value = null;
    selectedPreset.value = "";
    confirmTarget.value = null;
    unitTarget.value = null;
    baselineAsk.value = null;
    purgeAsk.value = null;
    foreignTarget.value = null;
    safeModeAsk.value = null;
    relatedOpen.value = true;
    relationTarget.value = null;
    junkCleaning.value = null;
    layerUninstallTarget.value = null;
    layerStack.reset();
    if (source.value === "installed" && bigCat.value === "beautify") {
      void layerStack.refresh();
    }
  }

  onMounted(() => {
    scan();
    loadCatalog(false);
    loadRecords();
    void api.modTags()
      .then((idx) => {
        const m = new Map<string, CatalogTag>();
        for (const t of idx.tags) m.set(t.id, t);
        tagTable.value = m;
      })
      .catch(() => {});
  });

  return {
    // shared refs
    source,
    selectedPreset,
    bigCat,
    catalogCats,
    kindFilters,
    selection,
    installed,
    foreignUnits,
    scanning,
    sourcePath,
    analyzing,
    plan,
    planError,
    installing,
    report,
    catalog,
    tagTable,
    catalogSource,
    catalogFetched,
    catalogLoading,
    catalogError,
    records,
    recordsLoading,
    progresses,
    confirmTarget,
    unitBusy,
    unitTarget,
    foreignTarget,
    staleBins,
    treeVersion,
    loaderStatus,
    restoringLoader,
    loaderHealth,
    loaderHealthErrors,
    loaderHealthOkCount,
    locateLoaderHealth,
    bootInstaller,
    bootInstallerCutRows,
    disarmBusy,
    doDisarmBootInstaller,
    safeMode,
    safeModeAsk,
    safeModeBusy,
    versionBaseline,
    baselineAsk,
    baselineBusy,
    askVersionBaseline,
    applyVersionBaseline,
    purgeAsk,
    purgeBusy,
    doPurgeReinstall,
    // ── multi-client sync ──
    /** The unified-sync preference (default on) + its toggle — the
     *  filter row's switch and the ⋯ menu entry both land here. */
    syncEnabled: modSyncState,
    toggleSync: modSync.toggleSync,
    syncIndividual,
    clientCount,
    activeInstall,
    syncAllAsk,
    syncAllBusy,
    openSyncAll,
    doSyncAll,
    toolsOpen,
    toolsAnchor,
    delistedHit,
    busy,
    gameRoot,
    pluginUpdates,
    // ── layered resource packs (美化定制分层) ──
    layerStack,
    selectLayer,
    pairedCatalogOfLayer,
    canUninstallLayer,
    requestLayerUninstall,
    doLayerUninstall,
    layerUpdate,
    layerUninstallTarget,
    layerUninstallBusy,
    // catalog / installed projections
    catalogInCat,
    applicableCatalog,
    installedInCat,
    unitRelations,
    relationsOf,
    unitRelationCountOf,
    aslainNames,
    modstationUnits,
    textureComponents,
    kindCounts,
    catCounts,
    catalogShown,
    shown,
    selectedRowKey,
    refreshSpinning,
    refreshDisabled,
    // actions
    bindMigrateWizard,
    gameRunning,
    loadCatalog,
    loadRecords,
    recordOf,
    recordOfEntry,
    recordOfEntryOn,
    installedClientsOf,
    entryClientStatuses,
    entryClientsWindow,
    openEntryClients,
    closeEntryClients,
    clientLabelOf: syncLabelOf,
    unitKey,
    installMod,
    installModThisClient,
    installModEverywhere,
    catalogStaged,
    probeCatalogStaged,
    stageCatalogAssets,
    uninstallMod,
    toggleUnit,
    uninstallUnit,
    uninstallModstation,
    relatedOpen,
    toggleRelated,
    relationTarget,
    relationBusy,
    requestRelatedRemove,
    removeRelatedMod,
    junkCleaning,
    cleanUnitJunk,
    scan,
    safeModeBlocked,
    doSafeMode,
    analyze,
    pickAndAnalyze,
    restoreLoaderMarker,
    confirmInstall,
    foreignCopyOf,
    pairedEntryOf,
    unitDisplayName,
    isAslainUnit,
    pairedRelationOf,
    activePreset,
    modMatches,
    toggleCatalogCat,
    toggleKindFilter,
    selectCatalog,
    selectInstalled,
    selectForeign,
    selectComponent,
    openLocal,
    pickSource,
    comboSearch,
    comboSelect,
    refresh,
    invalidateRoot,
  };
}

export type ModHubCtx = ReturnType<typeof useModHub>;
