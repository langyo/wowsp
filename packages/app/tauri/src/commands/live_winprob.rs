//! Live win-probability state source.
//!
//! The estimate's inputs are the in-progress replay container's battle state
//! (who is still afloat, how much hull is left, who holds the capture points)
//! plus the roster's career numbers. The ROSTER half is the frontend's own
//! business (its live surfaces already fetch those numbers); the CONTAINER
//! half is a replay decode — seconds-scale CPU work that must happen exactly
//! ONCE per battle regardless of which windows happen to be open.
//!
//! Both consumers are windows that appear and vanish independently:
//!
//!   - the `/live` roster panel (main window, a tab the user may never open);
//!   - the Tab overlay (a separate transparent window over the game, clicked
//!     through, with no Vue/Pinia and no stats pipeline of its own).
//!
//! Neither can own the decode: the overlay would need a replay decoder in a
//! bare-DOM page, and keying the poll off the panel means the overlay shows
//! nothing unless that tab is open — which is exactly when the user is NOT
//! looking at the Tab table. So the source lives here, next to the other live
//! tails (same shape as `commands::chat_translate::live`), and both consumers
//! ride it:
//!
//!   temp.<ext> (running install's replays dir)
//!     -> decode_replay_partial (tolerates the mid-write tail)
//!     -> finish_self_stream (Lesta arena synthesis + entity grouping)
//!     -> winprob::fold_state (the pure per-side fold, replay_core)
//!     -> a compact state frame on `wowsp://winprob-state`
//!
//! The frame carries only what the model needs, NOT the trajectories: a
//! late-battle container yields thousands of samples per ship, and shipping
//! them to two windows every five seconds would dwarf the number they feed.
//!
//! Gating mirrors every other live tail:
//! - the arena watcher must have seen an arena file recently, so a stray
//!   temp container from an old session never feeds a phantom battle;
//! - the decode is skipped while the container size is unchanged;
//! - an undecodable read stays silent (debug log only) until the file grows;
//! - PvE battles are refused by the CONSUMERS (the model refuses an operation's
//!   scripted opposition); this source simply reports the state it sees.

use std::path::{Path, PathBuf};
use std::time::Duration;

use tauri::{AppHandle, Emitter};

use wowsp_tauri_shared::WinprobFrame;

use super::{game_client, game_context};

/// Tauri event carrying the compact battle-state frame every live
/// win-probability consumer folds into the model.
pub(crate) const WINPROB_STATE_EVENT: &str = "wowsp://winprob-state";

/// Arena freshness gate — the same stall bound the overlay and the chat tail
/// use: a stale arena means the battle is over or the client left.
const ARENA_LIVE_WINDOW_SECS: u64 = 30 * 60;

/// Poll cadence. The decode is size-gated, so this is the file-stat cadence;
/// the game has first claim on the CPU and this must stay a rounding error.
const TICK: Duration = Duration::from_secs(5);

/// The temp container being tailed.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TempContainer {
    path: PathBuf,
    size: u64,
}

/// Progress of the tail: what was last decoded, so a quiescent file costs one
/// stat per tick.
#[derive(Debug, Default)]
struct TailProgress {
    path: Option<PathBuf>,
    last_size: u64,
}

/// Locate the in-progress container (the per-family `temp.<ext>` names the
/// live snapshot command resolves, preferring the most recently written).
fn find_container() -> Option<TempContainer> {
    let resolved = game_context::resolve_root(game_context::RootPreference::PreferRunning)?;
    let dir = game_context::replays_dir(&resolved.root);
    let mut best: Option<(std::time::SystemTime, TempContainer)> = None;
    for ext in game_client::replay_extensions() {
        let path = dir.join(format!("temp.{ext}"));
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        if best.as_ref().is_none_or(|(t, _)| modified >= *t) {
            best = Some((
                modified,
                TempContainer {
                    path,
                    size: meta.len(),
                },
            ));
        }
    }
    best.map(|(_, live)| live)
}

/// Whether this read needs a fresh decode: a new container (new battle or
/// client) or a grown one. A same-path, same-size read costs nothing.
fn container_changed(progress: &TailProgress, current: &TempContainer) -> bool {
    progress.path.as_deref() != Some(current.path.as_path()) || progress.last_size != current.size
}

/// Decode one container read into the compact frame. `None` when the read is
/// mid-write / undecodable / has no usable roster join — the caller keeps its
/// last frame and retries on the next growth.
fn decode_frame(path: &Path, bytes: &[u8]) -> Option<WinprobFrame> {
    let descriptor = wowsp_replay_core::meta::extract_descriptor_json(bytes)?;
    let raw: serde_json::Value = serde_json::from_str(&descriptor).ok()?;
    let battle = raw
        .get("dateTime")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let lesta = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(wowsp_replay_core::is_lesta_replay_extension);
    let client_version =
        wowsp_replay_core::meta::client_version_for_decode(raw.get("clientVersionFromExe"));
    let roster = wowsp_replay_core::meta::roster_from_raw(path, &raw);
    let mut candidates = std::collections::HashSet::new();
    for v in &roster {
        if v.ship_id > 0 {
            candidates.insert(v.ship_id as u32);
        }
    }
    let stream = wowsp_replay_core::meta::packet_stream_after_blocks(bytes)?;
    let decoded = wowsp_replay_core::decode_replay_partial(
        stream,
        &candidates,
        client_version.as_deref(),
        lesta,
    )
    .ok()?;
    let snapshot = wowsp_replay_core::assemble::finish_self_stream(decoded, lesta, &roster);
    wowsp_replay_core::winprob::fold_state(&snapshot, &battle)
}

/// One tick: observe the container, decode only when it grew, fold and emit.
/// Every failure is silent (debug level at most) — an absent or unreadable
/// container is the normal no-battle path, not an error.
fn tick_once(app: &AppHandle, progress: &mut TailProgress) {
    if !super::arena_info::arena_seen_within(ARENA_LIVE_WINDOW_SECS) {
        // No live arena → nothing to fold. Drop the tail so a later battle
        // starts from a clean size gate (a reused path must re-decode).
        progress.path = None;
        progress.last_size = 0;
        return;
    }
    let Some(container) = find_container() else {
        progress.path = None;
        progress.last_size = 0;
        return;
    };
    if !container_changed(progress, &container) {
        return;
    }
    // A failed read must NOT consume the size gate: the next tick has to
    // retry the same growth step, or one transient I/O error would leave the
    // frame stale until the game happened to write again.
    let Ok(bytes) = std::fs::read(&container.path) else {
        return;
    };
    progress.path = Some(container.path.clone());
    progress.last_size = container.size;
    let Some(frame) = decode_frame(&container.path, &bytes) else {
        tracing::debug!(
            path = %container.path.display(),
            size = container.size,
            "live win-probability container not decodable yet (mid-write read)"
        );
        return;
    };
    if let Err(error) = app.emit(WINPROB_STATE_EVENT, &frame) {
        tracing::warn!(error = %error, "emit winprob state failed");
    }
}

/// Start the source: one async task, one tick per [`TICK`]. It ends with the
/// app runtime (no shutdown plumbing needed) and nothing is spawned twice
/// because the shell calls this once from setup.
pub(crate) fn spawn(app: AppHandle) {
    drop(tauri::async_runtime::spawn(async move {
        let mut progress = TailProgress::default();
        let mut ticker = tokio::time::interval(TICK);
        loop {
            ticker.tick().await;
            tick_once(&app, &mut progress);
        }
    }));
}
