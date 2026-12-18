//! Mod installer (milestone M6): the bundled overlay loader mod.
//!
//! Overlay mode runs entirely in the desktop app; the game only needs a
//! PnFMods mod that proves it is loaded and reports its phase over the same
//! file bridge the in-game stats probe uses. This module writes that mod —
//! `PnFMods/WoWSPLoader/Main.py` (see `mod_templates/WoWSPLoader`) — plus
//! the 0-byte `PnFModsLoader.py` marker when the tree has none, and seeds its
//! `[tools."overlay.loader"]` table in the shared `wowsp.toml`.
//!
//! Honest scope: the PnFMods sandbox has NO process-launch API (imports are
//! allowlisted, builtins whitelisted, no `subprocess`/`threading`). The mod
//! therefore cannot start WoWSP with the game; it publishes `heartbeat.json`
//! and `status.json` and says `launch = "unsupported"` instead of pretending.
//! The desktop-side launcher remains blocked on a sandbox-provided launch
//! hook — tracked in `docs/en/designs/mod-hub.md` (M6).
//!
//! Legacy cleanup: the old placeholder layout (`res_mods/WoWSP.py` and the
//! one-line `res_mods/PnFMods.py`) is removed on install and uninstall. A
//! foreign `PnFMods.py` (another pack's own loader entry) is never touched —
//! only the exact placeholder bytes this app used to write are recognized.

use anyhow::anyhow;
use std::fs;
use std::path::{Path, PathBuf};

use wowsp_tauri_shared::CommandResult;

/// The mod directory under `res_mods/PnFMods/`, and its entry file.
const MOD_DIR: &str = "WoWSPLoader";
const MOD_ENTRY: &str = "Main.py";
/// The mod body. Included at build time so an installed loader can never
/// drift from the one `scripts/check_overlay_loader.py` validates.
const MOD_BODY: &str = include_str!("../../../mod_templates/WoWSPLoader/Main.py");
/// The shared PnFMods loader marker (0 bytes when this app creates it).
const LOADER_MARKER: &str = "PnFModsLoader.py";
/// First lines of the two pre-rewrite placeholders this module used to write
/// at the res_mods root — the only shapes legacy cleanup may delete (a
/// foreign pack file at either path stays untouched).
const LEGACY_WOWSP_HEAD: &str = "\"\"\"WoWSP overlay-mode launcher (BigWorld Python mod payload).";
const LEGACY_PNFMODS_HEAD: &str = "# WoWSP loader placeholder";

/// The res_mods target of a game install — the unified game context's
/// `bin/<version>` selection (idx-carrying build preferred, numeric
/// fallback).
fn res_mods_dir(game_root: &str) -> anyhow::Result<PathBuf> {
    super::game_context::res_mods_dir(std::path::Path::new(game_root))
}

/// The mod directory path under one res_mods tree.
fn mod_dir(dir: &Path) -> PathBuf {
    dir.join("PnFMods").join(MOD_DIR)
}

/// Remove the legacy layout from the live tree. Returns the rel paths that
/// were actually removed so the pre-release mirror cleans the same files.
fn remove_legacy_files(dir: &Path) -> Vec<String> {
    let mut removed = Vec::new();
    let wowsp_py = dir.join("WoWSP.py");
    let is_our_wowsp = fs::read_to_string(&wowsp_py)
        .map(|body| body.starts_with(LEGACY_WOWSP_HEAD))
        .unwrap_or(false);
    if is_our_wowsp && fs::remove_file(&wowsp_py).is_ok() {
        removed.push("WoWSP.py".to_string());
    }
    let pnfmods_py = dir.join("PnFMods.py");
    let is_our_placeholder = fs::read_to_string(&pnfmods_py)
        .map(|body| body.starts_with(LEGACY_PNFMODS_HEAD))
        .unwrap_or(false);
    if is_our_placeholder && fs::remove_file(&pnfmods_py).is_ok() {
        removed.push("PnFMods.py".to_string());
    }
    removed
}

