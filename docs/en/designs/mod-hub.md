# Mod Hub — mod management design

> **Status**: shipped — the in-app Mod Hub (catalog browser, installer,
> stale-bin migration, layered asset packs) is part of the current 0.6.x
> releases, and the upstream sync automation runs on a schedule. This
> document keeps the gap analysis, target architecture and delivery plan it
> was written as; the milestone table at the bottom tracks what actually
> landed. The biggest pieces still open are the package-archive install
> path and the compatibility-graded migration flow.

## Background & goals

The World of Warships mod ecosystem is dominated by modpacks (Aslain,
ModStation). Their shared problems:

- **Coarse granularity**: hundreds of entries checked at once — users don't
  know what they actually installed;
- **Every game update breaks everything**: when `res_mods/` layout shifts,
  mods are hand-carried and hand-confirmed one by one;
- **Content distribution lives on file lockers**: skin and voice packs — the
  bulk of the ecosystem — float around forums and Discord with no hashes, no
  version declarations, no compatibility metadata.

WoWSP already stepped into this space: the M6 mod installer drops an
overlay-loader mod into `res_mods/` (a file-bridge heartbeat — the PnFMods
sandbox cannot launch the app; see 3.3). The Mod Hub completes the job:

1. **Aslain-layout compatible**: write into `res_mods/<game_version>/`,
   coexisting peacefully with Aslain/ModStation installs;
2. **GitHub Discussions as the publish & distribution channel**: authors post
   templated resource threads; an indexer aggregates them into a catalog
   shared by the website and the app;
3. **Official mini-patches ship with the installer**: the IME input fix, font
   corrections, etc. are first-class patches hosted by WoWSP itself;
4. **Content packs are the main course**: browsing, previewing and batch
   installing skin & voice packs is a first-class flow;
5. **Automatic migration on game updates**: after a game update, migrate
   working mods, flag unverified ones, roll back in one click.

## What exists today

| Capability | Location | Notes |
| --- | --- | --- |
| Game install detection | `game_detect.rs` | Registry + Steam + Lesta + 360 → `<game_path>` |
| Game version read | `game_detect.rs` | From `bin/<ver>/` or `version.xml` |
| Mod file writing | `mod_install.rs` (M6) | Writes the bundled PnFMods overlay loader (`PnFMods/WoWSPLoader/Main.py`) + the shared `PnFModsLoader.py` marker into `res_mods/<ver>/`; a file-bridge heartbeat only — see "3.3 The bundled overlay loader mod" |
| Self-updater | tauri-updater | WoWSP's own update channel |

## Gap analysis

| # | Gap | Impact | Priority |
| --- | --- | --- | --- |
| G1 | **No mod manifest format** | Can't express "which game versions this supports, which files it ships, where they go" — the precondition for all automation | P0 |
| G2 | **No package source protocol** | Archive structure, Discussions post template, attachment & hash conventions all undefined | P0 |
| G3 | **Installer only handles our own loader** | No generic unpack → file-map → conflict-detect → restore-point flow | P0 |
| G4 | **No version migration / compat confirmation** | Mod directories drift after every game update; users clean up by hand | P1 |
| G5 | **No Discussions indexer** | Resource posts can't be aggregated into a browsable catalog | P1 |
| G6 | **No content browser** | Skins/voices need categories, previews (images/audio), batch ops, resumable downloads | P1 |
| G7 | **No Aslain migration assistant** | Existing users hand-map their Aslain installs | P2 |
| G8 | **No sandbox / permission model** | Packs with scripts (PnFMods) need explicit consent and provenance checks | P2 |

## Design

### 1. Mod manifest (`wowsp.mod.toml`)

Every package (zip root, or the first code block of a Discussions resource
post) carries a TOML manifest:

```toml
[mod]
id = "sea-haze-skins"            # globally unique slug
name = "Sea Haze skin pack"
version = "1.4.0"                # package semver
category = "skins"               # aux | skins | voice | patches
license = "CC0-1.0"
authors = ["@someone"]

[compat]
game = ">=14.3 <14.6"            # explicitly declared game-version range
# or game = "*" + a human-confirmed flag — see "Version migration"

[[files]]                        # in-pack path → res_mods-relative path
from = "gui/flash"
to = "gui/flash"
[[files]]
from = "content/gameplay/us/gun/main/textures"
to = "content/gameplay/us/gun/main/textures"

[hashes]                         # SHA-256 of key files (post-install verify)
"content/gameplay/us/gun/main/textures/camouflages.dds" = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

[preview]                        # content packs: preview images / audio
images = ["preview/yamato.webp"]
audio = ["preview/sortie.ogg"]
```

Key points:

- **The `game` range is the single source of truth for compatibility.** `*`
  means "undeclared" and is always rendered as *unverified* during install
  and migration;
- `files.to` is always relative to `res_mods/<game_version>/` — the same
  shape Aslain writes, so mods from both ecosystems coexist and can see each
  other (WoWSP can adopt Aslain-installed entries for migration);
- The manifest is the truth: migrate, uninstall and rollback only need the
  manifest plus the install record — never the original package.

**Reader validation (M10.1)**: `commands/mod_hub/package_manifest.rs` parses
a manifest string or package directory into typed structs and collects every
problem with its field path (`files[1].to`) instead of stopping at the first.
`[mod]` requires non-empty `id` (a lowercase slug: ASCII letters/digits plus
`-`/`_`, starting alphanumeric), `name`, a semver-ish `version` (no leading
zeros), one of the four categories, `license` and a non-empty `authors[]`;
`[compat] game` must be `*` or a conjunction of version comparators
(`>=14.3 <14.6`; operators `>=`, `<=`, `>`, `<`, `==`, versions of 2–4 numeric
parts; evaluating the range against a game version is out of scope); `[[files]]` requires at least one entry whose `from`/`to` follow the
mod_hub safe-relative-path policy (no absolute paths, drive letters, `..`/`.`
components, empty segments, backslashes or control characters; a bare
`from = "."` is the one allowed package-root spelling, and segments ending in
a dot or space are rejected as Win32 aliases; illegal Win32 characters and
reserved device names (`CON`, `NUL`, `COM1` …) are rejected) and whose targets
are unique (case-insensitively); `[hashes]` keys are safe relative paths
(unique case-insensitively) that must name a `[[files]]` target or a path
beneath a target directory, and values are 64 lowercase hex SHA-256 digests.
Unknown keys are reported per table. `[preview] images`/`audio` stay optional,
but listed paths are validated the same way.

### 2. Three install sources

| Source | Form | Handling |
| --- | --- | --- |
| **Archive** | Drop a `.zip/.7z` containing `wowsp.mod.toml` | Local unpack → validate manifest → install |
| **GitHub Discussions post** | Templated thread (front-matter + attachment link) | Indexer crawls → catalog entry → one-click install in-app |
| **Bundled official patches** | Shipped inside the WoWSP installer (IME fix, fonts) | Offline-installable, always signed & trusted |

Discussions resource post template (excerpt):

    ---
    wowsp-mod: sea-haze-skins
    version: 1.4.0
    game: ">=14.3 <14.6"
    category: skins
    author: Someone
    author_url: https://github.com/someone
    aliases: SMO_HazeSkins, SeaHazeSkinsPy
    preview_video: https://github.com/langyo/wowsp/releases/download/preview-media/sea-haze.mp4
    license: CC0-1.0
    ---
    Body (Markdown, with preview images)…
    Attachment: sea-haze-skins-1.4.0.zip (SHA-256: …)

`aliases` (optional, comma-separated) lists the foreign-installer names the
entry answers to — the Aslain modpack's manifest row ids and on-disk
directory names. The indexer harvests them into `mod-index.json`, and the
app's pairing treats them as exact identity, so a raw directory name that
shares no words with the display name (`TeamHP` vs "Team HP by TTaro")
still resolves to the right entry.

