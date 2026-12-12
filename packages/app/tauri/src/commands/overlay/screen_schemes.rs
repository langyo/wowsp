//! The screen-scheme registry — the machine's memory of every monitor
//! layout ("screen scheme") it has ever seen, one anchor calibration per
//! layout (the calibration store keys its records by the same
//! fingerprint).
//!
//! Before this registry the calibration held ONE flat `{pvp}/{pve}` pair
//! and the 2 s screen-fingerprint refresh invalidated it on ANY monitor
//! change: docking a laptop wiped the calibration (the geometry re-measured
//! from scratch), and undocking wiped it again. Now every distinct layout
//! the machine has seen is remembered in
//! `overlay-anchors/screen-schemes.toml` (the same directory as the client
//! calibration files) with its first-seen / last-seen stamps and the parsed
//! monitor list, and the calibration store keeps a SEPARATE scheme record
//! per layout — a dock/undock simply SWITCHES schemes instead of
//! destroying anything.
//!
//! A lightweight poller thread (started at app setup, independent of the
//! overlay Tab watcher — it must run even when the game is closed)
//! recomputes [`super::game_window::screen_fingerprint`] every ~10 s:
//!
//! - a layout seen before just refreshes its `last_seen_ms` (flushed to
//!   disk at most once a minute — the stamp feeds the settings list's
//!   ordering, and one-minute granularity is invisible there; the in-memory
//!   value is always exact);
//! - a NEVER-seen layout is recorded (`created_at_ms` = now) and broadcast
//!   as the `wowsp://screen-schemes` event with `added` = the new
//!   fingerprint (delete emissions carry `added` = `None`; quiet refresh
//!   beats emit nothing — the list command is the read path);
//! - deleting a scheme refuses the currently-ACTIVE one (the poller would
//!   re-record it within one beat) and prunes that scheme's section from
//!   every client calibration file, so stale geometry cannot resurrect.
//!
//! Non-Windows builds: `screen_fingerprint()` is empty — the poller is
//! cfg-gated off there and the IPC list answers empty.

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};
use wowsp_tauri_shared::{
    CommandResult, ScreenSchemeInfo, ScreenSchemeMonitor, ScreenSchemesEvent,
};

use super::SCREEN_SCHEMES_EVENT;
use super::calibration::{self, CALIBRATION_DIR};

/// Poll period: cheap enough (one monitor enumeration) to run forever, fast
/// enough that a dock/undock is recorded before the user can open the
/// settings page.
const POLL_INTERVAL: Duration = Duration::from_secs(10);

/// The `last_seen` flush throttle: the in-memory stamp refreshes every
/// beat, the disk write lands at most once a minute (a scheme that is
/// merely being SEEN does not justify an atomic rewrite every 10 s — adds
/// and deletes flush immediately).
const LAST_SEEN_FLUSH_INTERVAL: Duration = Duration::from_secs(60);

/// Registry file name, inside the calibration directory.
const SCHEMES_FILE: &str = "screen-schemes.toml";

/// One monitor as persisted in the registry file — the parsed form of what
/// the fingerprint enumerates (physical px, effective DPI, primary flag).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct StoredMonitor {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
    pub dpi: u32,
    pub primary: bool,
}

/// One remembered layout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct ScreenSchemeRecord {
    /// The fingerprint string — the identity (as
    /// `game_window::screen_fingerprint()` formats it).
    pub fingerprint: String,
    /// The parsed monitor list.
    #[serde(default)]
    pub monitors: Vec<StoredMonitor>,
    /// First seen (unix ms).
    pub created_at_ms: u64,
    /// Last seen live (unix ms).
    pub last_seen_ms: u64,
}

/// The registry file's shape. Vec keeps CREATION order (records are pushed
/// when first seen), which is what the "default = earliest created" marker
/// reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct ScreenSchemeStore {
    #[serde(default)]
    pub schemes: Vec<ScreenSchemeRecord>,
}

