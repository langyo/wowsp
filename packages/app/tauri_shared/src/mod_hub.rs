use serde::{Deserialize, Serialize};

// ── Mod Hub (M10 groundwork) ────────────────────────────────────────────────

/// Plugin category, derived from on-disk structure signatures — see
/// docs/<lang>/designs/mod-formats.md for the full taxonomy and the real
/// package samples each variant mirrors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ModKind {
    /// WWise voice bank (`banks/mods/*` + AudioModification xml).
    Voice,
    /// PnF ship-model/camouflage mod (`PnFMods/*/Main.py` registering a ship).
    Skin,
    /// PnF or Unbound script mod whose `Main.py` registers no ship.
    Script,
    /// Direct file overrides under `content/` (`.dds` textures etc.).
    Textures,
    /// HUD art (`gui/ribbons`, `gui/BFGC/BattleWave`).
    Gui,
    /// Loose config patches (`ime_config.xml` …).
    Patch,
}

/// One file-extension bucket of a texture-override tree's content.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureFileKind {
    /// Lowercase extension with any `.bak` toggle suffix stripped (`dds`,
    /// `mfm`, …); files without one count as `none`.
    pub ext: String,
    pub count: u64,
}

/// Structured breakdown of what a texture-override tree actually covers, so
/// the UI can say more than the bare top-level folder name (`content`,
/// `particles`, …). Every value is a language-neutral code the frontend
/// localizes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureAnalysis {
    /// Total files seen under the tree (bounded walk).
    pub file_count: u64,
    /// Extension buckets, largest first (`dds` dominates pure texture packs,
    /// `mfm`/`visual`/`model` mark material & model overrides).
    pub file_kinds: Vec<TextureFileKind>,
    /// Path-signature categories: `gameplay`, `unlocks`, `content`,
    /// `particles`, `spaces`, `texts`, `system`, `camouflage`.
    pub categories: Vec<String>,
    /// Nation folder names under `content/gameplay|unlocks` (`japan`, …).
    pub nations: Vec<String>,
    /// Ship/component class folders under `content/gameplay` — `ship/<class>`
    /// collapses to the class (`battleship`, `gun`, `superstructure`, …).
    pub species: Vec<String>,
    /// Ship/component units parsed from texture file names
    /// (`JSB039_Yamato_1945_Hull_a.dds` → `JSB039 Yamato 1945`), unique by
    /// code, sorted. Empty when the tree carries no recognizable codes.
    pub ships: Vec<String>,
    /// Map folder names directly under `spaces/`.
    pub space_names: Vec<String>,
    /// True when the file budget cut the walk short — counts are lower bounds.
    pub truncated: bool,
}

/// One classified plugin found installed under `res_mods/<version>/`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledMod {
    pub kind: ModKind,
    pub name: String,
    /// PnF `registerShipMod(...)` ship id for skins; in-game voice-over option
    /// label for banks. `None` when the kind has no secondary identifier.
    pub detail: Option<String>,
    /// Structured content breakdown, `kind == Textures` only (see
    /// [`TextureAnalysis`]); `None` for every other kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub texture_analysis: Option<TextureAnalysis>,
    /// Primary path of the entry relative to the `res_mods/<version>/` root —
    /// the key the enable/uninstall commands take. Manifest-only rows (an
    /// `installed_mods.xml` entry with no matched files) key on the row name.
    pub rel_path: String,
    /// Every root the unit spans (res_mods-relative, disjoint). Directory
    /// paths keep their names; the disabled state lives in the FILES under
    /// them (`.bak` suffix), not in the directory names.
    #[serde(default)]
    pub paths: Vec<String>,
    /// Scan-time notices for this unit — e.g. another installed skin
    /// overriding the same ship id. Absent when empty (wire-compatible
    /// with older payloads).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// True when every file of the unit carries a `.bak` suffix (temporarily
    /// disabled). The scan recognizes `.bak` files so units survive being
    /// disabled and can be re-enabled.
    #[serde(default)]
    pub disabled: bool,
    /// Version reported by Aslain's `installed_mods.xml` when the unit is
    /// backed by a manifest entry. `None` for pure filesystem heuristics.
    #[serde(default)]
    pub version: Option<String>,
    /// Catalog entry id this unit paired against at scan time (name or
    /// alias match against the online index) — the hook the UI uses to show
    /// the entry's localized name instead of the raw directory name.
    /// `None` when nothing paired. Absent on the wire when unset so older
    /// payloads stay byte-identical.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
    /// True when this unit's paths overlap files a WoWSP ledger record
    /// claims (same install + bin version) — the "contested tree" badge:
    /// two writers each believe they own the tree, and the foreign boot
    /// re-installer keeps re-applying its side at every game start. Pure
    /// scan-time computation. Absent when false (older payloads stay
    /// byte-identical).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub contested: bool,
    /// The files whose bytes NO claiming record's recorded hash verifies —
    /// the concrete "who overwrote what" behind a true `contested` badge.
    /// Empty unless `contested` is true; absent on the wire otherwise
    /// (older payloads stay byte-identical).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contested_files: Vec<String>,
    /// Preview/screenshot "junk" files under this unit's paths (pack
    /// screenshots, Explorer thumbnails — see the app-side junk predicate):
    /// a sorted sample of at most 12 res_mods-relative LIVE names with the
    /// `.bak` toggle suffix stripped. Absent when no junk was found
    /// (older payloads stay byte-identical).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub junk_files: Vec<String>,
    /// Total junk files the scan found under the unit's paths (the sample
    /// above is capped, so this can be larger). Absent when zero, same
    /// wire-shape rule.
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub junk_count: u32,
}

