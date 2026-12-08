//! The mod hub's version baseline — WHICH `bin/<build>/res_mods` the hub
//! manages, and which client version its tree claims to serve.
//!
//! By default the hub follows the client (`latest_bin_dir`: the
//! `preferences.xml` pin first, then the newest `idx/` build). Steam
//! pre-releases the next version's complete `bin/<build>/` days before the
//! client switches, and the pin only flips on the new build's first launch
//! — the pre-release mirror keeps the future tree in step meanwhile (see
//! `preload_mirror`). This module adds the MANUAL override the mirrored
//! hand-off cannot express: pin the hub's managed tree to the newest bin
//! before the pin flips (force-adapt to the staged next version), or pin
//! it back to an older bin for bisecting.
//!
//! The choice persists per game install in a flat TOML file
//! (`mod-baseline.toml`, same store/heal policy as `game-config.toml`):
//! the map key is the install's path identity, the value `"latest"` or a
//! numeric bin version; an absent key is the default follow-the-client
//! mode. Only the HUB's target moves — the in-game probe, the overlay and
//! every other client-load-path consumer keep following the pin, because
//! the client loads the pinned bin no matter what the hub manages.
//!
//! Switching baselines CARRIES the managed tree instead of moving it
//! (the reverse of the stale-bin migration): every file the current
//! managed tree holds is copied into the target tree when the target does
//! not already have it — never overwritten, never deleted (keep-new by
//! absence, the same policy the migration's conflict sweep applies). The
//! ledger records re-point, the manifest folds (toggle states survive),
//! the loader marker follows, and the pre-release twins take the same
//! copies. A carry into the client's own tree re-stamps it immediately;
//! every other destination adopts the pin's version through the tree
//! version's freshness pass once the client actually switches.

use anyhow::anyhow;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use wowsp_tauri_shared::{CommandResult, VersionBaselineInfo, VersionBaselineSetReport};

use crate::settings_store;

use super::*;

/// Persisted per-install baseline choices. The map key is the install's
/// path identity (`game_detect::install_path_key`), the value `"latest"`
/// or a numeric bin version. An absent key (or absent file) is the
/// follow-the-client default; garbage values are dropped and the
/// canonical file heals on the next read, like every flat settings file.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModBaselineFile {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    roots: BTreeMap<String, String>,
}

const BASELINE_FILE: &str = "mod-baseline.toml";
/// No legacy predecessor — the file was born TOML. `load_raw` demands a
/// twin name; a name that can never exist keeps the Missing path honest.
const NO_LEGACY: &str = "mod-baseline.legacy.json";

const FILE_HEADER: &str = "# WoWSP mod hub version baseline. One entry per game install:\n\
                           # \"latest\" pins the hub's managed tree to the newest bin/<version>,\n\
                           # a numeric value pins that exact bin; no entry follows the client.\n";

/// Sanitize one persisted value: `"latest"` or a numeric bin version; an
/// empty or unparseable value is dropped (back to the follow default).
fn sanitize_mode(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if value == "latest" {
        return Some(value.to_string());
    }
    // Canonical decimal: a hand-edited "+7"/"007" heals to "7" on the next
    // read (the resolution joins bin/<value>, so only the canonical
    // spelling can ever hit a directory).
    value.parse::<u64>().ok().map(|build| build.to_string())
}

fn canonical_toml(file: &ModBaselineFile) -> anyhow::Result<String> {
    let body = toml::to_string(file).map_err(|e| anyhow!("serialize mod baseline: {e}"))?;
    Ok(format!("{FILE_HEADER}{body}"))
}

/// Shared read core: tolerant parse, sanitize, heal the canonical text.
fn load_from(dir: &Path) -> ModBaselineFile {
    let loaded = settings_store::load_raw(dir, BASELINE_FILE, NO_LEGACY);
    let Some(raw) = loaded.raw else {
        return ModBaselineFile::default();
    };
    let file = toml::from_str::<ModBaselineFile>(&raw)
        .map(|f| ModBaselineFile {
            roots: f
                .roots
                .into_iter()
                .filter_map(|(k, v)| sanitize_mode(&v).map(|v| (k, v)))
                .collect(),
        })
        .unwrap_or_default();
    if let Ok(canonical) = canonical_toml(&file) {
        settings_store::heal(
            dir,
            BASELINE_FILE,
            NO_LEGACY,
            loaded.source,
            Some(&raw),
            &canonical,
        );
    }
    file
}

