/** Mod Hub domain of the WoWSP API client: installed-unit scans and
 *  lifecycle ops, the online catalog and the stale-bin migration surface
 *  (composed into `api` by client.ts). */
import { transport } from "@/transport";
import { RPC } from "@/rpc";

// ── Mod Hub (mirrors `wowsp_tauri_shared`, see commands/mod_hub.rs) ────────

/** Plugin category from on-disk structure signatures (mod-formats.md). */
export type ModKind = "voice" | "skin" | "script" | "textures" | "gui" | "patch";

/** One extension bucket of a texture-override tree's content. */
export interface TextureFileKind {
  /** Lowercase extension, `.bak` suffix stripped (`dds`, `mfm`, …). */
  ext: string;
  count: number;
}

/** Structured breakdown of what a texture-override tree covers — every value
 *  is a language-neutral code the UI localizes (nations/species/categories). */
export interface TextureAnalysis {
  fileCount: number;
  fileKinds: TextureFileKind[];
  categories: string[];
  nations: string[];
  species: string[];
  /** Ship/component units parsed from file names (`JSB039 Yamato 1945`). */
  ships: string[];
  spaceNames: string[];
  truncated: boolean;
}

/** One classified plugin found installed under `res_mods/<version>/`. */
export interface InstalledMod {
  kind: ModKind;
  name: string;
  /** Scan-time notices — e.g. another skin overriding the same ship id. */
  warnings?: string[];
  /** PnF ship id / voice-over selector label, when the format carries one. */
  detail?: string | null;
  /** Structured content breakdown, `kind === "textures"` only. */
  textureAnalysis?: TextureAnalysis | null;
  /** Primary res_mods-relative path — the key the unit commands take.
   *  Manifest-only rows (no files matched on disk) key on the mod name. */
  relPath: string;
  /** Every root the unit spans (res_mods-relative, disjoint). */
  paths: string[];
  /** True when every file of the unit is renamed with a `.bak` suffix. */
  disabled: boolean;
  /** Version from Aslain's installed_mods.xml, when manifest-backed. */
  version?: string | null;
  /** Catalog entry id the unit paired against at scan time (name or
   *  Aslain-alias match against the online index) — drives the localized
   *  display name. Absent when nothing paired. */
  identity?: string | null;
  /** True when this unit's paths overlap files a WoWSP ledger record
   *  claims (same install + bin version) while the record is not the
   *  unit's own and does not cover the whole tree — the "contested tree"
   *  badge. Absent when false. */
  contested?: boolean;
  /** The concrete files whose bytes no claiming record's recorded hash
   *  verifies — the "what exactly" behind a contested badge. Absent when
   *  the tree is not contested. */
  contestedFiles?: string[];
  /** Sample of the preview/screenshot junk files under this unit's paths
   *  (capped, res_mods-relative live names) — the warning strip's tooltip.
   *  Absent when the scan found none (older payloads stay byte-identical). */
  junkFiles?: string[];
  /** Total preview/screenshot junk files under this unit's paths (the
   *  sample above is capped). Absent when zero. */
  junkCount?: number;
}

/** One unit the purge could not reinstall. */
export interface PurgeSkip {
  name: string;
  reason: string;
}

/** Result of the "purge every mod, then reinstall only WoWSP-managed ones"
 *  reset (`mod_hub_purge_reinstall`). */
export interface PurgeReinstallReport {
  removedFiles: number;
  reinstalled: string[];
  /** Units copied back from the old tree and registered as WoWSP local
   *  installs (the adoption scope). */
  adopted: string[];
  skipped: PurgeSkip[];
  /** Where the previous tree now lives (nothing deleted before the caller
   *  holds this path). */
  backupPath?: string | null;
}

/** One catalog unit recorded in an unfinished purge's state marker
 *  (`wowsp-purge-state.json`) — the resume feeds the id (and its scheme)
 *  back through the verified reinstall path. */
export interface PurgePlanUnit {
  id: string;
  name: string;
  preset?: string | null;
}

/** The unfinished-purge state marker inside a backup dir: what the flow
 *  planned vs what already completed. Presence alone = the purge never
 *  finished (a completed flow removes the marker). */
export interface PurgeMarkerInfo {
  /** `wowsp-only` | `adopt-foreign`. */
  mode: string;
  planned: PurgePlanUnit[];
  done: PurgePlanUnit[];
  /** Local unit names the adoption pass re-registers on resume. */
  known?: string[];
  /** RFC3339 stamp of the moment the purge started. */
  startedAt: string;
}

/** One `res_mods.wowsp-purge-*` backup directory of the install's bin
 *  tree, newest first (`mod_hub_purge_backups`). */
export interface PurgeBackup {
  dirName: string;
  path: string;
  /** Unix seconds parsed from the directory name. */
  stamp: number;
  fileCount: number;
  /** The unfinished-purge marker exists — resolve (resume / mark done)
   *  before a new purge or a delete. */
  hasMarker: boolean;
  marker?: PurgeMarkerInfo | null;
}

/** Result of finishing an interrupted purge through the same verified
 *  reinstall path the purge used (`mod_hub_purge_backup_resume`). */
export interface PurgeResumeReport {
  /** Units the marker already carried as done before this resume. */
  resumedDone: number;
  reinstalled: string[];
  /** Units copied back from the backup and registered as WoWSP local
   *  installs (the adoption pass). */
  adopted: string[];
  skipped: PurgeSkip[];
  backupPath: string;
}

/** Result of folding a purge backup back into the live res_mods
 *  (keep-new: live copies always win; a conflict-free merge deletes the
 *  backup, a conflicted one keeps it whole). */
export interface PurgeBackupRestoreReport {
  mergedFiles: number;
  /** Live-owned conflicts plus bookkeeping/probe files (never transplanted). */
  skippedFiles: number;
  /** The live tree already owned these paths — the keep-the-backup signal. */
  conflictFiles: number;
  backupRemoved: boolean;
}