/// Result of toggling one installed plugin's `.bak` state.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitToggleReport {
    pub rel_path: String,
    /// State AFTER the toggle: true = files renamed to `.bak`.
    pub disabled: bool,
    pub renamed_files: usize,
}

/// What `mod_hub_clean_unit_junk` did: the unit it cleaned and how many junk
/// files (live names and their `.bak` twins alike) it deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JunkCleanReport {
    pub rel_path: String,
    pub removed_files: usize,
}

/// One subtree copy the install performs: `fromRel` (relative to the package
/// root) lands at `toRel` (relative to the new `res_mods/<version>/`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackagePlanEntry {
    pub from_rel: String,
    pub to_rel: String,
}

/// Install plan for an unpacked plugin directory. Shown to the user before
/// `mod_hub_install` writes anything.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackagePlan {
    pub kind: ModKind,
    /// Display name: folder name, or the AudioModification `<Name>` /
    /// PnF ship id when the format carries a better one.
    pub name: String,
    /// Kind-specific secondary id (see `InstalledMod::detail`).
    pub detail: Option<String>,
    pub entries: Vec<PackagePlanEntry>,
    /// Non-fatal observations: missing loader marker will be auto-created,
    /// case-variant bank folders (`Mods` vs `mods`), overwrite targets.
    pub warnings: Vec<String>,
    /// Structured breakdown of the override trees in the plan (see
    /// [`TextureAnalysis`]); `None` when the package carries none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub texture_analysis: Option<TextureAnalysis>,
}

/// Disk footprint of one game install's whole mod tree — the entry-
/// clients window's per-client usage row (a stat-only bounded walk of
/// `res_mods`; a missing tree answers zeros, never an error).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientUsage {
    /// Sum of every regular file's length under `res_mods/`.
    pub total_bytes: u64,
    /// Regular files seen (the walk's caps bound this count).
    pub files: u32,
    /// Top-level entries under `res_mods/` (the units' roots).
    pub units: u32,
}

/// Result of applying a [`PackagePlan`] to a game install.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallReport {
    pub name: String,
    /// `bin/<version>` the files were written into.
    pub bin_version: String,
    pub wrote_files: usize,
    pub warnings: Vec<String>,
    /// The install was SKIPPED as a rule — a quiet per-client note, never
    /// a failure — because one of the fan-out gates answered for it (see
    /// [`InstallSkipKind`]). Carries the same sentence the warn path would
    /// log; absent on every landed report (wire-shape rule as
    /// conflicts/mirroredBins).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped: Option<String>,
    /// WHICH gate answered [`InstallReport::skipped`]: the two gates are
    /// independent, and the UI picks its sentence from this discriminant
    /// (the version wording lies about a client-capability skip). Absent on
    /// landed reports and on skips from a backend that predates the field —
    /// the webui falls back to the version wording then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped_kind: Option<InstallSkipKind>,
    /// Which other installed mods this install overwrote files of (also
    /// mirrored into `warnings`); kept separate so the UI can toast them
    /// without string-matching. Absent when empty so the wire shape of
    /// conflict-free reports stays byte-identical to older builds.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<String>,
    /// Pre-release `bin/<version>` builds the files were mirrored into
    /// (Steam stages the next version before the client switches). Absent
    /// when empty, same wire-shape rule as `conflicts`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mirrored_bins: Vec<String>,
    /// Preview/screenshot junk files the install skipped instead of writing
    /// (pack screenshots, explorer noise — see the app-side junk predicate).
    /// Absent when zero so junk-free reports keep their older wire shape.
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub pruned_files: usize,
}

/// Which fan-out gate answered an [`InstallReport::skipped`] report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InstallSkipKind {
    /// The pack's published game range confidently excludes this client's
    /// game version (`mod_catalog`'s version gate, the install fan-out).
    Version,
    /// The package is well-formed but this client does not ship the font
    /// assets its glue loads (the batch package-capability gate: a
    /// foreign-lineage client's own font family set).
    Package,
}