`servers` (optional, comma-separated) declares WHICH game servers the mod
applies to, as canonical realm codes — `ru` / `eu` / `na` / `asia` / `cn`
(the app's `REALMS`). An absent, empty, or all-five list means universal:
the mod applies everywhere. The scope is entry-level metadata only — the
CN-server ship-name restoration declares `servers: cn`, while the
real/romanized ship-name packs and the East-Asia font supplement (built
for non-Chinese clients) declare `servers: ru, eu, na, asia`. The app
filters mod lists by the realm of the client selected in the sidebar —
inapplicable entries simply never appear — and renders a compressed
scope badge on scoped entries. The curated mapping for republished mods
lives in `MOD_SERVERS` (`scripts/mod_hub_publish.py`).

`author` (optional) is the mod author's display name and `author_url`
(optional) their official page. Both live ONLY here — localized display
names never carry the attribution ("Team Panels", not "Team Panels by
AutoSpy"): the indexer copies the pair into `mod-index.json` and the
catalog renders them as the author tag, clickable when the URL is
verified. The registry backing these lines lives in
`scripts/mod_hub_authors.json`.

#### Standard preview video (`preview_video`)

A thread may point at ONE short preview clip with an optional
`preview_video:` front-matter line. The clip is the catalog's play-gated
preview (the detail pane keeps the screenshot when the line is absent), so
it must be small and web-friendly: **AV1 in MP4** (H.264 is the accepted
fallback), 720p, 8–20 s, at most 3 MB, `faststart` (moov atom first),
optional AAC audio. Host it on this repo's release download tree
(`…/releases/download/preview-media/<slug>.mp4`) or use a GitHub
user-attachment / raw URL. The indexer keeps the line only for https URLs
on those GitHub hosts, emits it as `preview_video` in the version payload,
and the app streams it through hikari's media player behind a play button.

The gate carries ONLY the play button over the poster (a poster-less clip
renders a dark tile with the button alone — the format line below the
media already names the standard), and the player card reuses the same
asset-preview styling as the installed/layer panes.

#### Payload previews (staged catalog assets)

Material-category entries (`skin`, `ui`, `voice`, `audio`, `model`) also
preview their REAL payload in the detail pane, through the SAME
AssetPreview facility the installed and layer panes use — not a third
implementation. Staging is explicit: the pane offers a download CTA
(sized from the entry's package list), the packages flow through the
same mirror ladder + content-addressed cache an install uses with
progress on the `preview:<id>` bus, and the payload is extracted and
merged with the install's own FIRST-WINS merge (the first package's copy
wins a duplicated target; differing duplicates are dropped and logged;
junk skipped) into a per-entry cache dir `<cache>/mod-preview/<id>/merged`,
keyed by a marker (id + version + preset + package hashes) so a repeat
visit lists instantly, a new version or scheme restages, and at most the
six newest entries plus the one just staged stay on disk. A delisted entry
keeps serving its already-staged bytes (local-cache semantics) until
pruned.
`mod_catalog_list_assets` / `mod_catalog_read_asset` then serve the
gallery (image grid) and the voice audition list (scene-titled `.wem`
rows through the shared audio player) — the same classification, thumbs
and transcodes as an installed unit. Video entries keep the standard
preview clip only (staging a 50 MB+ pack to preview a clip the thread
already ships would be waste), and function categories never stage.

The pipeline is automated: `python scripts/mod_hub_preview_video.py encode --source <video> --slug <slug>` skips the leading black segment, encodes the clip and enforces the 3 MB / 20 s budget; `publish --file <clip> --slug <slug> --discussion <number>` uploads it as `preview-<slug>.mp4` and patches the thread's front matter plus its preview bullet (idempotent, `--dry-run` prints the patched body). The tool finds ffmpeg through `--ffmpeg`, the `FFMPEG` environment variable or `PATH`, and otherwise installs the pip-packaged `imageio-ffmpeg` wheel. Any tag on the release download tree works — the existing assets ride the `mod-hub` tag. The APP bundles no ffmpeg: previews play through the Tauri webview, and an external binary is only needed to produce clips or to import non-WebM video.

#### Slug taxonomy (`category.genus.species`)

Every mod id is a permanent, three-field taxonomical name — big to small, like
biological nomenclature:

    battle.timer.shot        port.carousel.filters
    battle.marker.regen      port.sessionstats.v2
    minimap.rpf.2d           text.shipname.real
    patch.ime.compat         battle.ingame.stats

- `category` is a closed whitelist: `battle` / `minimap` / `port` / `text`
  (new categories are maintainer-gated; the one-off `patch` bucket was folded
  into `text` — `patch.ime.compat` keeps its permanent id but is filed under
  `text`);
- `genus` is the functional family (`timer`, `meter`, `marker`, `panel`,
  `carousel`, `techtree`, `crew`, `chat`, `shipname`, `font`, …);
- `species` carries the specifics, hyphenated modifiers and variant tails
  (`-v2`, `-cb`, author names when the author *is* the identity).
- Character set per field: `[a-z0-9]` plus inner hyphens. **Never** dates,
  package versions, `final`/`new`/`latest` suffixes, or underscores. The
  version lives in the `version:` front-matter, compatibility in `game:`,
  integrity in the thread's SHA-256 — never in the name.
- Package files mirror the slug exactly: `<slug>.zip` or `<slug>.partN.zip`.

The full posting rules (template, i18n block, update flow, content scope)
live in the pinned Discussions post; the indexer refuses ids that do not
match this shape.

**Thread titles are English-only** — `[Mod] <English name> <slug> <version>`.
Localized names live in the i18n block, which also renders as a collapsed
`📖 Description in 8 languages` details section in every thread; the rules
post itself is locked with one comment per locale carrying the translated
rules.

#### Localized name & description (`wowsp:i18n`)

Every thread carries an invisible HTML comment right after the front-matter,
holding the name + one-line description in all supported locales (8 today:
en-US, zh-CN, zh-TW, ja-JP, ko-KR, ru-RU, de-DE, fr-FR). It renders as nothing
on GitHub but is machine-readable in the raw body, so the indexer and the app
share one translation source:

    <!--
    wowsp:i18n
    en-US: Shot Timer | Counts down the 20s detection window after firing.
    zh-CN: 开火后倒计时20s | 主炮开火被点亮后按 20 秒倒计时提示灭点。
    zh-TW: 開火後倒計時 | 主炮開火被點亮後按 20 秒倒數提示滅點。
    ja-JP: 射撃後タイマー | 主砲発射後に20秒のカウントダウンを表示。
    ko-KR: 발사 후 타이머 | 주포 발사 후 20초 카운트다운을 표시합니다.
    ru-RU: Таймер после залпа | Отсчёт 20 секунд после выстрела ГК.
    de-DE: Schuss-Timer | 20-Sekunden-Countdown nach dem Schuss.
    fr-FR: Minuteur de tir | Compte à rebours de 20 s après le tir.
    wowsp:i18n
    -->

Constraints: one entry per line, `<BCP-47>: <name> | <description>`; the
description is a single line (no markup); unknown locales are preserved by
the indexer and ignored by the app; missing locales fall back to en-US.

Why Discussions and not Releases: the comment thread *is* the feedback and
compatibility channel ("works on 14.6" reports get absorbed by the indexer
as compatibility signals), Watch = subscription, zero backend cost.

#### Install-time schemes (`wowsp:presets`)

Mods that ship several prebuilt configurations (a marker's color palette, a
panel's position) declare them as named presets instead of splitting into
`-v1`/`-v2` listings — plugins roll forward, versions are not variants. A
thread carries a hidden label block plus preset-tagged download lines:

    <!--
    wowsp:presets
    sasagcy: Sasagcy 配色 | Sasagcy palette
    classic: 经典配色 | Classic palette
    wowsp:presets
    -->

    - [`smi-sasagcy.zip`](url) — 1 KB · SHA-256 `…` · preset `sasagcy`
    - [`smi-classic.zip`](url) — 1 KB · SHA-256 `…` · preset `classic`

Rules: one label line per preset, `id: <zh> | <en>` (ids are
`[a-z0-9-]`, declaration order is catalog order); a preset line is a normal
download line plus a trailing `· preset `id``; a fully preset-driven
thread backfills its plain package list from the first (default) preset, so
pre-preset app builds keep installing something sane. The app renders the
schemes as a segmented picker on the detail pane and installs the chosen
preset's packages; a label without packages is dropped by the indexer.

#### Style-family folding and `supersedes`

Historical one-entry-per-variant listings of the same HUD element (six team
panels, three mini panels, five traffic-light SMIs) read as duplicate rows.
Both index builders (`build_index` in `scripts/mod_hub_publish.py` and
`index_discussions` in `scripts/mod_index.py`) run
`fold_families` from `scripts/mod_hub_families.py` after the
latest-version pass: family members fold into ONE preset-carrying entry —
the Discussions threads stay one-per-variant, only the published
`mod-index.json` merges. Folded entries carry:

- **Per-scheme media**: each preset may carry `preview` (that variant's
  screenshot) and `desc_zh` / `desc_en` (that variant's caveats — mutual
  exclusions, replay breakage…). The detail pane swaps the preview image
  and the note with the segmented picker; entries without scheme media
  fall back to the entry-level preview/description.
- **`supersedes` (entry level)**: legacy one-entry-per-variant ids →
  preset ids. Ledger pairing treats a record under a superseded id as
  this entry installed with that scheme (records, corner lights, scheme
  landing, drift detection, uninstall and deep links all follow), and
  the installer rewinds the family's legacy records before writing the
  new one — styles are mutually exclusive, installing one replaces the
  other.

Folding configuration (families, preset ids, bilingual labels) lives in
the `FAMILIES` table of `mod_hub_families.py`; family intros and
per-variant descriptions reuse `scripts/mod_hub_desc_i18n.json`. The
`drop_missing_assets` gate sweeps preset package lists too, and both
scripts' `selftest` covers the fold and the gate.

### 3. Installer

Writes strictly follow the Aslain convention:

```
<game>/res_mods/<game_version>/<files.to…>
```

Flow: `unpack → manifest validation → hash verification → conflict
detection (same-path entries) → restore point → atomic write → install
record`.

- **Restore points**: paths about to be overwritten are snapshotted to
  `%AppData%/wowsp/mods/restore/<ts>-<name>/`; the snapshot is mandatory —
  a failure aborts the install instead of clobbering an unrestorable
  original (nested snapshot directories are created, which the old
  best-effort copy silently skipped);
- **Atomic write + rollback**: every file lands via
  `<dest>.wowsp-part` → rename, journaled; any failure rewinds the whole
  install (restored snapshots, new files removed, emptied dirs pruned) so
  a half-copied mod tree never reaches the client;
- **Install record**: `%AppData%/wowsp/mods/installed.json` stores each mod's
  manifest, source, install time and written-file list — uninstall and
  migration both rely on it. Local-folder installs are recorded too
  (source `local`), so their uninstall restores overwritten originals;
  reinstalling the same mod (same id, or same plan name for local
  installs) first rewinds the previous record — snapshots always point at
  VANILLA files and files dropped by the new version don't linger;
- **Game guard**: every mutating command (catalog/local install, uninstall,
  unit toggle, overlay loader) refuses to run while the game client process
  is live, the same way Aslain's installer warns — mid-session writes tear
  half-loaded mods;
- **Conflict policy**: later installs win, but the UI explicitly warns
  "this will overwrite N files from mod X".
- **Shared component trees**: the runtime components every Aslain
  dependent clones (TTaroModUtils, ModForge, `ModsInstaller_4_3_1`, the
  ttaro GUI/config trees and their unbound fragments, the per-locale
  `ttaro-mod-config.mo` catalogs, the `@game` gettext DLL) belong to the
  component, not to any one pack — mirroring Aslain's `<Implicit>`
  shared-runtime layout. They never block an uninstall: while another
  consumer of the same component remains, the tree stays at the live
  bytes (later installs win and stay) and the departing record's
  snapshot layer is dropped; the LAST consumer's uninstall removes it
  and restores its snapshot. Private files keep the newer-owner refusal
  unchanged.

  The record model mirrors that ownership: at install, each component's
  written files are attributed to one UPSERTED `shared.<root-slug>`
  ledger record (e.g. `shared.pnfmods.ttaromodutils` for
  `PnFMods/TTaroModUtils/…`) instead of being cloned into every
  dependent's file list. The newest install defines the component's
  generation — files replaced wholesale, exactly ONE snapshot layer per
  content generation (the capture at that generation's own install,
  never one layer per pack): a dependent re-shipping IDENTICAL bytes
  adds only its own pack record and captures nothing, while DIFFERENT
  bytes capture the old generation's bytes as the new layer and raise
  the mixed-version divergence warning. Pack records keep only their
  private files plus a `shared_roots` dependency edge, and dependents
  are always COMPUTED, never stored: the edge union the inlined shared
  file paths legacy ledgers carry (no migration — old records keep
  every existing behavior). A component's lifetime is bound to that
  consumer set: the last consumer out (catalog uninstall, unit
  uninstall or a legacy departure alike) removes the `shared.*`
  record, deletes its files and restores its generation layer (a
  component whose file set SHRANK across a generation leaves the
  shrunken-away files in no record — the root-granularity policy's
  consequence: such strays ride along until the tree itself goes).
  Reconcile
  judges `shared.*` records like any other — files on disk mean alive —
  and the webui never shows them as user-installed entries (they match
  no catalog id; the records-driven sync rows filter them).

#### 3.1 Managing installed plugins

The installed list is anchored on **Aslain's
`bin/<build>/res_mods/installed_mods.xml`** (rows of
`<mod name version installer/>`) when present: filesystem groups
(`banks/<bank>`, `PnFMods/<dir>`, `gui/unbound2/<mod>`, `gui/<child>`,
top-level `*.xml` patches, leftover top-level dirs) are attached to
manifest rows by normalized-name similarity (exact > containment >
shared prefix), so the app shows what the installer actually installed
instead of raw directories. Rows without matched files stay listed as
manifest-only entries; groups no row claims keep their heuristic identity.

Texture-override units (the `content/`, `particles/`, `spaces/`, … catch-all
groups, including ones merged under a claimed manifest row) carry a
**structured content analysis** (`textureAnalysis`, bounded walk ≤ 20k
files): paths classify by signature (`content/gameplay/<nation>/<class>/…`
ship & component textures, `content/unlocks/…` camo icons,
`spaces/<map>/…` scenes, particles/texts/system), and the covered model
units are parsed out of texture file names (`JSB039_Yamato_1945_Hull_a.dds`
→ `JSB039 Yamato 1945`; the first `_` segment is a 2–6 capitals + 2–4
digits unit code, the readable name stops at component words like
Hull/Gun). Nations/classes/categories stay language-neutral codes the
frontend localizes; the local-folder install plan reuses the same analyzer,
and `particles`/`spaces`-style override roots are recognized package-layout
signatures too.

Each unit supports two operations:

- **Temporary disable** — every file of the unit is renamed with a `.bak`
  suffix; enabling strips it again. The scanner recognizes `.bak` files
  (`mod.xml.bak`, `Main.py.bak`, `x.xml.bak`), so disabled units stay
  visible and toggleable. Directory names are never touched — the game
  stops loading the files, PnF's loader finds no `Main.py` to import.
  Disabling a shared catch-all group (all of `content/`, loose gui files)
  that also carries files of a ledger-recorded mod living elsewhere is
  refused: a PnF payload whose textures or unbound fragments just
  vanished is a load-time crash, so the toggle points at that mod's own
  entry instead.
- **Uninstall** — the unit (including `.bak` twins) is deleted, emptied
  parent dirs are pruned up to `res_mods`, and a manifest-backed unit's
  row is removed from `installed_mods.xml` (rewritten atomically). Ledger
  records the unit covers *completely* get the full uninstall — snapshot
  restore plus record drop; a record that also owns files outside the
  unit (another mod sharing the tree) is trimmed instead: only its
  covered files and their snapshots are removed, so deleting one plugin
  never silently uninstalls a neighbor. Ledger uninstalls also remove
  `.bak` twins of recorded files so disabled mods cannot survive as
  ghosts.

**Known-mod relations.** One on-disk unit is not necessarily one mod: several
known mods claim files inside the same tree. Shared runtime components
(`PnFMods/TTaroModUtils`, `gui/ttaro`, the per-locale `ttaro-mod-config.mo`
catalogs, the `@game` gettext DLL, the `PnFModsLoader.py` marker) are dropped
in by every dependent pack, and catch-all override trees (`content/`,
`gui/`) accumulate files from several packs. The installed list therefore
annotates every row that has associations with the number of KNOWN mods
associated with the unit,
computed in the webui from data the client already holds: ledger records whose
written-file list lands under the unit's paths, the consumer set of a shared
component the unit carries (pack records whose `shared_roots` edge names it),
and the foreign/Aslain or catalog pairing of the unit's own identity. Opening a
row shows the detail pane's **related mods** section at the end of its
body (expanded by default; a unit with nothing else to show starts it
directly under the pane head instead of leaving the flex-grown empty body
above a bottom-pinned drawer): each associated mod lists its role (own /
shared component / dependent), the files it claims in this unit and in
total, with a jump to its catalog entry when one exists. Managed rows offer a
full uninstall — the same ledger rewind as the catalog uninstall, so every
file the mod owns anywhere in `res_mods` (including its residual files in
other trees and their `.bak` twins) is removed, overwritten originals are
restored, and shared components whose last consumer leaves go with it.
Aslain/manifest rows route through the unit uninstall (which also cuts
`installed_mods.xml`), and a shared-component OWNER row is not removable on
its own: the component's lifetime belongs to its consumers.

**Junk pruning (previews and screenshots).** Aslain-ingested packs and several
authors' payloads ship promo material — screenshots, preview folders,
`desktop.ini`/`Thumbs.db` noise — that is not game payload and used to land in
`res_mods`, polluting the mod tree. One predicate (`junk::is_junk_rel`) is the
single source of truth: an image (`png/jpg/jpeg/gif/bmp/webp/tif/tiff`) whose
basename or any path segment carries a screenshot/preview/showcase/thumbnail
marker (English or Chinese), plus Explorer metadata files. The installer skips
junk DESTINATIONS before their directories are created — a screenshot-only
folder never lands, and the plan's file-list preview agrees with what is
written — and reports the pruned count (`prunedFiles`) so the UI can say the
pack's promo material did not land. Functional assets (HUD art, scene and
gameplay textures, `.dds` payloads, `PnFMods` scripts) never match. Installs
that already polluted a tree are cleaned explicitly: the scan annotates each
unit with its junk footprint (`junkCount` plus a capped `junkFiles` sample),
the detail pane shows the notice with a clean action, and
`mod_hub_clean_unit_junk` (gated like every `res_mods` mutation) deletes the
junk files and their `.bak` twins, prunes the emptied directories, and drops
those paths from the ledger records' file lists so a later uninstall does not
chase ghosts.

**Safe mode** quarantines the whole current `res_mods` in one atomic
rename (`res_mods` → `res_mods.wowsp-disabled`) — WG's "safe mode"
support move: run the game with every res_mods mod bypassed, without
deleting anything — the fastest way to bisect "is it the mods or the
game?". (A few text mods also drop a DLL into the game root itself;
those files are not part of res_mods and stay in place.) One click
brings the exact pre-quarantine state back — including a twin stranded
in an old version dir by a game update that happened while safe mode
was on. While active, every mutating command
(install/uninstall/toggle/migrate/overlay) refuses to run — writes
would land in a fresh `res_mods` and drift from the quarantined tree.

**Unit warnings**: the scan flags two installed skins overriding the same
`registerShipMod` ship id — exactly one can take effect, so both units
carry a warning in their detail pane.

**Ledger reconciliation** runs alongside the installed scan: records
whose files are all gone from disk (manual cleanup, lost bin dir —
`.bak` twins and the safe-mode quarantine still count as alive) are
dropped so the "installed" badges stay truthful. Records carry the game
install they belong to (`gameRoot`); reconciling one install never
touches another install's records. Snapshot dirs no record references
anymore are garbage-collected after a 24h grace window, so a just-
failed install's snapshots survive a retry.

**Per-client install scopes.** With several detected clients, the catalog
entry's footer states its scope instead of leaving it implicit. Whenever
some applicable clients already carry the entry (current, or on an older
version) while others still lack it, the single install button splits into **Install on all clients**
— which fans out to exactly the applicable clients that still lack the
current version, skipping the already-current ones — and **Install /
Update / Reinstall on this client**, which only touches the active root
regardless of the "Multi-client sync" toggle. When every applicable
client already has the entry, the footer keeps one Reinstall button whose
fan-out still follows the toggle, so the explicit choices never change
the meaning of the plain action.

**The detail head speaks for the selected client.** The state tag above an
entry's badges is scoped to the ACTIVE client (the left sidebar's selection),
so the right pane can never claim an install on its behalf: an entry current
there reads "Installed · <this client>" with the other current clients listed
after it, a stale record there reads the update state, and an entry missing
there while another client carries it reads "Not installed here · Installed
on …" instead of a bare "Installed". The per-client window behind the tag
still answers "installed where?" for every configured client: its rows carry
the same four states (installed / update available / not applicable / not
installed) and mark the selected client. Two deliberate fallbacks keep the
tag honest: with no active client it lists the clients that carry the entry
(there is no "here" to speak for), and when the entry does not apply to the
selected client's realm it keeps the server-scope text (the window still
shows installs elsewhere). Records written before per-client stamping
(`gameRoot`) still match every root — such pre-field legacy rows can read as
installed on more than one client until reinstalled.

