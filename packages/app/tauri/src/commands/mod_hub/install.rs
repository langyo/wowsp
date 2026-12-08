use anyhow::anyhow;
use wowsp_tauri_shared::CommandResult;

use super::classify::sanitize_dir_name;
use super::stale_migration::conflict_warnings;
use super::*;

// ── Install ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn mod_hub_install(
    window: tauri::Window,
    source_root: String,
    game_root: String,
) -> CommandResult<InstallReport> {
    crate::commands::ensure_main_window_label(window.label())?;
    // Same gate as the catalog install: the plan's file copies must not
    // interleave with another install's res_mods writes or a `.bak` rename sweep.
    let _gate = super::mod_catalog::mod_hub_gate().await;
    ensure_game_closed(&game_root)?;
    ensure_res_mods_active(&game_root)?;
    // Audit H-3 closure: the source must be a folder the native picker
    // handed out this session — a webview-named path (its own appdata
    // stash, a temp dir it wrote via appdata_write) used to be enough to
    // plant files into res_mods.
    super::pick_source::ensure_source_granted(&source_root)?;
    let src = PathBuf::from(&source_root);
    if !src.is_dir() {
        return Err(anyhow!("package not found: {}", src.display()).into());
    }
    // Audit H-3 closure: derive the plan HERE. The webview's copy was
    // display-only echo — trusting it let a compromised webview install
    // files the user never previewed. The classifier is the same one the
    // preview and the catalog pipeline run, so what the user saw is what
    // this walk finds. The install copy re-checks every entry without
    // following links (`ensure_plain_source_entry`): a symlink or junction
    // anywhere in the picked tree aborts the install instead of pulling in
    // files from outside it.
    let plan = classify_package(&src)?;
    // Validate BEFORE any rewind happens: an invalid plan must not uninstall
    // the previous version only to fail afterwards.
    validate_plan(&plan)?;
    let done = tauri::async_runtime::spawn_blocking(move || {
        install_local_package(&src, &game_root, &plan, "local")
    })
    .await
    .map_err(|e| anyhow!("install task: {e}"))??;
    tracing::info!(
        name = %done.applied.report.name,
        files = done.applied.written.len(),
        restore = ?done.applied.restore_dir,
        "mod_hub_install recorded in ledger"
    );
    Ok(done.applied.report)
}

/// What a landed local install produced: the applied plan plus the ledger
/// record it committed. The record's id is also the beautify layer id the
/// adopt hook used, which is what the custom import reports back.
pub(crate) struct LocalInstall {
    pub applied: PlanApply,
    pub record: ModInstallRecord,
}