// ── Mod Hub online catalog (mirrors scripts/mod_hub_publish.py output) ──────

/// One downloadable package of a catalog entry: a zip re-hosted as an asset of
/// the repo's `mod-hub` release. `sha256` is verified before unpacking.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPackage {
    pub url: String,
    pub sha256: String,
    pub size: u64,
    pub name: String,
}

/// Localized name + one-line description of a catalog entry, keyed by
/// BCP-47 locale in `CatalogEntry::i18n` (source: the `wowsp:i18n` block in
/// the Discussions thread). Consumers fall back to en-US.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntryI18n {
    #[serde(default)]
    pub name: String,
    /// Index JSON carries this as `desc` (discussion line format); aliased so
    /// both shapes deserialize.
    #[serde(default, alias = "desc")]
    pub description: String,
}

/// One named scheme (preset) of a catalog entry — e.g. a marker mod's
/// color palette. Each preset carries its own packages; installing with a
/// preset id downloads those instead of the entry's default list. The
/// FIRST preset is the default scheme (the indexer backfills the entry's
/// plain packages from it).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPreset {
    pub id: String,
    /// Scheme label (Chinese); the UI prefers it for zh locales.
    pub name_zh: String,
    /// Scheme label (English) — the non-zh fallback.
    pub name_en: String,
    pub packages: Vec<CatalogPackage>,
    /// This scheme's own preview screenshot (a GitHub user-attachment
    /// URL): the detail pane swaps to it while the scheme is selected,
    /// so a folded style family shows the right image per button.
    /// `None` when only the entry-level preview exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    /// This scheme's own description (Chinese) — the variant's caveats
    /// (mutual exclusions, replay breakage…) rendered under the scheme
    /// buttons. `None` when the scheme has no own notes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc_zh: Option<String>,
    /// Scheme description (English) — the non-zh fallback of `desc_zh`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc_en: Option<String>,
}

/// One clickable author tag: the credited name plus its official page
/// (empty url renders the tag without a link).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogAuthor {
    pub name: String,
    #[serde(default)]
    pub url: String,
}

/// The `latest` version payload of one mod in `mod-index.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub id: String,
    /// `battle | minimap | port | texts`.
    pub category: String,
    /// Discussions thread number carrying the full post (source, hashes).
    pub discussion: Option<u64>,
    pub version: String,
    /// Game-version range string as published, e.g. `>=15.7 <15.8`.
    pub game: String,
    /// Ships inside the WoWSP app (no download packages; the UI renders it
    /// as bundled). First-party plugins use this.
    #[serde(default)]
    pub bundled: bool,
    /// The thread carrying this release was closed — the mod is withdrawn
    /// from the catalog (hidden from the list, uninstall still works). The
    /// indexer derives it from the discussion's closed state.
    #[serde(default)]
    pub delisted: bool,
    /// Named install-time schemes (color palette, position, display mode…)
    /// parsed from the thread's `wowsp:presets` block; empty for plain
    /// entries. The first preset is the default scheme.
    #[serde(default)]
    pub presets: Vec<CatalogPreset>,
    /// Registry tag ids this entry carries (licensed, AI-generated, IP
    /// origins…). Definitions come from the mod-tags registry, not the
    /// index, so unknown ids render as raw text until the registry
    /// catches up.
    #[serde(default)]
    pub tags: Vec<String>,
    pub title: String,
    pub name_zh: String,
    pub name_en: String,
    pub description: String,
    /// Mod author tags: one per credited author, in attribution order.
    /// Built by the indexer from the thread's `authors:` front-matter with
    /// each name resolved through the registry; empty when no author is
    /// verified — the UI then renders no author tag.
    #[serde(default)]
    pub authors: Vec<CatalogAuthor>,
    pub packages: Vec<CatalogPackage>,
    /// Localized name/description variants; may be empty for older posts.
    #[serde(default)]
    pub i18n: std::collections::HashMap<String, CatalogEntryI18n>,
    /// Foreign-installer names this entry answers to — the Aslain modpack's
    /// manifest row ids and on-disk directory names (`TeamHP`,
    /// `ThreeDimentionalHydro`…), declared by the discussion's
    /// `aliases:` front-matter. Pairing treats them as exact identity, so a
    /// raw directory name that shares no words with the display name still
    /// pairs. Empty for entries without declared aliases.
    #[serde(default)]
    pub aliases: Vec<String>,
    /// Server realms this entry applies to, as canonical realm codes
    /// (`ru` / `eu` / `na` / `asia` / `cn` — `contribution::REALMS`),
    /// from the discussion's `servers:` front-matter. Empty — like all
    /// five codes — means universal: the mod applies on every server.
    /// Consumed for per-client filtering of the mod list (the entry
    /// never appears under a client whose realm it excludes) and for
    /// the compressed scope badge on scoped entries.
    #[serde(default)]
    pub servers: Vec<String>,
    /// First preview screenshot of the entry (a GitHub user-attachment
    /// URL harvested from the discussion body); `None` when the thread
    /// carries no image.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    /// Standard preview clip declared by the thread's `preview_video:`
    /// front-matter: AV1-in-MP4 (H.264 accepted as fallback), 720p, 8–20 s,
    /// ≤ 3 MB, faststart, optional AAC, hosted on the mod-hub release tree
    /// or a GitHub media URL. `None` when the thread declares none — the
    /// detail pane then keeps the screenshot preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_video: Option<String>,
    /// Legacy one-entry-per-variant catalog ids this folded style
    /// family replaces, as old id → preset id. Ledger pairing treats a
    /// record under a superseded id as this entry installed with that
    /// scheme, and install rewinds those records first (family styles
    /// are mutually exclusive variants of one HUD element). Absent on
    /// unfolded entries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supersedes: Option<std::collections::BTreeMap<String, String>>,
}

