//! The resource registry — one declarative row per runtime-managed
//! resource, plus the aggregated status walk.
//!
//! WHAT THIS IS
//! ============
//! Every byte the app downloads or manages at runtime used to be described
//! only by its owning module's constants: the data pack's dataset names and
//! caps in `data_pack.rs`, the resource pack's archive/stamp names in
//! `model_pack.rs`, the mod catalog's channel in `mod_catalog`. This
//! module is the single table that names them all — channel, trigger,
//! progress bus, digest channel — so "what does the app download, when, and
//! where does it land" has ONE answer in the tree (mirrored as a doc page,
//! docs/en/designs/resources.md).
//!
//! WHAT THIS IS NOT
//! ================
//! No behavior lives here. The rows are documentation the compiler keeps
//! honest: `resources_status()` walks them and reports each resource's
//! on-disk state (version/sha stamp, size, present) in one IPC call, which
//! the Settings → resources inventory renders. The owning modules keep
//! their download/verify/install logic untouched — including the app
//! updater, whose channel is deliberately FROZEN for compatibility (old
//! clients must reach new versions through it; resources may reformat
//! freely because they only ever ship to current clients).
//!
//! ROW VOCABULARY
//! ==============
//! kind:      update | pack | dataset | index | cache | bundled
//! channel:   the pairing relay's signed digest channel ("" = none)
//! trigger:   user | boot | on-demand | passive | pairing | static | manual
//! progress:  the unified download-progress kind ("" = silent/no UI)
//! root:      cache (%LOCALAPPDATA%) | data (%APPDATA%) | bundled | ""
//!
//! UNIFIED STATE LAYER
//! ===================
//! Each row may carry a state file at `<data>/resources/<id>.json`
//! ({schema, sha256, version, installedAt, checkedAt}) — ONE schema across
//! every resource, whatever its owner's internal stamp looks like. The
//! owner stamps (the res pack's tree hash, the datasets' sidecars, the
//! gameparams build marker) remain the CONTENT truth this walk reads; the
//! state file is the freshness ledger: when the content landed here
//! (installedAt, backfilled from the owner stamp on first sight) and when
//! this app last checked it (checkedAt, set by refresh_resources).
//!
//! THE REFRESH ENTRY
//! =================
//! `refresh_resources(ids?)` is the one IPC that re-checks every
//! refreshable row: the data-pack lane (both datasets, same single-flight
//! boot path) and the res-pack manifest check. Unknown ids are ignored;
//! a lane's failure is logged and reported by absence from the returned
//! list, never failing the whole call.
#![allow(dead_code)] // registry fields are documentation; readers may not use all

use anyhow::anyhow;
use serde::Serialize;
use std::fs;
use std::path::Path;

use wowsp_tauri_shared::CommandResult;

use super::model_pack::dir_size;

// ── the registry ─────────────────────────────────────────────────────────

/// One declarative row: WHAT the resource is and HOW it reaches the
/// machine. Static by design — the state (version, size) is read at
/// status-walk time, never stored here.
pub(crate) struct ResourceSpec {
    /// Stable id, also the webui row key ("res-pack", "data-ship-gameparams").
    pub id: &'static str,
    /// update | pack | dataset | index | cache | bundled.
    pub kind: &'static str,
    /// Signed digest channel on the pairing relay ("" when none).
    pub channel: &'static str,
    /// user | boot | on-demand | passive | pairing | static | manual.
    pub trigger: &'static str,
    /// Download-progress bus kind ("" = silent).
    pub progress: &'static str,
}