/// The local-install pipeline: rewind a same-named record, apply the plan
/// through the journaled installer, keep newer owners' snapshots in step,
/// commit the ledger record (with its shared-component split) and the
/// wowsp.toml row, adopt the payload into the layer stack, then persist the
/// ledger.
///
/// Shared by the folder install (`mod_hub_install`) and the custom import
/// (`super::custom_import`), which differ only in how their source tree was
/// assembled and in the ledger `category` they record.
pub(crate) fn install_local_package(
    src: &Path,
    game_root: &str,
    plan: &PackagePlan,
    category: &str,
) -> anyhow::Result<LocalInstall> {
    let mut ledger = super::mod_catalog::load_ledger();
    // Set inside the install arm: the record the closure committed.
    let mut installed_record: Option<ModInstallRecord> = None;
    let outcome = (|| -> anyhow::Result<PlanApply> {
        // Reinstalling a same-named mod must first rewind its previous
        // record: files the old version shipped would linger under the new
        // one, and chained snapshots used to make a later uninstall restore
        // the previous MOD's files instead of the vanilla original. This is
        // the reinstall-mode rewind: a file another record on the same root
        // and bin owns is left to that owner instead of failing the install
        // (same-family mods legitimately share support-package files).
        let mut failure = None;
        // Same plan name on THIS install only — a same-named record of
        // another game install is not ours to rewind, and the scoped
        // uninstall would fail the whole install for nothing.
        let old: Vec<String> = ledger
            .installs
            .iter()
            .filter(|r| {
                r.name.eq_ignore_ascii_case(&plan.name)
                    && (r.game_root.is_empty() || r.game_root == game_root)
            })
            .map(|r| r.id.clone())
            .collect();
        // The same-named records captured whole, before the rewind drops
        // them: a local update that DROPS a component must not strand it
        // (the dropped-roots cleanup below diffs their consumed component
        // roots against the replacement's).
        let previous: Vec<ModInstallRecord> = ledger
            .installs
            .iter()
            .filter(|r| old.contains(&r.id))
            .cloned()
            .collect();
        // Owners recorded AFTER the rewound one: their snapshots of shared
        // files may hold the bytes this install replaces, so they must follow
        // the new bytes (see refresh_newer_snapshots). Captured before the
        // rewind drops these records.
        let rewound_ids: Vec<&str> = old.iter().map(|id| id.as_str()).collect();
        let newer_owners =
            super::mod_catalog::newer_owner_records(&ledger.installs, &rewound_ids, game_root);
        for id in old {
            if let Err(e) =
                super::mod_catalog::rewind_for_reinstall(&mut ledger.installs, &id, game_root)
            {
                failure = Some(e);
                break;
            }
        }
        match failure {
            Some(e) => Err(e),
            None => match install_plan(src, game_root, plan) {
                // Local installs are ledger-recorded too, so their uninstall
                // restores whatever vanilla files they overwrote — unrecorded
                // local installs used to leave overwritten originals
                // unrestorable.
                Ok(mut applied) => {
                    // A local reinstall overwrites the same shared files a
                    // catalog one does: keep the newer owners' snapshots in
                    // sync (best effort, never fails the install).
                    let refreshed = super::mod_catalog::refresh_newer_snapshots(
                        game_root,
                        &applied.report.bin_version,
                        &applied.written,
                        &newer_owners,
                    );
                    // Refreshed layers now hold the bytes this install just
                    // wrote — keep the owners' stored layer hashes in step
                    // (same best-effort rule as the refresh itself).
                    if let Some(written_hashes) = applied.hashes.as_ref() {
                        super::mod_catalog::sync_snapshot_hashes(
                            &mut ledger.installs,
                            &refreshed,
                            written_hashes,
                        );
                    }
                    let record = local_record(&applied, plan, game_root, category);
                    let id = record.id.clone();
                    // Say whose files this install clobbered (the journal
                    // already snapshotted them), and the same shared-file
                    // handoff signal as the catalog install: bytes that
                    // diverge from what another live record stored warn
                    // through the report (advisory only — see
                    // shared_divergence_warnings). Both read the ledger
                    // BEFORE the split commit: the previous generation's
                    // shared records still own the shared files, so the
                    // mixed-version signal names them — a record the commit
                    // is about to create would trivially match itself.
                    let conflicts = conflict_warnings(
                        &applied.written,
                        &ledger.installs,
                        &id,
                        &applied.report.bin_version,
                        game_root,
                    );
                    applied.report.conflicts = conflicts.clone();
                    applied.report.warnings.extend(conflicts);
                    if let Some(written_hashes) = applied.hashes.as_ref() {
                        applied.report.warnings.extend(
                            super::mod_catalog::shared_divergence_warnings(
                                &ledger.installs,
                                &id,
                                game_root,
                                &applied.report.bin_version,
                                written_hashes,
                            ),
                        );
                    }
                    // Same shared-component split as a catalog install: the
                    // record commits with private files only plus
                    // `shared_roots` edges, and per-component `shared.*`
                    // records take the component files and their layers. A
                    // failure here hands the (partially rewound) ledger to
                    // the outer error path, which persists it.
                    let record = super::mod_catalog::commit_pack_record(
                        &mut ledger.installs,
                        record,
                        game_root,
                    )?;
                    // An update that DROPPED a component must not strand it
                    // (same last-consumer cleanup as the catalog flow):
                    // roots the rewound records consumed that this install
                    // no longer declares lose their component record once
                    // no consumer remains.
                    super::mod_catalog::drop_removed_shared_roots(
                        &mut ledger.installs,
                        &previous,
                        &record.shared_roots,
                        game_root,
                    )?;
                    // Local installs speak the same wowsp.toml contract as
                    // catalog ones — the manifest row is the shared half of
                    // this record (per-component `shared.*` records carry
                    // no row: they never pair with a catalog entry).
                    super::manifest::hub_apply(super::manifest::ManifestOp::UpsertManaged {
                        res_mods: super::manifest::res_mods_of(
                            game_root,
                            &applied.report.bin_version,
                        ),
                        id,
                        entry: super::manifest::WowspManifest::entry_from_record(&record),
                    });
                    super::layer::adopt_install(game_root, &record);
                    installed_record = Some(record.clone());
                    Ok(applied)
                },
                Err(e) => Err(e),
            },
        }
    })();
    match outcome {
        Ok(applied) => {
            super::mod_catalog::save_ledger(&ledger)?;
            let record = installed_record
                .ok_or_else(|| anyhow!("the install pipeline committed no ledger record"))?;
            Ok(LocalInstall { applied, record })
        },
        Err(e) => {
            // The rewind already changed the ledger even though the install
            // failed — persist it so the on-disk ledger does not describe
            // files that are already gone.
            if let Err(se) = super::mod_catalog::save_ledger(&ledger) {
                tracing::warn!(error = %se, "ledger save failed after failed install");
            }
            Err(e)
        },
    }
}