/// Parsed `mod-index.json` — the online plugin list the hub page renders.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogIndex {
    /// Upstream catalog stamp, e.g. `v.15.7.0 #10 (2026.08.30)`.
    pub source_version: String,
    /// Game marketing version the catalog targets, e.g. `15.7.0`.
    pub game_version: String,
    /// RFC3339 timestamp of when this copy was fetched.
    pub fetched_at: String,
    /// The official sha256 digest this copy was verified against. A cached
    /// copy whose digest disagrees with the current official one is stale
    /// even inside the freshness TTL.
    #[serde(default)]
    pub source_sha256: String,
    pub mods: Vec<CatalogEntry>,
}

/// Install book-keeping for one mod, persisted in `mods/installed.json`.
/// Uninstall and the future migration engine both work off this record.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModInstallRecord {
    pub id: String,
    pub name: String,
    pub version: String,
    pub category: String,
    /// `mod-hub` for catalog installs, `local` for folder installs.
    pub source: String,
    pub discussion: Option<u64>,
    /// Install-time scheme chosen from the entry's presets (see
    /// `CatalogPreset`); absent for plain installs. Mirrored into
    /// `wowsp.toml`'s managed row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    /// `bin/<version>` the files were written into.
    pub bin_version: String,
    /// RFC3339 timestamp.
    pub installed_at: String,
    /// Every file written, relative to `res_mods/<bin_version>/`.
    pub files: Vec<String>,
    /// Where pre-overwrite snapshots of replaced files live, if any.
    pub restore_dir: Option<String>,
    /// Game install this record belongs to (the game root path). Empty on
    /// records written before the field existed — those match any root.
    #[serde(default)]
    pub game_root: String,
    /// Per-file SHA-256 content hashes (lowercase hex) of the
    /// SHARED-COMPONENT files this record wrote (see
    /// `is_shared_component_path` on the app side), keyed by the
    /// normalized res_mods-relative path (lowercase, forward slashes,
    /// `.bak` stripped; `@game/…` game-root drops included). The
    /// shared-file handoff paths verify against these: an uninstall skips
    /// restoring a snapshot layer whose bytes no longer match, and a
    /// later install warns when it writes DIFFERENT bytes over a shared
    /// file this record claims. `None` on records written before the
    /// field existed and on installs that touched no shared component —
    /// every existing ledger loads unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hashes: Option<std::collections::HashMap<String, String>>,
    /// Per-file SHA-256 of the RESTORE LAYERS this install captured —
    /// keyed like `hashes` (normalized res_mods-relative path) but hashing
    /// the PRE-overwrite snapshot copy, not the written bytes. The
    /// uninstall path verifies each layer against THIS map before
    /// restoring it (the written-bytes map above is never used for
    /// restore verification: a healthy layer's bytes differ from what the
    /// install wrote by definition). Only shared-component files with an
    /// actually captured layer get an entry; `None` on pre-field records
    /// and installs that overwrote nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_hashes: Option<std::collections::HashMap<String, String>>,
    /// Component ROOTS (the registry spellings — lowercase,
    /// forward-slash `pnfmods/ttaromodutils/`, `@game/gettext_x64r.dll`,
    /// …) whose shared runtime trees this pack DEPENDS on: the
    /// shared-component files it wrote live in the per-component
    /// `shared.*` ledger record instead of this one, and this edge is how
    /// the pack still counts as a consumer of the component (the union
    /// computation — see the app-side `live_shared_component_keys` —
    /// unions these roots with the inlined shared files LEGACY records
    /// carry). Empty on records written before the field existed (their
    /// inlined shared files cover them) and on installs that touched no
    /// shared component; never present together with shared-component
    /// entries in `files`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_roots: Vec<String>,
}