/** Result of cleaning one installed unit's preview/screenshot junk
 *  (`mod_hub_clean_unit_junk`) — the warning strip's action. */
export interface JunkCleanReport {
  relPath: string;
  removedFiles: number;
}

/** Result of toggling one installed plugin's `.bak` state. */
export interface UnitToggleReport {
  relPath: string;
  /** State after the toggle: true = files renamed to `.bak`. */
  disabled: boolean;
  renamedFiles: number;
}

/** One subtree copy in an install plan (package rel → res_mods rel). */
export interface PackagePlanEntry {
  fromRel: string;
  toRel: string;
}

/** Install plan for an unpacked plugin directory. */
export interface PackagePlan {
  kind: ModKind;
  name: string;
  detail?: string | null;
  entries: PackagePlanEntry[];
  warnings: string[];
  /** Structured breakdown of the override trees, when present. */
  textureAnalysis?: TextureAnalysis | null;
}

/** Disk footprint of one client's whole mod tree (stat-only walk). */
export interface ClientUsage {
  totalBytes: number;
  files: number;
  units: number;
}

/** Result of applying a plan to a game install. */
export interface InstallReport {
  name: string;
  binVersion: string;
  wroteFiles: number;
  warnings: string[];
  /** Which other installed mods this install overwrote files of. */
  conflicts?: string[];
  /** Pre-release bin versions the files were mirrored into. */
  mirroredBins?: string[];
  /** The install was SKIPPED as a rule — a quiet per-client note, never a
   *  failure — because one of the fan-out gates answered for it (see
   *  skippedKind). */
  skipped?: string;
  /** WHICH gate answered `skipped`: the version gate (the pack's published
   *  range confidently excludes this client) or the package-capability gate
   *  (this client does not ship the font assets the package's glue loads).
   *  Absent on landed reports and on skips from an older backend (the webui
   *  falls back to the version wording then). */
  skippedKind?: InstallSkipKind;
  /** Preview/screenshot junk files the install skipped instead of writing
   *  (pack screenshots, Explorer noise). Absent when zero so junk-free
   *  reports keep their older wire shape. */
  prunedFiles?: number;
}

/** The fan-out gate that answered an install skip (wire: skippedKind). */
export type InstallSkipKind = "version" | "package";

// ── Custom import (自定义导入安装) ──────────────────────────────────────────

/** What a custom import turns a raw local asset into. Each kind carries its
 *  own compliance rule (see the Rust custom_import module): a video becomes
 *  the login clip's WebM tiers, a voice pack becomes a `banks/mods/<bank>`
 *  tree, and texture/misc payloads must already carry a res_mods-shaped
 *  override root. */
export type CustomImportKind = "video" | "voice" | "texture" | "misc";

/** One blocking reason the wizard's "next" stays disabled. `code` is
 *  language-neutral (the UI localizes it); `detail` is the value the
 *  sentence interpolates (an extension, …). */
export interface CustomImportProblem {
  code: string;
  detail?: string;
}

/** Step-2 verdict of the custom-import wizard. */
export interface CustomImportProbe {
  path: string;
  /** Leaf name of the picked entry (file or folder). */
  fileName: string;
  /** True for the video kind's single-file source. */
  isFile: boolean;
  /** File length, or a bounded sum of the folder's files. */
  sizeBytes: number;
  /** The res_mods-relative shape the import would produce (tiers, banks,
   *  payload roots) — language-neutral paths shown verbatim. */
  structure: string[];
  /** Empty means the import may proceed. */
  problems: CustomImportProblem[];
}

/** A landed custom import: the standard install report plus the layer id the
 *  payload was adopted as (absent when it stayed a plain install). */
export interface CustomImportReport extends InstallReport {
  layerId?: string;
}

/** One progress tick of `wowsp://custom-import-progress`. */
export interface CustomImportProgress {
  stage: string;
  percent: number;
}

// ── Mod Hub online catalog (mirrors wowsp_tauri_shared, commands/mod_catalog.rs) ──

/** One downloadable package of a catalog entry (mod-hub release asset). */
export interface CatalogPackage {
  url: string;
  sha256: string;
  size: number;
  name: string;
}

/** Localized name + one-line description (from the wowsp:i18n thread block). */
export interface CatalogEntryI18n {
  name: string;
  description: string;
}

/** One named scheme of a catalog entry — e.g. a marker mod's color
 *  palette, or one variant of a folded style family (the six team
 *  panels, five traffic-light forms…). Installing with a preset id
 *  downloads its packages instead of the entry's default list. */
export interface CatalogPreset {
  id: string;
  nameZh: string;
  nameEn: string;
  packages: CatalogPackage[];
  /** This scheme's own preview screenshot (GitHub user-attachment URL):
   *  folded style families carry one per variant so the detail pane
   *  swaps images as the button group moves; absent when only the
   *  entry-level preview exists. */
  preview?: string | null;
  /** Scheme note (Chinese) — the variant's caveats (mutual exclusions,
   *  replay breakage…), rendered under the scheme buttons. */
  descZh?: string | null;
  /** Scheme note (English) — the non-zh fallback. */
  descEn?: string | null;
}

/** The latest version payload of one mod in `mod-index.json`. */
/** One clickable author tag: the credited name plus its official page. */
export interface CatalogAuthor {
  name: string;
  url: string;
}

