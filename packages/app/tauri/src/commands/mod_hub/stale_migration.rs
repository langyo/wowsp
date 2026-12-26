use anyhow::anyhow;
use wowsp_tauri_shared::CommandResult;

use super::super::ingame_plugin;
use super::installed_units::classify_installed_root;
use super::*;

// ── Stale bin detection & migration ─────────────────────────────────────────

/// Older `bin/<version>/` directories whose `res_mods` still carries files.
/// After a game update the client only loads `bin/<latest>`, so those mods
/// vanish from the hub's installed list while staying on disk — surfacing
/// them is the first step of the migration flow (mod-hub.md §4).
#[tauri::command]
pub fn mod_hub_stale_versions(game_root: String) -> CommandResult<Vec<StaleBinInfo>> {
    // Cutoff = the LOWER of the hub's managed bin and the client's own:
    // a forced-forward baseline must not brand the bin the client STILL
    // loads as stranded, and a pinned-back baseline must not brand its
    // own managed tree either (both would offer to "reclaim" a live
    // tree). In the default follow mode the two are the same bin.
    let Some((managed, _)) = managed_bin_version(&game_root) else {
        return Ok(Vec::new());
    };
    let Ok(mut cutoff_num) = managed.parse::<u64>() else {
        return Ok(Vec::new());
    };
    if let Some((client_bin, _)) = super::baseline::client_bin_version(&game_root)
        && let Ok(client_num) = client_bin.parse::<u64>()
    {
        cutoff_num = cutoff_num.min(client_num);
    }
    let bin = Path::new(&game_root).join("bin");
    let mut out = Vec::new();
    for ent in fs::read_dir(&bin)
        .map_err(|e| anyhow!("read {}: {e}", bin.display()))?
        .flatten()
    {
        let name = ent.file_name().to_string_lossy().into_owned();
        let Ok(num) = name.parse::<u64>() else {
            continue;
        };
        if num >= cutoff_num {
            continue;
        }
        let res_mods = ent.path().join("res_mods");
        if !res_mods.is_dir() {
            continue;
        }
        let file_count = count_tree_files(&res_mods);
        if file_count == 0 {
            continue;
        }
        let mods = classify_installed_root(&res_mods, None)
            .into_iter()
            .filter(|m| !m.paths.is_empty())
            .map(|m| m.name)
            .collect();
        let probe_installed = stranded_probe(&res_mods) != StrandedProbe::Absent;
        out.push(StaleBinInfo {
            bin_version: name,
            mods,
            file_count,
            probe_installed,
        });
    }
    // Newest stale bin first — numeric, so bin/10 sorts after bin/2 and the
    // one-button migrate always moves the freshest leftovers (which then
    // win keep-new conflicts against older strays).
    out.sort_by_key(|i| std::cmp::Reverse(i.bin_version.parse::<u64>().unwrap_or(0)));
    Ok(out)
}

/// The staleness signal for the LIVE tree (`TreeVersionInfo`): what client
/// version stamped this `res_mods`, what the client runs now, and — when
/// those differ — the files whose staleness is load-bearing.
///
/// Read-only and cheap: the stamp is one manifest read, the current version
/// is the cached `preferences.xml` pin, and the risk list is the tree scan's
/// own walk of `gui/`. It reports ONLY that the tree predates the client:
/// deciding that a specific override is bad would require comparing its
/// bytes against the client's own copy, which lives inside the pkg VFS, and
/// a legitimate skin may replace a client asset on purpose. Nothing here
/// deletes, disables or blocks.
///
/// Two edge cases are deliberately inert rather than guessed at: a stamp
/// with no client pin (a never-launched client), or a pin with no stamp,
/// both report `stale: false` — one side of a comparison is not evidence.
/// The two version strings always come from the SAME parser
/// (`game_context::parse_last_server_game_version`, which normalizes a
/// `15,9,0,13357822` pin down to three joined fields), so a string compare
/// cannot produce a `15.10` vs `15.10.0` style false positive.
/// A `.bak`-disabled override never lands in `riskyPaths`: the suffix
/// makes it fail the extension test, which is exactly right — a disabled
/// file is not shadowing anything.
#[tauri::command]
pub fn mod_hub_tree_version(game_root: String) -> CommandResult<TreeVersionInfo> {
    let root = Path::new(&game_root);
    let game_version = super::super::game_context::preferences_active_game_version(root);
    let Some((_bin_version, ver_dir)) = managed_bin_version(&game_root) else {
        return Ok(TreeVersionInfo {
            tree_game_version: None,
            game_version,
            stale: false,
            risky_paths: Vec::new(),
        });
    };
    let res_mods = ver_dir.join("res_mods");
    let mut tree_game_version = super::manifest::read_snapshot(&res_mods).tree.game_version;
    // The auto-adopt half of the version baseline (run BEFORE the verdict).
    adopt_fresh_stamp(
        &game_root,
        root,
        &res_mods,
        &game_version,
        &mut tree_game_version,
    );
    let tree_game_version = (!tree_game_version.is_empty()).then_some(tree_game_version);
    let stale = matches!((&tree_game_version, &game_version),
        (Some(tree), Some(current)) if tree != current);
    let risky_paths = if stale {
        risky_override_paths(&res_mods)
    } else {
        Vec::new()
    };
    Ok(TreeVersionInfo {
        tree_game_version,
        game_version,
        stale,
        risky_paths,
    })
}

/// The auto-adopt half of the version baseline: when the baseline
/// converges with the client (the follow mode, or a `latest` pin once the
/// client reaches it) and manages exactly the tree the client loads, a
/// stamp naming a STRICTLY OLDER game version adopts the pin's —
/// the pre-release mirror carried these files across the client's version
/// switch (and a migration carries them with the old stamp by design),
/// so the signal must not nag about a hand-off it already made
/// (2026-12-07 field report: the 15.11 client flagged "installed for
/// 15.10" forever, because nothing re-stamped the carried tree). Never
/// stamps DOWN (a newer stamp is a forced-ahead baseline and stays), and
/// an EMPTY stamp invents nothing (the no-claim rule, #1927), and a
/// NUMERIC baseline pin never adopts (it serves a deliberately different
/// client). One recognition write per detection pass — the same class as
/// the scan's foreign-row refresh — routed through the manifest hub so
/// the pre-release twins adopt too. Best effort: a failed write just
/// leaves the old stamp and the verdict stays as it was.
fn adopt_fresh_stamp(
    game_root: &str,
    root: &Path,
    res_mods: &Path,
    game_version: &Option<String>,
    stamp: &mut String,
) {
    let Some(pin) = game_version else {
        return;
    };
    if stamp.is_empty() || !super::baseline::stamp_follows_client(game_root) {
        return;
    }
    // The managed tree must BE the tree the client loads (identity, not
    // spelling) — a pinned-back baseline serves a different client and
    // keeps its own stamp (a forced-ahead `latest` converges here exactly
    // when the pin reaches it, which is when this identity check passes).
    let Ok(client_res_mods) = super::super::game_context::res_mods_dir(root) else {
        return;
    };
    if super::super::game_detect::install_path_key(&client_res_mods.to_string_lossy())
        != super::super::game_detect::install_path_key(&res_mods.to_string_lossy())
    {
        return;
    }
    let (Some(stamp_t), Some(pin_t)) = (version_tuple(stamp), version_tuple(pin)) else {
        return;
    };
    if stamp_t >= pin_t {
        return;
    }
    super::manifest::stamp_tree_for_game(game_root, res_mods);
    *stamp = pin.clone();
}

/// "15.10.0" → [15, 10, 0]. Stamps and pins both come from the client
/// pin's parser, so a plain tuple compare orders them safely.
fn version_tuple(version: &str) -> Option<Vec<u32>> {
    let fields: Vec<u32> = version
        .split('.')
        .map(|f| f.trim().parse().ok())
        .collect::<Option<_>>()?;
    (!fields.is_empty()).then_some(fields)
}