fn store_file(dir: &Path, file: &ModBaselineFile) -> anyhow::Result<()> {
    settings_store::store(dir, BASELINE_FILE, &canonical_toml(file)?)
}

/// The persisted override for one install — `None` = follow the client.
fn persisted_mode(game_root: &str) -> Option<String> {
    let dir = test_or_real_data_dir().ok()?;
    let key = super::super::game_detect::install_path_key(game_root);
    load_from(&dir).roots.get(&key).cloned()
}

/// Test seam: the suite swaps the data dir the baselines file is read
/// from (a temp dir per test), so a cargo test never touches the
/// developer's real settings — the same pattern the known-root guard's
/// `test_allow_game_root` uses. A `None` override reads the real dir.
#[cfg(test)]
static TEST_DATA_DIR: std::sync::RwLock<Option<PathBuf>> = std::sync::RwLock::new(None);

/// The seam is process-global, so the tests that swap it serialize on
/// this lock — each holds it for its whole body (setup to cleanup).
#[cfg(test)]
static SEAM_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
pub(crate) fn lock_test_seam() -> std::sync::MutexGuard<'static, ()> {
    SEAM_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
pub(crate) fn test_data_dir(dir: Option<PathBuf>) {
    *TEST_DATA_DIR.write().unwrap() = dir;
}

/// Test-only direct write into the seam dir — sibling test modules use
/// it to pin a mode without driving the command surface.
#[cfg(test)]
pub(crate) fn test_set_mode_for_test(game_root: &str, mode: Option<String>) {
    let Some(dir) = TEST_DATA_DIR.read().unwrap().clone() else {
        return;
    };
    std::fs::create_dir_all(&dir).unwrap();
    let key = super::super::game_detect::install_path_key(game_root);
    let mut file = load_from(&dir);
    match mode {
        Some(mode) => {
            file.roots.insert(key, mode);
        },
        None => {
            file.roots.remove(&key);
        },
    }
    store_file(&dir, &file).unwrap();
}

#[cfg(test)]
fn test_or_real_data_dir() -> anyhow::Result<PathBuf> {
    if let Some(dir) = TEST_DATA_DIR.read().unwrap().clone() {
        return Ok(dir);
    }
    crate::paths::data_dir()
}

#[cfg(not(test))]
fn test_or_real_data_dir() -> anyhow::Result<PathBuf> {
    crate::paths::data_dir()
}

/// Whether the hub's baseline converges with the client once the pin
/// reaches it — the stamps the freshness pass may adopt: the follow mode
/// (no override) and `latest` (which tracks the newest staged bin and,
/// after the client's switch, IS the client's bin — the user's "adapt
/// now" verdict was about WHICH bin, not about keeping an old stamp).
/// A NUMERIC pin serves a deliberately different client forever and
/// never adopts.
pub(crate) fn stamp_follows_client(game_root: &str) -> bool {
    persisted_mode(game_root).is_none_or(|m| m == "latest")
}

/// The pin's bin when the client recorded one that exists on disk — the
/// tree the client actually loads right now.
pub(crate) fn client_bin_version(game_root: &str) -> Option<(String, PathBuf)> {
    let root = Path::new(game_root);
    let pinned = super::super::game_context::preferences_active_build(root)?;
    super::super::game_context::numeric_bin_dirs(root)
        .into_iter()
        .find(|(build, _)| *build == pinned)
        .map(|(b, p)| (b.to_string(), p))
}