All mutations (catalog install/uninstall, unit toggle/uninstall, and the
overlay loader's install/uninstall) serialize through an async gate so
parallel catalog installs can download simultaneously without interleaving
ledger writes or file renames.

#### 3.2 The shared manifest (`res_mods/wowsp.toml`)

Next to the mods it manages, WoWSP maintains `bin/<version>/res_mods/wowsp.toml`
(schema 1) — the shared half of the app-data ledger: tool plugins read their
config from it, and anyone inspecting the game folder can see what WoWSP
installed and with which scheme. WoWSP rewrites the file on every install,
uninstall and unit toggle; `[tools.*]` tables belong to their tools and are
carried over untouched by rewrites (hand edits there are safe).

    version = 1

    [managed."battle.marker.traffic-v4"]
    name = "Ship Movement Indicator"
    version = "15.7.0.10"
    category = "battle"          # catalog category, "local" for folder installs
    source = "mod-hub"           # mod-hub | local | bundled
    preset = "sasagcy"           # chosen scheme, when installed with one
    enabled = true               # kept in step with the `.bak` toggles
    installed_at = "2026-10-05T00:00:00+00:00"

    [tools."battle.ingame.stats"]
    panel_fade_ticks = 3         # tool-defined keys — WoWSP seeds defaults,
    journal_limit = 300          # existing keys are never overwritten

Contract: `version` gates the schema (a build that sees a NEWER version
leaves the file untouched); an unparseable file is quarantined as
`wowsp.toml.invalid` and maintenance restarts from scratch; an emptied
manifest deletes itself. Stale-bin migrations never transplant the file —
its surviving content (toggle states, tool configs) merges into the current
bin's manifest. The first consumer is the bundled in-game stats plugin,
which reads `panel_fade_ticks` and `journal_limit` from its `[tools]` table
with the values above as fallbacks.

Inside the process the file has exactly ONE writer context: every mutation
ships a `ManifestOp` down an mpsc pipe to a dedicated writer thread and
waits for its receipt, while reads parse an atomic (tmp+rename) snapshot —
many-read/one-write, no parallel copy of the file can drift. The sections:

- `[managed.*]` — units WoWSP installed and owns (rewritten on every
  install / uninstall / toggle / reconcile / migration);
- `[tools.*]` — tool-plugin configs (owned by their tools; WoWSP only
  seeds missing defaults and never overwrites existing keys);
- `[foreign.<installer>.<key>]` — recognition of units FOREIGN installers
  put on disk: `aslain` rows come from the modpack's own
  `installed_mods.xml` ledger, `modstation` units from WG's official
  station's `bin/<version>/mods/` tree (wiped by every game update, which
  is why it is re-scanned rather than remembered). Each row carries a
  best-effort `identity` — the catalog id its name pairs against — so
  every surface can read the pairing verdict from this one file instead
  of re-deriving it. The scan refreshes these rows on every installed-list
  sweep. Pairing is tiered (exact name > containment > character-bigram
  similarity, stopwords stripped on both sides) so CamelCase modpack names
  reach the catalog's prose names. WoWSP describes foreign units by
  default, and manages them on explicit demand: the foreign pane offers
  disable/uninstall (Aslain rows through the same unit ops — the pack's
  manifest row is cut in sync; ModStation trees through a dedicated
  whole-directory uninstall), and installing a catalog entry over a
  paired foreign copy is a REGISTRATION — the entry's manifest rows are
  cut, the files snapshotted, and the unit lands under WoWSP's ledger.

