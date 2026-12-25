//! Match-summary sharing consent (对局摘要共享) — the versioned opt-in record
//! behind two gates: the stats cache-mesh acceleration and the post-battle
//! summary upload.
//!
//! # The file
//!
//! One small JSON ledger under the app-data root — `match-sharing.json`,
//! beside `contribution.json` and the other ledgers — holding ONLY the
//! user's decision:
//!
//! ```json
//! { "consentVersion": 1, "acceptedAt": "2026-12-24T08:00:00.000Z", "revokedAt": null }
//! ```
//!
//! It is a SEPARATE record from the replay-share contribution consent
//! (`commands/contribution.rs` → `contribution.json`): that one authorizes
//! uploading replay files to the community relay; this one authorizes
//! routing this client's stats lookups through the cache mesh AND uploading
//! one post-battle summary per finished battle
//! (`commands/match_summary.rs`). Nothing links the two, nothing is derived
//! from the other, and nothing in this module performs network I/O. Writes
//! are atomic through the shared appdata helper (`appdata::write_json_in`),
//! like every other ledger.
//!
//! # Version semantics
//!
//! `wowsp_tauri_shared::MATCH_SHARING_CURRENT_VERSION` is the version THIS
//! build's consent text describes. [`cache_allowed`] and [`upload_allowed`]
//! — and the `enabled` flag on the wire state — hold only for an EXACT match
//! with the stored version: `None` (never consented / revoked), `Some(0)`,
//! `Some(2)` and a `u32::MAX` from some future build are all records, not
//! consent. The
//! command stores ANY `u32` verbatim (so the card can explain "a newer
//! consent exists" instead of the number being silently clamped), which
//! makes the consequence of bumping the constant deliberate: every existing
//! record reads as not enabled until the user re-consents to the new text.
//!
//! # Purpose limitation
//!
//! The consent covers two things, both keyed on the same record: the stats
//! cache-mesh acceleration and the post-battle summary upload (below) — the
//! §6.2 transport hook's plan (`upstream_health::stats_cache_lookup_target`)
//! and the autodiscover tail
//! behind it (`stats_cache::autodiscovered_servers`). Cache nodes see which
//! stats URLs this client looks up; a declined or revoked consent sends
//! every lookup straight to the official upstream chain and nothing else
//! changes. Post-battle summary upload is implemented in
//! `commands/match_summary.rs`; it checks [`upload_allowed`] (fresh disk, never
//! the stats cache) for scanning and again before each HTTP POST. It never
//! backfills battles during a denied interval.
//!
//! # Read discipline
//!
//! The mesh gate runs on every stats request, so it reads the record from
//! disk at most ONCE per session (lazily, into an in-process cache); the two
//! commands and the upload gate's fresh read keep that cache in step with
//! the file. A damaged file FAILS CLOSED: both gates answer `false` (one
//! warning per damaging event, then no disk hit per stats request) until the
//! user's next explicit choice replaces the record;
//! `match_sharing_get` surfaces the parse error so the card can say so
//! instead of showing a plausible "not consented".

use anyhow::{Result, anyhow};
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use wowsp_tauri_shared::{CommandResult, MATCH_SHARING_CURRENT_VERSION, MatchSharingState};

use super::appdata;

/// The consent record under the app-data root (atomic writes via the
/// shared appdata helper, like every other JSON ledger).
pub(crate) const MATCH_SHARING_FILE: &str = "match-sharing.json";

/// The on-disk shape: ONLY the user's decision persists. `currentVersion`
/// and `enabled` are derived at read time (`MatchSharingState::from_consent`),
/// so a constant bump can never be masked by a stale file. `#[serde(default)]`
/// keeps a plain field addition healing instead of discarding the record.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ConsentRecord {
    consent_version: Option<u32>,
    accepted_at: Option<String>,
    revoked_at: Option<String>,
}

/// In-process cache of the record — `None` until the first read. The mesh
/// gate runs on every stats request, so it must never touch the disk per
/// request; the two commands below and the upload gate's fresh read keep
/// this in step with the file.
static RECORD: Mutex<Option<ConsentRecord>> = Mutex::new(None);