export interface CatalogEntry {
  id: string;
  /** `battle | minimap | port | text | skin | ui | voice | video | audio | model`
   *  (see features/modhub/taxonomy.ts — the curated index vocabulary). */
  category: string;
  /** Discussions thread carrying the full post (source, hashes, feedback). */
  discussion?: number | null;
  version: string;
  /** Game-version range as published, e.g. `>=15.7 <15.8`. */
  game: string;
  /** Ships inside the WoWSP app — listed, not downloadable. */
  bundled?: boolean;
  /** Withdrawn from the catalog (its discussion thread was closed) —
   *  hidden from lists/search; deep links surface an unavailable notice. */
  delisted?: boolean;
  /** Named install-time schemes (palette, position, display mode…); the
   *  first one is the default and mirrors the plain package list. */
  presets?: CatalogPreset[];
  /** Registry tag ids (licensed, AI-generated, IP origins…). */
  tags?: string[];
  /** Server-applicability realm codes — a subset of the five canonical
   *  codes (`ru`/`eu`/`na`/`asia`/`cn`, see features/modhub/servers.ts).
   *  Absent/empty, or all five at once, means the entry is universal;
   *  otherwise it applies only on the listed servers. Absent on older
   *  indexes. */
  servers?: string[];
  title: string;
  nameZh: string;
  nameEn: string;
  description: string;
  /** Mod author tags, one per credited author (thread `authors:`
   *  front-matter resolved through the registry, attribution order). An
   *  author with an empty url renders without a link; an empty list
   *  renders no tag at all. */
  authors: CatalogAuthor[];
  packages: CatalogPackage[];
  /** Localized variants keyed by BCP-47 locale; empty for older posts. */
  i18n: Record<string, CatalogEntryI18n>;
  /** Foreign-installer names this entry answers to exactly (Aslain
   *  manifest row ids and on-disk directory names) — the pairing alias
   *  channel. Absent on older indexes. */
  aliases?: string[];
  /** First preview screenshot (GitHub user-attachment URL); absent when
   *  the discussion carries no image. */
  preview?: string | null;
  /** Standard preview clip (thread front-matter `preview_video:`): a short
   *  AV1-in-MP4 (H.264 fallback) 720p clip hosted on the mod-hub release or
   *  a GitHub media URL. Rendered behind a play button; absent entries keep
   *  the screenshot preview. */
  previewVideo?: string | null;
  /** Folded style family: legacy one-entry-per-variant catalog ids →
   *  preset ids (e.g. `battle.panel.ttaro` → `ttaro`). Ledger pairing
   *  treats a record under a superseded id as this entry installed with
   *  that scheme, and install rewinds those records first — family
   *  styles are mutually exclusive variants of one HUD element. Absent
   *  on unfolded entries. */
  supersedes?: Record<string, string> | null;
}

/** Parsed `mod-index.json` — the online plugin list the hub page renders. */
export interface CatalogIndex {
  /** Upstream catalog stamp, e.g. `v.15.7.0 #10 (2026.08.30)`. */
  sourceVersion: string;
  gameVersion: string;
  fetchedAt: string;
  mods: CatalogEntry[];
}

/** Install book-keeping for one mod (`mods/installed.json`). */
export interface ModInstallRecord {
  id: string;
  name: string;
  version: string;
  category: string;
  /** `mod-hub` for catalog installs, `local` for folder installs. */
  source: string;
  discussion?: number | null;
  /** Install-time scheme the user picked (see CatalogPreset). */
  preset?: string | null;
  binVersion: string;
  installedAt: string;
  files: string[];
  restoreDir?: string | null;
  /** Game install this record belongs to (empty on legacy records). */
  gameRoot?: string;
  /** Per-file SHA-256 (lowercase hex) of the SHARED-COMPONENT files the
   *  install wrote, keyed by normalized res_mods-relative path (absent on
   *  records written before the field existed). Advisory handoff
   *  metadata — no webui behavior change this round. */
  hashes?: Record<string, string> | null;
  /** Capture-time SHA-256 of the restore LAYERS the install took of the
   *  same shared files (the pre-overwrite bytes the uninstall verifies
   *  before restoring). Absent on legacy records. */
  snapshotHashes?: Record<string, string> | null;
  /** Component roots (registry spellings, e.g. `pnfmods/ttaromodutils/`)
   *  whose shared runtime trees this pack depends on: the shared files
   *  live in the per-component `shared.*` ledger record instead of this
   *  one, and this edge is how the pack still counts as a consumer.
   *  Empty on legacy records (their inlined shared files cover them).
   *  Records whose id starts with `shared.` never pair with a catalog
   *  entry and must stay off user-facing rows. */
  sharedRoots?: string[];
}

/** One package's expected write map — the read-only classifier over an
 *  on-demand extraction (mirrors wowsp_tauri_shared::PackageFilePreview). */
export interface PackageFilePreview {
  name: string;
  size: number;
  /** res_mods-relative destinations (`@game/…` for game-root drops). */
  files: string[];
  warnings: string[];
}

/** Per-package write maps + the bin version the preview tree roots at
 *  (mirrors wowsp_tauri_shared::CatalogFilePreview). */
export interface CatalogFilePreview {
  binVersion: string;
  packages: PackageFilePreview[];
}

/** One localized tag definition from the mod-tags registry (mirrors
 *  `wowsp_tauri_shared::CatalogTag`). Tags decorate entries beyond their
 *  category: licensed / AI-generated feature markers, IP origins… */
export interface CatalogTag {
  id: string;
  /** `feature | ip | …` — drives badge styling. */
  kind: string;
  /** Display names keyed by BCP-47 locale. */
  i18n: Record<string, string>;
}

/** The registry (bundled + remotely refreshable). */
export interface CatalogTagIndex {
  schema: number;
  tags: CatalogTag[];
}

/** One foreign-installer unit (mirrors `wowsp_tauri_shared::ForeignModUnit`):
 *  a mod Aslain's modpack or WG's ModStation put on disk, with a best-effort
 *  catalog pairing. WoWSP describes these, never manages them. */