#### 3.3 The bundled overlay loader mod (M6)

The overlay window itself is the desktop app's (Tab-triggered capture,
`commands/overlay/`), so the in-game side only has to prove that the game is
running and publish what the user asked for. **No desktop reader of this
loader's files ships yet** — this section documents the bridge contract a
future integration consumes, not a wired feature. `mod_install.rs` installs a real
PnFMods mod at `res_mods/PnFMods/WoWSPLoader/Main.py` (source:
`packages/app/mod_templates/WoWSPLoader/Main.py`) and the shared 0-byte
`PnFModsLoader.py` marker when the tree has none; uninstall removes only
this mod's directory and, when nothing else needs it, the 0-byte marker a
foreign pack never owns. The pre-rewrite layout (`res_mods/WoWSP.py` and
`res_mods/PnFMods.py`) is removed on install/uninstall only when the file
is byte-identical to the placeholder this app shipped (SHA-256 checked) — a
foreign loader entry at either path, even one sharing the header line, is
never touched. Pre-release twin bins receive the same mod entry; the same
per-tree SHA-256 check cleans each twin's legacy files, and a twin's existing
`PnFModsLoader.py` marker is never overwritten (only a missing one is
filled).

The mod's entire capability is a file bridge, deliberately:

| File | Content |
| --- | --- |
| `heartbeat.json` | `{v, t, phase, overlay, launch}` — `t` is epoch milliseconds, `phase` is `port` or `battle`, `launch` is always `"unsupported"`; rewritten at load and every tick |
| `status.json` | `{v, api, launch, reason, overlay, heartbeat_seconds}` — the durable capability verdict; written when the verdict changes (a failed write is retried on the next tick) |
| `../../wowsp.toml` | the `[tools."overlay.loader"]` table is read on every tick: `enabled` sets `overlay` (1/0), `heartbeat_seconds` sets the port tick cadence (clamped 1–30 s); `launch` is the installer's capability record, not a loader input. WoWSP seeds the defaults without overwriting hand edits |