impl ScreenSchemeStore {
    /// The pure poller-beat transition: refresh `last_seen` for a known
    /// layout, or record a never-seen one. Returns the new fingerprint when
    /// a scheme was newly recorded (`None` = quiet refresh; an empty
    /// fingerprint — non-Windows — is never recorded).
    fn observe(
        &mut self,
        fingerprint: &str,
        monitors: Vec<StoredMonitor>,
        now_ms: u64,
    ) -> Option<String> {
        if fingerprint.is_empty() {
            return None;
        }
        if let Some(rec) = self
            .schemes
            .iter_mut()
            .find(|r| r.fingerprint == fingerprint)
        {
            rec.last_seen_ms = now_ms;
            return None;
        }
        self.schemes.push(ScreenSchemeRecord {
            fingerprint: fingerprint.to_string(),
            monitors,
            created_at_ms: now_ms,
            last_seen_ms: now_ms,
        });
        Some(fingerprint.to_string())
    }

    /// Remove a scheme record. `Err` when the scheme does not exist (the
    /// caller surfaces it; a delete that removes nothing must not claim
    /// success).
    fn remove(&mut self, fingerprint: &str, live_fingerprint: &str) -> anyhow::Result<()> {
        if fingerprint == live_fingerprint {
            // REFUSAL: the poller would re-record the active layout within
            // one beat, so a "successful" delete of it is a lie.
            return Err(anyhow!(
                "cannot delete the active screen scheme — switch the monitor layout away from it first"
            ));
        }
        let before = self.schemes.len();
        self.schemes.retain(|r| r.fingerprint != fingerprint);
        if self.schemes.len() == before {
            return Err(anyhow!("screen scheme not found"));
        }
        Ok(())
    }
}

/// Wire mapping: newest-`last_seen` first, with the computed `active`
/// (fingerprint == the live one) and `default` (the earliest-created
/// scheme — on most machines the pre-dock single monitor) markers.
fn info_list(store: &ScreenSchemeStore, live_fingerprint: &str) -> Vec<ScreenSchemeInfo> {
    let mut items: Vec<ScreenSchemeInfo> = store
        .schemes
        .iter()
        .map(|r| ScreenSchemeInfo {
            fingerprint: r.fingerprint.clone(),
            monitors: r
                .monitors
                .iter()
                .map(|m| ScreenSchemeMonitor {
                    left: m.left,
                    top: m.top,
                    right: m.right,
                    bottom: m.bottom,
                    dpi: m.dpi,
                    primary: m.primary,
                })
                .collect(),
            created_at_ms: r.created_at_ms,
            last_seen_ms: r.last_seen_ms,
            active: r.fingerprint == live_fingerprint,
            default: false,
        })
        .collect();
    items.sort_by_key(|a| std::cmp::Reverse(a.last_seen_ms));
    // Creation order == the store's vec order; the earliest SURVIVING
    // record is the machine's default layout.
    if let Some(first) = store.schemes.first() {
        for it in &mut items {
            it.default = it.fingerprint == first.fingerprint;
        }
    }
    items
}

// ─────────────────────────────────────────────────────────────────────────
// Disk + global state (one registry file, many threads)
// ─────────────────────────────────────────────────────────────────────────

struct RegistryState {
    store: ScreenSchemeStore,
    last_flush: Option<Instant>,
}

static REGISTRY: Mutex<Option<RegistryState>> = Mutex::new(None);

fn store_path() -> Option<PathBuf> {
    crate::paths::data_dir()
        .ok()
        .map(|d| d.join(CALIBRATION_DIR).join(SCHEMES_FILE))
}