/// One package's expected write map, for the read-only "what will this
/// touch?" preview: the classifier runs over an on-demand extraction in a
/// temp dir, so nothing ever touches `res_mods`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageFilePreview {
    pub name: String,
    pub size: u64,
    /// `res_mods`-relative destinations this package maps its files to
    /// (deduped, sorted; `@game/…` prefixes mark game-root DLL/EXE drops).
    pub files: Vec<String>,
    /// Classifier warnings (wrapper peel, unrecognized leftovers…).
    pub warnings: Vec<String>,
}

/// Result of `mod_catalog_preview_files`: per-package expected write maps
/// plus the `bin/<version>` the tree roots at.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogFilePreview {
    /// `bin/<version>` string the preview tree should root at; empty when
    /// the given game root has no recognizable bin version (the UI falls
    /// back to a localized "current version" label).
    pub bin_version: String,
    pub packages: Vec<PackageFilePreview>,
}

/// ModAPI loader-marker health of the live `res_mods`: the client only
/// loads `PnFMods/` python mods while the `PnFModsLoader.py` marker
/// exists, so `pnf_mods_present && !marker_present` is the "everything
/// silently dead" failure shape (client.ts: PnfLoaderStatus).
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnfLoaderStatus {
    /// Any `PnFMods/<dir>/Main.py|Main.pyc` (or `.bak` twin) lives in the
    /// tree — entry spellings per the classifier's `find_pnf_main`.
    pub pnf_mods_present: bool,
    /// The `PnFModsLoader.py` marker exists.
    pub marker_present: bool,
}

/// Whether the LIVE mod tree predates the client it now feeds, and which
/// files carry that risk.
///
/// The client reads its `gui/` glue (`uss_settings.xml`,
/// `fontconfig_scaleform.xml`, `battle_elements.xml`) and most of
/// `gui/fonts/**` as WHOLE-FILE shadows: a mod that wrote one of those
/// into `res_mods` replaces the client's own copy outright, because the
/// engine never merges XML. After a game update retires or renames an
/// asset those overrides load, the stale copy keeps asking for it and part
/// of a UI scene silently stops rendering (the Arsenal event page field
/// report).
///
/// This type is the honest, cheap signal for that class: it reports only
/// that the tree was STAMPED by an older client (`treeGameVersion` vs
/// `gameVersion`) and lists the paths whose staleness is load-bearing. It
/// deliberately does NOT claim any single file is stale — a skin may
/// replace a client asset on purpose — and nothing is deleted or disabled
/// automatically.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeVersionInfo {
    /// Client game version recorded when the tree was last written
    /// (`15.9.0`). `None` when the tree carries no stamp — written by an
    /// app build that predates this field, or by a foreign installer only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree_game_version: Option<String>,
    /// The client's CURRENT game version, off its own `preferences.xml`
    /// pin. `None` when the client never recorded one (never launched).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub game_version: Option<String>,
    /// True when both versions are known and the tree's differs — the
    /// tree was written for an older (or otherwise different) client.
    pub stale: bool,
    /// `res_mods`-relative files whose staleness is load-bearing: loose
    /// `gui/<file>` glue overrides plus `gui/fonts/**`. Listed as evidence
    /// when `stale`; empty otherwise.
    #[serde(default)]
    pub risky_paths: Vec<String>,
}

/// One `bin/<version>/` candidate of the mod hub's version-baseline
/// picker (see `commands/mod_hub/baseline.rs`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineBinCandidate {
    /// The numeric `bin/<version>/` directory name (a build id).
    pub bin_version: String,
    /// The client game version the tree's manifest was stamped with,
    /// when it carries one (`15.10.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stamp: Option<String>,
    /// The bin keeps a `res_mods` tree (a candidate the baseline carry
    /// can reclaim files from).
    pub has_mods: bool,
}

/// The mod hub's version-baseline state for one install — the picker's
/// GET. `mode` is the persisted pick (`None` = follow the client,
/// `"latest"` = the newest staged bin, otherwise a pinned bin version);
/// `baseline_bin` is the bin whose `res_mods` the hub manages right now,
/// while `client_bin`/`client_version` describe what the client itself
/// loads (they diverge exactly when the user pinned ahead of the pin
/// flip or back behind it).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionBaselineInfo {
    /// The persisted pick; absent when the install follows the client.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// The bin version whose `res_mods` the hub manages.
    pub baseline_bin: String,
    /// The bin the CLIENT loads (the `preferences.xml` pin), when
    /// recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_bin: Option<String>,
    /// The client's current game version (the pin's version tuple).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_version: Option<String>,
    /// The managed tree's own stamp, when it carries one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_stamp: Option<String>,
    /// The persisted bin pick names a directory that no longer exists;
    /// the resolution fell back to the client default.
    #[serde(default)]
    pub pinned_missing: bool,
    /// Every numeric bin, ascending.
    #[serde(default)]
    pub candidates: Vec<BaselineBinCandidate>,
}