export interface ForeignModUnit {
  /** `aslain | modstation`. */
  installer: string;
  key: string;
  name: string;
  version?: string | null;
  /** Catalog id this unit pairs against, when a match existed. */
  identity?: string | null;
  /** True when the unit's tree overlaps files a WoWSP ledger record
   *  claims (Aslain rows inherit the verdict of the installed unit
   *  anchored under the same name). Absent when false. */
  contested?: boolean;
}

/** The boot re-installer footprint of a live res_mods (mirrors
 *  `wowsp_tauri_shared::BootInstallerInfo`): the PnFMods/ModsInstaller_*
 *  unit Aslain's modpack ships, whose Main.py re-runs the installer at
 *  every game start and re-applies its descriptor XMLs — the engine
 *  behind WoWSP rewrites and Aslain rewrites undoing each other. */
export interface BootInstallerInfo {
  /** The unit's res_mods-relative tree root (e.g.
   *  `PnFMods/ModsInstaller_4_3_1`). */
  unitRelPath: string;
  /** Version digit encoded in the directory name, when present. */
  version?: string | null;
  /** File names (stems) of the unit's mods/*.xml — the rows it would
   *  re-apply at every game start, sorted. */
  descriptors: string[];
  /** installed_mods.xml rows whose names match those descriptors (or the
   *  unit's own name) — exactly what a disarm cuts. */
  manifestRows: string[];
}

/** What the disarm did: the unit tree removed and the foreign manifest
 *  rows cut. */
export interface BootInstallerDisarmReport {
  removedFiles: number;
  cutRows: number;
}

/** One previewable file under an installed unit (mirrors
 *  `wowsp_tauri_shared`-adjacent AssetFileInfo in commands/mod_hub/assets.rs). */
export interface AssetFileInfo {
  rel: string;
  size: number;
  /** `image | audio | video | model`. */
  kind: string;
  ext: string;
  /** True when the pane can play it (video through the asset protocol,
   *  `.wem` through the on-read transcode). */
  playable: boolean;
  /** Wwise event this voice line answers to (from the pack's mod.xml) —
   *  the localized scenario-title key for audio rows. */
  sceneEvent?: string;
  /** State qualifier when the event assigns files per state. */
  sceneState?: string;
  /** 1-based variation index when an event slot lists several files. */
  sceneIndex?: number;
}

/** Browser-ready payload of one asset (a data URL). */
export interface AssetPayload {
  dataUrl: string;
}

/** One cached GLB part of a custom-model preview (mirrors
 *  ModelPreviewPart in commands/mod_hub/model_preview.rs). */
export interface ModelPreviewPart {
  /** res_mods-relative source path. */
  rel: string;
  /** Absolute path of the cached GLB — asset-protocol URL-able. */
  path: string;
  /** GLB size in bytes. */
  size: number;
}

/** ModAPI loader-marker health of the live res_mods (client.ts counterpart
 *  of wowsp_tauri_shared::PnfLoaderStatus). */
export interface PnfLoaderStatus {
  pnfModsPresent: boolean;
  markerPresent: boolean;
}

/** One loader verdict kind from profile/python.log's recent sessions
 *  (client.ts counterpart of the kind codes in
 *  commands/mod_hub/loader_health.rs). */
export type LoaderHealthKind =
  | "signatureRefused"
  | "frameworkDataMissing"
  | "disabledByDependency"
  | "loadedOk";

/** One mod's loader verdict from the tail of profile/python.log — why it
 *  did (or did not) load in the last session. */
export interface LoaderHealthVerdict {
  /** Mod name the log line carried; null for the shared-framework verdict
   *  (it affects every TTaro dependent, not one mod). */
  modName?: string | null;
  kind: LoaderHealthKind;
  /** Short cause line (the log shapes carry no secrets). */
  detail: string;
  /** Raw 'YYYY-MM-DD HH:MM:SS.mmm' stamp of the backing line. */
  at: string;
}

/** Loader/runtime mod health parsed from an install's profile/python.log
 *  tail (`mod_hub_loader_health`). */
export interface LoaderHealthReport {
  logPath: string;
  linesScanned: number;
  /** Newest stamp seen on any scanned line — the last session's moment. */
  lastSessionAt?: string | null;
  /** Errors first (signature refusals, the shared framework's missing
   *  data, dependency-disabled mods), then the loaded-OK rows. */
  verdicts: LoaderHealthVerdict[];
}

/** An older `bin/<version>/` whose `res_mods` still carries files —
 *  stranded by a game update, invisible to the hub's installed list. */
/** Whether the live `res_mods` predates the client it feeds (a game
 *  update landed while mods were installed), with the override files
 *  whose staleness is load-bearing. Advisory only: a skin may replace a
 *  client asset on purpose, so nothing is disabled automatically. */
export interface TreeVersionInfo {
  /** Client version recorded when the tree was last written (absent when
   *  the tree carries no stamp). */
  treeGameVersion?: string;
  /** The client's current game version, off its own preferences pin. */
  gameVersion?: string;
  /** Both known and different — the tree was written for another client. */
  stale: boolean;
  /** res_mods-relative override files whose staleness matters. */
  riskyPaths: string[];
}

/** One candidate bin of the version-baseline picker. */
export interface BaselineBinCandidate {
  binVersion: string;
  /** The client version the tree's manifest was stamped with, when one
   *  exists. */
  stamp?: string;
  /** The bin keeps a res_mods tree the baseline carry can reclaim. */
  hasMods: boolean;
}

/** The mod hub's version-baseline state for one install: which mode is
 *  active (absent = follow the client), which bin the hub manages, which
 *  bin the client loads, and every candidate bin's stamp. */
