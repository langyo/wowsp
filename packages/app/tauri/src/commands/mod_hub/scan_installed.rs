use anyhow::anyhow;
use wowsp_tauri_shared::CommandResult;

use super::installed_units::{classify_installed_root, display_file_name, existing_with_bak};
use super::texture_analysis::analyze_override_tree;
use super::*;

// ── Client usage (the entry-clients window) ────────────────────────────────

/// Disk footprint of one install's whole mod tree: a STAT-ONLY bounded
/// walk of `res_mods` (sizes and counts, no content reads). The entry-
/// clients window shows one row per configured client; this is its
/// "total usage" cell. A missing or unreadable tree answers zeros —
/// usage is informational, never an error.
#[tauri::command]
pub fn mod_hub_client_usage(game_root: String) -> CommandResult<ClientUsage> {
    #[cfg(mobile)]
    {
        let _ = &game_root;
        return Ok(ClientUsage::default());
    }
    #[cfg(desktop)]
    {
        let Ok(res_mods) = scan_root(&game_root) else {
            return Ok(ClientUsage::default());
        };
        Ok(client_usage_under(&res_mods))
    }
}

#[cfg(desktop)]
fn client_usage_under(res_mods: &Path) -> ClientUsage {
    /// Stat-only recursion: files sum their lengths, directories descend.
    /// Caps mirror the content walkers (a hostile tree cannot spin this
    /// unbounded) — a truncated walk under-reports, never lies.
    fn walk(dir: &Path, usage: &mut ClientUsage, files_left: &mut u32, depth_left: u8) {
        if depth_left == 0 || *files_left == 0 {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            if *files_left == 0 {
                return;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_dir() {
                walk(&entry.path(), usage, files_left, depth_left - 1);
            } else {
                *files_left -= 1;
                usage.files += 1;
                usage.total_bytes += meta.len();
            }
        }
    }
    let mut usage = ClientUsage::default();
    if let Ok(top) = fs::read_dir(res_mods) {
        usage.units = top.flatten().count() as u32;
    }
    let mut files_left = 20_000u32;
    walk(res_mods, &mut usage, &mut files_left, 8);
    usage
}

// ── Scan installed ──────────────────────────────────────────────────────────

#[tauri::command]
pub fn mod_hub_scan_installed(game_root: String) -> CommandResult<Vec<InstalledMod>> {
    // Mobile: no game install, so nothing is installed (the same shape as
    // an absent res_mods below; scan_root would error on the empty root).
    #[cfg(mobile)]
    {
        let _ = &game_root;
        return Ok(Vec::new());
    }
    #[cfg(desktop)]
    {
        // One bin resolution feeds the classification AND the ModStation mods/
        // probe below — a game update mid-scan cannot mix versions.
        let res_mods = scan_root(&game_root)?;
        if !res_mods.is_dir() {
            return Ok(Vec::new());
        }
        // One catalog snapshot feeds both the unit pairing (identity ids on the
        // classified list) and the foreign-row pairing below — a refresh racing
        // the scan cannot hand the two passes different name forms.
        let catalog = super::mod_catalog::load_cached_index();
        let mut units = classify_installed_root(&res_mods, catalog.as_ref());
        // The same sweep refreshes wowsp.toml's [foreign.*] sections — the scan
        // IS the recognition pass (Aslain manifest rows, ModStation's mods/
        // tree), and pairing verdicts ride along in the rows.
        let ver_dir = res_mods
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or(res_mods.clone());
        refresh_foreign_with(&res_mods, &ver_dir, catalog.as_ref());
        // "Contested tree" overlay (P5): which units share files with a
        // WoWSP ledger record of THIS install — the badge behind the
        // boot-installer story. Same bin/root rule as the unit ops. Skipped
        // without a catalog: the own-record exclusion needs it, and running
        // the overlay blind would badge every WoWSP-managed unit with its
        // own record (round-2 audit — a missing/corrupt cache must stay
        // QUIET, not noisy).
        if let (Some((bin_version, _)), Some(catalog_ref)) =
            (managed_bin_version(&game_root), catalog.as_ref())
        {
            let ledger = super::mod_catalog::load_ledger();
            super::installed_units::mark_contested_units(
                &res_mods,
                &mut units,
                &ledger.installs,
                catalog_ref,
                &bin_version,
                &game_root,
            );
        }
        Ok(units)
    }
}

/// Detect foreign-installer units for one install and route each
/// installer's row set through the manifest hub.
fn refresh_foreign_with(
    res_mods: &Path,
    ver_dir: &Path,
    catalog: Option<&wowsp_tauri_shared::CatalogIndex>,
) {
    for (installer, units) in foreign::scan_foreign(res_mods, &ver_dir.join("mods"), catalog) {
        super::manifest::hub_apply(super::manifest::ManifestOp::ReplaceForeign {
            res_mods: res_mods.to_path_buf(),
            installer,
            units,
        });
    }
}

/// Foreign-installer units of one install, surfaced for the UI: ModStation
/// trees the res_mods scan cannot see, plus the Aslain pairing verdicts.
/// Read-only — the scan command already persists the same rows into
/// wowsp.toml's `[foreign.*]` sections.
#[tauri::command]
pub fn mod_hub_foreign_units(
    game_root: String,
) -> CommandResult<Vec<wowsp_tauri_shared::ForeignModUnit>> {
    let res_mods = scan_root(&game_root)?;
    let ver_dir = res_mods
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| res_mods.clone());
    let catalog = super::mod_catalog::load_cached_index();
    // Contested verdicts live on the INSTALLED units (Aslain rows anchor
    // there by name); compute the same overlay once and let the manifest
    // rows inherit it. ModStation trees sit outside res_mods — no WoWSP
    // record can claim them, so they stay uncontested by construction.
    let mut contested_by_name = std::collections::HashMap::new();
    if let (Some((bin_version, _)), Some(catalog_ref)) =
        (managed_bin_version(&game_root), catalog.as_ref())
    {
        let mut units = classify_installed_root(&res_mods, Some(catalog_ref));
        let ledger = super::mod_catalog::load_ledger();
        super::installed_units::mark_contested_units(
            &res_mods,
            &mut units,
            &ledger.installs,
            catalog_ref,
            &bin_version,
            &game_root,
        );
        contested_by_name.extend(units.into_iter().map(|u| (u.name, u.contested)));
    }
    let contested_verdicts = &contested_by_name;
    Ok(
        foreign::scan_foreign(&res_mods, &ver_dir.join("mods"), catalog.as_ref())
            .into_iter()
            .flat_map(|(installer, units)| {
                units.into_iter().map(move |(key, entry)| {
                    let contested = installer == foreign::INSTALLER_ASLAIN
                        && contested_verdicts
                            .get(&entry.name)
                            .copied()
                            .unwrap_or(false);
                    wowsp_tauri_shared::ForeignModUnit {
                        installer: installer.clone(),
                        key,
                        name: entry.name,
                        version: entry.version,
                        identity: entry.identity,
                        contested,
                    }
                })
            })
            .collect(),
    )
}

