//! Mod installer (milestone M6): the bundled overlay loader mod.
//!
//! Overlay mode runs entirely in the desktop app; the game only needs a
//! PnFMods mod that publishes evidence (same file-bridge shape as the in-game
//! stats probe) a future desktop consumer can read. No reader ships yet — the
//! bridge is the integration contract, not a wired feature. This module writes
//! that mod —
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
/// SHA-256 of the two EXACT placeholder files this module used to write at
/// the res_mods root. Only a byte-identical copy is legacy cleanup — a
/// foreign pack file at either path (even one sharing a header line) stays
/// untouched.
const LEGACY_WOWSP_SHA256: &str =
    "30fe0fabfe209288c7c069e0ffb078af64e1632ff08d3aacdfd921a2415ba41f";
const LEGACY_PNFMODS_SHA256: &str =
    "92b0527cf19aeda28117b765f6a3ab851aeec24a6e150c8ead511d35fb694b71";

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

/// Whether `path` holds exactly the placeholder file with `sha256`.
fn is_placeholder(path: &Path, sha256: &str) -> bool {
    use sha2::{Digest, Sha256};
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    hex::encode(hasher.finalize()) == sha256
}

/// Remove the exact legacy placeholders from ONE res_mods tree. Applied to
/// the live tree AND to every pre-release twin individually, so a foreign
/// file that merely shares a name in a twin is never deleted blind by
/// `mirror_removed`.
fn remove_legacy_files(dir: &Path) {
    for (name, sha256) in [
        ("WoWSP.py", LEGACY_WOWSP_SHA256),
        ("PnFMods.py", LEGACY_PNFMODS_SHA256),
    ] {
        let path = dir.join(name);
        if is_placeholder(&path, sha256) {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Clean the exact legacy placeholders from the live tree and every
/// pre-release twin.
fn remove_legacy_everywhere(game_root: &str, dir: &Path) {
    remove_legacy_files(dir);
    for twin in super::mod_hub::preload_mirror::preload_res_mods(game_root) {
        remove_legacy_files(&twin);
    }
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
    remove_legacy_everywhere(&game_root, &dir);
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
    // Pre-release twins get the same mod entry. The shared marker is NOT
    // copied over an existing twin marker: `ensure_loader_markers` fills
    // only the twins that lack one (a foreign marker's bytes survive).
    for warning in super::mod_hub::preload_mirror::mirror_written(
        &game_root,
        &dir,
        &[format!("PnFMods/{MOD_DIR}/{MOD_ENTRY}")],
    )
    .warnings
    {
        tracing::warn!("{warning}");
    }
    super::mod_hub::preload_mirror::ensure_loader_markers(&game_root);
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
    // Exact legacy cleanup runs on the live tree and each pre-release twin
    // independently (hash-verified per tree, never a blind name list).
    remove_legacy_everywhere(&game_root, &dir);
    let marker = dir.join(LOADER_MARKER);
    if !super::ingame_plugin::has_pnf_mods(&dir)
        && marker.is_file()
        && fs::metadata(&marker).is_ok_and(|m| m.len() == 0)
    {
        let _ = fs::remove_file(&marker);
    }
    super::mod_hub::preload_mirror::mirror_removed(&game_root, &[format!("PnFMods/{MOD_DIR}")]);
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

    /// The exact `WoWSP.py` body this module used to ship (pre-rewrite
    /// placeholder). Recreated here from its SHA-256 so the test needs no
    /// copy of the retired template file.
    const LEGACY_WOWSP_BODY: &str = "\"\"\"WoWSP overlay-mode launcher (BigWorld Python mod payload).\n\nDropped into `<game>/bin/<version>/res_mods/WoWSP.py` and imported by the\nPnFMods loader at game startup. Its job is to launch the WoWSP desktop shell so\nthe transparent overlay window is ready by the time a battle loads.\n\nSTATUS: skeleton. The BigWorld mod runtime exposes a specific module/import\ncontract (PnFMods.main + a per-mod entry symbol) that needs to be confirmed\nagainst a running game before this body is correct. The intended behavior:\n\n    import subprocess, sys, os\n    # Locate the WoWSP executable next to the game (bundled by the installer)\n    # or on PATH, and launch it detached so the game keeps running.\n    wowsp = os.environ.get(\"WOWSP_EXE\") or \"WoWSP.exe\"\n    subprocess.Popen([wowsp], creationflags=subprocess.DETACHED_PROCESS)\n\nThe exact hook point (onGameLoad vs onLogin) and how to detect the game exiting\n(so WoWSP can quit too) are TODO(M6-bigworld).\n\"\"\"\n";
    const LEGACY_PNFMODS_BODY: &str =
        "# WoWSP loader placeholder — see packages/app/tauri/src/commands/mod_install.rs\n";

    /// A root with a pinned live build 100 plus a staged pre-release twin 200
    /// (carrying `idx/`, so `preload_bin_dirs` sees it) — the fixture the
    /// pre-release mirror tests need.
    fn preload_root(name: &str) -> Option<String> {
        let root = test_root(name)?;
        let tmp = Path::new(&root);
        fs::remove_dir_all(tmp.join("bin")).unwrap();
        fs::create_dir_all(tmp.join("bin/100/idx")).unwrap();
        fs::create_dir_all(tmp.join("bin/200/idx")).unwrap();
        fs::write(
            tmp.join("preferences.xml"),
            "<root><last_server_version>15,8,0,100</last_server_version></root>",
        )
        .unwrap();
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
        fs::write(dir.join("WoWSP.py"), LEGACY_WOWSP_BODY).unwrap();
        fs::write(dir.join("PnFMods.py"), LEGACY_PNFMODS_BODY).unwrap();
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
    fn legacy_cleanup_matches_exact_bytes_not_a_shared_header() {
        let Some(root) = test_root("legacy_prefix") else {
            return;
        };
        let dir = res_mods_dir(&root).unwrap();
        fs::create_dir_all(&dir).unwrap();
        // A foreign file that happens to share the old header line must stay.
        let modified_wowsp = format!("{LEGACY_WOWSP_BODY}# user edit\n");
        let modified_pnf = format!("{LEGACY_PNFMODS_BODY}# user edit\n");
        fs::write(dir.join("WoWSP.py"), &modified_wowsp).unwrap();
        fs::write(dir.join("PnFMods.py"), &modified_pnf).unwrap();
        tauri::async_runtime::block_on(install_overlay_mod(root.clone())).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("WoWSP.py")).unwrap(),
            modified_wowsp
        );
        assert_eq!(
            fs::read_to_string(dir.join("PnFMods.py")).unwrap(),
            modified_pnf
        );
        tauri::async_runtime::block_on(uninstall_overlay_mod(root.clone())).unwrap();
        assert!(dir.join("WoWSP.py").is_file());
        assert!(dir.join("PnFMods.py").is_file());
        cleanup(&root);
    }

    #[test]
    fn preload_twins_receive_the_mod_and_clean_only_exact_legacy_files() {
        let Some(root) = preload_root("preload") else {
            return;
        };
        let live = res_mods_dir(&root).unwrap();
        let twin = Path::new(&root).join("bin/200/res_mods");
        fs::create_dir_all(&live).unwrap();
        fs::create_dir_all(&twin).unwrap();
        // Live carries our exact placeholders; the twin carries a foreign
        // loader entry that merely shares the path and a foreign marker body.
        fs::write(live.join("WoWSP.py"), LEGACY_WOWSP_BODY).unwrap();
        fs::write(live.join("PnFMods.py"), LEGACY_PNFMODS_BODY).unwrap();
        fs::write(twin.join("WoWSP.py"), "# foreign twin WoWSP\n").unwrap();
        fs::write(twin.join("PnFMods.py"), "# foreign twin loader\n").unwrap();
        fs::write(twin.join(LOADER_MARKER), "foreign twin marker").unwrap();

        tauri::async_runtime::block_on(install_overlay_mod(root.clone())).unwrap();
        assert!(!live.join("WoWSP.py").exists());
        assert!(!live.join("PnFMods.py").exists());
        assert!(
            twin.join("PnFMods").join(MOD_DIR).join(MOD_ENTRY).is_file(),
            "the pre-release twin receives the loader mod"
        );
        assert_eq!(
            fs::read_to_string(twin.join(LOADER_MARKER)).unwrap(),
            "foreign twin marker",
            "a twin's foreign loader marker is never overwritten"
        );
        assert_eq!(
            fs::read_to_string(twin.join("WoWSP.py")).unwrap(),
            "# foreign twin WoWSP\n",
            "a foreign twin file must survive legacy cleanup"
        );
        assert_eq!(
            fs::read_to_string(twin.join("PnFMods.py")).unwrap(),
            "# foreign twin loader\n",
            "a foreign twin loader entry must survive legacy cleanup"
        );

        tauri::async_runtime::block_on(uninstall_overlay_mod(root.clone())).unwrap();
        assert!(!twin.join("PnFMods").join(MOD_DIR).exists());
        assert_eq!(
            fs::read_to_string(twin.join(LOADER_MARKER)).unwrap(),
            "foreign twin marker"
        );
        cleanup(&root);
    }

    #[test]
    fn preload_twins_shed_only_our_exact_legacy_placeholders() {
        let Some(root) = preload_root("preload_legacy") else {
            return;
        };
        let live = res_mods_dir(&root).unwrap();
        let twin = Path::new(&root).join("bin/200/res_mods");
        fs::create_dir_all(&live).unwrap();
        fs::create_dir_all(&twin).unwrap();
        fs::write(live.join("WoWSP.py"), LEGACY_WOWSP_BODY).unwrap();
        fs::write(live.join("PnFMods.py"), LEGACY_PNFMODS_BODY).unwrap();
        fs::write(twin.join("WoWSP.py"), LEGACY_WOWSP_BODY).unwrap();
        fs::write(twin.join("PnFMods.py"), LEGACY_PNFMODS_BODY).unwrap();

        tauri::async_runtime::block_on(install_overlay_mod(root.clone())).unwrap();
        assert!(!live.join("WoWSP.py").exists());
        assert!(!live.join("PnFMods.py").exists());
        assert!(
            !twin.join("WoWSP.py").exists(),
            "a twin's exact legacy WoWSP.py must go with the live copy"
        );
        assert!(
            !twin.join("PnFMods.py").exists(),
            "a twin's exact legacy PnFMods.py must go with the live copy"
        );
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

    #[test]
    fn uninstall_keeps_a_shared_marker_while_any_pnf_mod_remains() {
        let Some(root) = test_root("shared_marker") else {
            return;
        };
        let dir = res_mods_dir(&root).unwrap();
        tauri::async_runtime::block_on(install_overlay_mod(root.clone())).unwrap();
        // A foreign (non-empty) loader marker is shared, never ours to delete.
        let marker = dir.join(LOADER_MARKER);
        fs::write(&marker, "foreign marker body").unwrap();
        tauri::async_runtime::block_on(uninstall_overlay_mod(root.clone())).unwrap();
        assert_eq!(
            fs::read_to_string(&marker).unwrap(),
            "foreign marker body",
            "a non-empty (foreign) marker must survive our uninstall"
        );

        // A 0-byte marker stays while ANY other PnF mod still needs it.
        tauri::async_runtime::block_on(install_overlay_mod(root.clone())).unwrap();
        fs::write(&marker, "").unwrap();
        fs::create_dir_all(dir.join("PnFMods/OtherMod")).unwrap();
        fs::write(dir.join("PnFMods/OtherMod/Main.py"), "foreign").unwrap();
        tauri::async_runtime::block_on(uninstall_overlay_mod(root.clone())).unwrap();
        assert!(
            marker.is_file(),
            "our 0-byte marker feeds the other mod too"
        );
        cleanup(&root);
    }
}