/// Resolve the hub's managed bin for one install: the pinned override, or
/// the follow-the-client default. `Some((mode, bin, dir, missing))` —
/// `mode` is the persisted pick (`None` = auto); `missing` marks a
/// persisted bin version whose directory is gone (the resolution fell
/// back to the client default rather than guessing).
pub(crate) fn resolve_baseline(game_root: &str) -> Option<(Option<String>, String, PathBuf, bool)> {
    let mode = persisted_mode(game_root);
    match mode.as_deref() {
        Some("latest") => super::super::game_context::newest_bin_dir(Path::new(game_root))
            .map(|(build, dir)| (mode, build.to_string(), dir, false)),
        Some(_) => {
            let version = mode.as_ref().expect("Some(_) arm has a mode").clone();
            let dir = Path::new(game_root).join("bin").join(&version);
            // An idx-carrying build only: a half-staged or leftover numeric
            // dir without the index is a tree the client can never load —
            // targeting it would send every hub surface into that void.
            // Same handling as a vanished pin: the client default, flagged.
            let complete = dir.join("idx").is_dir();
            if complete {
                Some((mode, version, dir, false))
            } else {
                // The pinned bin vanished (uninstalled, pruned) or was
                // never a complete build — fall back to the client
                // default. The flag keeps the answer honest for the UI
                // (today: the dangling row simply stays unchecked).
                latest_bin_version(game_root).map(|(b, d)| (mode, b, d, true))
            }
        },
        // Absent key / unreadable data dir: the follow-the-client default.
        _ => latest_bin_version(game_root).map(|(b, d)| (None, b, d, false)),
    }
}

/// The hub's managed bin for `game_root` — the `latest_bin_version` shim
/// every mod-hub call site uses, baseline-aware. Call sites that must
/// follow the CLIENT (the in-game probe, the overlay) keep calling
/// `latest_bin_version` / `res_mods_dir` directly.
pub(crate) fn baseline_bin_version(game_root: &str) -> Option<(String, PathBuf)> {
    resolve_baseline(game_root).map(|(_, bin, dir, _)| (bin, dir))
}

/// The GET side of the picker: the current mode, the resolved bins and
/// every candidate bin's tree stamp, so the menu can mark the live choice.
#[tauri::command]
pub fn mod_hub_version_baseline(game_root: String) -> CommandResult<VersionBaselineInfo> {
    let root = Path::new(&game_root);
    let client_version = super::super::game_context::preferences_active_game_version(root);
    let client_bin = client_bin_version(&game_root).map(|(b, _)| b);
    let (mode, baseline_bin, baseline_dir, missing) = resolve_baseline(&game_root)
        .ok_or_else(|| anyhow!("no numeric bin/<version> under {game_root}/bin"))?;
    let baseline_res_mods = baseline_dir.join("res_mods");
    let baseline_stamp = super::manifest::read_snapshot(&baseline_res_mods)
        .tree
        .game_version;
    let baseline_stamp = (!baseline_stamp.is_empty()).then_some(baseline_stamp);
    // Candidates ascending; every COMPLETE numeric bin (an idx carrier —
    // the only builds the pin ever resolved), with whether its tree still
    // exists and which version stamped it. Half-staged/leftover dirs are
    // not baseline material and would only produce set-time errors.
    let candidates = super::super::game_context::numeric_bin_dirs(root)
        .into_iter()
        .filter(|(_, dir)| dir.join("idx").is_dir())
        .map(|(build, dir)| {
            let res_mods = dir.join("res_mods");
            let stamp = super::manifest::read_snapshot(&res_mods).tree.game_version;
            wowsp_tauri_shared::BaselineBinCandidate {
                bin_version: build.to_string(),
                stamp: (!stamp.is_empty()).then_some(stamp),
                has_mods: res_mods.is_dir(),
            }
        })
        .collect();
    Ok(VersionBaselineInfo {
        mode,
        baseline_bin,
        client_bin,
        client_version,
        baseline_stamp,
        pinned_missing: missing,
        candidates,
    })
}

/// Set the baseline for one install. `"auto"` (or an empty value) clears
/// the override; `"latest"` pins the newest bin; a numeric value pins that
/// exact bin. Switching to a bin the managed tree does not already serve
/// CARRIES the tree there (copy-missing only) — see the module docs.
#[tauri::command]
pub async fn mod_hub_set_version_baseline(
    game_root: String,
    baseline: String,
) -> CommandResult<VersionBaselineSetReport> {
    let _gate = super::mod_catalog::mod_hub_gate().await;
    ensure_game_closed(&game_root)?;
    ensure_res_mods_active(&game_root)?;
    Ok(
        tokio::task::spawn_blocking(move || set_version_baseline_core(&game_root, baseline.trim()))
            .await
            .map_err(|e| anyhow!("set version baseline task failed: {e}"))??,
    )
}