/// Ledger record for a local install (folder or custom import). `category`
/// is the caller's kind: `local` for a plain folder, or the custom import's
/// `video` / `voice` / `texture` (its misc kind stays `local`).
pub(crate) fn local_record(
    applied: &PlanApply,
    plan: &PackagePlan,
    game_root: &str,
    category: &str,
) -> ModInstallRecord {
    ModInstallRecord {
        id: format!(
            "local-{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            sanitize_dir_name(&plan.name)
        ),
        name: plan.name.clone(),
        version: String::new(),
        category: category.to_string(),
        source: "local".into(),
        preset: None,
        discussion: None,
        bin_version: applied.report.bin_version.clone(),
        installed_at: crate::time_fmt::now_utc_rfc3339(),
        files: applied.written.clone(),
        restore_dir: applied
            .restore_dir
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        game_root: game_root.to_string(),
        hashes: applied.hashes.clone(),
        snapshot_hashes: applied.snapshot_hashes.clone(),
        shared_roots: Vec::new(),
    }
}

/// Core installer shared by the local-folder command and the online catalog:
/// applies `plan` for `game_root`, recording every written file (res_mods-
/// relative) and snapshotting overwritten originals for later restore. Every
/// write goes through the journal — temp+rename into place, mandatory
/// pre-overwrite snapshots, full rollback on any failure — so a broken
/// install never leaves a half-copied mod in the game tree. Source entries
/// are inspected without following links (`ensure_plain_source_entry`), so a
/// symlink/reparse point in the package aborts instead of being copied.
pub(crate) fn install_plan(
    src: &Path,
    game_root: &str,
    plan: &PackagePlan,
) -> anyhow::Result<PlanApply> {
    install_plan_inner(src, game_root, plan, &[])
}

/// [`install_plan`] plus loose game-root payloads (catalog packs shipping a
/// DLL next to their `res_mods/` tree) — journaled in the same transaction,
/// so a failure rolls the game-root copies back with everything else.
pub(crate) fn install_plan_with_loose(
    src: &Path,
    game_root: &str,
    plan: &PackagePlan,
    loose: &[PathBuf],
) -> anyhow::Result<PlanApply> {
    install_plan_inner(src, game_root, plan, loose)
}