/// The registry, in display order. Keep in lock-step with
/// docs/en/designs/resources.md and the status walk below.
pub(crate) const REGISTRY: &[ResourceSpec] = &[
    // The updater's channel is frozen for old-client compatibility: this
    // row documents it; no manifest/stamp of it is ever reformatted here.
    ResourceSpec {
        id: "app-update",
        kind: "update",
        channel: "app",
        trigger: "user",
        progress: "update",
    },
    ResourceSpec {
        id: "res-pack",
        kind: "pack",
        channel: "res",
        trigger: "user",
        progress: "res-pack",
    },
    ResourceSpec {
        id: "data-kit",
        kind: "dataset",
        channel: "data",
        trigger: "boot",
        progress: "",
    },
    ResourceSpec {
        id: "data-ship-gameparams",
        kind: "dataset",
        channel: "data",
        trigger: "boot",
        progress: "",
    },
    ResourceSpec {
        id: "mod-catalog",
        kind: "index",
        channel: "mod-hub",
        trigger: "on-demand",
        progress: "",
    },
    ResourceSpec {
        id: "cache-image-cache",
        kind: "cache",
        channel: "",
        trigger: "passive",
        progress: "",
    },
    ResourceSpec {
        id: "cache-gameparams",
        kind: "cache",
        channel: "",
        trigger: "pairing",
        progress: "",
    },
    ResourceSpec {
        id: "cache-encyclopedia",
        kind: "cache",
        channel: "",
        trigger: "passive",
        progress: "",
    },
    ResourceSpec {
        id: "cache-community",
        kind: "cache",
        channel: "",
        trigger: "passive",
        progress: "",
    },
    // The Hugging Face published decision models. The row is the settings
    // inventory's view of the ai channel; downloads stay behind the card
    // (and behind the ai feature, which the portable build lacks).
    ResourceSpec {
        id: "decisions-pack",
        kind: "pack",
        channel: "ai",
        trigger: "boot",
        progress: "ai-models",
    },
    ResourceSpec {
        id: "bundled-lesta",
        kind: "bundled",
        channel: "",
        trigger: "static",
        progress: "",
    },
];

// ── the unified state layer ───────────────────────────────────────────────

/// The freshness ledger entry at `<data>/resources/<id>.json`. One schema
/// for every row; the OWNER stamps stay the content truth (the walk reads
/// them), this file only records when that content landed/was checked here.
#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResourceStateFile {
    schema: u32,
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    /// When this content landed on this machine (approximate for pre-state
    /// installs: the first walk that saw the owner stamp recorded it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    installed_at: Option<String>,
    /// When refresh_resources last checked this row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checked_at: Option<String>,
}

/// The rows that HAVE an owner stamp worth projecting: the walk backfills
/// their state file on first sight; the refresh command re-records them.
const STAMPED_ROWS: &[&str] = &[
    "res-pack",
    "data-kit",
    "data-ship-gameparams",
    "decisions-pack",
];

fn state_path(data: &Path, id: &str) -> std::path::PathBuf {
    data.join("resources").join(format!("{id}.json"))
}

fn read_state(data: &Path, id: &str) -> Option<ResourceStateFile> {
    read_json(&state_path(data, id))
        .and_then(|v| serde_json::from_value::<ResourceStateFile>(v).ok())
        .filter(|s| s.id == id)
}

fn now_rfc3339() -> String {
    // Millisecond precision: consecutive installs within one second must
    // still compare distinct (the ledger's content-moved re-stamp relies
    // on it).
    crate::time_fmt::now_utc_rfc3339_millis()
}

/// Record one row's ledger entry from a command that owns the content
/// truth (the ai channel's install pass). Best-effort, like the walk.
pub(crate) fn record_ledger_external(
    id: &str,
    sha256: Option<String>,
    version: Option<String>,
    mark_checked: bool,
) {
    let Ok(data) = super::appdata::appdata_dir_path() else {
        return;
    };
    record_state_in(&data, id, sha256, version, mark_checked);
}

/// Record/merge one row's ledger entry. Best-effort: a failed write only
/// costs the timestamps (the walk's content probe never touches this).
fn record_state_in(
    data: &Path,
    id: &str,
    sha256: Option<String>,
    version: Option<String>,
    mark_checked: bool,
) {
    let mut state = read_state(data, id).unwrap_or_default();
    let fresh = state.installed_at.is_none() && (sha256.is_some() || version.is_some());
    if fresh {
        state.installed_at = Some(now_rfc3339());
    }
    if state.sha256 != sha256 && sha256.is_some() {
        // Content moved since the last ledger entry: this IS a new install.
        state.installed_at = Some(now_rfc3339());
    }
    state.schema = 1;
    state.id = id.to_string();
    state.sha256 = sha256.or(state.sha256);
    state.version = version.or(state.version);
    if mark_checked {
        state.checked_at = Some(now_rfc3339());
    }
    let body = match serde_json::to_string(&state) {
        Ok(body) => body,
        Err(e) => {
            tracing::warn!("resource state serialize {id}: {e}");
            return;
        },
    };
    if let Err(e) = super::appdata::write_json_in(data, &format!("resources/{id}.json"), &body) {
        tracing::warn!("resource state write {id}: {e}");
    }
}