/// `res_mods`-relative files whose staleness silently breaks a rendered
/// scene: the loose `gui/<file>` glue overrides (whole-file shadows of the
/// client's own `uss_settings.xml` / `fontconfig_scaleform.xml` /
/// `battle_elements.xml`) plus `gui/fonts/**`. Sorted, capped, and
/// deliberately narrow — a mod's own `gui/unbound2/**` fragments are code
/// the client either loads or does not, not whole-file shadows.
fn risky_override_paths(res_mods: &Path) -> Vec<String> {
    const MAX_RISKY_PATHS: usize = 64;
    let mut out = Vec::new();
    let gui = res_mods.join("gui");
    let Ok(entries) = fs::read_dir(&gui) else {
        return out;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let lower = name.to_ascii_lowercase();
        if path.is_file() {
            // Loose file at the gui root: a whole-file shadow.
            if is_override_file(&lower) {
                out.push(format!("gui/{name}"));
            }
            continue;
        }
        if lower == "fonts" {
            for font in walk_fonts(&path) {
                out.push(format!("gui/{name}/{font}"));
            }
        }
    }
    out.sort();
    out.truncate(MAX_RISKY_PATHS);
    out
}

/// A loose `gui/` file the client also ships under the same name (the
/// shadowing class): XML/JSON config glue, scripts and fonts. Art assets
/// (`.png`, `.dds`, …) are excluded — a replaced texture is a skin, which
/// is the intended use of this tree.
fn is_override_file(lower_name: &str) -> bool {
    [".xml", ".json", ".txt", ".cfg", ".ttf", ".otf"]
        .iter()
        .any(|ext| lower_name.ends_with(ext))
}

/// Font files under `gui/fonts/` (one level; the client ships them flat).
fn walk_fonts(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_file() {
            out.push(name);
        }
    }
    out
}

fn count_tree_files(root: &Path) -> u64 {
    let mut count = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for ent in entries.flatten() {
            let p = ent.path();
            if p.is_dir() {
                stack.push(p);
            } else {
                count += 1;
            }
        }
    }
    count
}

// ── In-game probe carry-over ───────────────────────────────────────────────
// The bundled in-game stats plugin (PnFMods/WoWSPProbe) lives in res_mods,
// so a game update strands it with every other mod. Unlike them it never
// rides the generic move: a migration reinstalls the EMBEDDED bytes into
// the current bin (an upgrade is exactly when the shipped copy should win
// over whatever build the old bin carried) and re-seeds the loader marker
// and wowsp.toml managed row like a plain install. A stranded copy the
// user had DISABLED (.bak twins only) comes back disabled — a migration
// must never silently re-enable a mod the user turned off. A probe the
// CURRENT bin already carries (reinstalled or re-toggled after the
// update) outranks the stranded copy and is left untouched.

/// What the stale tree carries of the in-game probe plugin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StrandedProbe {
    /// No probe files at all — nothing to carry over.
    Absent,
    /// Live entry file: the probe was enabled when the update stranded it.
    Live,
    /// Only a `.bak` twin: the probe had been toggled off in the mod hub.
    Disabled,
}

pub(crate) fn stranded_probe(res_mods: &Path) -> StrandedProbe {
    let entry = ingame_plugin::probe_entry(res_mods);
    if entry.is_file() {
        return StrandedProbe::Live;
    }
    if sibling_with_suffix(&entry, ".bak").is_file() {
        return StrandedProbe::Disabled;
    }
    StrandedProbe::Absent
}