fn install_plan_inner(
    src: &Path,
    game_root: &str,
    plan: &PackagePlan,
    loose: &[PathBuf],
) -> anyhow::Result<PlanApply> {
    validate_plan(plan)?;
    if !src.is_dir() {
        return Err(anyhow!("package not found: {}", src.display()));
    }
    let (bin_version, ver_dir) = managed_bin_version(game_root)
        .ok_or_else(|| anyhow!("no numeric bin/<version> under {game_root}/bin"))?;
    let res_mods = ver_dir.join("res_mods");

    // Created up front: snapshots are mandatory before any overwrite, so the
    // restore dir must exist before the first file moves.
    let restore_dir = restore_root().join(format!(
        "{}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
        sanitize_dir_name(&plan.name)
    ));
    fs::create_dir_all(&restore_dir).map_err(|e| anyhow!("create restore dir: {e}"))?;

    let mut journal = InstallJournal {
        res_mods: res_mods.clone(),
        game_root: PathBuf::from(game_root),
        restore_dir: restore_dir.clone(),
        actions: Vec::new(),
        placed: std::collections::HashSet::new(),
        written: Vec::new(),
    };
    let mut warnings = plan.warnings.clone();
    // Junk files (pack screenshots, Explorer metadata — see [`junk`]) are
    // skipped by the copy and reported: the user should know the pack shipped
    // promo material that did not land in the game tree.
    let mut pruned = 0usize;
    let wrote = {
        let mut wrote = 0usize;
        let mut touched_pnf = false;
        let outcome = (|| -> anyhow::Result<()> {
            for entry in &plan.entries {
                let from = if entry.from_rel == "." {
                    src.to_path_buf()
                } else {
                    src.join(&entry.from_rel)
                };
                let to = res_mods.join(&entry.to_rel);
                let copied = copy_tree(&from, &to, &mut journal)?;
                wrote += copied.written;
                pruned += copied.pruned;
                if entry.from_rel.eq_ignore_ascii_case("PnFMods") {
                    touched_pnf = true;
                }
            }
            // PNF skin installs must leave the 0-byte loader marker behind.
            if touched_pnf {
                let loader = res_mods.join("PnFModsLoader.py");
                if !loader.is_file() {
                    journal.place_empty(&loader, Place::ResMods)?;
                    if !warnings.iter().any(|w| w.contains("PnFModsLoader")) {
                        warnings.push("created missing PnFModsLoader.py".into());
                    }
                }
            }
            // Loose game-root payloads: same journal, same rollback.
            for path in loose {
                let name = path
                    .file_name()
                    .ok_or_else(|| anyhow!("{} has no file name", path.display()))?;
                ensure_plain_source_entry(path)?;
                journal.place(path, &Path::new(game_root).join(name), Place::GameRoot)?;
                wrote += 1;
            }
            Ok(())
        })();
        match outcome {
            Ok(()) => wrote,
            Err(e) => {
                // Put everything back before reporting the failure.
                return match journal.rollback() {
                    Ok(()) => {
                        let _ = fs::remove_dir_all(&restore_dir);
                        Err(e)
                    },
                    Err(rb) => Err(anyhow!(
                        "{e} (rollback incomplete: {rb}; snapshots kept in {})",
                        restore_dir.display()
                    )),
                };
            },
        }
    };
    let mut written = journal.written;

    // An untouched restore dir means nothing was overwritten — drop it so
    // uninstall does not chase ghosts.
    let restore_dir = if restore_root_has_files(&restore_dir) {
        Some(restore_dir)
    } else {
        fs::remove_dir(&restore_dir).ok();
        None
    };
    written.sort();
    // Shared-component content hashes for the ledger record: computed from
    // the live bytes the journal just placed (advisory handoff metadata,
    // capped per file — see `mod_catalog::shared_file_hashes`).
    let hashes = super::mod_catalog::shared_file_hashes(game_root, &bin_version, &written);
    // Capture-time hashes of the restore LAYERS the journal took (the
    // pre-overwrite bytes an uninstall will put back) — a separate map the
    // restore verification runs against, never the written-bytes map
    // (see `mod_catalog::snapshot_layer_hashes`).
    let snapshot_hashes = restore_dir
        .as_ref()
        .and_then(|dir| super::mod_catalog::snapshot_layer_hashes(&written, dir));
    // Unified install: the pre-release twins receive the same files (see
    // preload_mirror) — best effort, surfacing as install warnings and the
    // report's positive mirrored-bins note. The loader marker rides along
    // when PnF content was written and the live tree has one, so a twin's
    // marker is a real copy (a failed copy demotes the twin to a warning)
    // rather than the silent 0-byte backstop below.
    let mut mirror_rels = written.clone();
    if written.iter().any(|w| w.starts_with("PnFMods/"))
        && res_mods.join("PnFModsLoader.py").is_file()
    {
        mirror_rels.push("PnFModsLoader.py".to_string());
    }
    let mirror = super::preload_mirror::mirror_written(game_root, &res_mods, &mirror_rels);
    warnings.extend(mirror.warnings);
    let mirrored_bins = mirror.synced_bins;
    super::preload_mirror::ensure_loader_markers(game_root);
    tracing::info!(name = %plan.name, wrote, "install_plan done");
    Ok(PlanApply {
        report: InstallReport {
            name: plan.name.clone(),
            bin_version,
            wrote_files: wrote,
            warnings,
            conflicts: Vec::new(),
            mirrored_bins,
            skipped: None,
            skipped_kind: None,
            pruned_files: pruned,
        },
        written,
        restore_dir,
        hashes,
        snapshot_hashes,
    })
}