/// Read the record under `dir`. An absent file is the never-consented
/// state; a present-but-unreadable one errors through (never a silent
/// reset) — callers decide what that means: the gate fails closed, the
/// consent commands surface it.
fn load_once_in(dir: &Path) -> bool {
    let mut cache = RECORD.lock().unwrap_or_else(|p| p.into_inner());
    allowed_from(&mut cache, || load_in(dir))
}
fn load_in(dir: &Path) -> Result<ConsentRecord> {
    match appdata::read_json_in(dir, MATCH_SHARING_FILE)? {
        Some(raw) => {
            serde_json::from_str(&raw).map_err(|e| anyhow!("parse match-sharing consent: {e}"))
        },
        None => Ok(ConsentRecord::default()),
    }
}

fn persist_in(dir: &Path, record: &ConsentRecord) -> Result<()> {
    let json = serde_json::to_string(record)
        .map_err(|e| anyhow!("serialize match-sharing consent: {e}"))?;
    appdata::write_json_in(dir, MATCH_SHARING_FILE, &json)
}

fn state_of(record: &ConsentRecord) -> MatchSharingState {
    MatchSharingState::from_consent(
        record.consent_version,
        record.accepted_at.clone(),
        record.revoked_at.clone(),
    )
}

/// One consent transition — the pure core of `match_sharing_set_consent`.
/// `Some(v)` records the acceptance of version `v` (any `u32`, stored
/// verbatim; whether it ENABLES anything is the strict comparison made at
/// read time) and clears the revocation. `None` revokes: the version
/// clears and the revocation is stamped, the earlier acceptance staying on
/// record as history.
fn apply_consent(record: &mut ConsentRecord, version: Option<u32>, now: &str) {
    match version {
        Some(v) => {
            record.consent_version = Some(v);
            record.accepted_at = Some(now.to_string());
            record.revoked_at = None;
        },
        None => {
            record.consent_version = None;
            record.revoked_at = Some(now.to_string());
        },
    }
}

/// Apply + persist one transition under `dir` — the testable core of the
/// command (the live one adds the cache update and the real clock). An
/// unreadable record yields to the user's explicit choice (logged): the
/// file holds nothing but the decision being replaced.
fn set_consent_in(dir: &Path, version: Option<u32>, now: &str) -> Result<ConsentRecord> {
    let mut record = load_in(dir).unwrap_or_else(|e| {
        tracing::warn!(
            error = %e,
            "match-sharing consent record unreadable — the explicit choice replaces it"
        );
        ConsentRecord::default()
    });
    apply_consent(&mut record, version, now);
    persist_in(dir, &record)?;
    Ok(record)
}

/// Whether the stats cache mesh may be used this session: true ONLY while
/// the recorded consent is exactly `MATCH_SHARING_CURRENT_VERSION`. The two
/// automatic mesh paths read it — `upstream_health::stats_cache_lookup_target`
/// (the §6.2 hook's plan) and `stats_cache::autodiscovered_servers` (the
/// background peer sync) — and nothing else changes on `false`: lookups go
/// straight to the official upstream chain.
pub(crate) fn cache_allowed() -> bool {
    let Some(dir) = record_dir() else {
        return false;
    };
    load_once_in(&dir)
}

/// Injectable core of [`cache_allowed`]: resolve the record through `load`
/// on first use, then answer the strict version check. A failed load is
/// logged once and cached as "not consented" — FAIL CLOSED for the rest of
/// the session, and neither a disk hit nor a log line per stats request —
/// until a command writes a fresh record into the cache.
fn allowed_from(
    cache: &mut Option<ConsentRecord>,
    load: impl FnOnce() -> Result<ConsentRecord>,
) -> bool {
    if cache.is_none() {
        cache.replace(match load() {
            Ok(record) => record,
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    "match-sharing consent record unreadable; the cache mesh stays off"
                );
                ConsentRecord::default()
            },
        });
    }
    cache
        .as_ref()
        .is_some_and(|record| MatchSharingState::consent_enables(record.consent_version))
}