/// Load the registry file; any missing/corrupt file resolves to an empty
/// store (the poller re-records the live layout within one beat).
fn load_store(path: &Path) -> ScreenSchemeStore {
    match std::fs::read_to_string(path) {
        Ok(raw) => match toml::from_str(&raw) {
            Ok(store) => store,
            Err(e) => {
                tracing::warn!(file = %path.display(), error = %e, "screen-scheme registry unreadable — starting empty");
                ScreenSchemeStore::default()
            },
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => ScreenSchemeStore::default(),
        Err(e) => {
            tracing::warn!(file = %path.display(), error = %e, "screen-scheme registry unreadable — starting empty");
            ScreenSchemeStore::default()
        },
    }
}

/// Best-effort atomic write; failures are logged, never propagated — a
/// registry that cannot persist still works for this session (the app
/// re-records the live layout on the next launch).
fn save_store(path: &Path, store: &ScreenSchemeStore) {
    let body = match toml::to_string_pretty(store) {
        Ok(body) => body,
        Err(e) => {
            tracing::warn!(error = %e, "screen-scheme registry serialization failed");
            return;
        },
    };
    let content = format!(
        "# WoWSP screen-scheme registry (auto-managed; every monitor layout the\n\
         # machine has been seen under, one anchor calibration per layout).\n\
         # Safe to delete — the live layout is re-recorded within one poll beat.\n{body}"
    );
    if let Err(e) = crate::atomic_file::write(path, &content) {
        tracing::warn!(file = %path.display(), error = %e, "screen-scheme registry write failed");
    }
}

/// Run `f` against the lazily-loaded registry state (the global is shared
/// between the poller thread and the IPC async runtime).
fn with_registry<T>(f: impl FnOnce(&mut RegistryState) -> T) -> Option<T> {
    let mut guard = REGISTRY.lock().ok()?;
    let state = guard.get_or_insert_with(|| RegistryState {
        store: store_path().map(|p| load_store(&p)).unwrap_or_default(),
        last_flush: None,
    });
    Some(f(state))
}

/// Flush the registry to disk when it is DUE: immediately after an add or
/// delete, otherwise at most once per [`LAST_SEEN_FLUSH_INTERVAL`] (see the
/// constant's comment).
fn flush_if_due(state: &mut RegistryState, force: bool) {
    let due = force
        || state
            .last_flush
            .is_none_or(|t| t.elapsed() >= LAST_SEEN_FLUSH_INTERVAL);
    if !due {
        return;
    }
    if let Some(path) = store_path() {
        save_store(&path, &state.store);
    }
    state.last_flush = Some(Instant::now());
}

// ─────────────────────────────────────────────────────────────────────────
// Poller (app-setup thread; Windows only)
// ─────────────────────────────────────────────────────────────────────────

/// One poll beat: refresh/record the live layout, flush when due, and emit
/// the event when a scheme was newly recorded. Split from the thread body
/// so the beat's shape stays readable next to the registry contract.
#[cfg(target_os = "windows")]
fn poll_beat(app: &AppHandle, state: &mut RegistryState) {
    let fingerprint = super::game_window::screen_fingerprint();
    let monitors: Vec<StoredMonitor> = super::game_window::screen_monitors()
        .into_iter()
        .map(|m| StoredMonitor {
            left: m.left,
            top: m.top,
            right: m.right,
            bottom: m.bottom,
            dpi: m.dpi,
            primary: m.primary,
        })
        .collect();
    let now = calibration::now_ms();
    let added = state.store.observe(&fingerprint, monitors, now);
    flush_if_due(state, added.is_some());
    if let Some(fp) = added {
        let payload = ScreenSchemesEvent {
            schemes: info_list(&state.store, &fingerprint),
            added: Some(fp),
        };
        if let Err(e) = app.emit(SCREEN_SCHEMES_EVENT, payload) {
            tracing::warn!(error = %e, "emit screen-schemes failed");
        }
        tracing::info!(fingerprint = %fingerprint, "screen scheme recorded");
    }
}

/// Start the global screen-scheme poller (idempotent caller-side: spawned
/// once from lib.rs setup). A detached app-lifetime thread — the process
/// teardown reclaims it; it touches no window, only the registry file and
/// the event pipe. Non-Windows: a no-op (the fingerprint is empty there —
/// nothing to remember).
pub fn spawn_screen_scheme_poller(app: AppHandle) {
    #[cfg(target_os = "windows")]
    {
        let _ = std::thread::Builder::new()
            .name("screen-schemes".into())
            .spawn(move || {
                tracing::debug!("screen-scheme poller started");
                loop {
                    // A panicked beat must not kill the poller — the next
                    // beat re-reads everything it needs from scratch.
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        with_registry(|state| poll_beat(&app, state));
                    }));
                    std::thread::sleep(POLL_INTERVAL);
                }
            });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

// ─────────────────────────────────────────────────────────────────────────
// IPC surface
// ─────────────────────────────────────────────────────────────────────────

/// The known screen schemes, newest-seen first, with the `active` (live
/// right now) and `default` (earliest-created) markers.
#[tauri::command]
pub async fn overlay_screen_scheme_list() -> CommandResult<Vec<ScreenSchemeInfo>> {
    #[cfg(target_os = "windows")]
    {
        let live = super::game_window::screen_fingerprint();
        Ok(with_registry(|state| info_list(&state.store, &live)).unwrap_or_default())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(Vec::new())
    }
}

