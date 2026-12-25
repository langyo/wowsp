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
//! Gating mirrors every other live tail, and adds the model's own by design:
//! - the SESSION SWITCH comes first: the source is OFF until the webui opts
//!   in through `live_winprob_set_enabled` (default OFF — a fresh install
//!   tails nothing). While it is off a tick costs one atomic load: no arena
//!   check, no file stat, no decode, no broadcast. The switch is read INSIDE
//!   the loop, so enabling takes effect on the next tick mid-session without
//!   spawning a second loop; the tail progress is dropped while off, so the
//!   first tick after a (re-)enable re-emits the current battle state
//!   instead of waiting for the container to grow;
//! - the arena watcher must have seen an arena file recently, so a stray
//!   temp container from an old session never feeds a phantom battle;
//! - the decode is skipped while the container size is unchanged;
//! - an undecodable read stays silent (debug log only) until the file grows;
//! - a PvE battle is not decoded at all (`meta::is_pve_battle`): an operation's
//!   or co-op's opposition is scripted, so a win probability over it would be
//!   a number about nothing — cheaper to never produce than to produce and
//!   discard on both windows.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Emitter};

use wowsp_tauri_shared::{CommandResult, WinprobFrame};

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

/// Session switch: the source stays idle until the webui opts in through
/// `live_winprob_set_enabled`. `false` at process start — the decode is
/// seconds-scale CPU work on the machine running the game, so nothing
/// tails the container until a surface actually asked for the estimate.
static ENABLED: AtomicBool = AtomicBool::new(false);

/// Whether the source is switched on (read once per tick).
pub(crate) fn is_enabled() -> bool {
    ENABLED.load(Ordering::Acquire)
}

/// The temp container being tailed.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TempContainer {
    path: PathBuf,
    size: u64,
}

/// Progress of the tail: what was last decoded, so a quiescent file costs one
/// stat per tick.
#[derive(Debug, Default, PartialEq, Eq)]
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
/// mid-write / undecodable / has no usable roster join / is a PvE battle —
/// the caller keeps its last frame and retries on the next growth.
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
    let match_group = raw.get("matchGroup").and_then(|v| v.as_str());
    let scenario = raw.get("scenario").and_then(|v| v.as_str());
    let event_type = raw.get("eventType").and_then(|v| v.as_str());
    let mut roster = wowsp_replay_core::meta::roster_from_raw(path, &raw);
    if roster.is_empty() {
        // The Lesta LIVE descriptor carries no roster at all (its block[1]
        // `playersPublicInfo` only lands when the battle settles). Without the
        // join the entity-create ship ids never resolve and the fold has no
        // sides, so the estimate would be absent for every Lesta battle. The
        // in-game probe's roster file is fresh and complete mid-battle, so it
        // stands in exactly as it does for the live self-stats path (see
        // `replay/streams.rs`'s identical fallback). The freshness gate anchors
        // on the temp container's CREATION time: its mtime advances with every
        // append, while the probe's write-once roster would read as stale in
        // any quiet phase.
        let battle_start = std::fs::metadata(path)
            .and_then(|m| m.created().or_else(|_| m.modified()))
            .ok();
        if let Some(synth) = super::probe_roster::synthesize_for_arena_since(
            path,
            raw.get("playerName").and_then(|v| v.as_str()),
            battle_start,
        ) {
            roster = synth;
        }
    }
    // PvE is refused HERE, before the decode: the model has no meaning for a
    // scripted opposition, and skipping the work keeps an operation or co-op
    // battle from costing a seconds-scale decode every growth step on top of
    // emitting a frame nobody may paint. This uses the app's own whole-battle
    // verdict; the frontend gate adds the scripted-tutorial check on top, so
    // the two agree on every shape this source actually emits — and the
    // frontend is the stricter of the pair by design.
    if wowsp_replay_core::meta::is_pve_battle(match_group, scenario, event_type, &roster) {
        return None;
    }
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

/// The per-tick decision resolved from stats only (cheap, async-safe): either
/// nothing to do, or a grown container whose read + decode must move to a
/// blocking thread so the runtime's workers are never held for the decode.
enum Tick {
    Idle,
    /// A grown container to read and decode. A step that yields no frame
    /// (mid-write, or a PvE battle) is silent until the file grows again —
    /// `decode_frame` answering `None` is that case.
    Decode {
        path: PathBuf,
        size: u64,
    },
}

/// Resolve one tick's work from the arena gate and the container's size. Never
/// blocks on the container's contents.
fn plan_tick(progress: &mut TailProgress) -> Tick {
    if !super::arena_info::arena_seen_within(ARENA_LIVE_WINDOW_SECS) {
        // No live arena → nothing to fold. Drop the tail so a later battle
        // starts from a clean size gate (a reused path must re-decode).
        progress.path = None;
        progress.last_size = 0;
        return Tick::Idle;
    }
    let Some(container) = find_container() else {
        progress.path = None;
        progress.last_size = 0;
        return Tick::Idle;
    };
    if !container_changed(progress, &container) {
        return Tick::Idle;
    }
    Tick::Decode {
        path: container.path,
        size: container.size,
    }
}