/// For a POST, re-read the authoritative record rather than trusting a stale
/// cache (one read: the answer and the cache refresh share it, and an
/// unreadable record fails CLOSED for both). Disk consent transitions win.
pub(crate) fn upload_allowed() -> bool {
    let Some(dir) = record_dir() else {
        return false;
    };
    // The read AND the cache refresh happen under the RECORD lock, so a
    // concurrent consent write (which holds the same lock across its own
    // read/write) can never be overwritten by a stale pre-revoke snapshot.
    let mut cache = RECORD.lock().unwrap_or_else(|p| p.into_inner());
    // The cache follows the disk in BOTH outcomes: a record that no longer
    // parses must not leave a warm enabled entry behind (fail closed), so an
    // unreadable record resets the cache to the never-consented state exactly
    // like `allowed_from`'s own first-read path. The poller usually makes this
    // the session's FIRST record reader, so the "one warning per damaging
    // event" belongs here too: it fires on the first read (empty cache) and
    // whenever a warm, non-default entry is about to be replaced — never on
    // every 45 s tick of an already-damaged record.
    let next = load_in(&dir).unwrap_or_else(|e| {
        if cache
            .as_ref()
            .is_none_or(|c| *c != ConsentRecord::default())
        {
            tracing::warn!(
                error = %e,
                "match-sharing consent record unreadable; the upload and cache gates stay off"
            );
        }
        ConsentRecord::default()
    });
    let allowed = MatchSharingState::consent_enables(next.consent_version);
    *cache = Some(next);
    allowed
}
#[cfg(test)]
pub(crate) fn test_gate() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}
#[cfg(test)]
pub(crate) static TEST_RECORD_DIR: Mutex<Option<std::path::PathBuf>> = Mutex::new(None);
#[cfg(test)]
pub(crate) fn reset_cache_for_test() {
    *RECORD.lock().unwrap_or_else(|p| p.into_inner()) = None;
}
fn record_dir() -> Option<std::path::PathBuf> {
    #[cfg(test)]
    if let Some(dir) = TEST_RECORD_DIR
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
    {
        return Some(dir);
    }
    appdata::appdata_dir_path().ok()
}
/// `#[tauri::command]`: the consent card's view of the record. Reads the
/// FILE (not the cache) so the card always shows the on-disk truth and the
/// cache follows it; an unreadable record surfaces its error to the card.
#[tauri::command]
pub fn match_sharing_get() -> CommandResult<MatchSharingState> {
    let dir = record_dir().ok_or_else(|| anyhow!("cannot resolve AppData dir"))?;
    // The cache lock spans the read so a concurrent gate check never
    // observes a half-updated cache.
    let mut cache = RECORD.lock().unwrap_or_else(|p| p.into_inner());
    let loaded = load_in(&dir);
    // A record the card itself finds unreadable fails the cache closed at
    // once (the same contract as the two gates) instead of leaving a warm
    // enabled entry until the next poller tick.
    if loaded.is_err() {
        *cache = Some(ConsentRecord::default());
    }
    let record = loaded?;
    *cache = Some(record.clone());
    Ok(state_of(&record))
}