It CANNOT launch WoWSP. The PnFMods sandbox has no process-launch API:
imports are allowlisted (`import time` is the only one this mod uses),
builtins are whitelisted (no `globals`/`eval`/`int`/`str`/exception classes
on Lesta), and `subprocess`/`threading` do not exist there. The loader says
so in both bridge files and in its log line rather than faking a launcher.
The auto-launch half of M6 is therefore blocked on a sandbox-provided hook
or a launcher outside the game; until then the user starts WoWSP normally.

`scripts/check_overlay_loader.py` (CI: "Overlay loader sandbox
conformance"; `just check-overlay-loader`) execs the shipped file under the
same crippled builtins set as the in-game probe and drives load → tick →
battle → quit, asserting both bridge files, the config read, the re-armed
callback cadence and an import allowlist. The `cargo test -p wowsp_tauri
mod_install` suite covers install/uninstall, exact legacy cleanup, the
shared-marker rules and a pre-release twin fixture.


### 4. Version migration & compatibility confirmation

**Landed (detection + one-click migrate)**: the scan reports every older
`bin/<version>/res_mods` that still carries files (`mod_hub_stale_versions`)
and the resources page shows a warning banner;
`mod_hub_migrate_stale_bin` moves the stranded files into the current
version's `res_mods` (same-volume per-file renames; **keep-new** on
conflicts — a stranded file is dropped when the current tree has it live
or as a disabled twin, and a stranded twin is dropped when its live
counterpart exists, so nothing is ever overwritten; disabled twins carry
over when the current tree lacks the live file; the stranded Aslain
`installed_mods.xml` dies with the old directory instead of
transplanting ghost rows; the old directory is emptied afterwards and
ledger records re-pointed at the current version; guarded by the mod-hub
gate and the game-running check).

**Landed (probe strand watchdog)**: a stranded copy of the bundled in-game
probe no longer waits for a banner click. A watchdog spawned at startup
re-scans the detected installs every 5 s; when the build the client
actually loads (the pin-aware target) lacks the probe while an older build
still carries one, it reinstalls the probe into the current tree under the
mod-hub gate with the game closed and safe mode off — a disabled stranded
copy comes back disabled, and the carrier must be strictly older than the
target so a staged pre-release twin never transplants onto a pinned-back
tree. The per-install action ledger (`probe-repair.json` in the app data
dir) carries the user's last word: manual install/uninstall, the hub unit
uninstall of the bundled probe and a migration carry-over all write it, and
an `uninstall` verdict outlives every rotation until the user installs
again (a migration carry-over records `install`, so restoring the probe
re-arms the watchdog instead of banning it).