/// Resolve `bin/<latest>/res_mods` for a game install.
pub(crate) fn scan_root(game_root: &str) -> anyhow::Result<PathBuf> {
    let (_, ver_dir) = managed_bin_version(game_root)
        .ok_or_else(|| anyhow!("no numeric bin/<version> under {game_root}/bin"))?;
    Ok(ver_dir.join("res_mods"))
}

/// ModAPI loader-marker health of the live tree — the "everything silently
/// dead" diagnostic: the client only loads `PnFMods/` python mods while the
/// `PnFModsLoader.py` marker exists, so PnF content without it produces a
/// tree that looks installed but loads nothing (a broken migration or a
/// foreign installer can leave exactly that behind).
#[tauri::command]
pub fn mod_hub_pnf_loader_status(game_root: String) -> CommandResult<PnfLoaderStatus> {
    let res_mods = scan_root(&game_root)?;
    Ok(PnfLoaderStatus {
        pnf_mods_present: super::super::ingame_plugin::has_pnf_mods(&res_mods),
        marker_present: res_mods.join("PnFModsLoader.py").is_file(),
    })
}

/// One-click heal for [`mod_hub_pnf_loader_status`]'s failure shape: write
/// the 0-byte marker back (gated like every res_mods mutation). A no-op
/// when there is nothing to heal — returns whether the marker was created.
#[tauri::command]
pub async fn mod_hub_restore_pnf_loader_marker(game_root: String) -> CommandResult<bool> {
    let _gate = super::mod_catalog::mod_hub_gate().await;
    ensure_game_closed(&game_root)?;
    ensure_res_mods_active(&game_root)?;
    Ok(restore_pnf_loader_marker_core(&game_root)?)
}

/// The heal core, split from the command so tests drive it without the
/// async gate.
pub(crate) fn restore_pnf_loader_marker_core(game_root: &str) -> anyhow::Result<bool> {
    let res_mods = scan_root(game_root)?;
    if !super::super::ingame_plugin::has_pnf_mods(&res_mods) {
        return Ok(false);
    }
    let marker = res_mods.join("PnFModsLoader.py");
    if marker.is_file() {
        return Ok(false);
    }
    fs::write(&marker, b"").map_err(|e| anyhow!("write {}: {e}", marker.display()))?;
    // Twins carrying PnF content get their marker back too.
    super::preload_mirror::ensure_loader_markers(game_root);
    tracing::info!("restored the missing PnFModsLoader.py marker");
    Ok(true)
}