fn set_version_baseline_core(
    game_root: &str,
    baseline: &str,
) -> anyhow::Result<VersionBaselineSetReport> {
    let requested = if baseline.is_empty() {
        "auto"
    } else {
        baseline
    };
    let target = match requested {
        "auto" => None,
        "latest" => Some("latest".to_string()),
        version => {
            let build: u64 = version.parse().map_err(|_| {
                anyhow!("{version:?} is not a baseline (use \"auto\", \"latest\" or a bin version)")
            })?;
            // Canonical decimal, so a "+7"-spelled pick still resolves.
            Some(build.to_string())
        },
    };
    // Where the managed tree sits BEFORE the switch (the carry source).
    let (from_bin, from_dir) = baseline_bin_version(game_root)
        .ok_or_else(|| anyhow!("no numeric bin/<version> under {game_root}/bin"))?;
    let to_bin = match target.as_deref() {
        Some("latest") => super::super::game_context::newest_bin_dir(Path::new(game_root))
            .map(|(b, _)| b.to_string())
            .ok_or_else(|| anyhow!("no numeric bin/<version> under {game_root}/bin"))?,
        Some(version) => {
            let dir = Path::new(game_root).join("bin").join(version);
            if !dir.is_dir() {
                return Err(anyhow!("no bin/{version} under this install"));
            }
            if !dir.join("idx").is_dir() {
                return Err(anyhow!(
                    "bin/{version} carries no idx/ index — it is a partial or leftover build the client can never load, not a baseline"
                ));
            }
            version.to_string()
        },
        None => latest_bin_version(game_root)
            .map(|(b, _)| b)
            .ok_or_else(|| anyhow!("no numeric bin/<version> under {game_root}/bin"))?,
    };
    let to_dir = Path::new(game_root).join("bin").join(&to_bin);

    let mut report = VersionBaselineSetReport {
        baseline: to_bin.clone(),
        carried_files: 0,
        skipped_files: 0,
    };
    // Same tree (identity, not spelling): only the mode changes.
    let same_tree = from_bin == to_bin
        || super::super::game_detect::install_path_key(&from_dir.to_string_lossy())
            == super::super::game_detect::install_path_key(&to_dir.to_string_lossy());
    if !same_tree {
        report = carry_managed_tree(game_root, &from_bin, &from_dir, &to_bin, &to_dir)?;
    }
    persist_mode(game_root, target.as_deref())?;
    tracing::info!(
        root = %game_root,
        baseline = %report.baseline,
        carried = report.carried_files,
        "mod hub version baseline set"
    );
    Ok(report)
}

fn persist_mode(game_root: &str, target: Option<&str>) -> anyhow::Result<()> {
    #[cfg(test)]
    let dir = {
        let dir = test_or_real_data_dir()?;
        fs::create_dir_all(&dir)?;
        dir
    };
    #[cfg(not(test))]
    let dir = crate::paths::ensure_data_dir()?;
    let key = super::super::game_detect::install_path_key(game_root);
    let mut file = load_from(&dir);
    match target {
        None => {
            if file.roots.remove(&key).is_none() {
                return Ok(());
            }
        },
        Some(mode) => {
            file.roots.insert(key, mode.to_string());
        },
    }
    store_file(&dir, &file)
}