/// What setting a version baseline did: the resolved baseline plus the
/// carry's copy counts (both zero when only the mode changed).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionBaselineSetReport {
    /// The bin version the hub manages after the switch.
    pub baseline: String,
    /// Files copied into the new baseline tree.
    #[serde(default)]
    pub carried_files: usize,
    /// Files left in place (the destination already had them).
    #[serde(default)]
    pub skipped_files: usize,
}

/// A `bin/<version>/` older than the client's current one whose `res_mods`
/// still carries files — stranded by a game update: invisible to the hub's
/// installed list and not loaded by the client, but still on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaleBinInfo {
    pub bin_version: String,
    /// Unit names the scanner recognizes in the stranded tree.
    pub mods: Vec<String>,
    pub file_count: u64,
    /// The bundled in-game stats plugin sits in this stranded tree (live or
    /// `.bak`-disabled): a migration then reinstalls it into the current
    /// bin instead of leaving it behind with the mods.
    #[serde(default)]
    pub probe_installed: bool,
}

/// One catalog tag definition (from the mod-tags registry). Tags decorate
/// catalog entries beyond their category: feature markers (licensed,
/// AI-generated), IP origins (Blue Archive, …), whatever the registry
/// grows. The registry ships bundled and refreshes from the `mod-tags`
/// release, so new tags land without an app update.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogTag {
    pub id: String,
    /// `feature | ip | …` — drives the badge styling.
    pub kind: String,
    /// Localized display names keyed by BCP-47 locale (a tag IS just a
    /// name — plain strings, not the entry i18n shape).
    pub i18n: std::collections::HashMap<String, String>,
}

/// The parsed mod-tags registry (`mod-tags.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogTagIndex {
    pub schema: i64,
    pub tags: Vec<CatalogTag>,
}

/// One foreign-installer unit surfaced to the webui: a unit another
/// installer (Aslain's modpack, WG's ModStation) put on disk, with the
/// best-effort catalog pairing. WoWSP describes these, never manages them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignModUnit {
    /// `aslain | modstation`.
    pub installer: String,
    /// Stable manifest key (slug of the display name).
    pub key: String,
    /// The unit's own display name (manifest row / directory name).
    pub name: String,
    pub version: Option<String>,
    /// Catalog id this unit pairs against, when a match existed.
    pub identity: Option<String>,
    /// True when the unit's tree overlaps files a WoWSP ledger record
    /// claims (see [`InstalledMod::contested`]; Aslain rows inherit the
    /// verdict of the installed unit anchored under the same name).
    /// Absent when false (older payloads stay byte-identical).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub contested: bool,
}

/// The boot re-installer footprint of a live `res_mods`: the
/// `PnFMods/ModsInstaller_*` unit Aslain's modpack ships, whose `Main.py`
/// re-runs the installer at EVERY game start and re-applies its descriptor
/// XMLs (`mods/*.xml` inside the unit) — the engine behind WoWSP rewrites
/// and Aslain rewrites undoing each other. `None` from the read command
/// when no such unit lives in the tree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootInstallerInfo {
    /// The unit's res_mods-relative tree root, e.g.
    /// `PnFMods/ModsInstaller_4_3_1` (spelling as on disk).
    pub unit_rel_path: String,
    /// The version digit encoded in the directory name (`4_3_1`), when the
    /// family prefix carries one.
    pub version: Option<String>,
    /// File names (stems) of `PnFMods/ModsInstaller_*/mods/*.xml` — the
    /// rows the installer would re-apply at every game start, sorted.
    pub descriptors: Vec<String>,
    /// `installed_mods.xml` rows whose name matches one of those
    /// descriptors (or the unit's own name) — the rows currently pairing
    /// with WoWSP-claimed files, i.e. exactly what a disarm cuts. Empty
    /// when no manifest exists or nothing pairs.
    pub manifest_rows: Vec<String>,
}

/// What [`mod_hub_disarm_boot_installer`] did: the unit tree removed and
/// the foreign manifest rows cut.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootInstallerDisarmReport {
    /// Files removed with the unit tree (its own contents; ledger-backed
    /// restores are counted separately by the unit uninstall).
    pub removed_files: usize,
    /// `installed_mods.xml` rows cut (the unit's own row plus every row
    /// matching a descriptor it would re-apply).
    pub cut_rows: usize,
}