/// Delete the probe's own files from the stale tree — the pre-sweep for
/// the blind migration (the wizard's execute deletes them per-file through
/// the same [`ingame_plugin::is_probe_path`] filter). Returns how many
/// files actually went so the report can count them as cleaned up.
fn remove_probe_paths(res_mods: &Path) -> usize {
    let mut removed = 0usize;
    let mod_dir = res_mods.join("PnFMods").join(ingame_plugin::MOD_DIR);
    if mod_dir.is_dir() {
        let counted = count_tree_files(&mod_dir) as usize;
        if fs::remove_dir_all(&mod_dir).is_ok() {
            removed += counted;
        }
    }
    for rel in ingame_plugin::PROBE_EXTRA_PATHS {
        for suffix in ["", ".bak"] {
            let p = res_mods.join(format!("{rel}{suffix}"));
            if p.is_file() && fs::remove_file(&p).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

/// Reinstall the probe into the CURRENT bin after a migration carried the
/// rest of the stale tree over — unless the current bin already carries
/// one: the user may have reinstalled (or re-toggled) the plugin after the
/// update while the old bin still lingered, and that live verdict outranks
/// the stranded copy's. Returns whether the plugin sits in the current bin
/// once the migration is done (reinstalled, or already present and left
/// untouched); an install failure is logged but not fatal — the mods are
/// already moved (the sweep is not transactional) and the plugin's own
/// surfaces (live view, settings) re-offer a plain install. The strand
/// watchdog and the purge rebuild reuse this verbatim (same outranks rule,
/// same disabled-comes-back-disabled rule).
pub(crate) fn reinstall_stranded_probe(game_root: &str, dst: &Path, state: StrandedProbe) -> bool {
    match stranded_probe(dst) {
        StrandedProbe::Live => {
            tracing::info!("current bin already carries a live probe — left untouched");
            return true;
        },
        StrandedProbe::Disabled => {
            tracing::info!("current bin already carries a disabled probe — left untouched");
            return true;
        },
        StrandedProbe::Absent => {},
    }
    if let Err(e) = ingame_plugin::install_probe_files(game_root) {
        tracing::warn!(error = %e, "in-game probe reinstall failed");
        return false;
    }
    if state == StrandedProbe::Disabled {
        // The STRANDED copy had been toggled off: re-apply that verdict —
        // .bak the files (exactly what the hub's unit toggle does to the
        // same tree) and sync the managed row the same way the toggle does.
        let mod_rel = format!("PnFMods/{}", ingame_plugin::MOD_DIR);
        let _ = super::unit_ops::set_paths_state(dst, std::slice::from_ref(&mod_rel), false);
        super::unit_ops::set_bundled_plugin_enabled(dst, false);
        // The freshly mirrored twin copies got the ENABLED bytes — they take
        // the same verdict (see preload_mirror).
        super::preload_mirror::mirror_set_state(game_root, &[mod_rel], false);
    }
    true
}

/// Move a stranded old-version `res_mods` into the current one. Conflict
/// policy is keep-new: a file the current tree already has (live or as a
/// disabled `.bak` twin) is left untouched — the newer install wins, so a
/// migration can never overwrite or roll back what the player currently
/// runs. Ledger records are re-pointed at the new version so their uninstall
/// still finds the files.
#[tauri::command]
pub async fn mod_hub_migrate_stale_bin(
    game_root: String,
    from_version: String,
) -> CommandResult<MigrateReport> {
    let _gate = super::mod_catalog::mod_hub_gate().await;
    ensure_game_closed(&game_root)?;
    ensure_res_mods_active(&game_root)?;
    let report = migrate_stale_bin_core(&game_root, &from_version)?;
    if report.probe_reinstalled {
        // The user just carried the probe over explicitly — the ledger's
        // last word must say Install, or every future rotation stays
        // banned from auto-repair until another manual install.
        record_probe_user_action(&game_root, ProbeUserAction::Install, false);
    }
    Ok(report)
}

/// Migration wizard step 1 — classify the stale tree (read-only) so the
/// user reviews duplicates, superseded files and per-file keep decisions
/// before anything moves.
#[tauri::command]
pub async fn mod_hub_migration_plan(
    game_root: String,
    from_version: String,
) -> CommandResult<MigrationPlan> {
    let _gate = super::mod_catalog::mod_hub_gate().await;
    ensure_game_closed(&game_root)?;
    ensure_res_mods_active(&game_root)?;
    Ok(migration_plan_core(&game_root, &from_version)?)
}

/// Migration wizard step 2 — apply the reviewed plan: `keep` lists the
/// decide-bucket paths (res_mods-relative, forward slashes) the user chose
/// to carry over, `ignore` the ones marked "leave alone"; everything else
/// in the stale tree is cleaned up.
#[tauri::command]
pub async fn mod_hub_migration_execute(
    game_root: String,
    from_version: String,
    keep: Vec<String>,
    ignore: Vec<String>,
) -> CommandResult<MigrateReport> {
    let _gate = super::mod_catalog::mod_hub_gate().await;
    ensure_game_closed(&game_root)?;
    ensure_res_mods_active(&game_root)?;
    let report = migration_execute_core(&game_root, &from_version, &keep, &ignore)?;
    if report.probe_reinstalled {
        record_probe_user_action(&game_root, ProbeUserAction::Install, false);
    }
    Ok(report)
}

/// Migration core (split from the command so tests drive it without the
/// async gate).
pub(crate) fn migrate_stale_bin_core(
    game_root: &str,
    from_version: &str,
) -> anyhow::Result<MigrateReport> {
    let (latest, src, dst) = stale_migration_pair(game_root, from_version)?;
    // Captured before the sweep: the stale wowsp.toml is bookkeeping (the
    // merge below decides what survives), not a movable mod file.
    let stale_manifest_raw = super::manifest::read_raw(&src);
    // Probe carry-over: its state is captured and its files removed BEFORE
    // the sweep (the generic move must not strand an outdated copy in the
    // destination); the reinstall happens once the manifest merge settled.
    // The sweep runs even when no entry file marks the probe present, so a
    // stray extra (the view alone, a legacy-layout leftover) never rides
    // the move either — mirroring the wizard's per-file filter.
    let probe = stranded_probe(&src);
    // Captured before the sweep kills it as bookkeeping (see
    // ensure_loader_marker): a non-empty foreign loader transplants, it is
    // never downgraded to a bare marker.
    let stale_loader = fs::read(src.join("PnFModsLoader.py")).ok();
    let mut skipped = remove_probe_paths(&src);
    fs::create_dir_all(&dst).map_err(|e| anyhow!("create {}: {e}", dst.display()))?;

    let mut moved = 0usize;
    let mut moved_rels: Vec<String> = Vec::new();
    migrate_tree(&src, &dst, "", &mut moved, &mut skipped, &mut moved_rels)?;
    // Ledger repoint FIRST after the move (modhub review follow-up): it
    // used to run at the tail, past the loader markers and the preload
    // mirror — a failure there left every file in the NEW bin while the
    // ledger still pointed at the old one, and a rerun could not heal it
    // (the stale res_mods was already gone, so the pair validation
    // refuses). Repointed here, a tail failure strands nothing: the
    // files, the ledger and any rerun all agree on the new bin, and the
    // remaining steps (markers, mirror, manifest fold) are idempotent.
    let mut ledger = super::mod_catalog::load_ledger();
    if repoint_records(&mut ledger.installs, from_version, &latest, game_root) {
        super::mod_catalog::save_ledger(&ledger)?;
    }
    // A fully migrated res_mods disappears entirely (empty-only remove, so
    // leftovers survive when files were kept).
    let _ = fs::remove_dir(&src);
    ensure_loader_marker(&dst, stale_loader.as_deref());
    // Reclaimed files reach the pre-release twins too (see preload_mirror).
    for warning in super::preload_mirror::mirror_written(game_root, &dst, &moved_rels).warnings {
        tracing::warn!("{warning}");
    }
    super::preload_mirror::ensure_loader_markers(game_root);

    // Fold the stale manifest into the current bin: toggle states carry
    // over, fields refresh from the re-pointed ledger, tool configs union.
    super::manifest::hub_apply(super::manifest::ManifestOp::MergeAfterMigration {
        stale_raw: stale_manifest_raw,
        to_res_mods: dst.clone(),
        records: ledger.installs.clone(),
        game_root: game_root.to_string(),
        bin_version: latest.clone(),
    });
    let probe_reinstalled =
        probe != StrandedProbe::Absent && reinstall_stranded_probe(game_root, &dst, probe);
    tracing::info!(from = %from_version, to = %latest, moved, skipped, probe_reinstalled, "stale bin migrated");
    Ok(MigrateReport {
        from_version: from_version.to_string(),
        to_version: latest,
        moved_files: moved,
        skipped_files: skipped,
        ignored_files: 0,
        probe_reinstalled,
    })
}

/// Validate the (stale → current) pair every migration path goes through:
/// numeric versions on both sides (a hand-made leading-zero dir `bin/01`
/// next to `bin/1` must be recognized as the current version, or src would
/// equal dst and the keep-new probe would eat the current tree), the stale
/// version strictly older than the latest, and a `res_mods` actually present
/// under the stale bin. Returns `(latest version, stale res_mods, current
/// res_mods)` without touching the disk beyond those probes.
fn stale_migration_pair(
    game_root: &str,
    from_version: &str,
) -> anyhow::Result<(String, PathBuf, PathBuf)> {
    let from_num = from_version
        .parse::<u64>()
        .map_err(|_| anyhow!("{from_version:?} is not a numeric bin version"))?;
    // The migration's destination is the MANAGED tree (the version
    // baseline), not the raw pin — a forced-forward baseline reclaims
    // strays into the tree the hub actually serves.
    let (latest, ver_dir) = managed_bin_version(game_root)
        .ok_or_else(|| anyhow!("no numeric bin/<version> under {game_root}/bin"))?;
    if from_num >= latest.parse::<u64>().unwrap_or(u64::MAX) {
        return Err(anyhow!(
            "{from_version} is the current version — nothing to migrate"
        ));
    }
    let src = Path::new(game_root)
        .join("bin")
        .join(from_version)
        .join("res_mods");
    if !src.is_dir() {
        return Err(anyhow!("no res_mods under bin/{from_version}"));
    }
    let dst = ver_dir.join("res_mods");
    Ok((latest, src, dst))
}

/// Per-install bookkeeping that must never migrate: Aslain's manifest and
/// loader markers describe the OLD install, and this app's own ledger lives
/// in the data dir, not the game tree. They are deleted outright, in both
/// the plan (absent from every bucket) and the execute sweep — the loader
/// MARKER is then re-created empty at the destination when the migrated
/// tree carries PnF content ([`ensure_loader_marker`]).
pub(crate) fn is_migration_bookkeeping(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if name.eq_ignore_ascii_case("installed_mods.xml")
        || name.eq_ignore_ascii_case("PnFModsLoader.py")
        || name.to_ascii_lowercase().starts_with("wowsp.toml")
    {
        return true;
    }
    let mut parts = rel.rsplitn(2, '/');
    let _file = parts.next();
    matches!(parts.next(), Some(parent) if parent.eq_ignore_ascii_case("mods"))
        && name.eq_ignore_ascii_case("installed.json")
}

/// A migrated destination carrying PnF content must also carry the
/// `PnFModsLoader.py` marker — the client only scans `res_mods` for mods
/// while that (0-byte) file exists, the same rule the install journal
/// applies (`install.rs`). The sweep itself cannot guarantee it: the wizard
/// deletes a source marker as bookkeeping, and keep-new may drop a marker
/// whose destination counterpart already existed. A freshly created marker
/// transplants the SWEEPED tree's marker bytes when it carried any — the
/// modern client treats the file as a presence marker, but a pack shipping
/// real loader content is never ours to downgrade; empty bytes (the
/// standard) are the fallback.
pub(crate) fn ensure_loader_marker(res_mods: &Path, preferred: Option<&[u8]>) {
    if !res_mods.join("PnFMods").is_dir() {
        return;
    }
    let marker = res_mods.join("PnFModsLoader.py");
    if !marker.is_file() {
        let _ = fs::write(&marker, preferred.unwrap_or(b""));
    }
}

/// The keep-new conflict probe the migration sweeps share with the
/// purge-backup restore-merge (`purge_backups`): does the DESTINATION tree
/// already own this path — a live file, a disabled `.bak` twin, or the live
/// counterpart of this `.bak` twin (a lone stranded twin beside a live file
/// would silently break later toggles)? The newer destination copy always
/// wins; the caller decides what happens to the source copy (the migration
/// drops it, the restore-merge leaves it in the backup it keeps).
pub(crate) fn dest_owns_keep_new(dst: &Path) -> bool {
    let name = dst
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let bare = name.strip_suffix(".bak").unwrap_or(&name).to_string();
    let live = dst.with_file_name(&bare);
    dst.is_file() || sibling_with_suffix(dst, ".bak").is_file() || live.is_file()
}

/// SHA-256 of a file's bytes — the content equality half of the duplicate
/// probe (size is checked first because it is free).
fn file_sha256(path: &Path) -> anyhow::Result<[u8; 32]> {
    let bytes = fs::read(path).map_err(|e| anyhow!("read {}: {e}", path.display()))?;
    Ok(Sha256::digest(&bytes).into())
}

/// Every file under `root`, as forward-slash `root`-relative paths.
/// Shared with the purge-backup restore-merge (its walk of a backup tree
/// is the same enumeration).
pub(crate) fn collect_tree_files(root: &Path) -> anyhow::Result<Vec<String>> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|e| anyhow!("read {}: {e}", dir.display()))?;
        for ent in entries.flatten() {
            let p = ent.path();
            if p.is_dir() {
                stack.push(p);
            } else {
                let rel = p
                    .strip_prefix(root)
                    .map_err(|e| anyhow!("relativize {}: {e}", p.display()))?
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                out.push(rel);
            }
        }
    }
    out.sort();
    Ok(out)
}