/// One `<mod name="…" version="…" installer="…"/>` row of Aslain's
/// `installed_mods.xml` (the modpack installer writes it at the res_mods
/// root). `span` covers the raw `<mod …` text up to (excluding) the `/>` so
/// rows can be cut out surgically when their unit is uninstalled.
pub(crate) struct ManifestEntry {
    pub(crate) name: String,
    pub(crate) version: Option<String>,
    pub(crate) span: (usize, usize),
}

/// Tolerant reader for Aslain's `installed_mods.xml` — a flat
/// `<data><mod …/></data>` list. Attribute names match
/// ASCII-case-insensitively; rows without a `name` are skipped.
pub(crate) fn parse_installed_manifest(res_mods: &Path) -> Vec<ManifestEntry> {
    let Ok(body) = fs::read_to_string(res_mods.join("installed_mods.xml")) else {
        return Vec::new();
    };
    let lower = body.to_ascii_lowercase();
    let mut entries = Vec::new();
    let mut cursor = 0usize;
    while let Some(at) = lower[cursor..].find("<mod") {
        let start = cursor + at;
        // `<mod` must be its own element name, not a prefix (`<mods …`).
        let next = lower[start + 4..].chars().next();
        if !next.is_none_or(|c| c.is_ascii_whitespace() || c == '/' || c == '>') {
            cursor = start + 4;
            continue;
        }
        let Some(gt) = lower[start..].find('>') else {
            break;
        };
        let tag_end = start + gt; // index of the closing '>'
        if gt >= 2 && &lower[tag_end - 1..tag_end] == "/" {
            let tag = &body[start..tag_end - 1];
            // The removal span covers the whole `<mod … />` element so
            // cutting a row leaves no stray `/>` behind.
            if let Some(name) = tag_attr(tag, "name").filter(|n| !n.is_empty()) {
                entries.push(ManifestEntry {
                    name,
                    version: tag_attr(tag, "version"),
                    span: (start, tag_end + 1),
                });
            }
        }
        cursor = tag_end + 1;
    }
    entries
}

/// Pull `key="value"` out of one raw tag body (attribute names
/// ASCII-case-insensitive, quote-aware so values may contain spaces,
/// basic XML entities unescaped).
fn tag_attr(tag: &str, key: &str) -> Option<String> {
    let bytes = tag.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len() && bytes[i] != b'=' && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let k = &tag[key_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let (raw, next) = if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
            let quote = bytes[i];
            i += 1;
            let value_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            (&tag[value_start..i], i + 1)
        } else {
            let value_start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            (&tag[value_start..i], i)
        };
        if k.eq_ignore_ascii_case(key) {
            return Some(xml_unescape(raw));
        }
        i = next;
    }
    None
}

fn xml_unescape(raw: &str) -> String {
    if !raw.contains('&') {
        return raw.to_string();
    }
    raw.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/// A filesystem grouping candidate: disjoint res_mods-relative roots that
/// layout heuristics treat as one plugin, before any manifest name is
/// attached.
pub(crate) struct UnitCandidate {
    pub(crate) kind: ModKind,
    pub(crate) name: String,
    pub(crate) detail: Option<String>,
    /// Structured content breakdown for texture-override units.
    pub(crate) analysis: Option<TextureAnalysis>,
    /// res_mods-relative roots — directories or single files (files may be
    /// physical `.bak` twins when the unit is disabled).
    pub(crate) paths: Vec<String>,
}

/// Everything recognizable under the res_mods root as disjoint candidate
/// units. Layout facts come from a live Aslain 4.x install:
/// - `banks/<mods-case>/<bank>/mod.xml` — voice banks, `.bak`-tolerant
/// - `PnFMods/<dir>/Main.py` — skins register a ship; PnF dirs without a
///   `registerShipMod` call are script mods
/// - `gui/unbound2/<mod>/` — one Unbound UI mod per grandchild directory;
///   other `gui/<child>` dirs group one unit per child, loose files under
///   `gui/` group into a single unit
/// - top-level `*.xml` files are config patches (`installed_mods.xml` and
///   `PnFModsLoader.py` are markers, never units)
/// - any other top-level directory is a texture-override catch-all
pub(crate) fn gather_candidates(res_mods: &Path) -> Vec<UnitCandidate> {
    let mut cands = Vec::new();
    let Ok(top) = fs::read_dir(res_mods) else {
        return cands;
    };
    for entry in top.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let lower = name.to_ascii_lowercase();

        if lower == "pnfmodsloader.py" || lower == "installed_mods.xml" {
            continue; // markers, not content
        }

        if lower == "banks" && path.is_dir() {
            cands.extend(bank_candidates(&path));
            continue;
        }
        if lower == "pnfmods" && path.is_dir() {
            cands.extend(pnf_candidates(&path));
            continue;
        }
        if lower == "gui" && path.is_dir() {
            cands.extend(gui_candidates(&path));
            continue;
        }
        if path.is_file() && (lower.ends_with(".xml") || lower.ends_with(".xml.bak")) {
            cands.push(UnitCandidate {
                kind: ModKind::Patch,
                name: display_file_name(&name),
                detail: None,
                analysis: None,
                paths: vec![name],
            });
            continue;
        }
        if path.is_dir() {
            cands.push(UnitCandidate {
                kind: ModKind::Textures,
                name: name.clone(),
                detail: None,
                analysis: analyze_override_tree(&path, Some(&name)),
                paths: vec![name],
            });
        }
    }
    cands.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
    });
    cands
}