export interface VersionBaselineInfo {
  /** The persisted pick: absent = auto, "latest", or a bin version. */
  mode?: string;
  /** The bin whose res_mods the hub manages right now. */
  baselineBin: string;
  /** The bin the client loads (the preferences pin), when recorded. */
  clientBin?: string;
  /** The client's current game version (the pin's version tuple). */
  clientVersion?: string;
  /** The managed tree's own stamp, when it carries one. */
  baselineStamp?: string;
  /** The persisted bin pick names a directory that no longer exists. */
  pinnedMissing: boolean;
  /** Every numeric bin, ascending. */
  candidates: BaselineBinCandidate[];
}

/** What setting a baseline did: the resolved baseline plus the carry's
 *  copy counts (both zero when only the mode changed). */
export interface VersionBaselineSetReport {
  baseline: string;
  carriedFiles: number;
  skippedFiles: number;
}

export interface StaleBinInfo {
  binVersion: string;
  /** Unit names the scanner recognizes in the stranded tree. */
  mods: string[];
  fileCount: number;
  /** The in-game stats plugin sits in this stranded tree (live or
   *  disabled): migrating the bin reinstalls it into the current one. */
  probeInstalled?: boolean;
}

/** Result of migrating a stranded old-version `res_mods` into the current
 *  one (keep-new: files the current tree already has stay untouched). */
export interface MigrateReport {
  fromVersion: string;
  toVersion: string;
  movedFiles: number;
  skippedFiles: number;
  /** Wizard runs only: files marked "leave alone" that stayed in the old
   *  bin. Absent (0) from one-click migrations and older payloads. */
  ignoredFiles?: number;
  /** The in-game stats plugin was found stranded and freshly reinstalled
   *  into the current bin (embedded bytes). Absent from older payloads. */
  probeReinstalled?: boolean;
}

/** One stale-tree file in a migration plan — res_mods-relative, forward
 *  slashes. `identity` is the display name when the backend resolved one
 *  (always absent today: the webui matches catalog ids / Aslain dir
 *  aliases itself, see features/modhub/migrateIdentity.ts). */
export interface PlanFile {
  path: string;
  size: number;
  identity?: string | null;
}

/** The migration wizard's pre-flight classification of one stale bin:
 *  duplicates (identical content already in the destination) and superseded
 *  files (same path, different content — the newer copy wins) are deleted;
 *  `decide` files are stale-only and follow the user's per-file choice. */
export interface MigrationPlan {
  fromVersion: string;
  toVersion: string;
  duplicate: PlanFile[];
  superseded: PlanFile[];
  decide: PlanFile[];
}

/** What a ledger reconciliation cleaned up (ghost records, orphan
 *  snapshot dirs) and how many junk record names it re-resolved. */
export interface ReconcileReport {
  droppedRecords: number;
  removedRestoreDirs: number;
  healedNames: number;
}

/** Result of uninstalling a catalog mod. */
export interface UninstallReport {
  id: string;
  name: string;
  removedFiles: number;
  restoredFiles: number;
  /** Advisory notices — e.g. snapshot layers skipped because their bytes
   *  failed the record's stored SHA-256. Absent when empty (older builds
   *  never send it). */
  warnings?: string[];
}

/** Mod-install progress, the store-side projection of a
 *  `DownloadProgress` tick with `kind: "mod-package"` (the package
 *  counters come from the event's `detail`). */
export interface CatalogProgress {
  id: string;
  /** `download | installing | done`. */
  phase: string;
  package: number;
  packages: number;
  received: number;
  total: number;
}

// ── Layered resource packs (美化定制分层; mirrors the backend's camelCase wire) ──

/** How a layer participates in the render: an override replaces the same
 *  paths below it, an additive pack contributes new paths, and a
 *  registered pack only registers slots (no gameplay files of its own). */
export type LayerClass = "override" | "additive" | "registered";

/** One installed pack in the Minecraft-style layer stack. `priority` is
 *  0-based with 0 = top = highest; legacy layers (managed=false) are pinned
 *  at the bottom and never reorder. */
export interface ModLayer {
  packId: string;
  name: string;
  version: string;
  category: string;
  layerClass: LayerClass;
  enabled: boolean;
  priority: number;
  /** Declared render slots, e.g. `ship:JSB039` / `voice:MyBank`. */
  slots: string[];
  fileCount: number;
  winningCount: number;
  shadowedCount: number;
  /** packId of the single layer shadowing this one; null at the top. */
  coveredBy: string | null;
  /** False = legacy install: pinned bottom, not reorderable, needs a
   *  reinstall to join the layered stack. */
  managed: boolean;
  /** res_mods-relative directory holding this layer's video files, when it
   *  ships any — the detail pane's inline player lists it. */
  videoDir?: string;
}

/** One render slot claimed by several packs at once. */
export interface LayerSlotConflict {
  slot: string;
  packIds: string[];
}

/** The whole layered stack as the backend persists it. */
export interface LayerStack {
  layers: ModLayer[];
  /** False = the saved order has not been rendered into the game yet. */
  rendered: boolean;
  generation: number;
  slotConflicts: LayerSlotConflict[];
  gameVersion: string | null;
}

/** One render pass's totals (the report modal's numbers). */
export interface LayerRenderReport {
  written: number;
  removed: number;
  unchanged: number;
  blockedForeign: number;
  warnings: string[];
  generation: number;
}

/** One rendered path's winner and the layers it shadows. */
export interface LayerPathWinner {
  path: string;
  packId: string | null;
  shadowed: string[];
  foreign: boolean;
}