/// The wizard's plan: bucket every file of the stale tree by what execution
/// will do — duplicate (identical content in the destination: delete),
/// superseded (same path, different content: the newer destination copy
/// wins, delete the stale one) or decide (stale-only: the user chooses).
/// Read-only by design — planning must never mutate the game tree.
pub(crate) fn migration_plan_core(
    game_root: &str,
    from_version: &str,
) -> anyhow::Result<MigrationPlan> {
    let (latest, src, dst) = stale_migration_pair(game_root, from_version)?;
    let mut plan = MigrationPlan {
        from_version: from_version.to_string(),
        to_version: latest,
        duplicate: Vec::new(),
        superseded: Vec::new(),
        decide: Vec::new(),
    };
    for rel in collect_tree_files(&src)? {
        if is_migration_bookkeeping(&rel) || ingame_plugin::is_probe_path(&rel) {
            // Bookkeeping never reaches a bucket (deleted outright at
            // execute time) — and neither do the probe's own files: the
            // execute step reinstalls fresh embedded bytes instead, so
            // offering them as keep/ignore decisions would be a lie.
            continue;
        }
        let size = match fs::metadata(src.join(&rel)) {
            Ok(m) => m.len(),
            // Vanished between the walk and the probe — a plan built on a
            // file that no longer exists would offer a no-op decision.
            Err(_) => continue,
        };
        let file = PlanFile {
            path: rel.clone(),
            size,
            identity: None,
        };
        let counterpart = dst.join(&rel);
        let bucket = if counterpart.is_file() {
            let same = fs::metadata(&counterpart).is_ok_and(|m| m.len() == size)
                && matches!(
                    (file_sha256(&counterpart), file_sha256(&src.join(&rel))),
                    (Ok(a), Ok(b)) if a == b
                );
            if same {
                &mut plan.duplicate
            } else {
                &mut plan.superseded
            }
        } else {
            // A stale-only file (or a destination DIRECTORY parked on the
            // same path — the move would fail, so the stale copy must go).
            &mut plan.decide
        };
        bucket.push(file);
    }
    Ok(plan)
}

/// Recursive keep-new move. Same-volume renames per file; directories the
/// move emptied are removed on the way out (post-order), so a fully
/// migrated `res_mods` disappears entirely. Successfully moved files are
/// collected as forward-slash `dst`-relative paths (`moved_rels`) so the
/// caller can fan them out to the pre-release twins.
fn migrate_tree(
    src: &Path,
    dst: &Path,
    prefix: &str,
    moved: &mut usize,
    skipped: &mut usize,
    moved_rels: &mut Vec<String>,
) -> anyhow::Result<()> {
    let Ok(entries) = fs::read_dir(src) else {
        return Ok(());
    };
    for ent in entries.flatten() {
        let s = ent.path();
        let d = dst.join(ent.file_name());
        let name = ent.file_name().to_string_lossy().into_owned();
        if s.is_dir() {
            let child_prefix = format!("{prefix}{name}/");
            migrate_tree(&s, &d, &child_prefix, moved, skipped, moved_rels)?;
            let _ = fs::remove_dir(&s); // succeeds only when empty
            continue;
        }
        // Aslain's manifest is per-install bookkeeping — transplanting it
        // would resurrect rows for files the current tree never got. It
        // dies with the stranded directory instead. wowsp.toml likewise:
        // its surviving content is merged by the caller (captured before
        // this sweep), never transplanted verbatim.
        if name.eq_ignore_ascii_case("installed_mods.xml")
            || name.to_ascii_lowercase().starts_with("wowsp.toml")
        {
            let _ = fs::remove_file(&s);
            *skipped += 1;
            continue;
        }
        // Keep-new: the current tree already has this file — live, as a
        // disabled twin, or as the live counterpart of this stranded twin —
        // so the (older) stranded copy is dropped. Migrating a lone `.bak`
        // next to a live file would silently break later toggles.
        if dest_owns_keep_new(&d) {
            let _ = fs::remove_file(&s);
            *skipped += 1;
            continue;
        }
        if let Some(parent) = d.parent() {
            fs::create_dir_all(parent).map_err(|e| anyhow!("create {}: {e}", parent.display()))?;
        }
        fs::rename(&s, &d).map_err(|e| anyhow!("move {}: {e}", s.display()))?;
        moved_rels.push(format!("{prefix}{name}"));
        *moved += 1;
    }
    Ok(())
}

/// Post-order empty-directory sweep of the migrated stale tree — the file
/// sweep leaves the directory skeleton behind, and only a fully emptied
/// `res_mods` should disappear (leftover files survive).
fn prune_empty_dirs(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for ent in entries.flatten() {
        let p = ent.path();
        if p.is_dir() {
            prune_empty_dirs(&p);
            let _ = fs::remove_dir(&p); // succeeds only when empty
        }
    }
}