**Landed (stale glue-override visibility)**: the client reads its `gui/`
glue files (`uss_settings.xml`, `fontconfig_scaleform.xml`,
`battle_elements.xml`) as **whole-file shadows** — a mod that copies one
into `res_mods` replaces the client's own copy wholesale, because the
engine never merges XML. After a client update retires or renames an
asset those overrides load, the stale copy keeps asking for it and parts
of a UI scene stop rendering silently (field report: the port's Arsenal
event page rendering only partially, on a client with the probe plus two
Aslain mods — the probe is not involved; a stale override is).
`commands/mod_integrity.rs` now reads the load directives themselves
(`<swffile>` / `<xmlfile>` bodies, `<path>` inside a `<fontconfig>`, plus
the `element url=` and `url source=` attributes) over
`.swf`/`.xml`/`.ttf`/`.unbound`, so a
directive naming an asset that exists in neither the tree NOR the client
index becomes a `dangling_ref` finding — the same pre-launch card that
already covers the corrupt-SWF class, with the fix still being "disable
or update the offending unit". `.unbound` fragments are glue too now
(they were already scanned by the crash analyzer's reference walk).
Deliberately conservative: only directive POSITIONS count (a prose
mention, a `<format>` template or an absolute path never accuses), and
nothing is blocked or deleted automatically — a legitimate skin may
replace a client asset on purpose.

**Landed (batch gates: version + package capability)**: a catalog entry
publishes the game range its payload was built against, and each client's own
`preferences.xml` pin carries the version it runs
(`commands/mod_catalog/version_guard.rs`). TWO independent gates ride
`InstallReport.skipped` (`skipped_kind` names which one answered), requested
per caller:

- **Version gate** — only the mod-hub install FAN-OUT (a pack the user
  installed for the active client, mirrored onto the others) requests it: a
  CONFIDENT range mismatch skips that client before a byte moves. It is
  deliberately NOT applied to the per-client update batch or the reconcile
  plan — those update each client's OWN ledger copy, and a lagging WG client
  (e.g. CN on 15.9 while the catalog targets 15.10) must keep updating.
- **Package-capability gate** — the sidebar's one-click update batch and the
  reconcile/sync-all plan request it for their NON-active targets. A
  well-formed package whose staged glue loads FONT assets the target client
  does not index (the whole-file `gui/fontconfig_scaleform.xml` override
  against a foreign-lineage client that ships its own font family set)
  answers a quiet skip and nothing is rewritten: the package is fine, the
  client cannot load it. The class is narrowed to `.ttf` references on
  purpose — an invalid SWF, or a missing `.swf`/`.xml`/`.unbound` load, is
  the original package-defect crash class and stays a hard refusal on every
  target, so a broken package is never silently skipped. The full clauses
  still reach the WARN log (the package stays reportable), and the skip is
  memoized PERSISTENTLY (localStorage, surviving restarts — a session-only
  memo re-offered the same hopeless update on every app start, user report
  2026-11-20), scoped to the catalog pack version, so the badge stops
  re-offering an update that can only re-skip until the pack version
  changes or an explicit install is attempted (a client update alone does
  not clear the memo). Every frontend skip path parks — the one-click
  batch, the mod-hub install fan-out, and the reconcile plan (whose skips
  leave no ledger record, so nothing needs parking there) — and dead rows
  are pruned on every freshness assessment once the pack moves on or the
  record leaves the ledger.

The ACTIVE install always keeps the hard refusal — the user chose that
client, so the integrity gate's "refusing to install" answer is theirs to
see. With NO active install selected there is no chosen client to
privilege, so every batch target keeps the hard refusal too. Field history: the 2026-11-20 report (an Info Panel pack on a Lesta
client) surfaced that refusal as a whole-batch "update failed"; the batch
and the sync-all plan now answer their non-active targets with the
capability skip instead.

**Landed (tree version stamp + staleness signal)**: `wowsp.toml` carries a
`[tree] game_version` stamp — the client version the tree was last written
for — set at every catalog install from the client's own `preferences.xml`
pin (`mod_hub::manifest::stamp_tree_for_game`). It is the one fact the
ledger cannot supply after the fact: a record knows WHEN a mod landed, not
which client it landed FOR. `mod_hub_tree_version` compares it against the
current pin and reports `{treeGameVersion, gameVersion, stale, riskyPaths}`;
when stale, `riskyPaths` names the files whose staleness is load-bearing —
the loose `gui/<file>` glue overrides plus `gui/fonts/**` — and the
resources page raises a warning banner naming both versions and the count.
Two deliberate limits: an UNSTAMPED tree is never called stale (a tree
written before this field existed is not "out of date" on the strength of
a missing field), and nothing is deleted, disabled or blocked — a
legitimate skin may replace a client asset on purpose, so the banner only
says which files to disable from the installed list.

**Landed (version baseline + the stamp follows the client)**: the hub's mod
tree follows the client by default (the `preferences.xml` pin first), and
each install can remember a MANUAL version baseline (`mod-baseline.toml`,
the mod hub's ⋯ menu): `latest` force-targets the newest `bin/` on disk
(adapting to the staged next version before the pin flips), a numeric value
pins that exact bin, absent follows the client. Switching baselines CARRIES
the current tree into the target (missing-only copies — nothing is
overwritten, nothing deleted), re-points the ledger, folds the manifests,
brings the loader marker and reaches the pre-release twins; the source tree
stays intact (the client may still be loading it). With a forced-forward
baseline, the bin the client still loads is never misreported as stranded.

The stamp's auto-adapt: when detection sees "auto mode + the managed tree IS
the tree the client loads + a stamp strictly older than the pin", it
re-stamps the tree with the pin's version — the mirror and migrations
carried the files over, so the signal must not nag about a hand-off it
already made (2026-12-07 field report: the 15.11 client flagged "installed
for 15.10" forever). Never stamps DOWN (a newer stamp means the tree was
written ahead of this client and stays), and an EMPTY stamp invents nothing
(the no-claim rule, #1927). A `latest` baseline converges with auto once
the client really switches and adopts the same way; a NUMERIC pin never
adopts — that is the user's explicit verdict about WHICH client the tree
serves. Safe mode quarantines the hub's baseline tree: under a
forced-forward baseline the client keeps loading the old tree until the
switch (the UI copy reads "takes effect when the client switches"); with a
pinned-back baseline, stray bins between the baseline and the client stay
off the stranded list (returning to auto heals them).

**Planned (compatibility-graded migration wizard)**: after a game update
(a new `bin/<version>/` directory appears), the migration wizard runs
automatically:

1. **Scan**: read the old `res_mods/<old>/` and the install record;
2. **Classify**:
   - `game` range covers the new version → **auto-migrate** (copy into the
     new directory);
   - Range miss but Discussions reports say it works → **"community
     confirmed"** badge, one click to adopt;
   - Range miss, no signal → **unverified** — the user decides per mod (try
     enabling / shelve / wait for an update);
   - Known broken (author deprecated, index flagged) → **suggest removal**;
3. **Rollback**: migration creates a fresh restore point — one click back.

### 5. Content browser (the main course)

Skin & voice packs are 90%+ of the content, so the browser is built for
them:

- **Axes**: ship / series / character / language; skins get image carousels,
  voice packs get in-place audition;
- **Batch ops**: multi-select installs, automatic dependency completion
  (a voice pack's base soundbanks pack rides along);
- **Downloads**: chunked resumable transfers for mod packages too (voice
  packs routinely exceed 100 MB; the hub resumes from a content-addressed
  `<cache>/mods/pkg/<sha256>.zip.part`, so an interrupted install, preview
  or stage pass continues where it stopped, and a republished package picks
  a new part), concurrency caps, post-download verification (mandatory
  SHA-256; a completed part is renamed into the cache only after the hash
  matches, and a mismatch discards the untrusted bytes);
- **CC0 first**: the index only lists resources declaring CC0 (or a
  compatible free license); the license is shown prominently on install.

### 6. Discussions indexer

A scheduled GitHub Actions workflow (also manually triggerable):

1. GraphQL-crawl resource posts carrying the `wowsp-mod` front-matter;
2. Parse front-matter + attachment links + version reports from comments;
3. Emit `mod-index.json` (aggregated by category, with latest versions,
   hashes, compatibility signals) — published by
   `scripts/mod_hub_sync.py` as the `mod-index.json` asset of the
   `mod-hub` release;
4. The website `/mods` catalog page and the in-app browser share this
   JSON — **no self-hosted backend**.

### 7. Upstream sync automation

The catalog's 142 tool-class entries were carried over from Aslain's
WoWs Modpack in an offline batch port (`scripts/mod_hub_publish.py`,
run by the maintainer on demand). Upstream never stands still: drops
roll continuously, each tagged with its `ContentVersion` (e.g.
`v.15.9.0 #05`), and the public catalog keeps only the current version
(older Configuration pages 404) — so the ported snapshot goes stale on
every upstream update. Upstream zip file names embed the first 8 hex
digits of the content md5, a free content fingerprint (the 204
absolute-URL `.7z` entries are the exception — no fingerprint).

`.github/workflows/mod-hub-sync.yml` (a `schedule` every 6 hours plus
manual `workflow_dispatch`, runs serialized by `concurrency`) calls
`scripts/mod_hub_sync.py` (pipeline subcommands `detect` / `apply` /
`index-only` plus the offline `selftest`; `render-summary` re-renders
a saved report):

| Command | Behavior |
| --- | --- |
| `detect` | Read-only diff against upstream + report |
| `apply` | The real sync; flags `--dry-run` / `--include-new` / `--no-gc` |
| `index-only` | Rebuild + re-publish the index only |
| `selftest` | Offline self-check |

#### Stateless reconciliation

No upstream snapshot is persisted anywhere. Packages switch to
content-addressed names — `pkg-<md5 8>.zip` / `pkg7-<sha256 12>.zip`
(identical content shared across entries dedupes automatically) — so
the published Discussion threads themselves (the asset name + sha256
in each download line) **are** the sync state: every run diffs
upstream's Configuration against the live threads and acts on the
delta. The first migration run rewraps the legacy `<slug>-partN.zip`
naming wholesale (a one-time pass).

#### Version semantics

Only entries whose package content actually changed get a `version`
bump (the webui `pluginUpdates` store signals updates by string
equality, so unchanged content must never bump). The game
compatibility range (the `game` front-matter) is refreshed on every
run — derived from upstream `root.xml` `Cache.Version` into a range
like `>=15.9 <15.10` — without bumping `version`, therefore without a
mass update prompt. Game minor-version bumps are followed
automatically (maintainer's decision); no human gate.

#### Resource hygiene (previews and screenshots)

Re-hosted packages are stripped of non-functional promo material before
they are zipped and uploaded: `scripts/mod_package_hygiene.py` is the
publish-side twin of the app's install-time filter (`commands/mod_hub/
junk.rs` — the two predicates carry the same truth table). Junk is an
Explorer/OS metadata file (`desktop.ini`, `Thumbs.db`, …) or an image
whose basename or ANY path segment names a screenshot/preview/showcase/
thumbnail marker (English or Chinese); `.dds` and every normally named
functional asset never match. A package that carries no junk keeps its
bytes (and therefore its content address and discussion line) untouched,
so junk-free assets never churn. Both engines run the filter: the manual
publisher's `download` stage and the sync engine's
`download_record_packages`.

The filter runs at DOWNLOAD time in both engines, so every newly ingested
version of a package is served already clean. The current re-hosted
catalog was verified clean end to end (all 170 unique assets scanned: 604
image members, every one functional `res_mods/gui` HUD art, zero
preview/screenshot members) — promo material observed on a user's disk
comes from a foreign installer's own tree, not from the hub's packages,
and the app's install-time skip plus the per-unit clean command
(`mod_hub_clean_unit_junk`) is the second line of defence there.

#### Two-phase delisting

When an upstream entry disappears / is disabled / leaves the sync
scope:

1. **Stale mark**: the thread body gains a hidden `wowsp:sync-stale`
   comment block (`reason` / `since` / `content_version`) plus a
   visible bilingual warning ("sync source closed, pending manual
   review before delisting"); the entry stays installable;
2. **Delist** (manual): closing the Discussion is the takedown — the
   crawler reads `closed` as delisted. Release assets no longer
   referenced by any thread are garbage-collected after a 24 h grace
   window (150 assets per run cap; the GC pass is skipped when the
   reference set looks too small). The run report (the job summary)
   lists every entry pending review.

If upstream restores the entry, the next sync removes the stale mark
on its own.

#### New entries go through curation

New Aslain entries without a `SLUG_MAP` row are never auto-published:
they only show up in the report's `pending` list. The
maintainer fills `scripts/mod_hub_slugs.py` (optionally also
`mod_hub_authors.json` / `mod_hub_desc_i18n.json` /
`mod_hub_families.py`), then publishes them with a `workflow_dispatch`
run (`mode=apply`, `include_new=true`).

#### Trust chain & relay hardening

`mod-index.json` remains an asset of the `mod-hub` release. The same
facility also brings the relay's signed `mod-hub` digest channel
online: whenever the index bytes change, the workflow signs a document
under `packages/pairing-relay/digests/mod-hub/` with
`WOWSP_DIGEST_SIGNING_KEY`:

    scripts/publish_digests.py --channel mod-hub --tag mod-hub \
        --assets mod-index.json=<sha256> --latest --require-signed

The same PR adds the two `!/api/digests/mod-hub` negation rules and
the `DIGEST_PUBLISHED_CHANNELS` extension to `wrangler.toml`. The
first digest document MUST ship in the same deploy batch as its
negation rules — otherwise the path falls through to a SPA 200
instead of a gated 404. The PR auto-squash-merges and triggers the
site deployment, then the workflow verifies
`https://wowsp.langyo.xyz/api/digests/mod-hub`. Details mirror the
app digest job of `release.yml`.

#### Safety gates

- zip magic / unpack / repack validation for every downloaded package;
- content-based package-set audit on every downloaded package: a package
  whose payload is nothing but the raw OlliN `ShipIdentity.unbound` template
  (`res_mods/gui/unbound2/!shipidentity/`) is excluded — Aslain resolves the
  template's `*_INSTALLED` component switches at install time, so WoWSP would
  ship the unresolved template and blank new collab ships' port names (#1634);
  a package mixing that template into functional payload refuses the publish
  (the maintainer must split the template out of the package);
- two packages of one entry writing the same target path with different bytes
  publish with a warning instead of an install-order last-wins (the app's
  install merge keeps the first package's copy deterministically and reports
  the conflict; byte-identical duplicate targets stay silent, as shared-runtime
  dedupe); legacy duplicates in already-published entries are reported so the
  maintainer can resolve them upstream;
- asset uploads are digest-idempotent (same sha → skip);
- index asset-existence gate: more than 25% missing assets refuses the
  index upload (delisted / stale entries are exempt);
- post-publish readback verification of the released index;
- on failure: roll back to the previous index and open an alert issue;
- Discussion batch updates are rate-limited to ≥ 1 s per call.
- Shared runtime packages (Aslain's `<Implicit>` blocks — TTaroModUtils, the
  ModForge blueprint engine) are bundled into every `RequiresAny` dependent's
  package list, so installs are self-contained; several mods share one copy,
  and the thread says so (under Aslain a sibling mod can stop working after
  an uninstall — reinstall any of them; WoWSP's shared-component policy
  instead keeps the tree while any consumer remains, so its own uninstalls
  never break the siblings). Package-level `Requires`/`RequiresAny` attributes
  are Aslain's conditional-variant selectors ("install the part matching your
  other choices"); WoWSP ships every package of an entry, as it always has, so
  they are deliberately not modeled. `UnpackTo`/`Preserve` need no modeling
  either: the installer already carries zip-root native libraries (the
  `gettext_x64r.dll` class) to the game root as `@game/...` drops.

#### Per-entry sync policies

`scripts/mod_hub_sync_policies.json` maps catalog slugs to a policy the sync
honors on every run: `"auto"` (default — full sync), `"manual"` (selected,
but upstream changes are held out of the publish and listed in the report
until the policy flips back to auto), and `"skip"` (removed from the catalog;
threads of skipped entries are never stale-marked). Absent means auto, so
nothing changes without a deliberate registry edit.

#### Reporting

Every run writes `sync-report.json` next to the run and renders it into
the job summary — the only report channel. The old fixed-title tracking
issue **"[mod-hub-sync] Upstream sync report"** is gone (2026-11): this
repo announces work through squash-merged PRs with gitmoji titles
(AGENTS.md §1), and the sync's one repo-visible output (the relay
digest doc) already lands that way; a report that changes nothing in
the repository is run metadata, not an announcement. A failed `apply`
still opens a separate alert issue — an actionable incident signal on
an unattended schedule (the `issue` subcommand dedupes onto the single
open alert issue), and the only issue this automation ever posts.

#### Runbook

- Manual trigger: the Actions page (`workflow_dispatch`), or
  `gh workflow run mod-hub-sync.yml -f mode=apply`;
- New-entry curation: fill the slug registry (see above), then run
  apply with `include_new=true`;
- Stale review: closing the Discussion delists the entry; if upstream
  comes back, the next sync clears the stale mark automatically.
- Content-guard migration: after changing the package content guard, run
  `apply --reaudit` once — it forces a download + audit pass over every
  in-scope entry, including the ones the diff would call unchanged (regular
  runs stay incremental and only audit entries whose packages changed).

#### Compliance posture

The rehosting posture is unchanged — rehost + attribution + source
link + takedown on notice (`license: Unspecified (upstream)`).
Automation does not change that posture but does scale it up;
adjusting the sync policy entry by entry via a per-author /
per-license registry is a follow-up item.

## Milestones (M10)

| Item | Content | Depends on | Status |
| --- | --- | --- | --- |
| M10.1 Manifest & repo conventions | manifest schema, package layout, Discussions post template, index JSON schema | — | **Partial** — the index JSON schema (`{"schema": 1, "mods": …}` in `scripts/mod_index.py`) and the front-matter conventions it parses (`wowsp-mod`, `wowsp:i18n`, `wowsp:presets`, `aliases`, `servers`) are live; a package-level `wowsp.mod.toml` reader (`commands/mod_hub/package_manifest.rs`: typed parser + validation report) landed, but it is not wired into install yet (the on-disk `res_mods/wowsp.toml` is a different file — the shared manifest of managed units) |
| M10.2 Installer | generic unpack/write/conflict/restore-point/install-record | M10.1 | **Partial** — folder install is the real path: `classify_package` → plan → journal → pre-overwrite snapshots under `<data>/mods/restore/` → atomic write → ledger record, with conflict warnings and the game-running guard. Archive drag-in install is still open: a `.zip` / `.7z` source is refused up front with "archive payloads need M10.2 unpack support — extract it to a folder first" (`commands/mod_hub/classify.rs`) |
| M10.3 Indexer | Actions workflow emitting `mod-index.json`; website catalog page | M10.1 | **Partial** — the indexer landed: `.github/workflows/mod-hub-sync.yml` (schedule + `workflow_dispatch`) drives `scripts/mod_hub_sync.py` / `scripts/mod_index.py`, and the index ships as the `mod-index.json` asset of the `mod-hub` release, consumed in-app by the catalog. What is still open is the website side: `packages/website/src/views/ModsView.tsx` is a marketing page and reads no index — the browsable `/mods` catalog is not built |
| M10.4 Migration engine | version-drift detection, classified migration, rollback, compat UI | M10.2 | **Partial** — detection and one-click migrate landed (`mod_hub_stale_versions`, `mod_hub_migrate_stale_bin`, `mod_hub_migration_plan` / `mod_hub_migration_execute`, the MigrateWizard, the tree version stamp and the manual version baseline); the version guard WARNS rather than blocks. The classified auto-migrate / community-confirmed / unverified flow and one-click rollback are still the planned shape in the Version migration section |
| M10.5 Content browser | categorized browsing, previews & audition, batch install, resumable downloads | M10.3 | **Partial** — categorized browsing, previews (screenshots, the standard preview clip, staged payload previews, voice audition), the preset picker, per-client install scopes and the one-click update batch over pending installs are live. Multi-select batch install across entries and the CC0-only index gate are open; mod package downloads now resume from a content-addressed part file across install, preview and stage passes |
| M10.6 Aslain migration assistant | recognize Aslain-installed entries into the install record — DONE via tiered pairing + register-and-reinstall takeover (install cuts the pack's manifest rows) | M10.2 | **Landed** |

## Security & compliance

- Only resources with a declared free license (CC0 preferred) are indexed;
  copyrighted content (e.g. official collab voices) is excluded — the
  published posture, not yet an enforced gate (see M10.5);
- SHA-256 verification is mandatory for every package; packs containing
  executable scripts (PnFMods) require explicit consent and are marked in
  the UI;
- Bundled official patches (IME fix etc.) are signed with the WoWSP
  installer.

## Beautify layers (ordered asset packs)

The client reads exactly ONE override tree, `bin/<build>/res_mods`, with
whole-file shadowing and no priority — so layering is materialised by the
app, not by the game. Every pure-asset install is also copied into a layer
store (`<app-data>/mods/layers/<packId>/<version>/`, holding `files/` and
`layer.json`), and `layer-stack.json` keeps one ordered stack per game
install: index 0 is the top, the highest priority.

- **Zero-code stack**: code-bearing packs (PnFMods, `ModSchemas` /
  `ForgeBlueprints`, `gui/unbound2`) are not layers — a stack only replaces
  visuals and audio, which the WG mod policy allows.
- **Stack order**: a fresh stack is the install order reversed (newest on
  top), so existing installs behave exactly as before — the later install
  wins.
- **Rendering**: per path, the highest enabled layer wins. Writes are
  atomic (temp + rename) with a pre-overwrite snapshot and roll back on
  failure. Paths owned by legacy, foreign or functional records are never
  overwritten and are reported as blocked. A path that loses its winner is
  removed only while its bytes still equal a layer's store copy, so foreign
  files and restored snapshots survive; pre-release `bin` twins are
  mirrored.
- **Classes**: `override` is whole-file; `additive` covers voice banks (one
  slot per `banks/mods` folder, selected in-game); `registered` is the
  PnF-style exclusive slot and stays reserved. Slot conflicts surface in the
  UI.
- **Lifecycle**: install appends the pack on top and leaves it rendered;
  reorder and toggle only mark the stack dirty. An explicit render applies
  it and is refused while the client runs. Uninstall drops the layer and
  marks the stack dirty, so the next render lets a layer below take over; a
  game update (a new `bin/<build>`) re-renders from the store instead of
  moving files.
- **UI**: the texture and voice categories merge into one **Beautify**
  category, and the installed list becomes a draggable layer swimlane
  (hikari `HkDraggableList`, top = highest priority). The detail pane shows
  the priority position, `covered_by` / `shadowed` counts, slots, a
  category-appropriate payload preview (see "Layer previews") and the
  actions (top / up / down / bottom / disable / uninstall / update), plus a
  render report of blocked and conflicting paths.

### Video packs

A video pack replaces the client's login/opening clip: main.webm (1080p)
and main_low.webm (720p) under `gui/video/login/`, VP9 + Vorbis at 25 fps;
a pack may ship either tier or both. The stock files stay inside the
game's pkg VFS and `res_mods` shadows them by path — no `idx`/VFS write
is involved, and removing the pack's files restores the stock clip. The
layer pane lists the pack's clips from the layer store (see "Layer
previews"; legacy unmanaged layers still fall back to the rendered tree)
and plays them inline: the store path resolves through
`mod_hub_layer_asset_file_path` to an absolute path granted to Tauri's
asset protocol, so the bytes stream to the player and never cross IPC.
Exactly ONE tier plays (hikari's media player): `main.webm` first, then
the first non-`_low` clip, then the first by name; the remaining tiers
list as compact name + size rows instead of a second player.

### Layer previews

The layer detail pane previews a managed pack's payload **from the layer
store, not from the rendered game tree**, so a pack shows what it holds
even while the stack is unrendered or the layer is disabled. Three
store-scoped commands mirror the installed-unit asset commands:
`mod_hub_layer_list_assets` lists the payload (the same classification
and `mod.xml` voice-scene metadata `mod_hub_list_assets` produces),
`mod_hub_layer_read_asset` serves one decoded image thumbnail or audio
payload, and `mod_hub_layer_asset_file_path` resolves a clip to an
absolute path for the asset protocol (the store sits under `%APPDATA%`,
outside the static scope, so the single file is granted per request).
Every command requires the layer's store manifest, so a guessed pack id
or version cannot read an arbitrary directory. The pane picks its section
from the layer's category: a video pack keeps the login-clip section and
the one-primary-player rule above, a voice/audio pack lists scene-titled
rows that play through the shared audio player, and every other material
pack renders a lazy thumbnail grid of the images it ships. 3D `.geometry`
meshes are not expanded for store payloads — the model stage stays an
installed-unit preview — and unmanaged legacy layers keep the
rendered-tree video fallback until they are reinstalled into the
store-backed stack.

## Custom import (自定义导入安装)

The Mod Hub's local entry is **自定义导入安装** (custom import): a three-step
wizard for material the user made or downloaded outside the catalog — a login
clip, a voice bank, a texture drop. Instead of demanding a ready-made package
tree, the wizard BUILDS the compliant `res_mods` shape and then runs the
ordinary local-install pipeline (install journal, pre-overwrite snapshots,
ledger record, `wowsp.toml` row, layer adoption), so a custom import can
never plant a tree the platform would refuse.

- **Step 1 — what to install**: login video / voice pack / texture pack /
  other assets, each row stating its requirement (the rules below). A whole
  plugin package (PnFMods, scripts) still installs through the plain folder
  flow, linked from this step.
- **Step 2 — source**: the video kind opens the native single-file picker
  (`.webm` / `.mp4` / `.mov` / `.mkv`); the other kinds reuse the folder
  picker. The picked path becomes a session grant, and a read-only backend
  PROBE reports the file name, the size, the res_mods-relative shape the
  import would write, and every blocking problem (localized from
  language-neutral codes). "Next" stays disabled while a problem remains.
  The optional display name names the ledger record and the adopted layer —
  and, for a loose voice pack, its bank folder.
- **Step 3 — compliance & register**: the payload is assembled under
  `<app-data>/mods/import-staging/<uuid>/` (removed afterwards, success or
  failure), classified by the same classifier the catalog pipeline uses,
  installed through the local pipeline and adopted into the beautify stack.
  The step shows a progress bar fed by `wowsp://custom-import-progress`
  (`{stage, percent}`) and, on success, "registered as layer: <name>" with
  the new layer selected in the swimlane.

Per-kind compliance rules (`mod_hub_import_custom`):

| Kind | Accepted source | Written |
| --- | --- | --- |
| video | one `.webm` (copied as-is, 200 MB cap; a `*_low.webm` source is the 720p tier) or `.mp4` / `.mov` / `.mkv` (transcoded) | `gui/video/login/main.webm` (1080p) plus `main_low.webm` (720p) |
| voice | a folder with `banks/mods/<bank>/mod.xml` (+ `.wem` files), or a loose `mod.xml` with `.wem` files | the tree as-is, or the loose pack wrapped into `banks/mods/<display name>/` |
| texture | a folder with at least one override root: `content/`, `gui/`, `spaces/`, `particles/`, `texts/`, `camouflage/`, `system/` | the tree as-is |
| misc | the same root rule as texture | the tree as-is (`category: local`) |

Anything else is refused with the expected layout instead of being installed
half-way. Link-shaped source entries (symlinks, directory junctions) are
refused by the same no-follow walk the folder install uses, and the app's own
data tree is never a valid source. A single wrapper folder around the payload
is peeled (the extracted-archive layer), so both the outer folder and the
payload folder can be picked.

### ffmpeg dependency (video only)

The client only loads VP9 + Vorbis WebM, so a non-WebM clip needs an EXTERNAL
ffmpeg — the app never bundles or downloads one. The lookup order is:

1. `ffmpeg.exe` beside the app executable (portable installs keep it there);
2. `%LOCALAPPDATA%\WoWSP\tools\ffmpeg.exe`;
3. `PATH`.

With ffmpeg present the importer runs the two documented encodes (25 fps,
lanczos scaling, libvpx-vp9, libvorbis 48 kHz stereo, progress parsed from
ffmpeg's `-progress` stream and reported through the event above):

    ffmpeg -y -i <src> -vf "fps=25,scale=1920:1080:flags=lanczos" -c:v libvpx-vp9 -row-mt 1 -cpu-used 4 -crf 31 -b:v 0 -c:a libvorbis -ar 48000 -ac 2 main.webm
    ffmpeg -y -i <src> -vf "fps=25,scale=1280:720:flags=lanczos" -c:v libvpx-vp9 -row-mt 1 -cpu-used 4 -crf 38 -b:v 0 -c:a libvorbis -ar 48000 -ac 2 main_low.webm

A missing ffmpeg blocks the non-WebM source at the probe (no "next"), and a
direct command call fails with the same explanation plus the exact commands;
a failed encode reports ffmpeg's stderr tail and the command that ran.

Commands: `mod_hub_pick_custom_file` (single-file picker + grant),
`mod_hub_probe_custom_import` (read-only step-2 verdict) and
`mod_hub_import_custom` (stage + classify + install + adopt, returning the
standard `InstallReport` plus the adopted layer id).

## Open questions

- Does the Lesta (RU) client need a separate layout adapter;
- Should voice-pack soundbanks dependencies be modeled as a real dependency
  graph (or a simple "same package" convention);
- The confidence threshold for absorbing comment-section "works" reports as
  community confirmation (how many independent reports).