// ── the status row (spec + on-disk state) ────────────────────────────────

/// One registry row joined with its current on-disk state. Serialized
/// camelCase for the webui.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceStatusRow {
    pub id: String,
    pub kind: String,
    pub channel: String,
    pub trigger: String,
    pub progress: String,
    /// Something is installed/cached for this row.
    pub present: bool,
    /// The resource's own version vocabulary: pack timestamps, dataset
    /// publish stamps, cache build numbers.
    pub version: Option<String>,
    /// Content hash when the resource is content-addressed.
    pub sha256: Option<String>,
    /// On-disk bytes when a size is meaningful (0 = not measured).
    pub size_bytes: u64,
    /// cache | data | bundled | "" — which root the resource lives under.
    pub root: String,
    /// When this content landed here (unified state ledger; None for
    /// rows without an installed payload).
    pub installed_at: Option<String>,
    /// When refresh_resources last checked this row.
    pub checked_at: Option<String>,
}

/// The aggregated status walk: one row per REGISTRY entry, state read from
/// disk on the blocking pool (dir walks can take seconds on big packs).
#[tauri::command]
pub async fn resources_status() -> CommandResult<Vec<ResourceStatusRow>> {
    let data = super::appdata::appdata_dir_path()?;
    let cache = crate::paths::ensure_cache_dir()?;
    let rows = tokio::task::spawn_blocking(move || status_in(&data, &cache))
        .await
        .map_err(|e| anyhow!("resource status task: {e}"))?;
    Ok(rows)
}

/// The walk against explicit roots (tests inject temp dirs). A row whose
/// state cannot be read still reports — present=false — because the
/// registry itself is the deliverable, not the fs probe.
fn status_in(data: &Path, cache: &Path) -> Vec<ResourceStatusRow> {
    REGISTRY
        .iter()
        .map(|spec| {
            let state = probe(spec.id, data, cache);
            // Stamped rows get their ledger entry backfilled on first sight
            // (installedAt) and their timestamps surfaced; the content
            // fields stay owned by the probe above.
            let ledger = if STAMPED_ROWS.contains(&spec.id) {
                let has_content = state.sha256.is_some() || state.version.is_some();
                if has_content && read_state(data, spec.id).is_none() {
                    record_state_in(
                        data,
                        spec.id,
                        state.sha256.clone(),
                        state.version.clone(),
                        false,
                    );
                }
                read_state(data, spec.id)
            } else {
                None
            };
            ResourceStatusRow {
                id: spec.id.to_string(),
                kind: spec.kind.to_string(),
                channel: spec.channel.to_string(),
                trigger: spec.trigger.to_string(),
                progress: spec.progress.to_string(),
                present: state.present,
                version: state.version,
                sha256: state.sha256,
                size_bytes: state.size_bytes,
                root: state.root,
                installed_at: ledger.as_ref().and_then(|l| l.installed_at.clone()),
                checked_at: ledger.as_ref().and_then(|l| l.checked_at.clone()),
            }
        })
        .collect()
}