/// Wizard execute core: applies the reviewed plan. Everything not in `keep`
/// (duplicates, superseded, dropped decide files, bookkeeping) is deleted
/// from the stale tree; `ignore` files are left exactly where they are —
/// neither moved nor deleted, so the stale bin survives them and the banner
/// keeps counting them until a later migration handles them. Kept files move
/// under the same keep-new rule the blind migration had — re-probed NOW,
/// because the destination may have changed since planning — and anything
/// the current tree already has is dropped instead of overwritten. Ledger
/// records re-point at the new bin.
pub(crate) fn migration_execute_core(
    game_root: &str,
    from_version: &str,
    keep: &[String],
    ignore: &[String],
) -> anyhow::Result<MigrateReport> {
    let (latest, src, dst) = stale_migration_pair(game_root, from_version)?;
    // Captured before the sweep (see migrate_stale_bin_core): wowsp.toml is
    // bookkeeping here, its surviving content is merged after the move.
    let stale_manifest_raw = super::manifest::read_raw(&src);
    let probe = stranded_probe(&src);
    // Same transplant capture as the blind migration's.
    let stale_loader = fs::read(src.join("PnFModsLoader.py")).ok();
    fs::create_dir_all(&dst).map_err(|e| anyhow!("create {}: {e}", dst.display()))?;
    let keep: BTreeSet<String> = keep.iter().map(|k| k.replace('\\', "/")).collect();
    let ignore: BTreeSet<String> = ignore.iter().map(|k| k.replace('\\', "/")).collect();

    let mut moved = 0usize;
    let mut skipped = 0usize;
    let mut ignored = 0usize;
    let mut moved_rels: Vec<String> = Vec::new();
    for rel in collect_tree_files(&src)? {
        let s = src.join(&rel);
        // Bookkeeping dies even when the plan listed it as keepable or
        // ignored — resurrecting it would corrupt the install ledger. The
        // probe's own files die with it: the reinstall below writes fresh
        // embedded bytes, and a stranded (possibly outdated or disabled)
        // copy must never ride the move or be left as an "ignore" resident.
        if is_migration_bookkeeping(&rel) || ingame_plugin::is_probe_path(&rel) {
            let _ = fs::remove_file(&s);
            skipped += 1;
            continue;
        }
        // Ignored: untouched, and NOT counted as cleaned up — the file is
        // still stranded, the stale-bin banner must keep seeing it. Wins
        // over `keep` (the wizard keeps the sets disjoint; belt and braces).
        if ignore.contains(&rel) {
            ignored += 1;
            continue;
        }
        if !keep.contains(&rel) {
            let _ = fs::remove_file(&s);
            skipped += 1;
            continue;
        }
        let d = dst.join(&rel);
        // Keep-new, re-checked at execute time: a destination file (live or
        // as a disabled twin) that appeared since planning must never be
        // overwritten or handed a stranded `.bak` sibling.
        if dest_owns_keep_new(&d) {
            let _ = fs::remove_file(&s);
            skipped += 1;
            tracing::info!(
                path = %rel,
                "destination appeared since planning — stale copy dropped"
            );
            continue;
        }
        if let Some(parent) = d.parent() {
            fs::create_dir_all(parent).map_err(|e| anyhow!("create {}: {e}", parent.display()))?;
        }
        fs::rename(&s, &d).map_err(|e| anyhow!("move {}: {e}", s.display()))?;
        moved_rels.push(rel.clone());
        moved += 1;
    }
    prune_empty_dirs(&src);
    // A fully migrated res_mods disappears entirely (empty-only remove, so
    // leftovers survive when files were kept).
    let _ = fs::remove_dir(&src);
    ensure_loader_marker(&dst, stale_loader.as_deref());
    // Kept files reach the pre-release twins too (see preload_mirror).
    for warning in super::preload_mirror::mirror_written(game_root, &dst, &moved_rels).warnings {
        tracing::warn!("{warning}");
    }
    super::preload_mirror::ensure_loader_markers(game_root);

    let mut ledger = super::mod_catalog::load_ledger();
    if repoint_records(&mut ledger.installs, from_version, &latest, game_root) {
        super::mod_catalog::save_ledger(&ledger)?;
    }
    super::manifest::hub_apply(super::manifest::ManifestOp::MergeAfterMigration {
        stale_raw: stale_manifest_raw,
        to_res_mods: dst.clone(),
        records: ledger.installs.clone(),
        game_root: game_root.to_string(),
        bin_version: latest.clone(),
    });
    let probe_reinstalled =
        probe != StrandedProbe::Absent && reinstall_stranded_probe(game_root, &dst, probe);
    tracing::info!(
        from = %from_version,
        to = %latest,
        moved,
        skipped,
        ignored,
        probe_reinstalled,
        "stale bin migrated (wizard)"
    );
    Ok(MigrateReport {
        from_version: from_version.to_string(),
        to_version: latest,
        moved_files: moved,
        skipped_files: skipped,
        ignored_files: ignored,
        probe_reinstalled,
    })
}

/// Re-point THIS install's records from one bin version to another.
/// Records of other game installs (non-empty `game_root` stamp that does
/// not match) keep their version — the ledger is global, and re-pointing
/// a foreign record would strand it in a version its files do not live
/// in. Returns whether anything changed.
pub(crate) fn repoint_records(
    installs: &mut [ModInstallRecord],
    from: &str,
    to: &str,
    game_root: &str,
) -> bool {
    let mut touched = false;
    for record in installs.iter_mut() {
        if record.bin_version == from
            && (record.game_root.is_empty() || record.game_root == game_root)
        {
            record.bin_version = to.to_string();
            touched = true;
        }
    }
    touched
}

/// Which other installed mods the freshly written PRIVATE files overlap
/// — the design doc's conflict policy made real: later installs win, but
/// the report must say whose files they clobbered (the overwrite itself
/// is already snapshotted, so a later uninstall restores them).
/// Shared-component paths are deliberately EXCLUDED: under the component
/// model a dependent install updating the shared runtime is an expected
/// GENERATION change (later wins, snapshot layered, every consumer keeps
/// working), not a conflict — counting them here flooded every TTaro
/// pack's report with one line per legacy record that inlined the same
/// shared files (observed 2026-11-01: a dozen "overwrites N file(s)"
/// toasts per install, ×3 fan-out clients). The byte-level signal for
/// shared updates lives in the divergence warnings instead.
pub(crate) fn conflict_warnings(
    written: &[String],
    installs: &[ModInstallRecord],
    exclude_id: &str,
    bin_version: &str,
    game_root: &str,
) -> Vec<String> {
    let mut out = Vec::new();
    for record in installs {
        if record.id == exclude_id
            || record.bin_version != bin_version
            || (!record.game_root.is_empty() && record.game_root != game_root)
        {
            continue;
        }
        let hits = written
            .iter()
            .filter(|w| {
                record.files.contains(*w) && !super::mod_catalog::is_shared_component_path(w)
            })
            .count();
        if hits > 0 {
            out.push(format!(
                "overwrites {hits} file(s) also installed by {:?}",
                record.name
            ));
        }
    }
    out
}

// ── Automatic probe strand repair (the new-build watchdog) ──────────────────

/// The watchdog cadence. A pass is a handful of stats per install; the
/// heavier gated path only runs once a strand is actually detected.
const REPAIR_WATCH_TICK: std::time::Duration = std::time::Duration::from_secs(5);

/// After a FAILED repair attempt a root cools down before the next try — a
/// wedged tree (locked file, denied ACL) must not spin a warn line every
/// tick for the rest of the session. Successful repairs need no cooldown:
/// the strand disappears and the assessment goes quiet on its own.
const REPAIR_RETRY_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(60);

/// The user-action ledger under the app data dir: one entry per install
/// carrying the user's LAST word about the probe, so the watchdog can tell
/// a stranded copy apart from a deliberate removal that an older build
/// still remembers.
const PROBE_ACTION_LEDGER_FILE: &str = "probe-repair.json";

/// One probe strand on an install: the build the client loads lacks the
/// probe while an OLDER build still carries one — the shape every client
/// update leaves behind (the new bin build tree starts with a fresh,
/// probe-less res_mods; on Lesta every live-roster surface dies with it).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProbeStrand {
    /// The build the client itself records as live — the pin-aware target
    /// `game_context::latest_bin_dir` resolves and the repair lands in.
    pub target_build: u64,
    /// The target build's res_mods tree — the repair destination.
    pub target_res_mods: PathBuf,
    /// The stranded copy's verdict: a DISABLED copy is restored disabled
    /// (the migration's own rule — a repair must never re-enable a mod the
    /// user turned off).
    pub state: StrandedProbe,
    /// The build whose stranded copy the repair restores from.
    pub from_build: u64,
}