/// Voice banks: `banks/<any-case mods>/<bank>/mod.xml`. Real packs ship both
/// `mods` and `Mods`; Windows folds case variants into one physical
/// directory, so walk the actual children instead of probing spellings.
fn bank_candidates(banks: &Path) -> Vec<UnitCandidate> {
    let mut out = Vec::new();
    let Ok(roots) = fs::read_dir(banks) else {
        return out;
    };
    for root in roots.flatten() {
        if !root.path().is_dir()
            || !root
                .file_name()
                .to_string_lossy()
                .eq_ignore_ascii_case("mods")
        {
            continue;
        }
        let Ok(list) = fs::read_dir(root.path()) else {
            continue;
        };
        for bank in list.flatten() {
            if !bank.path().is_dir() {
                continue;
            }
            let (xml, _) = existing_with_bak(&bank.path(), "mod.xml");
            let Some(xml_path) = xml else { continue };
            let detail = fs::read_to_string(xml_path)
                .ok()
                .and_then(|body| first_xml_tag(&body, "Name"));
            let name = bank.file_name().to_string_lossy().into_owned();
            out.push(UnitCandidate {
                kind: ModKind::Voice,
                name,
                detail,
                analysis: None,
                paths: vec![format!(
                    "banks/{}/{}",
                    root.file_name().to_string_lossy(),
                    bank.file_name().to_string_lossy()
                )],
            });
        }
    }
    out
}

/// PnF payload directories: skins register a ship id in `Main.py`, the rest
/// of the PnF ecosystem (gameplay scripts, UI helpers) does not.
fn pnf_candidates(pnf: &Path) -> Vec<UnitCandidate> {
    let mut out = Vec::new();
    let Ok(list) = fs::read_dir(pnf) else {
        return out;
    };
    for dir in list.flatten() {
        if !dir.path().is_dir() {
            continue;
        }
        let Some(main_py) = find_pnf_main(&dir.path()) else {
            continue;
        };
        let body = fs::read(&main_py).unwrap_or_default();
        let detail = registered_ship_id_bytes(&body);
        let name = dir.file_name().to_string_lossy().into_owned();
        out.push(UnitCandidate {
            kind: if detail.is_some() {
                ModKind::Skin
            } else {
                ModKind::Script
            },
            name,
            detail,
            analysis: None,
            paths: vec![format!("PnFMods/{}", dir.file_name().to_string_lossy())],
        });
    }
    out
}

/// HUD groups: `gui/unbound2/<mod>/` hosts one Unbound UI mod per child
/// directory; every other `gui/<child>` directory is its own unit; loose
/// files dropped straight under `gui/` share one catch-all unit.
fn gui_candidates(gui: &Path) -> Vec<UnitCandidate> {
    let mut out = Vec::new();
    let mut loose: Vec<String> = Vec::new();
    let Ok(list) = fs::read_dir(gui) else {
        return out;
    };
    for child in list.flatten() {
        let name = child.file_name().to_string_lossy().into_owned();
        let path = child.path();
        if !path.is_dir() {
            loose.push(format!("gui/{name}"));
            continue;
        }
        let unbound = name.eq_ignore_ascii_case("unbound") || name.eq_ignore_ascii_case("unbound2");
        if unbound {
            let Ok(mods) = fs::read_dir(&path) else {
                continue;
            };
            for sub in mods.flatten() {
                if !sub.path().is_dir() {
                    continue;
                }
                let sub_name = sub.file_name().to_string_lossy().into_owned();
                out.push(UnitCandidate {
                    kind: ModKind::Gui,
                    name: sub_name,
                    detail: None,
                    analysis: None,
                    paths: vec![format!("gui/{name}/{}", sub.file_name().to_string_lossy())],
                });
            }
            continue;
        }
        out.push(UnitCandidate {
            kind: ModKind::Gui,
            name,
            detail: None,
            analysis: None,
            paths: vec![format!("gui/{}", child.file_name().to_string_lossy())],
        });
    }
    if !loose.is_empty() {
        loose.sort();
        out.push(UnitCandidate {
            kind: ModKind::Gui,
            name: "gui".into(),
            detail: None,
            analysis: None,
            paths: loose,
        });
    }
    out
}