/// Delete one remembered scheme: the registry record goes, and the scheme's
/// section is pruned from EVERY client calibration file (so stale geometry
/// cannot resurrect when the layout reappears — a re-seen layout starts its
/// calibration fresh). Deleting the currently-ACTIVE scheme is REFUSED (the
/// poller would re-record it within one beat — the delete would be a lie).
/// Emits the `wowsp://screen-schemes` event with `added = None` on
/// success.
#[tauri::command]
pub async fn overlay_screen_scheme_delete(
    app: AppHandle,
    fingerprint: String,
) -> CommandResult<()> {
    #[cfg(target_os = "windows")]
    let live = super::game_window::screen_fingerprint();
    #[cfg(not(target_os = "windows"))]
    let live = String::new();
    let schemes = with_registry(|state| -> anyhow::Result<Vec<ScreenSchemeInfo>> {
        state.store.remove(&fingerprint, &live)?;
        flush_if_due(state, true);
        Ok(info_list(&state.store, &live))
    })
    .ok_or_else(|| anyhow!("screen-scheme registry unavailable"))??;
    // Prune the scheme's calibration section from every client file —
    // before the event, so a consumer reacting to the event never sees a
    // calibration that still references the dead scheme.
    let pruned = prune_client_schemes_in(
        &crate::paths::data_dir()?.join(CALIBRATION_DIR),
        &fingerprint,
    );
    if pruned > 0 {
        tracing::info!(
            schemes = pruned,
            "pruned deleted scheme from client calibrations"
        );
        super::push_watch_command(super::WatchCommand::CalibrationStoreChanged {
            client_key: String::new(),
        });
    }
    if let Err(e) = app.emit(
        SCREEN_SCHEMES_EVENT,
        ScreenSchemesEvent {
            schemes,
            added: None,
        },
    ) {
        tracing::warn!(error = %e, "emit screen-schemes failed");
    }
    tracing::info!(fingerprint = %fingerprint, "screen scheme deleted");
    Ok(())
}