/// Detect a probe strand on one install (read-only, cheap). `None` when the
/// target tree carries the probe, or when no OLDER build carries one.
///
/// The carrier must be strictly OLDER than the target: a NEWER tree with a
/// probe is preload-mirror territory (a staged build the pin has not
/// switched to yet), not a strand — transplanting its copy onto a
/// pinned-back target would install the probe into a tree the user never
/// had it in, and the pin's next advance serves the staged copy anyway.
pub(crate) fn assess_probe_strand(root: &Path) -> Option<ProbeStrand> {
    let dirs = super::super::game_context::numeric_bin_dirs(root);
    if dirs.len() < 2 {
        // A strand needs a stranded copy; with one build there is nothing
        // older to restore from (a launcher that pruned the old tree
        // entirely leaves no evidence either — the ledger's install verdict
        // alone never drives a repair, or a manual cleanup would resurrect).
        return None;
    }
    let (target_build, target_dir) = super::super::game_context::latest_bin_dir(root)?;
    let target_res_mods = target_dir.join("res_mods");
    if stranded_probe(&target_res_mods) != StrandedProbe::Absent {
        return None;
    }
    let (from_build, carrier_dir) = dirs
        .iter()
        .rev()
        .find(|(build, dir)| {
            *build < target_build && stranded_probe(&dir.join("res_mods")) != StrandedProbe::Absent
        })
        .map(|(build, dir)| (*build, dir.clone()))?;
    Some(ProbeStrand {
        target_build,
        target_res_mods,
        state: stranded_probe(&carrier_dir.join("res_mods")),
        from_build,
    })
}

/// The user's last word about the probe on one install.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ProbeUserAction {
    Install,
    Uninstall,
}

/// One ledger entry.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ProbeUserActionRecord {
    pub action: ProbeUserAction,
    /// The install's pin-aware target build at the time of the action.
    pub build: u64,
    /// RFC 3339 stamp (diagnostics only).
    pub at: String,
    /// True when the WATCHDOG wrote the entry — its own repairs re-arm the
    /// install verdict without a user in the loop, so the next rotation
    /// heals too.
    #[serde(default)]
    pub auto: bool,
}

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
struct ProbeActionLedgerFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    installs: std::collections::BTreeMap<String, ProbeUserActionRecord>,
}

/// The ledger entry for one install — `None` when the file or the entry is
/// absent, or the file is unreadable/corrupt. A torn or hand-mangled ledger
/// never blocks the watchdog: the strand evidence on disk stays the real
/// gate, and the entry only ever NARROWS what the watchdog may do.
pub(crate) fn read_probe_user_action(
    ledger_dir: &Path,
    root: &str,
) -> Option<ProbeUserActionRecord> {
    let raw = fs::read_to_string(ledger_dir.join(PROBE_ACTION_LEDGER_FILE)).ok()?;
    match serde_json::from_str::<ProbeActionLedgerFile>(&raw) {
        Ok(ledger) => ledger
            .installs
            .get(&super::super::game_detect::install_path_key(root))
            .cloned(),
        Err(error) => {
            tracing::debug!(%error, "probe action ledger unreadable — treated as absent");
            None
        },
    }
}

/// Record one action (atomic replace; every READABLE previous file's other
/// entries survive — a corrupt previous file starts a fresh ledger by
/// design, since nothing in it can be trusted). Callers treat failures as
/// non-fatal bookkeeping.
pub(crate) fn write_probe_user_action(
    ledger_dir: &Path,
    root: &str,
    action: ProbeUserAction,
    build: u64,
    auto: bool,
) -> anyhow::Result<()> {
    let path = ledger_dir.join(PROBE_ACTION_LEDGER_FILE);
    let mut ledger = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<ProbeActionLedgerFile>(&raw).ok())
        .unwrap_or_default();
    ledger.version = 1;
    ledger.installs.insert(
        super::super::game_detect::install_path_key(root),
        ProbeUserActionRecord {
            action,
            build,
            at: crate::time_fmt::now_utc_rfc3339(),
            auto,
        },
    );
    let json = serde_json::to_string(&ledger)?;
    crate::atomic_file::write(&path, &json).map_err(|e| anyhow!("write {}: {e}", path.display()))
}

/// Repair one strand: reinstall the embedded probe bytes into the target
/// tree (the migration's carry-over path verbatim — a DISABLED strand comes
/// back disabled), then re-arm the ledger's install verdict so the NEXT
/// rotation heals too. Callers hold the mod-hub gate and have verified the
/// game is closed and res_mods is active.
pub(crate) fn repair_probe_strand_core(
    root: &str,
    strand: &ProbeStrand,
    ledger_dir: &Path,
) -> anyhow::Result<bool> {
    let repaired = reinstall_stranded_probe(root, &strand.target_res_mods, strand.state);
    if repaired {
        if let Err(error) = write_probe_user_action(
            ledger_dir,
            root,
            ProbeUserAction::Install,
            strand.target_build,
            true,
        ) {
            tracing::warn!(%error, "probe repair ledger update failed");
        }
        tracing::info!(
            root = %root,
            from_build = strand.from_build,
            to_build = strand.target_build,
            "in-game probe strand repaired after a client build switch"
        );
    }
    Ok(repaired)
}

/// The gated repair the watchdog drives: takes the mod-hub gate (serializing
/// with every user-facing mod operation), re-verifies the game-closed and
/// safe-mode guards under it, re-reads the ledger verdict, and re-assesses
/// the strand — all four can move while the gate was contended. The
/// gate-side verdict re-read is the BINDING one: a user uninstall that
/// queued ahead of the watchdog removes the live probe and writes its
/// Uninstall verdict while we wait, and the freshly missing entry + the
/// stranded older copy would otherwise read as a brand-new strand the
/// repair instantly resurrects (overwriting the verdict with an auto
/// Install — the user's last word erased by the same 5 s tick).
pub(crate) async fn repair_probe_strand(root: &str, ledger_dir: &Path) -> anyhow::Result<bool> {
    let _gate = super::mod_catalog::mod_hub_gate().await;
    ensure_game_closed(root)?;
    ensure_res_mods_active(root)?;
    if read_probe_user_action(ledger_dir, root)
        .is_some_and(|record| record.action == ProbeUserAction::Uninstall)
    {
        return Ok(false);
    }
    let Some(strand) = assess_probe_strand(Path::new(root)) else {
        return Ok(false);
    };
    let repaired = repair_probe_strand_core(root, &strand, ledger_dir)?;
    if !repaired && assess_probe_strand(Path::new(root)).is_some() {
        // The reinstall swallows its own I/O errors and the strand still
        // sits there — surface it as an error so the watchdog's cooldown
        // keeps the warn line out of a hot loop on a wedged tree.
        return Err(anyhow!("probe reinstall did not land; the strand persists"));
    }
    Ok(repaired)
}

/// One watchdog pass over the accepted install set. Read-only until a
/// strand is actually detected.
async fn watch_probe_strands_once(
    cooldowns: &mut std::collections::HashMap<String, std::time::Instant>,
) {
    let Ok(ledger_dir) = crate::paths::data_dir() else {
        // No resolvable data dir — nothing to consult or record; the next
        // pass retries.
        return;
    };
    let roots = probe_watch_roots();
    watch_roots_once(&roots, &ledger_dir, cooldowns).await;
}