/// Install the WoWSP overlay loader mod into the game's res_mods. Returns the
/// res_mods path that was written to. Gated and game-guarded like every other
/// res_mods mutation — an ungated write used to race install/rename sweeps
/// from the mod hub.
#[tauri::command]
pub async fn install_overlay_mod(game_root: String) -> CommandResult<String> {
    let _gate = super::mod_catalog::mod_hub_gate().await;
    super::mod_hub::ensure_game_closed(&game_root)?;
    super::mod_hub::ensure_res_mods_active(&game_root)?;
    let dir = res_mods_dir(&game_root)?;
    let loader_dir = mod_dir(&dir);
    fs::create_dir_all(&loader_dir).map_err(|e| anyhow!("create {}: {e}", loader_dir.display()))?;
    let entry = loader_dir.join(MOD_ENTRY);
    crate::atomic_file::write(&entry, MOD_BODY)
        .map_err(|e| anyhow!("write {}: {e}", entry.display()))?;
    // A marker another modpack created (or a real loader body) is never
    // overwritten: every PnF mod in the tree relies on it.
    let marker = dir.join(LOADER_MARKER);
    if !marker.exists() {
        fs::write(&marker, "").map_err(|e| anyhow!("write {}: {e}", marker.display()))?;
    }
    let legacy = remove_legacy_files(&dir);
    // Seed the tool table without touching a user's tuned values: the loader
    // re-reads it every tick, so hand edits apply live. `launch` records the
    // honest capability bit for anyone inspecting the shared manifest.
    {
        use std::collections::BTreeMap;
        let mut defaults = BTreeMap::new();
        defaults.insert("enabled".to_string(), 1i64);
        defaults.insert("heartbeat_seconds".to_string(), 2i64);
        defaults.insert("launch".to_string(), 0i64);
        super::mod_hub::manifest::hub_apply(super::mod_hub::manifest::ManifestOp::SeedTool {
            res_mods: dir.clone(),
            tool: "overlay.loader".into(),
            defaults,
        });
    }
    // Pre-release twins get the same mod and marker, and shed the legacy
    // layout the live tree just dropped (see preload_mirror).
    for warning in super::mod_hub::preload_mirror::mirror_written(
        &game_root,
        &dir,
        &[
            format!("PnFMods/{MOD_DIR}/{MOD_ENTRY}"),
            LOADER_MARKER.to_string(),
        ],
    )
    .warnings
    {
        tracing::warn!("{warning}");
    }
    if !legacy.is_empty() {
        super::mod_hub::preload_mirror::mirror_removed(&game_root, &legacy);
    }
    tracing::info!(dir = %loader_dir.display(), "overlay loader installed");
    Ok(dir.to_string_lossy().into_owned())
}

/// Remove the WoWSP overlay loader mod. Idempotent — missing files are fine.
/// The shared marker is deleted only when it is the 0-byte file this layout
/// uses AND no other PnF mod remains that would rely on it.
#[tauri::command]
pub async fn uninstall_overlay_mod(game_root: String) -> CommandResult<()> {
    let _gate = super::mod_catalog::mod_hub_gate().await;
    super::mod_hub::ensure_game_closed(&game_root)?;
    super::mod_hub::ensure_res_mods_active(&game_root)?;
    let dir = res_mods_dir(&game_root)?;
    let loader_dir = mod_dir(&dir);
    if loader_dir.is_dir() {
        fs::remove_dir_all(&loader_dir)
            .map_err(|e| anyhow!("remove {}: {e}", loader_dir.display()))?;
    }
    // Capture what the legacy cleanup will take before the mirror pass: the
    // twin must drop exactly the files the live tree dropped.
    let legacy = remove_legacy_files(&dir);
    let marker = dir.join(LOADER_MARKER);
    if !super::ingame_plugin::has_pnf_mods(&dir)
        && marker.is_file()
        && fs::metadata(&marker).is_ok_and(|m| m.len() == 0)
    {
        let _ = fs::remove_file(&marker);
    }
    let mut rels = vec![format!("PnFMods/{MOD_DIR}")];
    rels.extend(legacy);
    super::mod_hub::preload_mirror::mirror_removed(&game_root, &rels);
    tracing::info!("overlay loader uninstalled");
    Ok(())
}