/// `#[tauri::command]`: record (`Some(version)`) or revoke (`None`) the
/// consent. Any `u32` is stored verbatim — whether it enables the mesh is
/// the strict comparison the returned state's `enabled` reports, so a
/// caller sending 0 or a future version learns at once that nothing was
/// enabled. The in-process cache follows the write, so the mesh gate flips
/// on the next lookup without a restart.
#[tauri::command]
pub fn match_sharing_set_consent(version: Option<u32>) -> CommandResult<MatchSharingState> {
    let dir = record_dir().ok_or_else(|| anyhow!("cannot resolve AppData dir"))?;
    // Hold the cache lock across the write so no concurrent gate read sees
    // the new file with the old cached record (or the reverse).
    let mut cache = RECORD.lock().unwrap_or_else(|p| p.into_inner());
    let record = set_consent_in(&dir, version, &crate::time_fmt::now_utc_rfc3339_millis())?;
    let state = state_of(&record);
    *cache = Some(record);
    crate::commands::match_summary::notify_account_consent_changed(state.enabled);
    tracing::info!(
        version = ?state.consent_version,
        current = MATCH_SHARING_CURRENT_VERSION,
        enabled = state.enabled,
        "match-sharing consent recorded"
    );
    Ok(state)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    /// Temp dir in the network.rs tests' shape; removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "wowsp-test-match-sharing-{tag}-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const T1: &str = "2026-12-24T08:00:00.000Z";
    const T2: &str = "2026-12-24T09:30:00.000Z";

    fn record(
        version: Option<u32>,
        accepted: Option<&str>,
        revoked: Option<&str>,
    ) -> ConsentRecord {
        ConsentRecord {
            consent_version: version,
            accepted_at: accepted.map(str::to_string),
            revoked_at: revoked.map(str::to_string),
        }
    }

    /// The store round-trips through a temp dir: an absent file is the
    /// never-consented record (and a read never creates the file); an
    /// acceptance lands on disk in the camelCase wire shape with ONLY the
    /// three stored fields; a revocation clears the version, stamps itself
    /// and keeps the acceptance as history; a re-consent clears the
    /// revocation and re-stamps the acceptance.
    #[test]
    fn store_round_trips_in_a_temp_dir() {
        let dir = TempDir::new("round-trip");
        assert_eq!(load_in(dir.path()).unwrap(), ConsentRecord::default());
        assert!(!dir.path().join(MATCH_SHARING_FILE).exists());

        let accepted = set_consent_in(dir.path(), Some(1), T1).unwrap();
        assert_eq!(accepted, record(Some(1), Some(T1), None));
        let raw = std::fs::read_to_string(dir.path().join(MATCH_SHARING_FILE)).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&raw).unwrap(),
            serde_json::json!({ "consentVersion": 1, "acceptedAt": T1, "revokedAt": null })
        );
        assert_eq!(load_in(dir.path()).unwrap(), accepted);
        // The atomic write leaves no temporary file behind.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

        let revoked = set_consent_in(dir.path(), None, T2).unwrap();
        assert_eq!(revoked, record(None, Some(T1), Some(T2)));
        assert!(!state_of(&revoked).enabled);

        let again = set_consent_in(dir.path(), Some(1), T2).unwrap();
        assert_eq!(again, record(Some(1), Some(T2), None));
        assert!(state_of(&again).enabled);
    }

    /// `enabled` is STRICT: only the exact current version enables. Any
    /// other u32 is stored verbatim — never clamped, never rejected — so
    /// the card sees what was actually recorded.
    #[test]
    fn enabled_is_strict_about_the_consent_version() {
        let dir = TempDir::new("strict");
        let fresh = state_of(&load_in(dir.path()).unwrap());
        assert!(!fresh.enabled);
        assert_eq!(fresh.current_version, MATCH_SHARING_CURRENT_VERSION);

        for version in [0, 2, u32::MAX] {
            let state = state_of(&set_consent_in(dir.path(), Some(version), T1).unwrap());
            assert_eq!(state.consent_version, Some(version));
            assert_eq!(state.current_version, MATCH_SHARING_CURRENT_VERSION);
            assert!(!state.enabled, "version {version} must not enable the mesh");
        }

        let current =
            state_of(&set_consent_in(dir.path(), Some(MATCH_SHARING_CURRENT_VERSION), T1).unwrap());
        assert!(current.enabled);

        // A revoked record is not enabled either.
        assert!(!state_of(&set_consent_in(dir.path(), None, T2).unwrap()).enabled);
    }

    /// The gate loads the record exactly once, serves the cache from then
    /// on, and FAILS CLOSED on a damaged file: one warning, one disk hit,
    /// `false` for the rest of the session — until a write puts a fresh
    /// record into the cache.
    #[test]
    fn gate_loads_once_and_fails_closed() {
        let dir = TempDir::new("gate");
        let loads = std::cell::Cell::new(0);
        let load = || {
            loads.set(loads.get() + 1);
            load_in(dir.path())
        };

        // No file yet: not consented, the (empty) record is cached.
        let mut cache: Option<ConsentRecord> = None;
        assert!(!allowed_from(&mut cache, load));
        assert_eq!(loads.get(), 1);
        set_consent_in(dir.path(), Some(1), T1).unwrap();
        assert!(
            !allowed_from(&mut cache, load),
            "the session's cache stands until a command refreshes it"
        );
        assert_eq!(loads.get(), 1, "no disk hit per request");
        // The command's refresh is what lets a later consent through.
        cache = Some(load_in(dir.path()).unwrap());
        assert!(allowed_from(&mut cache, load));

        // A damaged file: false, cached, one load in total.
        let damaged = TempDir::new("gate-damaged");
        std::fs::write(damaged.path().join(MATCH_SHARING_FILE), "{not json").unwrap();
        let mut cache: Option<ConsentRecord> = None;
        let loads = std::cell::Cell::new(0);
        let load = || {
            loads.set(loads.get() + 1);
            load_in(damaged.path())
        };
        assert!(!allowed_from(&mut cache, load));
        assert!(!allowed_from(&mut cache, load));
        assert_eq!(
            loads.get(),
            1,
            "the failure is cached — no disk hit per request"
        );
        // A damaged record never reads as a consent, and the user's
        // explicit choice replaces it.
        assert!(load_in(damaged.path()).is_err());
        let replaced = set_consent_in(damaged.path(), Some(1), T1).unwrap();
        assert!(state_of(&replaced).enabled);
        assert_eq!(load_in(damaged.path()).unwrap(), replaced);
    }
    #[test]
    fn consent_versions_and_real_cache_and_fresh_upload_gates() {
        let _serial = test_gate();
        let dir = TempDir::new("gates");
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) {
                *TEST_RECORD_DIR.lock().unwrap_or_else(|p| p.into_inner()) = None;
                reset_cache_for_test();
            }
        }
        let _cleanup = Cleanup;
        *TEST_RECORD_DIR.lock().unwrap_or_else(|p| p.into_inner()) = Some(dir.path().to_path_buf());
        reset_cache_for_test();
        assert!(!upload_allowed() && !cache_allowed(), "absent file denies");
        for (version, enabled) in [
            (None, false),
            (Some(0), false),
            (Some(2), false),
            (Some(u32::MAX), false),
            (Some(MATCH_SHARING_CURRENT_VERSION), true),
        ] {
            let data = record(version, Some(T1), None);
            persist_in(dir.path(), &data).unwrap();
            reset_cache_for_test();
            assert_eq!(upload_allowed(), enabled, "fresh upload {version:?}");
            assert_eq!(cache_allowed(), enabled, "cache {version:?}");
            assert_eq!(cache_allowed(), enabled, "cache after load {version:?}");
        }
        persist_in(dir.path(), &record(None, None, Some(T2))).unwrap();
        reset_cache_for_test();
        assert!(!upload_allowed() && !cache_allowed(), "revocation wins");
        std::fs::write(dir.path().join(MATCH_SHARING_FILE), "{damaged").unwrap();
        reset_cache_for_test();
        assert!(!upload_allowed() && !cache_allowed(), "damaged file denies");
        std::fs::write(
            dir.path().join(MATCH_SHARING_FILE),
            format!(r#"{{"consentVersion":{}}}"#, MATCH_SHARING_CURRENT_VERSION),
        )
        .unwrap();
        reset_cache_for_test();
        assert!(
            upload_allowed() && cache_allowed(),
            "fresh disk current consent"
        );
        // Freshness over a WARM cache: the cache holds an enabled record; an
        // on-disk revocation that nobody cached yet must still deny the
        // upload gate (it re-reads the disk), and the fresh read also
        // refreshes the cache — so the mesh gate follows at once instead of
        // serving a stale enabled entry until its own next disk read.
        // (The lock SCOPE of `upload_allowed` — the read→refresh race against
        // a concurrent consent write — is not observable from a sequential
        // test; it is verified by inspection, not here.)
        persist_in(dir.path(), &record(None, None, Some(T2))).unwrap();
        assert!(
            !upload_allowed(),
            "a warm cache must not hide the on-disk revocation"
        );
        assert!(
            !cache_allowed(),
            "the upload gate's fresh read refreshed the cache"
        );
        // A DAMAGED record fails closed for the cache too: a warm enabled
        // entry must not survive a file that no longer parses.
        persist_in(
            dir.path(),
            &record(Some(MATCH_SHARING_CURRENT_VERSION), Some(T1), None),
        )
        .unwrap();
        assert!(upload_allowed() && cache_allowed(), "warm enabled again");
        std::fs::write(dir.path().join(MATCH_SHARING_FILE), "{damaged").unwrap();
        assert!(
            !upload_allowed() && !cache_allowed(),
            "the cache gate must fail closed on a damaged record"
        );
        // The consent card's OWN read fails the cache closed as well: when the
        // card command observes the damage first, the mesh gate must not keep
        // a warm enabled entry until the poller's next tick.
        persist_in(
            dir.path(),
            &record(Some(MATCH_SHARING_CURRENT_VERSION), Some(T1), None),
        )
        .unwrap();
        assert!(
            match_sharing_get().is_ok() && upload_allowed() && cache_allowed(),
            "warm enabled again (card read)"
        );
        std::fs::write(dir.path().join(MATCH_SHARING_FILE), "{damaged").unwrap();
        assert!(
            match_sharing_get().is_err(),
            "the card surfaces the parse error"
        );
        assert!(
            !cache_allowed(),
            "the cache gate must fail closed after the card saw the damage"
        );
    }
}