/// The testable body of a watchdog pass — roots and ledger injected (the
/// production pass feeds the detected-install scan and the app data dir, so
/// tests drive this against fixture roots and a temp ledger instead).
pub(crate) async fn watch_roots_once(
    roots: &[String],
    ledger_dir: &Path,
    cooldowns: &mut std::collections::HashMap<String, std::time::Instant>,
) {
    for root in roots {
        let key = super::super::game_detect::install_path_key(root);
        if cooldowns
            .get(&key)
            .is_some_and(|until| std::time::Instant::now() < *until)
        {
            continue;
        }
        // Root-scoped closed check first (a DIFFERENT client elsewhere must
        // not block this tree — the same rule the mutating commands apply),
        // then safe mode (writes would strand apart from the quarantined
        // tree), then the user's last word (an uninstall verdict outlives
        // every rotation until the user installs again).
        if super::super::game_context::running_root_matching(root).is_some() {
            continue;
        }
        if safe_mode_active(root) {
            continue;
        }
        if read_probe_user_action(ledger_dir, root)
            .is_some_and(|record| record.action == ProbeUserAction::Uninstall)
        {
            continue;
        }
        if assess_probe_strand(Path::new(root)).is_none() {
            continue;
        }
        match repair_probe_strand(root, ledger_dir).await {
            Ok(true) => {
                cooldowns.remove(&key);
            },
            Ok(false) => {},
            Err(error) => {
                tracing::warn!(
                    root = %root,
                    %error,
                    "probe strand auto-repair failed — cooling down"
                );
                cooldowns.insert(key, std::time::Instant::now() + REPAIR_RETRY_COOLDOWN);
            },
        }
    }
}

/// The roots the watchdog watches — the same accepted set the mutating
/// commands know: every detected install plus the persisted active pick.
/// Deduped by the install identity key, so one folder reaching the scan
/// under several spellings is watched once.
fn probe_watch_roots() -> Vec<String> {
    let mut roots: Vec<String> = super::super::game_context::cached_scan()
        .into_iter()
        .map(|install| install.path)
        .collect();
    if let Some(active) = super::super::game_context::persisted_active_path() {
        roots.push(active);
    }
    roots.sort_by_key(|root| super::super::game_detect::install_path_key(root));
    roots.dedup_by(|a, b| {
        super::super::game_detect::install_path_key(a)
            == super::super::game_detect::install_path_key(b)
    });
    roots
}

/// Record one action against the app data dir — the production seam for the
/// user-facing commands (manual install/uninstall, hub unit uninstall,
/// migration carry-over). Best-effort: failures log and never fail the
/// command they ride.
pub(crate) fn record_probe_user_action(root: &str, action: ProbeUserAction, auto: bool) {
    let Ok(dir) = crate::paths::data_dir() else {
        return;
    };
    record_probe_user_action_in(&dir, root, action, auto);
}

/// The injectable body of record_probe_user_action: the build stamp is the
/// install's current pin-aware target; a failure logs and moves on.
pub(crate) fn record_probe_user_action_in(
    ledger_dir: &Path,
    root: &str,
    action: ProbeUserAction,
    auto: bool,
) {
    let build = super::super::game_context::latest_bin_dir(Path::new(root))
        .map(|(build, _)| build)
        .unwrap_or(0);
    if let Err(error) = write_probe_user_action(ledger_dir, root, action, build, auto) {
        tracing::warn!(%error, "probe action ledger write failed");
    }
}

/// The purge rebuild's probe carry-over (the command-side glue split out for
/// tests): reinstall the stranded copy into the fresh tree and record the
/// install verdict — a purge is a user-driven flow, so the verdict it
/// writes is NOT auto-armed. `Ok(false)` answers both "no strand" and
/// "the reinstall failed" (the latter logged by the reinstall itself); a
/// missed carry-over heals via the strand watchdog within one tick.
pub(crate) fn purge_probe_carry_over_core(root: &str, ledger_dir: &Path) -> anyhow::Result<bool> {
    let Some(strand) = assess_probe_strand(Path::new(root)) else {
        return Ok(false);
    };
    let carried = reinstall_stranded_probe(root, &strand.target_res_mods, strand.state);
    if carried {
        if let Err(error) = write_probe_user_action(
            ledger_dir,
            root,
            ProbeUserAction::Install,
            strand.target_build,
            false,
        ) {
            tracing::warn!(%error, "purge probe carry-over ledger write failed");
        }
    }
    Ok(carried)
}