/// What a stale-bin migration did: files moved into the current version's
/// `res_mods`, files kept as-is because the current tree already had
/// them (the newer install wins, so migrations never overwrite), and —
/// wizard runs only — files the user marked "leave alone" that stayed in
/// the stale bin untouched.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateReport {
    pub from_version: String,
    pub to_version: String,
    pub moved_files: usize,
    pub skipped_files: usize,
    /// Additive + default so payloads from the pre-ignore wizard keep
    /// parsing.
    #[serde(default)]
    pub ignored_files: usize,
    /// The bundled in-game stats plugin is in place in the current bin
    /// after this migration — freshly reinstalled from the embedded bytes,
    /// or already present there (the user beat the migration to it) and
    /// deliberately left untouched. Additive + default like
    /// `ignored_files`.
    #[serde(default)]
    pub probe_reinstalled: bool,
}

/// One stale-tree file in a [`MigrationPlan`], `res_mods`-relative with
/// forward slashes so the wire shape is platform-independent.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanFile {
    pub path: String,
    pub size: u64,
    /// Display name resolved backend-side. Always `None` today — identity
    /// matching (catalog ids / Aslain dir aliases) is done by the webui
    /// (`features/modhub/migrateIdentity.ts`), which has the online catalog
    /// loaded already.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
}

/// The wizard's pre-flight view of a stale bin: every file bucketed by what
/// the execute step will do with it. Duplicates (identical size + SHA-256 in
/// the destination) and superseded files (same path, different content — the
/// newer destination copy wins) are deleted, never carried over; `decide`
/// files exist only in the stale tree and follow the user's per-file keep
/// choice. Per-install bookkeeping (`installed_mods.xml`, `PnFModsLoader.py`,
/// `mods/installed.json`) is absent on purpose — it is deleted outright —
/// and so are the bundled in-game plugin's own files: a migration that
/// finds them reinstalls fresh embedded bytes instead of carrying them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationPlan {
    pub from_version: String,
    pub to_version: String,
    pub duplicate: Vec<PlanFile>,
    pub superseded: Vec<PlanFile>,
    pub decide: Vec<PlanFile>,
}

/// One unit the purge could not put back (its payload is not reconstructible
/// from the local ledger).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeSkip {
    pub name: String,
    pub reason: String,
}

/// Result of the "purge every mod, then reinstall only WoWSP-managed ones"
/// reset (`mod_hub_purge_reinstall`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeReinstallReport {
    /// Files that were moved out of the load path.
    pub removed_files: usize,
    /// Display names of the units reinstalled from the catalog.
    pub reinstalled: Vec<String>,
    /// Display names of the units copied back from the old tree and
    /// registered as WoWSP local installs (the adoption scope).
    pub adopted: Vec<String>,
    /// Units that could not be reinstalled.
    pub skipped: Vec<PurgeSkip>,
    /// Where the previous tree now lives (nothing is deleted before the
    /// caller holds this path — the user cleans it up once satisfied).
    pub backup_path: Option<String>,
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}

fn is_zero_usize(v: &usize) -> bool {
    *v == 0
}

// ── Beautify layer stack (Minecraft-style ordered asset packs) ──────────────
//
// World of Warships reads exactly ONE override tree (`bin/<build>/res_mods`,
// whole-file shadowing, no priority). The layer stack is therefore a MODEL the
// app owns: every installed asset pack is a layer, ordered top-to-bottom, and
// the materialiser renders the per-path winner of that order into res_mods.
// See docs/<lang>/designs/mod-hub.md ("Beautify layers").

/// How one layer participates in the stack's per-path resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LayerClass {
    /// Whole-file override: competes per path, the topmost layer wins.
    Override,
    /// Coexists through its own paths and is enumerated by the game itself
    /// (voice banks appear in the in-game voice selector). Ordering only
    /// matters when two packs write the same path.
    Additive,
    /// Registers itself for an exclusive slot (PnF ship skins register a ship
    /// id) — two layers claiming one slot are mutually exclusive.
    Registered,
}