/// Report whether the WoWSP overlay loader mod entry is present in the
/// game's res_mods.
#[tauri::command]
pub fn is_overlay_mod_installed(game_root: String) -> CommandResult<bool> {
    let dir = res_mods_dir(&game_root)?;
    Ok(mod_dir(&dir).join(MOD_ENTRY).is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_root(name: &str) -> Option<String> {
        // The commands refuse to run against a live game client — a developer
        // testing with World of Warships open would otherwise see a false
        // failure here. Static-analysis rule: tests never launch the game.
        if super::super::appdata::find_game_pid().is_some() {
            eprintln!("skipping {name}: World of Warships is running");
            return None;
        }
        let tmp = std::env::temp_dir().join(format!("wowsp_modinstall_{name}"));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("bin/12668706")).unwrap();
        let root = tmp.to_str().unwrap().to_string();
        // The known-root guard (audit H-3) rejects roots the backend never
        // saw — register this synthetic install deterministically instead
        // of racing the 5-second scan cache.
        crate::commands::mod_hub::test_allow_game_root(&root);
        Some(root)
    }

    fn cleanup(root: &str) {
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn picks_newest_bin_version() {
        let tmp = std::env::temp_dir().join("wowsp_modtest");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("bin/12668706/res_mods")).unwrap();
        fs::create_dir_all(tmp.join("bin/12506899/res_mods")).unwrap();
        fs::create_dir_all(tmp.join("bin/notaversion")).unwrap();
        let dir = res_mods_dir(tmp.to_str().unwrap()).unwrap();
        assert!(
            dir.ends_with(r"bin\12668706\res_mods") || dir.ends_with("bin/12668706/res_mods"),
            "got {dir:?}"
        );
        fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn install_then_uninstall_is_idempotent() {
        let Some(root) = test_root("roundtrip") else {
            return;
        };
        assert!(!is_overlay_mod_installed(root.clone()).unwrap());
        let dir = PathBuf::from(
            tauri::async_runtime::block_on(install_overlay_mod(root.clone())).unwrap(),
        );
        let entry = dir.join("PnFMods").join(MOD_DIR).join(MOD_ENTRY);
        assert!(entry.is_file(), "entry written at {}", entry.display());
        assert_eq!(fs::read_to_string(&entry).unwrap(), MOD_BODY);
        // The marker is the game's PnF scanner switch; the loader is inert
        // without it.
        let marker = dir.join(LOADER_MARKER);
        assert!(marker.is_file());
        assert_eq!(fs::metadata(&marker).unwrap().len(), 0);
        // The shared manifest carries the documented tool defaults.
        let manifest = fs::read_to_string(dir.join("wowsp.toml")).unwrap();
        assert!(
            manifest.contains("[tools.\"overlay.loader\"]"),
            "{manifest}"
        );
        assert!(manifest.contains("heartbeat_seconds = 2"), "{manifest}");
        assert!(manifest.contains("launch = 0"), "{manifest}");
        assert!(is_overlay_mod_installed(root.clone()).unwrap());

        tauri::async_runtime::block_on(uninstall_overlay_mod(root.clone())).unwrap();
        assert!(!is_overlay_mod_installed(root.clone()).unwrap());
        assert!(!dir.join("PnFMods").join(MOD_DIR).exists());
        assert!(!marker.exists(), "our 0-byte marker is ours to remove");
        // Second uninstall must not error (idempotent).
        tauri::async_runtime::block_on(uninstall_overlay_mod(root.clone())).unwrap();
        cleanup(&root);
    }

    #[test]
    fn install_removes_the_legacy_layout_but_keeps_foreign_pnfmods() {
        let Some(root) = test_root("legacy") else {
            return;
        };
        let dir = res_mods_dir(&root).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("WoWSP.py"),
            format!("{LEGACY_WOWSP_HEAD} old payload\n"),
        )
        .unwrap();
        fs::write(
            dir.join("PnFMods.py"),
            format!("{LEGACY_PNFMODS_HEAD} — see packages/app/tauri/src/commands/mod_install.rs\n"),
        )
        .unwrap();
        // A foreign loader entry at the same path must survive untouched.
        fs::create_dir_all(dir.join("PnFMods/OtherMod")).unwrap();
        fs::write(dir.join("PnFMods/OtherMod/Main.py"), "foreign").unwrap();
        fs::write(dir.join(LOADER_MARKER), "foreign marker body").unwrap();

        tauri::async_runtime::block_on(install_overlay_mod(root.clone())).unwrap();
        assert!(!dir.join("WoWSP.py").exists());
        assert!(!dir.join("PnFMods.py").exists());
        assert_eq!(
            fs::read_to_string(dir.join(LOADER_MARKER)).unwrap(),
            "foreign marker body",
            "an existing loader marker is shared and never rewritten"
        );
        assert!(dir.join("PnFMods/WoWSPLoader/Main.py").is_file());

        tauri::async_runtime::block_on(uninstall_overlay_mod(root.clone())).unwrap();
        assert!(
            dir.join(LOADER_MARKER).is_file(),
            "the marker survives while another PnF mod remains"
        );
        assert!(dir.join("PnFMods/OtherMod/Main.py").is_file());
        cleanup(&root);
    }

    #[test]
    fn uninstall_never_adopts_a_foreign_pnfmods_payload() {
        let Some(root) = test_root("foreign") else {
            return;
        };
        let dir = res_mods_dir(&root).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("PnFMods.py"), "# another pack loader\n").unwrap();
        tauri::async_runtime::block_on(install_overlay_mod(root.clone())).unwrap();
        assert!(
            dir.join("PnFMods.py").is_file(),
            "only this app's exact placeholder may be cleaned"
        );
        tauri::async_runtime::block_on(uninstall_overlay_mod(root.clone())).unwrap();
        assert!(dir.join("PnFMods.py").is_file());
        cleanup(&root);
    }

    #[test]
    fn marker_alone_is_not_an_install() {
        let Some(root) = test_root("marker_only") else {
            return;
        };
        let dir = res_mods_dir(&root).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(LOADER_MARKER), "").unwrap();
        assert!(!is_overlay_mod_installed(root.clone()).unwrap());
        cleanup(&root);
    }
}