/// Spawn the probe-strand watchdog: heals the bundled in-game probe onto a
/// freshly rotated client build without a mod-hub visit. A client update
/// swaps the bin build trees and the new res_mods starts empty — without
/// this the probe (and with it the Lesta live-roster surfaces, which have
/// no arena-file fallback) silently dies until the user happens to open the
/// mod hub's stale-bin banner. The first pass runs immediately (the app
/// usually starts AFTER the launcher already rotated the build) and then
/// every REPAIR_WATCH_TICK. Mobile detects no installs, so the loop
/// idles on an empty scan there.
///
/// The ledger only exists from this version on: an uninstall recorded
/// before it (pre-ledger builds) left no marker, so a stranded older-build
/// copy of a deliberately removed probe may be repaired once and show up
/// in the log — removable again like any install.
pub fn spawn_probe_repair_watcher() {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(REPAIR_WATCH_TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut cooldowns: std::collections::HashMap<String, std::time::Instant> =
            std::collections::HashMap::new();
        loop {
            ticker.tick().await;
            watch_probe_strands_once(&mut cooldowns).await;
        }
    });
}
#[cfg(test)]
mod tree_version_tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wowsp_tree_version_{tag}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The risk list is the whole-file shadow class: loose `gui/<file>`
    /// config glue and `gui/fonts/**`. A mod's own fragment tree and art
    /// assets are NOT listed — replacing a texture is the intended use of
    /// this tree, while replacing the client's `uss_settings.xml` outright
    /// is what silently removes UI.
    #[test]
    fn risky_paths_are_the_whole_file_overrides() {
        let dir = tmp("risky");
        let gui = dir.join("gui");
        fs::create_dir_all(gui.join("fonts")).unwrap();
        fs::create_dir_all(gui.join("unbound2/mods")).unwrap();
        fs::write(gui.join("uss_settings.xml"), b"<x/>").unwrap();
        fs::write(gui.join("fontconfig_scaleform.xml"), b"<x/>").unwrap();
        fs::write(gui.join("battle_elements.xml.bak"), b"<x/>").unwrap();
        fs::write(gui.join("ribbons.png"), b"png").unwrap();
        fs::write(gui.join("fonts/Exo2-Bold.ttf"), b"ttf").unwrap();
        fs::write(gui.join("unbound2/mods/Probe.unbound"), b"(def)").unwrap();
        let got = risky_override_paths(&dir);
        assert!(got.contains(&"gui/uss_settings.xml".to_string()), "{got:?}");
        assert!(
            got.contains(&"gui/fontconfig_scaleform.xml".to_string()),
            "{got:?}"
        );
        assert!(
            got.contains(&"gui/fonts/Exo2-Bold.ttf".to_string()),
            "{got:?}"
        );
        // Art and a mod's own fragment tree are not shadows of client glue.
        assert!(!got.contains(&"gui/ribbons.png".to_string()), "{got:?}");
        assert!(!got.iter().any(|p| p.contains("unbound2")), "{got:?}");
        fs::remove_dir_all(&dir).ok();
    }

    /// A tree with no `gui/` at all yields no risk paths (an empty answer
    /// must never be an error: the signal is purely additive).
    #[test]
    fn missing_gui_tree_is_not_an_error() {
        let dir = tmp("nogui");
        assert!(risky_override_paths(&dir).is_empty());
        fs::remove_dir_all(&dir).ok();
    }

    /// End-to-end: a tree stamped for an older client next to a pin that
    /// moved on is exactly the mirror hand-off's end state — the files
    /// FOLLOWED the client (the stamp travelled with them), so the
    /// detection pass adopts the pin's version instead of nagging about a
    /// hand-off it already made (2026-12-07 field report: the 15.11
    /// client flagged "installed for 15.10" forever). The tree on disk is
    /// re-stamped through the manifest hub; nothing else moves.
    #[test]
    fn a_carried_stamp_adopts_the_client_version_on_detection() {
        let root = tmp("stale_signal");
        let bin = root.join("bin/13357822");
        let res_mods = bin.join("res_mods");
        fs::create_dir_all(res_mods.join("gui/fonts")).unwrap();
        fs::write(res_mods.join("gui/uss_settings.xml"), b"<x/>").unwrap();
        fs::write(res_mods.join("gui/fonts/Exo2-Bold.ttf"), b"ttf").unwrap();
        // The client records the CURRENT build it runs from.
        fs::write(
            root.join("preferences.xml"),
            "<preferences><last_server_version>15,10,0,13357822</last_server_version></preferences>",
        )
        .unwrap();
        // The tree was written for the PREVIOUS game version and carried
        // over (the stamp travelled with the mirror).
        super::manifest::stamp_tree(&res_mods, "15.9.0");
        let out = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        // The stamp adopted the pin: fresh, no drift to report.
        assert_eq!(out.tree_game_version.as_deref(), Some("15.10.0"));
        assert_eq!(out.game_version.as_deref(), Some("15.10.0"));
        assert!(!out.stale, "the carried tree follows the client now");
        assert!(out.risky_paths.is_empty());
        // The adoption persisted: a re-read agrees without rewriting.
        let again = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        assert_eq!(again.tree_game_version.as_deref(), Some("15.10.0"));
        assert!(!again.stale);
        fs::remove_dir_all(&root).ok();
    }

    /// A stamp naming a NEWER game version than the pin is never stamped
    /// DOWN — that is a forced-ahead baseline's tree, and the drift is
    /// real (the tree was written for a client this pin does not run).
    /// Detection stays honest through the same command.
    #[test]
    fn a_newer_stamp_is_never_stamped_down() {
        let root = tmp("stamp_down");
        let bin = root.join("bin/13357822");
        let res_mods = bin.join("res_mods");
        fs::create_dir_all(&res_mods).unwrap();
        fs::write(
            root.join("preferences.xml"),
            "<preferences><last_server_version>15,10,0,13357822</last_server_version></preferences>",
        )
        .unwrap();
        super::manifest::stamp_tree(&res_mods, "15.11.0");
        let out = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        assert_eq!(out.tree_game_version.as_deref(), Some("15.11.0"));
        assert_eq!(out.game_version.as_deref(), Some("15.10.0"));
        assert!(
            out.stale,
            "a tree written ahead of the client is a real drift"
        );
        fs::remove_dir_all(&root).ok();
    }

    /// A tree stamped for the version the client actually runs is NOT
    /// stale, and an UNSTAMPED tree is not accused either — absent evidence
    /// must never become a warning (a pre-field tree is not "out of date"
    /// on the strength of a missing field).
    #[test]
    fn matching_or_unstamped_trees_are_not_stale() {
        let root = tmp("fresh_signal");
        let bin = root.join("bin/13357822");
        let res_mods = bin.join("res_mods");
        fs::create_dir_all(&res_mods).unwrap();
        fs::write(
            root.join("preferences.xml"),
            "<preferences><last_server_version>15,10,0,13357822</last_server_version></preferences>",
        )
        .unwrap();
        // Unstamped: no claim either way.
        let out = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        assert_eq!(out.tree_game_version, None);
        assert!(!out.stale);
        assert!(out.risky_paths.is_empty());
        // Stamped for the running client: fresh, and no risk list.
        super::manifest::stamp_tree(&res_mods, "15.10.0");
        let out = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        assert_eq!(out.tree_game_version.as_deref(), Some("15.10.0"));
        assert!(!out.stale);
        assert!(out.risky_paths.is_empty());
        fs::remove_dir_all(&root).ok();
    }

    /// A `.bak`-disabled override is NOT risky: `.xml.bak` does not end in
    /// `.xml`, so the extension test drops it — the correct answer, since a
    /// disabled file shadows nothing. Pinned so a future loosening of the
    /// extension match cannot silently start reporting dead files.
    #[test]
    fn disabled_bak_overrides_are_not_listed() {
        let dir = tmp("bak_risky");
        let gui = dir.join("gui");
        fs::create_dir_all(&gui).unwrap();
        fs::write(gui.join("uss_settings.xml.bak"), b"<x/>").unwrap();
        fs::write(gui.join("fontconfig_scaleform.xml"), b"<x/>").unwrap();
        let got = risky_override_paths(&dir);
        assert!(
            !got.iter().any(|p| p.ends_with(".bak")),
            "a disabled twin shadows nothing: {got:?}"
        );
        // The live sibling is still reported, so the exclusion above is not
        // the whole list going empty by accident.
        assert!(
            got.contains(&"gui/fontconfig_scaleform.xml".to_string()),
            "{got:?}"
        );
        fs::remove_dir_all(&dir).ok();
    }

    /// One-sided evidence is not evidence: a stamp with no client pin, or a
    /// pin with no stamp, must both come back not-stale — and a genuine
    /// disagreement must come back stale. Driven through the COMMAND, so a
    /// change to its comparison actually fails this test.
    #[test]
    fn one_sided_versions_are_never_stale() {
        let root = tmp("one_sided");
        let res_mods = root.join("bin/13357822/res_mods");
        fs::create_dir_all(&res_mods).unwrap();

        // Pin but no stamp.
        fs::write(
            root.join("preferences.xml"),
            "<preferences><last_server_version>15,10,0,13357822</last_server_version></preferences>",
        )
        .unwrap();
        let out = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        assert_eq!(out.tree_game_version, None);
        assert_eq!(out.game_version.as_deref(), Some("15.10.0"));
        assert!(!out.stale, "a missing stamp is not a drift");
        assert!(out.risky_paths.is_empty());

        // Stamp but no pin (a never-launched client: no preferences.xml).
        fs::remove_file(root.join("preferences.xml")).unwrap();
        super::manifest::stamp_tree(&res_mods, "15.10.0");
        let out = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        assert_eq!(out.tree_game_version.as_deref(), Some("15.10.0"));
        assert_eq!(out.game_version, None);
        assert!(!out.stale, "an unknown client version is not a drift");

        // Both known and equal: fresh.
        fs::write(
            root.join("preferences.xml"),
            "<preferences><last_server_version>15,10,0,13357822</last_server_version></preferences>",
        )
        .unwrap();
        let out = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        assert!(!out.stale, "matching versions are not a drift");

        // Both known and different: stale — through the same entry point.
        // A MANUAL baseline is the user's explicit verdict, so the
        // freshness pass stands down and the drift reports as-is (the
        // temp data seam pins this root to a bin it has, keeping the
        // mode off auto; the real settings file is never read).
        let _seat = super::baseline::lock_test_seam();
        let data_dir = std::env::temp_dir().join(format!(
            "wowsp_stale_manual_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&data_dir).unwrap();
        super::baseline::test_data_dir(Some(data_dir.clone()));
        super::baseline::test_set_mode_for_test(
            &root.to_string_lossy(),
            Some("13357822".to_string()),
        );
        super::manifest::stamp_tree(&res_mods, "15.9.0");
        let out = mod_hub_tree_version(root.to_string_lossy().into_owned()).unwrap();
        assert!(out.stale, "a real disagreement must be reported");
        assert_eq!(out.tree_game_version.as_deref(), Some("15.9.0"));
        assert_eq!(out.game_version.as_deref(), Some("15.10.0"));
        super::baseline::test_data_dir(None);
        let _ = fs::remove_dir_all(&data_dir);
        fs::remove_dir_all(&root).ok();
    }
}