/// One layer of the beautify stack, as the UI renders it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModLayer {
    /// Catalog id, or the local-install id (`local-<ms>-<name>`).
    pub pack_id: String,
    pub name: String,
    pub version: String,
    /// Catalog category code (`skin`, `ui`, `voice`, …) or `local`.
    pub category: String,
    pub layer_class: LayerClass,
    /// Whether the layer currently contributes to the rendered tree.
    pub enabled: bool,
    /// Position in the stack: 0 is the TOP (highest priority).
    pub priority: u32,
    /// Exclusive slots this layer claims (`ship:JSB039`, `voice:MyBank`).
    #[serde(default)]
    pub slots: Vec<String>,
    /// Files this layer provides (res_mods-relative).
    pub file_count: u32,
    /// Files this layer provides that nothing above it shadows.
    pub winning_count: u32,
    /// Files this layer provides that a layer ABOVE it also provides.
    pub shadowed_count: u32,
    /// The single above layer shadowing this one, when exactly one does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub covered_by: Option<String>,
    /// True when the layer's payload lives in the local layer store and can be
    /// re-rendered (reordered, re-applied after a game update). Legacy installs
    /// recorded before the store existed are `false` and pinned to the bottom.
    pub managed: bool,
    /// res_mods-relative directory holding this layer's video files, when it
    /// ships any (`gui/video/login` for a login/opening clip). The detail pane
    /// lists it through `mod_hub_list_assets` and plays it through the asset
    /// protocol; `None` for a pack with no video payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_dir: Option<String>,
}

/// Two layers claiming one exclusive slot (same ship skin, same voice bank).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerSlotConflict {
    pub slot: String,
    pub pack_ids: Vec<String>,
}

/// The whole stack of one game install, plus its render state.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerStack {
    pub layers: Vec<ModLayer>,
    /// False when the order/enable state changed since the last render — the
    /// tree on disk does not match the stack and a render is pending.
    pub rendered: bool,
    /// Monotonic render counter (bumped by every successful render).
    pub generation: u64,
    #[serde(default)]
    pub slot_conflicts: Vec<LayerSlotConflict>,
    /// `bin/<build>` version the stack currently renders into.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub game_version: Option<String>,
}

/// One materialisation pass: what changed on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerRenderReport {
    pub written: u32,
    pub removed: u32,
    pub unchanged: u32,
    /// Paths a non-layer owner (legacy install, foreign installer) occupies —
    /// the renderer never overwrites them.
    pub blocked_foreign: u32,
    #[serde(default)]
    pub warnings: Vec<String>,
    pub generation: u64,
}

/// Per-path winner of the current stack — the conflict/report surface.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerPathWinner {
    /// Normalized res_mods-relative path.
    pub path: String,
    /// Winning layer's pack id; `None` when no layer provides the path.
    pub pack_id: Option<String>,
    /// Other layers that also ship this path (in stack order, top first).
    #[serde(default)]
    pub shadowed: Vec<String>,
    /// A file at this path exists on disk that no ledger record claims.
    pub foreign: bool,
}

// ── Custom import (自定义导入安装) ──────────────────────────────────────────

/// What a custom import turns a raw local asset INTO. The four kinds carry
/// their own compliance rules (see the app-side custom_import module): a
/// video becomes the login clip's webm tiers, a voice pack becomes a
/// `banks/mods/<bank>` tree, and texture/misc payloads must already carry a
/// res_mods-shaped override root.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CustomImportKind {
    /// Login / opening clip (`gui/video/login/main.webm` + `main_low.webm`).
    Video,
    /// WWise voice bank (`banks/mods/<bank>/mod.xml` + `.wem`).
    Voice,
    /// Texture overrides under one of the override roots (`content/`, …).
    Texture,
    /// Any other asset payload with the same res_mods-shaped root rule.
    Misc,
}

/// One blocking reason the wizard's "next" stays disabled. The code is
/// language-neutral so every locale renders its own sentence; `detail` is
/// the value that sentence interpolates (an extension, a cap, …).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomImportProblem {
    /// `missing` / `notFile` / `notDirectory` / `unsupportedVideo` /
    /// `videoTooLarge` / `missingFfmpeg` / `voiceLayout` / `textureRoots`.
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Step-2 verdict of the custom-import wizard: what the picked path IS
/// (file/dir, size), the res_mods shape it would produce, and every reason
/// it cannot be imported.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomImportProbe {
    pub path: String,
    /// Leaf name of the picked entry (file or folder).
    pub file_name: String,
    /// True when the source is a single file (video), false for a folder.
    pub is_file: bool,
    /// File length, or a bounded sum of the folder's files.
    pub size_bytes: u64,
    /// The res_mods-relative shape the import would produce — the video
    /// tier(s) it writes, the bank(s) it stages, or the payload roots it
    /// found. Language-neutral paths, shown verbatim.
    #[serde(default)]
    pub structure: Vec<String>,
    /// Exit code 1 verdicts; empty means the import may proceed.
    #[serde(default)]
    pub problems: Vec<CustomImportProblem>,
}

/// Outcome of a landed custom import: the standard install report plus the
/// layer id the payload was adopted as (absent when the payload could not
/// join the beautify stack — a code-bearing tree, for instance).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomImportReport {
    #[serde(flatten)]
    pub report: InstallReport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
}

/// One progress tick of `wowsp://custom-import-progress`: the current stage
/// code (the UI localizes it) and its percentage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomImportProgress {
    pub stage: String,
    pub percent: f64,
}