/// Remove one scheme key from every client calibration file under `dir`.
/// Returns the number of files changed.
fn prune_client_schemes_in(dir: &Path, fingerprint: &str) -> usize {
    let mut pruned = 0usize;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    for ent in entries.flatten() {
        let path = ent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("toml") {
            continue;
        }
        if path.file_name().and_then(|n| n.to_str()) == Some(SCHEMES_FILE) {
            continue;
        }
        let mut cal = calibration::load(&path);
        if cal.schemes.remove(fingerprint).is_some() {
            calibration::save(&path, &cal);
            pruned += 1;
        }
    }
    pruned
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitors() -> Vec<StoredMonitor> {
        vec![StoredMonitor {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1440,
            dpi: 96,
            primary: true,
        }]
    }

    fn docked_monitors() -> Vec<StoredMonitor> {
        let mut m = monitors();
        m.push(StoredMonitor {
            left: 2560,
            top: 0,
            right: 4480,
            bottom: 1440,
            dpi: 144,
            primary: false,
        });
        m
    }

    /// Observe: first beat records, second beat refreshes last_seen without
    /// re-adding, and a different layout records as a SECOND scheme.
    #[test]
    fn observe_records_and_refreshes_layouts() {
        let mut store = ScreenSchemeStore::default();
        assert_eq!(
            store.observe("fp-single", monitors(), 1_000),
            Some("fp-single".into())
        );
        assert_eq!(
            store.observe("fp-single", monitors(), 2_000),
            None,
            "quiet refresh"
        );
        let rec = &store.schemes[0];
        assert_eq!(rec.created_at_ms, 1_000, "first-seen stamp kept");
        assert_eq!(rec.last_seen_ms, 2_000, "last-seen refreshed");
        assert_eq!(
            store.observe("fp-docked", docked_monitors(), 3_000),
            Some("fp-docked".into())
        );
        assert_eq!(store.schemes.len(), 2);
        // An empty fingerprint (non-Windows) is never recorded.
        assert_eq!(store.observe("", Vec::new(), 4_000), None);
        assert_eq!(store.schemes.len(), 2);
    }

    /// The wire list: newest-seen first, the earliest-created scheme is the
    /// default, and the live layout carries active.
    #[test]
    fn info_list_orders_marks_default_and_active() {
        let mut store = ScreenSchemeStore::default();
        store.observe("fp-single", monitors(), 1_000);
        store.observe("fp-docked", docked_monitors(), 2_000);
        // The single-monitor layout is seen AGAIN at 3 s: its last_seen is
        // now the newest of the two.
        store.observe("fp-single", monitors(), 3_000);
        let items = info_list(&store, "fp-docked");
        assert_eq!(items.len(), 2);
        assert_eq!(
            items[0].fingerprint, "fp-single",
            "newest-seen first (the refreshed layout leads)"
        );
        assert!(!items[0].active, "the live layout is the OTHER one");
        assert!(items[0].default, "earliest-created is the default");
        assert_eq!(items[0].monitors.len(), 1);
        assert!(items[0].monitors[0].primary);
        assert_eq!(items[0].monitors[0].dpi, 96);
        assert_eq!(items[1].fingerprint, "fp-docked");
        assert!(items[1].active, "the live layout marks active");
        assert!(!items[1].default);
        // Deleting the default promotes the next-earliest survivor.
        store.remove("fp-single", "fp-docked").unwrap();
        let items = info_list(&store, "fp-docked");
        assert_eq!(items.len(), 1);
        assert!(items[0].default, "the surviving earliest becomes default");
    }

    /// Delete semantics: the ACTIVE scheme is refused, an unknown scheme is
    /// an error, a known inactive scheme deletes.
    #[test]
    fn delete_refuses_active_and_unknown() {
        let mut store = ScreenSchemeStore::default();
        store.observe("fp-single", monitors(), 1_000);
        store.observe("fp-docked", docked_monitors(), 2_000);
        // Active refusal.
        let err = store.remove("fp-docked", "fp-docked").unwrap_err();
        assert!(
            err.to_string().contains("active"),
            "refusal names the active rule: {err}"
        );
        assert_eq!(store.schemes.len(), 2, "nothing removed");
        // Unknown scheme.
        assert!(store.remove("fp-never", "fp-docked").is_err());
        assert_eq!(store.schemes.len(), 2);
        // Inactive delete works.
        store.remove("fp-single", "fp-docked").unwrap();
        assert_eq!(store.schemes.len(), 1);
        assert_eq!(store.schemes[0].fingerprint, "fp-docked");
    }

    /// Prune-on-delete: the scheme's section disappears from every client
    /// calibration file (and the registry file itself is skipped), so stale
    /// geometry cannot resurrect when the layout reappears.
    #[test]
    fn prune_removes_the_scheme_from_client_files() {
        let dir = std::env::temp_dir().join(format!(
            "wowsp-test-schemes-prune-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        // Two client files carrying the doomed scheme, one without it.
        for key in ["client-a", "client-b", "client-c"] {
            let path = calibration::client_file_path(&dir, key);
            let mut cal = calibration::ClientCalibration::default();
            // a/b carry the doomed scheme (plus a survivor); client-c
            // carries the survivor ONLY — a file without the doomed scheme
            // must not be rewritten.
            if key != "client-c" {
                let scheme = cal.scheme_mut("fp-doomed");
                scheme.shared_top = 40;
                scheme.shared_height = 14;
            }
            let survivor = cal.scheme_mut("fp-keep");
            survivor.shared_top = 30;
            survivor.shared_height = 12;
            calibration::save(&path, &cal);
        }
        // A decoy registry file must be left alone.
        let decoy = dir.join(SCHEMES_FILE);
        std::fs::write(&decoy, "garbage = true").unwrap();
        // The prune walks the CALIBRATION directory (client_file_path
        // nests the files under overlay-anchors/).
        let anchors = dir.join(calibration::CALIBRATION_DIR);
        assert_eq!(
            prune_client_schemes_in(&anchors, "fp-doomed"),
            2,
            "two clients pruned"
        );
        for key in ["client-a", "client-b"] {
            let cal = calibration::load(&calibration::client_file_path(&dir, key));
            assert!(cal.scheme("fp-doomed").is_none(), "doomed scheme pruned");
            assert!(cal.scheme("fp-keep").is_some(), "other scheme kept");
        }
        let cal = calibration::load(&calibration::client_file_path(&dir, "client-c"));
        assert!(cal.scheme("fp-doomed").is_none());
        assert!(cal.scheme("fp-keep").is_some(), "the survivor stayed");
        assert!(
            std::fs::read_to_string(&decoy).unwrap().contains("garbage"),
            "the registry file is skipped by the prune walk"
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}