/// Carry the managed tree from one bin's `res_mods` into another: copy
/// every file the destination lacks (never overwrite, never delete),
/// transplant the loader marker, fold the manifests, re-point the ledger
/// and reach the pre-release twins. The SOURCE tree is left intact — it
/// may be the tree the client still loads.
fn carry_managed_tree(
    game_root: &str,
    from_bin: &str,
    from_dir: &Path,
    to_bin: &str,
    to_dir: &Path,
) -> anyhow::Result<VersionBaselineSetReport> {
    let src = from_dir.join("res_mods");
    let dst = to_dir.join("res_mods");
    let mut report = VersionBaselineSetReport {
        baseline: to_bin.to_string(),
        carried_files: 0,
        skipped_files: 0,
    };
    if src.is_dir() {
        // Captured before the walk: the fold below decides what survives.
        let stale_manifest_raw = super::manifest::read_raw(&src);
        let src_marker = fs::read(src.join("PnFModsLoader.py")).ok();
        let mut carried_rels: Vec<String> = Vec::new();
        copy_missing_files(&src, &dst, "", &mut report, &mut carried_rels)?;
        super::stale_migration::ensure_loader_marker(&dst, src_marker.as_deref());
        // Ledger first (the migration's ordering lesson): records agree
        // with the files before any tail step can fail.
        let mut ledger = super::mod_catalog::load_ledger();
        if super::stale_migration::repoint_records(
            &mut ledger.installs,
            from_bin,
            to_bin,
            game_root,
        ) {
            super::mod_catalog::save_ledger(&ledger)?;
        }
        super::manifest::hub_apply(super::manifest::ManifestOp::MergeAfterMigration {
            stale_raw: stale_manifest_raw,
            to_res_mods: dst.clone(),
            records: ledger.installs.clone(),
            game_root: game_root.to_string(),
            bin_version: to_bin.to_string(),
        });
        // Other pre-release twins take the same copies (the same-path
        // guard skips the destination itself).
        for warning in
            super::preload_mirror::mirror_written(game_root, &dst, &carried_rels).warnings
        {
            tracing::warn!("{warning}");
        }
        super::preload_mirror::ensure_loader_markers(game_root);
    }
    // A carry INTO the client's own tree serves the pin's version now —
    // stamp it immediately so the staleness signal is fresh on the next
    // read. Any other destination adopts when the client switches (the
    // freshness pass in `mod_hub_tree_version`).
    let pin_matches = client_bin_version(game_root).is_some_and(|(b, _)| b == to_bin);
    if pin_matches {
        super::manifest::stamp_tree_for_game(game_root, &dst);
    }
    Ok(report)
}