/// Plan paths arrive from the frontend or the catalog pipeline — validate
/// before anything touches the disk: relative only, no `..`, no drive
/// letters, no backslashes. `from_rel` may be `.` (the bare-voice wrapper
/// maps the package root itself); `to_rel` must name a concrete destination
/// under res_mods.
pub(crate) fn validate_plan(plan: &PackagePlan) -> anyhow::Result<()> {
    if plan.entries.is_empty() {
        return Err(anyhow!("plan has no entries"));
    }
    for entry in &plan.entries {
        check_plan_rel(&entry.from_rel, "fromRel", true)?;
        check_plan_rel(&entry.to_rel, "toRel", false)?;
    }
    Ok(())
}

pub(crate) fn check_plan_rel(rel: &str, field: &str, allow_dot: bool) -> anyhow::Result<()> {
    use std::path::Component;
    if rel.is_empty() || rel.contains('\\') || rel.contains(':') || Path::new(rel).is_absolute() {
        return Err(anyhow!("invalid {field} in plan: {rel:?}"));
    }
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(_) => {},
            Component::CurDir if allow_dot => {},
            _ => return Err(anyhow!("invalid {field} in plan: {rel:?}")),
        }
    }
    Ok(())
}

fn restore_root_has_files(dir: &Path) -> bool {
    fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_some())
}

/// `<data>/mods/restore/` — pre-overwrite snapshots, keyed by ts + mod name.
pub(crate) fn restore_root() -> PathBuf {
    // Test seam: unit tests redirect the snapshot root into their own tmp
    // dir — otherwise they write into (and their cleanup wipes) the user's
    // REAL restore dir, and parallel tests race each other's snapshots.
    #[cfg(test)]
    if let Some(dir) = TEST_RESTORE_ROOT.with(|slot| slot.borrow().clone()) {
        fs::create_dir_all(&dir).ok();
        return dir;
    }
    let base = crate::paths::ensure_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("mods")
        .join("restore");
    fs::create_dir_all(&base).ok();
    base
}

#[cfg(test)]
thread_local! {
    static TEST_RESTORE_ROOT: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// Point [`restore_root`] at a test-owned directory for the rest of the
/// current thread; dropping the guard restores the real path.
#[cfg(test)]
pub(crate) struct RestoreRootGuard(());

#[cfg(test)]
impl Drop for RestoreRootGuard {
    fn drop(&mut self) {
        TEST_RESTORE_ROOT.with(|slot| *slot.borrow_mut() = None);
    }
}

#[cfg(test)]
pub(crate) fn test_restore_root_in(dir: &Path) -> RestoreRootGuard {
    TEST_RESTORE_ROOT.with(|slot| *slot.borrow_mut() = Some(dir.to_path_buf()));
    RestoreRootGuard(())
}