/// The per-tick session gate — `false` while the source is switched off. An
/// off tick also drops the tail progress, so the first tick after a
/// (re-)enable re-decodes the container: a consumer that missed the last
/// frame (the overlay was closed and reopened) gets the current state
/// instead of waiting for the file to grow.
fn gate_tick(progress: &mut TailProgress) -> bool {
    if is_enabled() {
        true
    } else {
        *progress = TailProgress::default();
        false
    }
}

/// One tick. The read + decode run on a blocking thread (`spawn_blocking`), so
/// the async worker is never held for the seconds-scale parse. Every failure is
/// silent (debug level at most) — an absent, mid-write or PvE container is the
/// normal path, not an error.
async fn tick_once(app: &AppHandle, progress: &mut TailProgress) {
    // Session switch first: an off tick must cost one atomic load — no
    // arena check, no stat, no decode, no broadcast.
    if !gate_tick(progress) {
        return;
    }
    let Tick::Decode { path, size } = plan_tick(progress) else {
        return;
    };
    let decode_path = path.clone();
    // `spawn_blocking` keeps the async worker free of the seconds-scale parse.
    // The joined value has to distinguish three outcomes, because they own the
    // size gate differently: a READ ERROR must not consume it (the next tick
    // has to retry the same growth step, or one transient I/O error would hold
    // a stale frame until the game happened to write again), while a read that
    // succeeded keeps it whether or not it produced a frame (a mid-write or
    // PvE container is decoded again only when it grows).
    let Ok(joined) =
        tauri::async_runtime::spawn_blocking(move || match std::fs::read(&decode_path) {
            Ok(bytes) => Ok(decode_frame(&decode_path, &bytes)),
            Err(_) => Err(()),
        })
        .await
    else {
        return;
    };
    let Ok(frame) = joined else {
        // The read failed: leave the gate untouched so the next tick retries.
        tracing::debug!(size, "live win-probability container read failed; retrying");
        return;
    };
    progress.path = Some(path);
    progress.last_size = size;
    let Some(frame) = frame else {
        tracing::debug!(
            size,
            "live win-probability container yielded no frame (mid-write or PvE)"
        );
        return;
    };
    if let Err(error) = app.emit(WINPROB_STATE_EVENT, &frame) {
        tracing::warn!(error = %error, "emit winprob state failed");
    }
}

/// Start the source: one async task, one tick per [`TICK`]. It ends with the
/// app runtime (no shutdown plumbing needed) and nothing is spawned twice
/// because the shell calls this once from setup. The task starts IDLE:
/// the loop reads the session switch above on every tick, so the shell
/// never spawns a second loop to "start" the source.
pub(crate) fn spawn(app: AppHandle) {
    drop(tauri::async_runtime::spawn(async move {
        let mut progress = TailProgress::default();
        let mut ticker = tokio::time::interval(TICK);
        loop {
            ticker.tick().await;
            tick_once(&app, &mut progress).await;
        }
    }));
}

/// `#[tauri::command]`: switch the live win-probability source on or off
/// for this session (default OFF; each surface that renders the estimate
/// re-asserts its preference). Takes effect on the next tick — the poll
/// loop is spawned once at setup and reads the switch inside the loop, so
/// enabling never spawns a second loop. Nothing persists: the default
/// returns with the process.
#[tauri::command]
pub fn live_winprob_set_enabled(enabled: bool) -> CommandResult<()> {
    let before = ENABLED.swap(enabled, Ordering::AcqRel);
    if before != enabled {
        tracing::info!(enabled, "live win-probability source switched");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The event name is spelled in one place per language (this constant,
    /// the overlay page's listener, and the main window's API wrapper).
    /// Pinning it here catches a rename on either side that would otherwise
    /// compile everywhere and silently never paint.
    #[test]
    fn event_name_is_the_shared_winprob_channel() {
        assert_eq!(WINPROB_STATE_EVENT, "wowsp://winprob-state");
    }

    /// The session switch is OFF at process start and gates every tick
    /// before any arena/file work: while off the tick is refused and the
    /// tail progress dropped; switching on mid-session opens the gate on
    /// the very next check, and off again just as fast. One test function
    /// owns the switch so the process-wide static is never contended.
    #[test]
    fn the_session_switch_defaults_off_and_gates_every_tick() {
        assert!(!is_enabled(), "a fresh process tails nothing");
        let mut progress = TailProgress {
            path: Some(PathBuf::from("temp.wowsreplay")),
            last_size: 4096,
        };
        assert!(!gate_tick(&mut progress), "off → the tick is refused");
        assert_eq!(
            progress,
            TailProgress::default(),
            "the tail progress is dropped, so a later enable re-decodes"
        );

        // Mid-session enable: the gate opens without any new loop.
        live_winprob_set_enabled(true).unwrap();
        assert!(is_enabled());
        progress.last_size = 4096;
        assert!(
            gate_tick(&mut progress),
            "on → the tick reaches the arena/file gates"
        );
        assert_eq!(
            progress.last_size, 4096,
            "an on tick leaves the progress alone"
        );

        // Mid-session disable: the very next gate check refuses again.
        live_winprob_set_enabled(false).unwrap();
        assert!(!is_enabled());
        assert!(!gate_tick(&mut progress));
        assert_eq!(progress, TailProgress::default());
    }
}