export const modHubApi = {
  modHubClientUsage: (gameRoot: string) =>
    transport.invoke<ClientUsage>(RPC.mod_hub_client_usage, { gameRoot }),
  modHubScanInstalled: (gameRoot: string) =>
    transport.invoke<InstalledMod[]>(RPC.mod_hub_scan_installed, { gameRoot }),
  modHubForeignUnits: (gameRoot: string) =>
    transport.invoke<ForeignModUnit[]>(RPC.mod_hub_foreign_units, { gameRoot }),
  modHubListAssets: (gameRoot: string, relPath: string) =>
    transport.invoke<AssetFileInfo[]>(RPC.mod_hub_list_assets, { gameRoot, relPath }),
  modHubReadAsset: (gameRoot: string, relPath: string) =>
    transport.invoke<AssetPayload>(RPC.mod_hub_read_asset, { gameRoot, relPath }),
  /** Absolute path of one installed asset, for Tauri's asset protocol. Video
   *  previews use it instead of a data URL: the player streams the file, so
   *  its bytes never cross IPC. */
  modHubAssetFilePath: (gameRoot: string, relPath: string) =>
    transport.invoke<string>(RPC.mod_hub_asset_file_path, { gameRoot, relPath }),
  /** Custom-model 3D preview: expand a `.geometry` click into its family's
   *  cached GLB parts (hull base + sections, or a standalone mesh). */
  modHubReadModel: (gameRoot: string, relPath: string) =>
    transport.invoke<ModelPreviewPart[]>(RPC.mod_hub_read_model, { gameRoot, relPath }),
  modHubClassifyPath: (sourcePath: string) =>
    transport.invoke<PackagePlan>(RPC.mod_hub_classify_path, { sourcePath }),
  /** Native folder picker for the local-package source (audit H-3): the
   *  picked path is the only install source the backend accepts. */
  modHubPickSource: () => transport.invoke<string | null>(RPC.mod_hub_pick_source),
  modHubInstall: (sourceRoot: string, gameRoot: string) =>
    transport.invoke<InstallReport>(RPC.mod_hub_install, { sourceRoot, gameRoot }),
  /** Native single-file picker for the custom import's video kind — the
   *  picked path is registered as a session grant, exactly like the folder
   *  picker's. */
  modHubPickCustomFile: () =>
    transport.invoke<string | null>(RPC.mod_hub_pick_custom_file),
  /** Step-2 verdict: what the picked path is, its size, the res_mods shape
   *  the import would produce and every reason it cannot run. Read-only. */
  modHubProbeCustomImport: (
    kind: CustomImportKind,
    sourcePath: string,
    displayName?: string | null,
  ) =>
    transport.invoke<CustomImportProbe>(RPC.mod_hub_probe_custom_import, {
      kind,
      sourcePath,
      displayName: displayName || null,
    }),
  /** Step-3 action: stage, classify, install through the local pipeline and
   *  adopt the payload into the beautify layer stack. */
  modHubImportCustom: (
    gameRoot: string,
    kind: CustomImportKind,
    sourcePath: string,
    displayName?: string | null,
  ) =>
    transport.invoke<CustomImportReport>(RPC.mod_hub_import_custom, {
      gameRoot,
      kind,
      sourcePath,
      displayName: displayName || null,
    }),
  /** Transcode/install progress of ONE custom import
   *  (`wowsp://custom-import-progress`). Browser-dev transports have no
   *  push channel, so the call may resolve to undefined. */
  listenCustomImportProgress: (
    handler: (p: CustomImportProgress) => void,
  ) =>
    transport.listen?.<CustomImportProgress>(
      "wowsp://custom-import-progress",
      handler,
    ),
  /** Toggle one installed plugin's temporary disable state: disabling
   *  renames every file with a `.bak` suffix, enabling strips it again. */
  modHubSetUnitEnabled: (relPath: string, gameRoot: string, enabled: boolean) =>
    transport.invoke<UnitToggleReport>(RPC.mod_hub_set_unit_enabled, {
      relPath,
      gameRoot,
      enabled,
    }),
  /** Uninstall one installed plugin unit (deletes its files, restores
   *  snapshotted originals, syncs the Aslain manifest when relevant). */
  modHubUninstallUnit: (relPath: string, gameRoot: string) =>
    transport.invoke<UninstallReport>(RPC.mod_hub_uninstall_unit, { relPath, gameRoot }),
  /** Delete the preview/screenshot junk files under one installed unit
   *  (its `junkCount`/sample come from the scan): pack screenshots and
   *  Explorer noise are never functional, so the unit's functional files
   *  stay untouched and the ledger's file list drops the removed paths. */
  modHubCleanUnitJunk: (gameRoot: string, relPath: string) =>
    transport.invoke<JunkCleanReport>(RPC.mod_hub_clean_unit_junk, { gameRoot, relPath }),
  /** Uninstall a ModStation unit by manifest key — removes its whole tree
   *  under bin/<version>/mods/ (outside res_mods, invisible to unit ops). */
  modHubUninstallModstationUnit: (gameRoot: string, key: string) =>
    transport.invoke<null>(RPC.mod_hub_uninstall_modstation_unit, { gameRoot, key }),
  /** Older `bin/<version>` dirs whose res_mods still carries stranded mods. */
  modHubStaleVersions: (gameRoot: string) =>
    transport.invoke<StaleBinInfo[]>(RPC.mod_hub_stale_versions, { gameRoot }),
  /** Whether the LIVE mod tree predates the client it now feeds, plus the
   *  files whose staleness silently breaks a rendered scene (loose gui/
   *  glue overrides and gui/fonts). Read-only; never blocks or deletes. */
  modHubTreeVersion: (gameRoot: string) =>
    transport.invoke<TreeVersionInfo>(RPC.mod_hub_tree_version, { gameRoot }),
  /** The hub's version-baseline state (the ⋯ menu's picker): which bin
   *  the hub manages vs. which one the client loads. */
  modHubVersionBaseline: (gameRoot: string) =>
    transport.invoke<VersionBaselineInfo>(RPC.mod_hub_version_baseline, { gameRoot }),
  /** Set the version baseline: "auto" (follow the client), "latest"
   *  (force the newest staged bin) or a numeric bin version. Switching
   *  carries the managed tree into the target (copy-missing only). */
  modHubSetVersionBaseline: (gameRoot: string, baseline: string) =>
    transport.invoke<VersionBaselineSetReport>(RPC.mod_hub_set_version_baseline, {
      gameRoot,
      baseline,
    }),
  /** ModAPI loader-marker health: PnF content with a missing
   *  PnFModsLoader.py marker loads nothing in game. */
  modHubPnfLoaderStatus: (gameRoot: string) =>
    transport.invoke<PnfLoaderStatus>(RPC.mod_hub_pnf_loader_status, { gameRoot }),
  /** Loader/runtime mod health from the tail of profile/python.log —
   *  signature refusals, the shared TTaro framework's missing data,
   *  dependency-disabled mods and the quiet loaded-OK rows. */
  modHubLoaderHealth: (gameRoot: string) =>
    transport.invoke<LoaderHealthReport>(RPC.mod_hub_loader_health, { gameRoot }),
  /** Write the missing PnFModsLoader.py marker back (gated). */
  modHubRestorePnfLoaderMarker: (gameRoot: string) =>
    transport.invoke<boolean>(RPC.mod_hub_restore_pnf_loader_marker, { gameRoot }),
  /** The boot re-installer footprint (PnFMods/ModsInstaller_*), when one
   *  lives in the tree — null means the strip stays hidden. */
  modHubBootInstaller: (gameRoot: string) =>
    transport.invoke<BootInstallerInfo | null>(RPC.mod_hub_boot_installer, { gameRoot }),
  /** DISARM the boot re-installer: remove its unit and cut every manifest
   *  row it would re-apply (gated like every res_mods mutation). */
  modHubDisarmBootInstaller: (gameRoot: string) =>
    transport.invoke<BootInstallerDisarmReport>(RPC.mod_hub_disarm_boot_installer, { gameRoot }),
  /** Move a stranded old-version res_mods into the current one (keep-new). */
  modHubMigrateStaleBin: (gameRoot: string, fromVersion: string) =>
    transport.invoke<MigrateReport>(RPC.mod_hub_migrate_stale_bin, {
      gameRoot,
      fromVersion,
    }),
  /** Migration wizard step 1: classify the stale tree into duplicate /
   *  superseded / decide buckets (read-only). */
  modHubMigrationPlan: (gameRoot: string, fromVersion: string) =>
    transport.invoke<MigrationPlan>(RPC.mod_hub_migration_plan, {
      gameRoot,
      fromVersion,
    }),
  /** Migration wizard step 2: apply the reviewed plan — `keep` lists the
   *  decide paths to carry over, `ignore` the ones to leave untouched in
   *  the stale bin, everything else is cleaned up. */
  modHubMigrationExecute: (
    gameRoot: string,
    fromVersion: string,
    keep: string[],
    ignore: string[],
  ) =>
    transport.invoke<MigrateReport>(RPC.mod_hub_migration_execute, {
      gameRoot,
      fromVersion,
      keep,
      ignore,
    }),
  /** Is safe mode visible (current res_mods quarantined, or a stranded
   *  twin in an old version dir)? */
  modHubSafeMode: (gameRoot: string) =>
    transport.invoke<boolean>(RPC.mod_hub_safe_mode, { gameRoot }),
  /** Quarantine (or restore) the current res_mods in one atomic rename. */
  modHubSetSafeMode: (gameRoot: string, enabled: boolean) =>
    transport.invoke<boolean>(RPC.mod_hub_set_safe_mode, { gameRoot, enabled }),
  /** Move EVERY mod out of the load path, then reinstall only the units
   *  WoWSP's own ledger records (the "all mods must come from WoWSP" reset). */
  modHubPurgeReinstall: (
    gameRoot: string,
    mode: "wowsp-only" | "adopt-foreign",
  ) =>
    transport.invoke<PurgeReinstallReport>(RPC.mod_hub_purge_reinstall, {
      gameRoot,
      mode,
    }),
  /** Every purge-backup directory under the install's bin tree, newest
   *  first; `hasMarker` marks a purge that never finished. */
  modHubPurgeBackups: (gameRoot: string) =>
    transport.invoke<PurgeBackup[]>(RPC.mod_hub_purge_backups, { gameRoot }),
  /** Permanently delete a COMPLETED purge backup (refuses while the
   *  unfinished marker is still there). */
  modHubPurgeBackupDelete: (gameRoot: string, dirName: string) =>
    transport.invoke<null>(RPC.mod_hub_purge_backup_delete, { gameRoot, dirName }),
  /** Drop ONLY the unfinished marker — the backup becomes a plain
   *  completed snapshot (files kept). */
  modHubPurgeBackupDismiss: (gameRoot: string, dirName: string) =>
    transport.invoke<null>(RPC.mod_hub_purge_backup_dismiss, { gameRoot, dirName }),
  /** Fold the backup's files back into live res_mods (keep-new: live
   *  copies win; a conflict-free merge deletes the backup). */
  modHubPurgeBackupRestore: (gameRoot: string, dirName: string) =>
    transport.invoke<PurgeBackupRestoreReport>(RPC.mod_hub_purge_backup_restore, {
      gameRoot,
      dirName,
    }),
  /** Finish an interrupted purge: the remaining planned units through
   *  the verified reinstall path, then the adoption pass. */
  modHubPurgeBackupResume: (gameRoot: string, dirName: string) =>
    transport.invoke<PurgeResumeReport>(RPC.mod_hub_purge_backup_resume, {
      gameRoot,
      dirName,
    }),
  /** Drop ghost ledger records and collect orphaned snapshot dirs. */
  modHubReconcile: (gameRoot: string) =>
    transport.invoke<ReconcileReport>(RPC.mod_hub_reconcile, { gameRoot }),
  // ── Mod Hub online catalog ──
  /** Fetch (or serve cached) `mod-index.json` from the mod-hub release. */
  modTags: () => transport.invoke<CatalogTagIndex>(RPC.mod_tags),
  modCatalogRefresh: (force: boolean) =>
    transport.invoke<CatalogIndex>(RPC.mod_catalog_refresh, { force }),
  /** Background revalidation swapped the cached index — open views
   *  reload silently (the next refresh serves the new copy instantly). */
  listenCatalogUpdated: (handler: () => void) =>
    transport.listen?.("wowsp://mod-catalog-updated", handler),
  modCatalogInstall: (
    modId: string,
    gameRoot: string,
    preset?: string,
    skipIncompatible?: boolean,
    skipPackageIncompatible?: boolean,
  ) =>
    transport.invoke<InstallReport>(RPC.mod_catalog_install, {
      modId,
      gameRoot,
      preset: preset ?? null,
      skipIncompatible: skipIncompatible ?? null,
      skipPackageIncompatible: skipPackageIncompatible ?? null,
    }),
  /** Read-only file preview: downloads the packages to a temp dir and
   *  classifies them there, never touching res_mods. */
  modCatalogPreviewFiles: (modId: string, gameRoot: string, preset?: string) =>
    transport.invoke<CatalogFilePreview>(RPC.mod_catalog_preview_files, {
      modId,
      gameRoot,
      preset: preset ?? null,
    }),
  // Stage an entry's packages into the per-entry payload cache (downloads
  // through the same mirror ladder + pkg cache an install uses; progress
  // rides preview:<id>) and return its previewable assets. Heavy — the pane
  // gates it behind an explicit download action.
  modCatalogStageAssets: (modId: string, preset?: string | null) =>
    transport.invoke<AssetFileInfo[]>(RPC.mod_catalog_stage_assets, {
      modId,
      preset: preset ?? null,
    }),
  // List the staged payload's previewable assets for the asked-for scheme
  // (local listing only — errors when the entry has not been staged, or was
  // staged for another scheme, so the pane offers its download again).
  modCatalogListAssets: (modId: string, preset?: string | null) =>
    transport.invoke<AssetFileInfo[]>(RPC.mod_catalog_list_assets, {
      modId,
      preset: preset ?? null,
    }),
  // One staged payload asset as a browser-ready payload (image thumbnail /
  // audio data URL incl. the .wem transcode); the scheme gate matches list.
  modCatalogReadAsset: (modId: string, preset: string | null | undefined, relPath: string) =>
    transport.invoke<AssetPayload>(RPC.mod_catalog_read_asset, {
      modId,
      preset: preset ?? null,
      relPath,
    }),
  /** Open a unit's folder (`bin/<version>/res_mods[/rel]`) in the OS file
   *  manager; an empty binVersion resolves to the client's current one. */
  modHubRevealPath: (gameRoot: string, binVersion: string, relPath?: string) =>
    transport.invoke<null>(RPC.mod_hub_reveal_path, {
      gameRoot,
      binVersion: binVersion || null,
      relPath: relPath || null,
    }),
  modCatalogUninstall: (modId: string, gameRoot: string) =>
    transport.invoke<UninstallReport>(RPC.mod_catalog_uninstall, { modId, gameRoot }),
  modHubRecords: () => transport.invoke<ModInstallRecord[]>(RPC.mod_hub_records),
  // ── Layered resource packs (美化定制分层) ──
  /** The saved (and rendered) layer stack: priorities, winners/shadowed
   *  counts, slot conflicts and the dirty flag. */
  modHubLayerStack: (gameRoot: string) =>
    transport.invoke<LayerStack>(RPC.mod_hub_layer_stack, { gameRoot }),
  /** Persist a new top-to-bottom order (packIds, index 0 = top). The
   *  backend marks the stack dirty; the caller renders afterwards. */
  modHubLayerSetOrder: (gameRoot: string, packIds: string[]) =>
    transport.invoke<LayerStack>(RPC.mod_hub_layer_set_order, { gameRoot, packIds }),
  /** Enable/disable one layer; the returned stack carries the new state
   *  (and may already be marked dirty). */
  modHubLayerSetEnabled: (gameRoot: string, packId: string, enabled: boolean) =>
    transport.invoke<LayerStack>(RPC.mod_hub_layer_set_enabled, {
      gameRoot,
      packId,
      enabled,
    }),
  /** Render the saved order into the game tree. Refused while the client
   *  runs, so the caller keeps the dirty state and surfaces the reason. */
  modHubLayerRender: (gameRoot: string) =>
    transport.invoke<LayerRenderReport>(RPC.mod_hub_layer_render, { gameRoot }),
  /** Per-path winner/shadow/foreign map — the render report modal's
   *  conflict-path list. */
  modHubLayerPaths: (gameRoot: string) =>
    transport.invoke<LayerPathWinner[]>(RPC.mod_hub_layer_paths, { gameRoot }),
  // A managed layer's previewable payload, listed straight from its store
  // (data/mods/layers/<pack>/<version>/files) so the pane can preview a pack
  // even while the stack is unrendered. Paths are layer-relative (the same
  // res_mods-shaped spelling the layer's files carry).
  modHubLayerListAssets: (packId: string, version: string) =>
    transport.invoke<AssetFileInfo[]>(RPC.mod_hub_layer_list_assets, { packId, version }),
  // One layer-store asset as a browser-ready payload (image thumbnail /
  // audio data URL); videos use the path command below instead.
  modHubLayerReadAsset: (packId: string, version: string, relPath: string) =>
    transport.invoke<AssetPayload>(RPC.mod_hub_layer_read_asset, { packId, version, relPath }),
  // Absolute path of one layer-store video, granted to Tauri's asset
  // protocol — the player streams it, so its bytes never cross IPC.
  modHubLayerAssetFilePath: (packId: string, version: string, relPath: string) =>
    transport.invoke<string>(RPC.mod_hub_layer_asset_file_path, { packId, version, relPath }),
};