/// Copy `src`-relative files the destination lacks into it. The
/// destination collision probe is the migration sweeps' own
/// keep-new rule ([`super::stale_migration::dest_owns_keep_new`]) — a
/// live file, a `.bak` twin, or the live counterpart of this `.bak` twin
/// (a stranded twin beside a live destination file would silently break
/// later toggles). Nothing is ever overwritten or deleted. Bookkeeping
/// (the manifests, the loader marker, foreign installer state) never
/// rides the copy; the marker is transplanted whole and the manifests
/// fold below. Reparse points (symlinks, junctions) are skipped — the
/// install path refuses them as sources, so a foreign tree's link-shaped
/// entry must not pull outside bytes into the carry either.
fn copy_missing_files(
    src_root: &Path,
    dst_root: &Path,
    rel_prefix: &str,
    report: &mut VersionBaselineSetReport,
    carried_rels: &mut Vec<String>,
) -> anyhow::Result<()> {
    fs::create_dir_all(dst_root).map_err(|e| anyhow!("create {}: {e}", dst_root.display()))?;
    let entries =
        fs::read_dir(src_root).map_err(|e| anyhow!("read {}: {e}", src_root.display()))?;
    for entry in entries.flatten() {
        // Symlinks and junctions: never follow, never copy (a cycle would
        // recurse forever; an outside target is not ours to bring in).
        if entry.file_type().map(|t| t.is_symlink()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let src_path = entry.path();
        let dst_path = dst_root.join(&name);
        if src_path.is_dir() {
            copy_missing_files(&src_path, &dst_path, &rel, report, carried_rels)?;
        } else {
            if super::stale_migration::is_migration_bookkeeping(&rel) {
                continue;
            }
            if super::stale_migration::dest_owns_keep_new(&dst_path) {
                report.skipped_files += 1;
                continue;
            }
            if let Some(parent) = dst_path.parent()
                && fs::create_dir_all(parent).is_ok()
                && fs::copy(&src_path, &dst_path).is_ok()
            {
                report.carried_files += 1;
                carried_rels.push(rel);
            } else {
                // A failed copy is not a keep-new verdict — say so, or a
                // half-carried tree surfaces nowhere.
                tracing::warn!(rel = %rel, "baseline carry copy failed — the file stays only in the source tree");
                report.skipped_files += 1;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Per-test temp data dir: the roots map lives in ONE file, so every
    /// baseline test swaps the seam to its own temp dir and clears it on
    /// the way out — the real settings file is never touched.
    fn temp_data(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wowsp_baseline_data_{tag}_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        test_data_dir(Some(dir.clone()));
        dir
    }

    fn temp_game(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wowsp_baseline_game_{tag}_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_pin(game: &Path, build: u64) {
        fs::write(
            game.join("preferences.xml"),
            format!(
                "<preferences><last_server_version>15,10,0,{build}</last_server_version></preferences>"
            ),
        )
        .unwrap();
    }

    #[test]
    fn modes_roundtrip_and_sanitize() {
        let _seat = lock_test_seam();
        let data = temp_data("round");
        let game = temp_game("round");
        let root = game.to_string_lossy().into_owned();

        persist_mode(&root, Some("latest")).unwrap();
        assert_eq!(persisted_mode(&root).as_deref(), Some("latest"));
        persist_mode(&root, Some("200")).unwrap();
        assert_eq!(persisted_mode(&root).as_deref(), Some("200"));
        // Garbage is dropped on the next read (the file heals lazily).
        let key = super::super::super::game_detect::install_path_key(&root);
        let mut file = load_from(&data);
        file.roots.insert(key.clone(), "kill-all-mods".into());
        store_file(&data, &file).unwrap();
        assert_eq!(persisted_mode(&root), None, "garbage heals to auto");
        // Clearing removes the row entirely.
        persist_mode(&root, Some("300")).unwrap();
        persist_mode(&root, None).unwrap();
        assert_eq!(persisted_mode(&root), None);
        let body = fs::read_to_string(data.join(BASELINE_FILE)).unwrap();
        assert!(!body.contains(&key), "cleared rows leave the file: {body}");
        test_data_dir(None);
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&game);
    }

    #[test]
    fn resolve_follows_pin_latest_and_pinned_bins() {
        let _seat = lock_test_seam();
        let _data = temp_data("resolve");
        let game = temp_game("resolve");
        let root = game.to_string_lossy().into_owned();
        for build in [100u64, 200, 300] {
            fs::create_dir_all(game.join(format!("bin/{build}/idx"))).unwrap();
        }
        // The client pins build 100; auto follows it.
        write_pin(&game, 100);
        let (mode, bin, _, missing) = resolve_baseline(&root).unwrap();
        assert_eq!(
            (mode.as_deref(), bin.as_str(), missing),
            (None, "100", false)
        );

        // "latest" skips past the pin to the newest staged bin.
        persist_mode(&root, Some("latest")).unwrap();
        let (mode, bin, _, missing) = resolve_baseline(&root).unwrap();
        assert_eq!(
            (mode.as_deref(), bin.as_str(), missing),
            (Some("latest"), "300", false)
        );

        // A pinned bin resolves exactly.
        persist_mode(&root, Some("200")).unwrap();
        let (mode, bin, _, missing) = resolve_baseline(&root).unwrap();
        assert_eq!(
            (mode.as_deref(), bin.as_str(), missing),
            (Some("200"), "200", false)
        );

        // A pinned bin that vanished falls back to the client with the flag.
        persist_mode(&root, Some("999")).unwrap();
        let (mode, bin, _, missing) = resolve_baseline(&root).unwrap();
        assert_eq!(
            (mode.as_deref(), bin.as_str(), missing),
            (Some("999"), "100", true)
        );

        test_data_dir(None);
        let _ = fs::remove_dir_all(&game);
    }

    #[test]
    fn carry_copies_missing_never_overwrites_and_repoints() {
        let _seat = lock_test_seam();
        let _data = temp_data("carry");
        let game = temp_game("carry");
        let root = game.to_string_lossy().into_owned();
        let bin_a = game.join("bin/100");
        let bin_b = game.join("bin/200");
        fs::create_dir_all(bin_a.join("idx")).unwrap();
        fs::create_dir_all(bin_b.join("idx")).unwrap();
        write_pin(&game, 100);

        // The source (managed) tree: new files, a conflicting file,
        // PnF content and bookkeeping.
        let src = bin_a.join("res_mods");
        fs::create_dir_all(src.join("a")).unwrap();
        fs::create_dir_all(src.join("PnFMods")).unwrap();
        fs::write(src.join("a/new.xml"), b"new").unwrap();
        fs::write(src.join("keep.xml"), b"src version").unwrap();
        fs::write(src.join("PnFMods/Main.py"), b"print(1)").unwrap();
        fs::write(src.join("PnFModsLoader.py"), b"").unwrap();
        // A DISABLED unit's file in the source: the live counterpart sits
        // in the destination, so carrying the stranded twin would put a
        // dead copy beside the live one and silently break later toggles
        // (the keep-new probe's third arm).
        fs::write(src.join("off.xml.bak"), b"disabled twin").unwrap();
        fs::write(
            src.join("wowsp.toml"),
            "version = 1\n\n[managed.rec1]\nname = \"Rec\"\nenabled = true\n",
        )
        .unwrap();

        // The destination already holds a DIFFERENT keep.xml and the live
        // off.xml — keep-new says both win.
        let dst = bin_b.join("res_mods");
        fs::create_dir_all(&dst).unwrap();
        fs::write(dst.join("keep.xml"), b"dst version").unwrap();
        fs::write(dst.join("off.xml"), b"dst live").unwrap();

        // A ledger record in the old bin re-points to the new one.
        let mut ledger = super::mod_catalog::load_ledger();
        ledger.installs.push(ModInstallRecord {
            id: "rec1".into(),
            name: "Rec".into(),
            version: "1.0".into(),
            category: "battle".into(),
            source: "mod-hub".into(),
            discussion: None,
            preset: None,
            installed_at: "2026-12-07T00:00:00Z".into(),
            bin_version: "100".into(),
            game_root: root.clone(),
            files: vec!["a/new.xml".into()],
            restore_dir: None,
            hashes: None,
            snapshot_hashes: None,
            shared_roots: Vec::new(),
        });
        super::mod_catalog::save_ledger(&ledger).unwrap();

        // Force the baseline to bin 200 — the carry runs, then the mode
        // persists.
        let report = set_version_baseline_core(&root, "200").unwrap();
        assert_eq!(report.baseline, "200");
        assert_eq!(
            report.carried_files, 2,
            "new.xml + Main.py carry; keep.xml stays"
        );
        assert_eq!(
            report.skipped_files, 2,
            "keep.xml + the live off.xml own their slots"
        );
        // Keep-new: the destination's own copy won.
        assert_eq!(fs::read(dst.join("keep.xml")).unwrap(), b"dst version");
        // The stranded twin did NOT carry beside the live file — a later
        // disable of that unit must keep working (dest_owns_keep_new's
        // third arm).
        assert!(
            !dst.join("off.xml.bak").exists(),
            "a .bak twin whose live counterpart the destination holds never carries"
        );
        assert_eq!(fs::read(dst.join("off.xml")).unwrap(), b"dst live");
        // The copies landed, and PnF content brought the loader marker.
        assert_eq!(fs::read(dst.join("a/new.xml")).unwrap(), b"new");
        assert!(dst.join("PnFMods/Main.py").is_file());
        assert!(dst.join("PnFModsLoader.py").is_file());
        // The manifest folded: the ledger's row landed under the new bin
        // (the raw source file never rode the copy verbatim).
        let folded = fs::read_to_string(dst.join("wowsp.toml")).unwrap();
        assert!(
            folded.contains("rec1"),
            "the fold must carry the managed row: {folded}"
        );
        // The SOURCE tree is intact (the client may still load it).
        assert_eq!(fs::read(src.join("keep.xml")).unwrap(), b"src version");
        // The ledger re-pointed (the ledger file is shared with the
        // rest of the suite, so find by id rather than position).
        let ledger = super::mod_catalog::load_ledger();
        let rec = ledger
            .installs
            .iter()
            .find(|r| r.id == "rec1")
            .expect("rec1 in ledger");
        assert_eq!(rec.bin_version, "200");
        // Resolution now serves bin 200.
        let (_, bin, _, missing) = resolve_baseline(&root).unwrap();
        assert_eq!((bin.as_str(), missing), ("200", false));

        // A second switch to the same pair is a no-op mode change.
        let again = set_version_baseline_core(&root, "200").unwrap();
        assert_eq!(again.carried_files, 0);

        // Switching BACK carries down (the old tree already holds
        // everything, so nothing moves).
        let back = set_version_baseline_core(&root, "100").unwrap();
        assert_eq!(back.carried_files, 0);

        test_data_dir(None);
        let _ = fs::remove_dir_all(&game);
    }

    #[test]
    fn stale_versions_skip_the_client_bin_under_a_forced_baseline() {
        let _seat = lock_test_seam();
        let _data = temp_data("stale-cut");
        let game = temp_game("stale-cut");
        let root = game.to_string_lossy().into_owned();
        // bin 100 = the client's (pin, with files), bin 50 = a genuine
        // stray, bin 200 = the forced baseline target (no tree).
        let old = game.join("bin/50/res_mods");
        let client = game.join("bin/100/res_mods");
        fs::create_dir_all(game.join("bin/200/idx")).unwrap();
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&client).unwrap();
        fs::write(old.join("leftover.xml"), b"x").unwrap();
        fs::write(client.join("live.xml"), b"x").unwrap();
        write_pin(&game, 100);

        // Auto: 100 is the managed bin, 50 is the only stray.
        let stale = mod_hub_stale_versions(root.clone()).unwrap();
        let names: Vec<&str> = stale.iter().map(|s| s.bin_version.as_str()).collect();
        assert_eq!(names, vec!["50"], "{names:?}");

        // Forced to 200: the client's own tree (bin 100) must NOT appear —
        // the game still loads it.
        persist_mode(&root, Some("200")).unwrap();
        let stale = mod_hub_stale_versions(root.clone()).unwrap();
        let names: Vec<&str> = stale.iter().map(|s| s.bin_version.as_str()).collect();
        assert_eq!(
            names,
            vec!["50"],
            "the client bin is never stranded: {names:?}"
        );

        // An idx-less numeric dir is refused as a baseline outright.
        let err = set_version_baseline_core(&root, "50").unwrap_err();
        assert!(err.to_string().contains("idx"), "{err}");

        test_data_dir(None);
        let _ = fs::remove_dir_all(&game);
    }

    #[test]
    fn version_baseline_reports_state() {
        let _seat = lock_test_seam();
        let _data = temp_data("report");
        let game = temp_game("report");
        let root = game.to_string_lossy().into_owned();
        // Complete builds only (idx carriers) list as candidates.
        fs::create_dir_all(game.join("bin/100/idx")).unwrap();
        fs::create_dir_all(game.join("bin/200/idx")).unwrap();
        fs::create_dir_all(game.join("bin/100/res_mods")).unwrap();
        fs::create_dir_all(game.join("bin/200/res_mods")).unwrap();
        write_pin(&game, 100);
        super::manifest::stamp_tree(&game.join("bin/200/res_mods"), "15.11.0");

        let info = mod_hub_version_baseline(root.clone()).unwrap();
        assert_eq!(info.mode, None);
        assert_eq!(info.baseline_bin, "100");
        assert_eq!(info.client_bin.as_deref(), Some("100"));
        assert_eq!(info.client_version.as_deref(), Some("15.10.0"));
        assert!(!info.pinned_missing);
        // An idx-less leftover build is not baseline material.
        fs::create_dir_all(game.join("bin/50/res_mods")).unwrap();
        let info = mod_hub_version_baseline(root.clone()).unwrap();
        let stamps: Vec<_> = info
            .candidates
            .iter()
            .map(|c| (c.bin_version.as_str(), c.stamp.as_deref()))
            .collect();
        assert_eq!(
            stamps,
            vec![("100", None), ("200", Some("15.11.0"))],
            "candidates ascend with their stamps, idx carriers only"
        );

        persist_mode(&root, Some("200")).unwrap();
        let info = mod_hub_version_baseline(root.clone()).unwrap();
        assert_eq!(info.mode.as_deref(), Some("200"));
        assert_eq!(info.baseline_bin, "200");
        assert_eq!(info.baseline_stamp.as_deref(), Some("15.11.0"));

        test_data_dir(None);
        let _ = fs::remove_dir_all(&game);
    }
}