/// Read one row's on-disk state by id. Every read is best-effort: missing
/// files mean "not installed yet", never an error.
fn probe(id: &str, data: &Path, cache: &Path) -> Probe {
    match id {
        "app-update" => Probe {
            present: true,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            ..Probe::default()
        },
        "res-pack" => {
            // The pack's stamp ({treeSha256, version}); size over its three
            // sub-directories, while presence stays keyed on `models/` alone
            // (matching `get_res_status` — an insights-only tree is not a pack).
            let stamp: Option<serde_json::Value> = read_json(&cache.join(".res-version.json"));
            let models_size = dir_size(&cache.join("models"));
            let size: u64 = models_size
                + ["dogtags", "insights"]
                    .iter()
                    .map(|d| dir_size(&cache.join(d)))
                    .sum::<u64>();
            Probe {
                present: models_size > 0,
                version: stamp
                    .as_ref()
                    .and_then(|v| v["version"].as_str().map(String::from)),
                sha256: stamp
                    .as_ref()
                    .and_then(|v| v["treeSha256"].as_str().map(String::from)),
                size_bytes: size,
                root: "cache".into(),
            }
        },
        "data-kit" => dataset_probe(data, "ship-consumable-kit.json"),
        "data-ship-gameparams" => dataset_probe(data, "ship-gameparams.zip"),
        "mod-catalog" => Probe {
            // The catalog is a TTL-cached index refreshed on view load and
            // forced by the settings pane's own check (the shell's refresh
            // plan does not carry this lane); the game-data row shows its
            // fetch stamp. Registry row only.
            present: true,
            ..Probe::default()
        },
        "cache-image-cache" => cache_probe(&cache.join("image-cache")).root("cache"),
        "cache-gameparams" => {
            let dir = data.join("gameparams");
            let build = fs::read_to_string(dir.join("source-build.txt"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Probe {
                present: dir.is_dir(),
                version: build,
                size_bytes: dir_size(&dir),
                root: "data".into(),
                ..Probe::default()
            }
        },
        "cache-encyclopedia" => cache_probe(&data.join("encyclopedia")).root("data"),
        "cache-community" => cache_probe(&data.join("community")).root("data"),
        "decisions-pack" => {
            // The ai channel's stamp ({seq, version, revision, treeSha256});
            // content truth stays the on-disk tree, the ledger records when.
            let dir = cache.join("decisions");
            let stamp = read_json(&cache.join(".ai-version.json"));
            let size = dir_size(&dir);
            Probe {
                present: size > 0,
                version: stamp
                    .as_ref()
                    .and_then(|v| v["version"].as_str().map(String::from)),
                sha256: stamp
                    .as_ref()
                    .and_then(|v| v["treeSha256"].as_str().map(String::from)),
                size_bytes: size,
                root: "cache".into(),
            }
        },
        "bundled-lesta" => Probe {
            // Compiled into the binary (include_bytes!): always present.
            present: true,
            root: "bundled".into(),
            ..Probe::default()
        },
        other => {
            tracing::warn!("resource registry row {other:?} has no probe");
            Probe::default()
        },
    }
}

/// Partial state; `..`-spread into the row.
#[derive(Default)]
struct Probe {
    present: bool,
    version: Option<String>,
    sha256: Option<String>,
    size_bytes: u64,
    root: String,
}

impl Probe {
    fn root(self, root: &str) -> Self {
        Self {
            root: root.into(),
            ..self
        }
    }
}

/// A data-pack dataset's state from its sidecar + body file. The sidecar
/// name is the body's stem + ".meta.json" (data_pack.rs's KIT_META /
/// SHIPDATA_META convention).
fn dataset_probe(data: &Path, body_name: &str) -> Probe {
    let pack_dir = data.join("data-pack");
    let stem = body_name
        .strip_suffix(".zip")
        .or_else(|| body_name.strip_suffix(".json"))
        .unwrap_or(body_name);
    let meta = read_json(&pack_dir.join(format!("{stem}.meta.json")));
    let body = pack_dir.join(body_name);
    let size = fs::metadata(&body).map(|m| m.len()).unwrap_or(0);
    Probe {
        present: meta.is_some() && size > 0,
        version: meta
            .as_ref()
            .and_then(|m| m["version"].as_str().map(String::from)),
        sha256: meta
            .as_ref()
            .and_then(|m| m["sha256"].as_str().map(String::from)),
        size_bytes: size,
        root: "data".into(),
    }
}

/// A plain cache directory's state (present = non-empty).
fn cache_probe(dir: &Path) -> Probe {
    let size = dir_size(dir);
    Probe {
        present: size > 0,
        size_bytes: size,
        ..Probe::default()
    }
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

// ── the refresh entry ─────────────────────────────────────────────────────

/// Which lanes a refresh touches. Pure so tests pin the routing.
struct RefreshPlan {
    /// The data-pack lane (both datasets — the boot single-flight path).
    data_lane: bool,
    /// The res-pack manifest check (no download; the panel's own card owns
    /// the actual download decision).
    res_check: bool,
    /// The AI model channel's signed-manifest check (fetch-only; the model
    /// card owns the download decision).
    ai_check: bool,
}

fn refresh_plan(ids: Option<&[String]>) -> RefreshPlan {
    let Some(ids) = ids.filter(|v| !v.is_empty()) else {
        return RefreshPlan {
            data_lane: true,
            res_check: true,
            // The ai channel's boot/window check is TTL-gated by the model
            // card (its own card issues the explicit check); the generic
            // refresh only touches it when asked by id.
            ai_check: false,
        };
    };
    RefreshPlan {
        data_lane: ids
            .iter()
            .any(|id| id == "data-kit" || id == "data-ship-gameparams"),
        res_check: ids.iter().any(|id| id == "res-pack"),
        ai_check: ids.iter().any(|id| id == "decisions-pack"),
    }
}

/// The one refresh entry: re-check every refreshable row. The data-pack
/// lane reuses the boot refresh (single-flight, both datasets); the res
/// lane runs the manifest check (fetch-only). Each touched row's ledger is
/// re-recorded (checkedAt + fresh stamps). Returns the ids actually
/// refreshed — a lane that failed (network down) is logged and simply
/// absent from the list, so one bad lane never fails the whole call.
#[tauri::command]
pub async fn refresh_resources(ids: Option<Vec<String>>) -> CommandResult<Vec<String>> {
    let plan = refresh_plan(ids.as_deref());
    let mut done: Vec<String> = Vec::new();
    let mut kit_touched = false;
    let mut shipdata_touched = false;
    let mut res_touched = false;

    if plan.data_lane {
        match super::data_pack::refresh_data_pack_lanes().await {
            Ok(outcome) => {
                kit_touched = outcome.kit_ok;
                shipdata_touched = outcome.shipdata_ok;
            },
            Err(e) => tracing::warn!(error = %e, "resource refresh: data lane failed"),
        }
    }
    if plan.res_check {
        match super::model_pack::check_res_update().await {
            Ok(upd) if upd.latest_tree_sha256.is_some() => res_touched = true,
            Ok(_) => tracing::warn!("resource refresh: res manifest unreachable"),
            Err(e) => tracing::warn!(error = %e, "resource refresh: res check failed"),
        }
    }
    #[cfg(feature = "ai")]
    let mut ai_touched = false;
    #[cfg(feature = "ai")]
    if plan.ai_check {
        match super::ai_pack::ai_pack_check().await {
            Ok(_) => ai_touched = true,
            Err(e) => tracing::warn!(error = %e, "resource refresh: ai check failed"),
        }
    }

    if kit_touched {
        done.push("data-kit".into());
    }
    if shipdata_touched {
        done.push("data-ship-gameparams".into());
    }
    if res_touched {
        done.push("res-pack".into());
    }
    #[cfg(feature = "ai")]
    if ai_touched {
        done.push("decisions-pack".into());
    }

    // Re-record the touched rows' ledger entries (fresh stamps + checkedAt).
    if !done.is_empty() {
        let ids = done.clone();
        let data = super::appdata::appdata_dir_path()?;
        let cache = crate::paths::ensure_cache_dir()?;
        tokio::task::spawn_blocking(move || {
            for id in ids {
                let state = probe(&id, &data, &cache);
                record_state_in(&data, &id, state.sha256, state.version, true);
            }
        })
        .await
        .map_err(|e| anyhow!("resource ledger task: {e}"))?;
    }
    Ok(done)
}

// ── tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    // The lib-level import strips to what the walk needs; the test fixtures
    // are the only PathBuf users (clippy's unused-import run and CI's
    // portable --tests check both compile this module).
    use std::path::PathBuf;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let mut nonce = [0u8; 8];
            getrandom::fill(&mut nonce).unwrap();
            let dir =
                std::env::temp_dir().join(format!("wowsp-resreg-{tag}-{}", hex::encode(nonce)));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// The walk covers every registry row exactly once and keeps spec
    /// fields intact (state may vary with the temp fs).
    #[test]
    fn walk_covers_every_registry_row() {
        let data = TempDir::new("data");
        let cache = TempDir::new("cache");
        let rows = status_in(&data.0, &cache.0);
        assert_eq!(rows.len(), REGISTRY.len(), "one row per registry entry");
        for (spec, row) in REGISTRY.iter().zip(&rows) {
            assert_eq!(row.id, spec.id);
            assert_eq!(row.kind, spec.kind);
            assert_eq!(row.channel, spec.channel);
            assert_eq!(row.trigger, spec.trigger);
            assert_eq!(row.progress, spec.progress);
        }
    }

    /// Dataset rows read their sidecar and body: present only when BOTH
    /// exist, version/sha from the sidecar, size from the body.
    #[test]
    fn dataset_rows_report_sidecar_and_body() {
        let data = TempDir::new("data");
        let cache = TempDir::new("cache");
        let pack = data.0.join("data-pack");
        fs::create_dir_all(&pack).unwrap();

        // Absent: not present.
        let rows = status_in(&data.0, &cache.0);
        let kit = rows.iter().find(|r| r.id == "data-kit").unwrap();
        assert!(!kit.present);

        // Sidecar without a body: still absent.
        fs::write(
            pack.join("ship-consumable-kit.meta.json"),
            r#"{"sha256":"abc","version":"2026-10-30T00:00:00Z"}"#,
        )
        .unwrap();
        let rows = status_in(&data.0, &cache.0);
        assert!(!rows.iter().find(|r| r.id == "data-kit").unwrap().present);

        // Body lands: present, both fields surfaced.
        fs::write(pack.join("ship-consumable-kit.json"), br#"{"kit":1}"#).unwrap();
        let rows = status_in(&data.0, &cache.0);
        let kit = rows.iter().find(|r| r.id == "data-kit").unwrap();
        assert!(kit.present);
        assert_eq!(kit.version.as_deref(), Some("2026-10-30T00:00:00Z"));
        assert_eq!(kit.sha256.as_deref(), Some("abc"));
        assert_eq!(kit.size_bytes, 9);
    }

    /// The res-pack row reads the hash stamp and sizes the tree.
    #[test]
    fn res_pack_row_reads_stamp_and_sizes_the_tree() {
        let data = TempDir::new("data");
        let cache = TempDir::new("cache");
        fs::write(
            cache.0.join(".res-version.json"),
            r#"{"treeSha256":"deadbeef","version":"2026-10-01T00:00:00Z"}"#,
        )
        .unwrap();
        fs::create_dir_all(cache.0.join("models/ship")).unwrap();
        fs::write(cache.0.join("models/ship/a.glb"), [0u8; 64]).unwrap();
        fs::create_dir_all(cache.0.join("dogtags")).unwrap();
        fs::write(cache.0.join("dogtags/x.png"), [0u8; 16]).unwrap();

        let rows = status_in(&data.0, &cache.0);
        let pack = rows.iter().find(|r| r.id == "res-pack").unwrap();
        assert!(pack.present);
        assert_eq!(pack.sha256.as_deref(), Some("deadbeef"));
        assert_eq!(pack.size_bytes, 80);
        assert_eq!(pack.root, "cache");
    }

    /// Frozen-channel discipline: the app-update row is informational only
    /// (kind "update", channel "app") and the walk never invents a stamp
    /// file for it.
    /// The ledger backfills from the owner stamp on first sight and keeps
    /// its installedAt stable afterwards; a refresh stamps checkedAt.
    #[test]
    fn ledger_backfills_then_records_checks() {
        let data = TempDir::new("data");
        let cache = TempDir::new("cache");
        let pack = data.0.join("data-pack");
        fs::create_dir_all(&pack).unwrap();
        fs::write(
            pack.join("ship-consumable-kit.meta.json"),
            r#"{"sha256":"aaa","version":"v1"}"#,
        )
        .unwrap();
        fs::write(pack.join("ship-consumable-kit.json"), b"body-v1").unwrap();

        // First walk: no ledger yet → backfilled with an installedAt.
        let rows = status_in(&data.0, &cache.0);
        let kit = rows.iter().find(|r| r.id == "data-kit").unwrap();
        let first_installed = kit.installed_at.clone();
        assert!(
            first_installed.is_some(),
            "first sight backfills installedAt"
        );
        assert!(kit.checked_at.is_none(), "no refresh ran yet");

        // Second walk without changes: installedAt stable.
        let rows = status_in(&data.0, &cache.0);
        let kit = rows.iter().find(|r| r.id == "data-kit").unwrap();
        assert_eq!(kit.installed_at, first_installed);

        // A refresh records checkedAt (content unchanged → installedAt kept).
        let state = probe("data-kit", &data.0, &cache.0);
        record_state_in(&data.0, "data-kit", state.sha256, state.version, true);
        let rows = status_in(&data.0, &cache.0);
        let kit = rows.iter().find(|r| r.id == "data-kit").unwrap();
        assert_eq!(kit.installed_at, first_installed);
        assert!(kit.checked_at.is_some(), "refresh records checkedAt");

        // Content moves → installedAt moves with it.
        fs::write(
            pack.join("ship-consumable-kit.meta.json"),
            r#"{"sha256":"bbb","version":"v2"}"#,
        )
        .unwrap();
        fs::write(pack.join("ship-consumable-kit.json"), b"body-v2").unwrap();
        let state = probe("data-kit", &data.0, &cache.0);
        record_state_in(&data.0, "data-kit", state.sha256, state.version, true);
        let rows = status_in(&data.0, &cache.0);
        let kit = rows.iter().find(|r| r.id == "data-kit").unwrap();
        assert_ne!(kit.installed_at, first_installed, "new content re-stamps");
    }

    /// Unstamped rows (caches, bundled) never grow a ledger file.
    #[test]
    fn unstamped_rows_stay_ledgerless() {
        let data = TempDir::new("data");
        let cache = TempDir::new("cache");
        fs::create_dir_all(cache.0.join("image-cache/dummy")).unwrap();
        fs::write(cache.0.join("image-cache/dummy/f.png"), [0u8; 8]).unwrap();
        status_in(&data.0, &cache.0);
        assert!(
            !data
                .0
                .join("resources")
                .join("cache-image-cache.json")
                .exists()
        );
        assert!(!data.0.join("resources").join("bundled-lesta.json").exists());
    }

    /// The refresh routing: absent/empty ids → both lanes; named ids select
    /// their lane; unknown ids are ignored (no lane fires spuriously).
    #[test]
    fn refresh_plan_routes_ids() {
        let all = refresh_plan(None);
        assert!(all.data_lane && all.res_check);
        let all = refresh_plan(Some(&[]));
        assert!(
            all.data_lane && all.res_check,
            "empty list means refresh all"
        );

        let data_only = refresh_plan(Some(&["data-kit".to_string(), "nope".to_string()]));
        assert!(data_only.data_lane && !data_only.res_check);

        let res_only = refresh_plan(Some(&["res-pack".to_string()]));
        assert!(!res_only.data_lane && res_only.res_check);

        let none = refresh_plan(Some(&["unknown".to_string()]));
        assert!(!none.data_lane && !none.res_check);
    }

    #[test]
    fn app_update_row_is_informational() {
        let data = TempDir::new("data");
        let cache = TempDir::new("cache");
        let rows = status_in(&data.0, &cache.0);
        let upd = rows.iter().find(|r| r.id == "app-update").unwrap();
        assert_eq!(upd.kind, "update");
        assert_eq!(upd.channel, "app");
        assert_eq!(upd.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    }

    #[test]
    fn res_pack_probe_ignores_insights_only_cache() {
        let data = TempDir::new("data-ins");
        let cache = TempDir::new("cache-ins");
        fs::create_dir_all(cache.0.join("insights")).unwrap();
        fs::write(cache.0.join("insights/index.json"), [0u8; 32]).unwrap();

        let rows = status_in(&data.0, &cache.0);
        let pack = rows.iter().find(|r| r.id == "res-pack").unwrap();
        assert!(!pack.present, "insights-only cache must not report present");
        assert_eq!(pack.size_bytes, 32);
    }
}
