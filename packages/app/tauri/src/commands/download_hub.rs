//! The unified resource-download subsystem.
//!
//! Every artifact the app pulls from its GitHub-mirror ladder — the app
//! update installer, the resource pack (full archive and chain-patch
//! links), the baked data pack, the mod-hub packages, the AI decision-
//! model pack and the settings changelog's per-release notes
//! translations — downloads through this hub instead of each command
//! rolling its own engine. The hub's contract:
//!
//! - **FIFO queue**: jobs run strictly one at a time in arrival order,
//!   so exactly one download writes disk at any moment (a download can
//!   never contend with another for the platter or the mirror ladder).
//! - **Many readers, one writer**: mirrors are read in parallel (the
//!   optional race window probes every source at once; failover walks
//!   the ladder), but a single code path owns the part file. A dying
//!   mirror fails the attempt over to the next candidate FROM THE
//!   COMMITTED OFFSET — the progress bar can no longer restart from 0
//!   mid-download (the failure mode that used to read as "downloaded to
//!   100%, then started over").
//! - **Resume across passes**: the part file survives a failed or
//!   cancelled pass (only a verified success or a content change
//!   removes/reseeds it), so a retry continues where the last attempt
//!   died. The caller names the part file and owns its lifecycle; the
//!   hub only demands it be stable while retries can happen.
//! - **Stall bound**: every wait on the wire is capped — response
//!   headers at double the stall timeout, each body read at the stall
//!   timeout ([`DownloadRequest::stall_timeout`], 30 s by default) — so
//!   a mirror that answers and then goes silent fails its attempt in
//!   seconds and the ladder walks on from the committed offset, instead
//!   of pinning the single-writer queue until the (potentially
//!   hours-long) whole-request timeout. Heartbeat progress events keep
//!   the channel alive while stalled, so the UI tracks reality instead
//!   of freezing on the last chunk.
//! - **One progress channel**: `wowsp://download-progress` carries
//!   [`DownloadProgress`] for every context; UIs subscribe once and
//!   filter by kind/id.
//!
//! Deliberately NOT routed through the hub: pairing transfers (they pull
//! from a paired device over LAN/relay, not the mirror ladder, and keep
//! their own multiplexed `wowsp://pairing-progress` channel) and the
//! media image cache (latency-critical tiny fetches that must never
//! queue behind a ~1.2 GB pack). The changelog's notes translation is the
//! accepted exception to that tiny-fetch exclusion: silent, a few
//! kilobytes, and disk-cached after its first view, so the queue cost
//! stays on that first view (see `commands/changelog.rs`).

use anyhow::{anyhow, bail};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures::StreamExt;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;
use wowsp_tauri_shared::download::phase;
use wowsp_tauri_shared::{DOWNLOAD_PROGRESS_EVENT, DownloadProgress};

use super::network::HttpPair;
use super::upstream_health;

/// Progress-event cadence: the percent tick and the EWMA speed sample
/// both run on this clock so the webview isn't flooded per chunk.
const PROGRESS_TICK: Duration = Duration::from_millis(500);

/// Existing hub callers share an atomic cancellation flag. Poll it while
/// awaiting network I/O as well, so a stalled peer cannot hide a cancel
/// until the (potentially two-hour) request timeout.
const CANCEL_TICK: Duration = Duration::from_millis(25);

async fn cancelled(cancel: &AtomicBool) {
    while !cancel.load(Ordering::SeqCst) {
        tokio::time::sleep(CANCEL_TICK).await;
    }
}

/// Smoothing factor for the displayed download speed (EWMA over the
/// per-tick bytes/sec samples).
const SPEED_EWMA_ALPHA: f64 = 0.3;

/// Default per-read stall bound ([`DownloadRequest::stall_timeout`]): a
/// healthy stream — however slow — delivers *some* bytes well inside the
/// window, so only a dead peer trips it; the failed attempt then hands
/// the ladder to the next source from the committed offset instead of
/// pinning the single-writer queue until the (potentially hours-long)
/// whole-request timeout. Response headers get double the cap: a slow
/// origin fetch behind a proxy front legitimately delays TTFB longer
/// than inter-chunk gaps.
const DEFAULT_STALL_TIMEOUT: Duration = Duration::from_secs(30);

/// How much of the body each race probe reads before judging the mirror
/// (1 MiB is enough to rank throughput without buffering the artifact).
const RACE_PROBE_BYTES: u64 = 1024 * 1024;

/// A job waiting in the FIFO queue behind a running download is
/// announced with this one-shot event (the UI can show "queued").
static HUB_BUSY: AtomicBool = AtomicBool::new(false);

/// Monotonic job-key counter — cancels address jobs by id, several jobs
/// may share an id over time (mod packages reuse the entry id).
static JOB_SEQ: AtomicU64 = AtomicU64::new(0);

const JOB_QUEUED: u8 = 0;
const JOB_RUNNING: u8 = 1;
const JOB_CANCELLED: u8 = 2;

// ── Public request shape ──────────────────────────────────────────────────

/// One download job for [`transfer`].
#[derive(Debug, Clone)]
pub struct DownloadRequest {
    /// Job identity for events and cancels: `"update"`, `"res-pack"`,
    /// `"data-pack"`, or the mod-hub entry id for packages.
    pub id: String,
    /// Context owning the job (see `wowsp_tauri_shared::download::kind`).
    pub kind: String,
    /// Mirror ladder, preferred order. The race window (when enabled)
    /// reorders it by measured throughput; failover then walks it.
    pub sources: Vec<String>,
    /// The single part file the writer appends to. Must be stable across
    /// retries of the same artifact (that is what makes resume safe).
    pub part: PathBuf,
    /// Floor on a completed transfer: a body shorter than this is a
    /// mirror error page, not the artifact.
    pub min_bytes: u64,
    /// Ceiling on the transfer (data-pack cap); `None` = unbounded.
    pub max_bytes: Option<u64>,
    /// sha256 of the WHOLE file; verified streaming (prefix included
    /// when resuming). A mismatch truncates the part — the bytes cannot be
    /// trusted, the next pass starts clean.
    pub expected_sha256: Option<String>,
    /// Per-request total cap (reqwest `timeout` covers the whole request
    /// including the body stream). `None` = only the client's connect
    /// timeout applies.
    pub timeout: Option<Duration>,
    /// The longest wait with no new bytes from the mirror: response
    /// headers get double the value, each body read the value itself. A
    /// stalled peer errors its attempt early so the ladder walks on from
    /// the committed offset, instead of pinning the queue until the
    /// (potentially hours-long) whole-request timeout. `None` restores
    /// the unbounded historical wire behavior (nothing in production
    /// opts out); the heartbeat progress ticks run regardless, so the UI
    /// tracks a stalled transfer either way.
    pub stall_timeout: Option<Duration>,
    /// `Some(window)` → probe every source in parallel first and reorder
    /// the ladder by throughput (the update installer's race). `None` →
    /// straight ladder order.
    pub race_window: Option<Duration>,
    /// Whether an existing part file is a valid resume base. True only
    /// when the part is content-addressed (versioned name or verified
    /// sha); a shared scratch name (delta links) must restart clean.
    pub resume: bool,
    /// Error text returned (and shown) when the user cancels the job.
    pub cancel_msg: String,
    /// Progress aggregation base: bytes earlier segments of the same pass
    /// already committed (chain patches, multi-package installs).
    pub base_received: u64,
    /// Aggregation base for `total` (the pass total minus this segment).
    pub base_total: u64,
    /// Total-size fallback when the server sends none (manifest asset
    /// sizes); 0 = unknown.
    pub total_hint: u64,
    /// Static per-job detail merged into every progress event
    /// (`{segment, segments}` / `{package, packages}`).
    pub detail: Option<serde_json::Value>,
}

impl DownloadRequest {
    /// A request with the context-independent defaults filled in.
    #[must_use]
    pub fn new(id: &str, kind: &str, sources: Vec<String>, part: PathBuf) -> Self {
        Self {
            id: id.to_string(),
            kind: kind.to_string(),
            sources,
            part,
            min_bytes: 0,
            max_bytes: None,
            expected_sha256: None,
            timeout: None,
            stall_timeout: Some(DEFAULT_STALL_TIMEOUT),
            race_window: None,
            resume: false,
            cancel_msg: "download cancelled".to_string(),
            base_received: 0,
            base_total: 0,
            total_hint: 0,
            detail: None,
        }
    }
}

/// What [`transfer`] hands back: the completed part file and its size.
/// The caller renames/installs it — the hub never touches destinations.
#[derive(Debug, Clone)]
pub struct TransferDone {
    pub bytes: u64,
    pub path: PathBuf,
}

// ── Hub plumbing: FIFO worker + cancel registry ───────────────────────────

type CancelMap = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

struct Hub {
    tx: tokio::sync::mpsc::UnboundedSender<Job>,
}

static HUB: OnceLock<Hub> = OnceLock::new();
static CANCELS: OnceLock<CancelMap> = OnceLock::new();
static PENDING_CANCELS: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();

fn cancels() -> &'static CancelMap {
    CANCELS.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}

fn hub() -> &'static Hub {
    HUB.get_or_init(|| {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(worker(rx));
        Hub { tx }
    })
}

struct Job {
    req: DownloadRequest,
    app: Option<AppHandle>,
    cancel: Arc<AtomicBool>,
    /// Only the winner of QUEUED -> RUNNING may start a writer. A caller
    /// that wins QUEUED -> CANCELLED can return before the worker is free.
    state: Arc<AtomicU8>,
    waiter: tokio::sync::oneshot::Sender<anyhow::Result<TransferDone>>,
    /// Registry key — distinct from `req.id` so repeated ids (mod
    /// packages) never collide in the cancel map.
    key: String,
}

/// Queue one download and resolve with its outcome. Jobs run strictly in
/// arrival order; [`cancel`] tears a queued or running job down
/// cooperatively. `app` is `None` for headless callers (startup ensure
/// paths): the transfer runs, the progress events are simply not emitted.
pub async fn transfer(
    app: Option<&AppHandle>,
    req: DownloadRequest,
) -> anyhow::Result<TransferDone> {
    transfer_on(hub(), app, req).await
}

/// The same queue protocol with a caller-owned worker for isolated tests.
async fn transfer_on(
    hub: &Hub,
    app: Option<&AppHandle>,
    req: DownloadRequest,
) -> anyhow::Result<TransferDone> {
    let (waiter, mut done) = tokio::sync::oneshot::channel();
    let cancel = Arc::new(AtomicBool::new(false));
    let state = Arc::new(AtomicU8::new(JOB_QUEUED));
    let cancel_msg = req.cancel_msg.clone();
    let key = format!(
        "{}/{}#{}",
        req.kind,
        req.id,
        JOB_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    if let Ok(mut map) = cancels().lock() {
        map.insert(key.clone(), Arc::clone(&cancel));
    }
    // Consume a cancel pressed while this pass was still resolving
    // (probes / manifest fetches run before the job is queued): the job
    // fails without waiting for unrelated downloads ahead of it.
    {
        let scope = format!("{}/{}", req.kind, req.id);
        let consumed = match pending_cancels().lock() {
            Ok(mut pending) => pending.remove(&scope),
            Err(_) => false,
        };
        if consumed {
            if let Ok(mut map) = cancels().lock() {
                map.remove(&key);
            }
            return Err(anyhow::Error::msg(cancel_msg));
        }
    }
    if cancel.load(Ordering::SeqCst) {
        if let Ok(mut map) = cancels().lock() {
            map.remove(&key);
        }
        return Err(anyhow::Error::msg(cancel_msg));
    }
    if let Some(app) = app.filter(|_| HUB_BUSY.load(Ordering::SeqCst)) {
        // Someone else's download owns the pipe — say so once so the UI
        // can render a waiting state instead of a frozen bar. `received`
        // is segment-local here; `emit` adds the pass's aggregation base.
        emit(Some(app), &req, phase::QUEUED, 0, 0, 0.0, None);
    }
    let sent = hub.tx.send(Job {
        req,
        app: app.cloned(),
        cancel: Arc::clone(&cancel),
        state: Arc::clone(&state),
        waiter,
        key: key.clone(),
    });
    if sent.is_err() {
        // The worker is gone (runtime shutdown) — drop the registry entry
        // so the key cannot leak.
        if let Ok(mut map) = cancels().lock() {
            map.remove(&key);
        }
        return Err(anyhow!("download hub worker is gone"));
    }
    let result = tokio::select! {
        result = &mut done => result,
        () = cancelled(&cancel) => {
            if state.compare_exchange(
                JOB_QUEUED,
                JOB_CANCELLED,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ).is_ok() {
                // The queued tombstone cannot start a writer. Remove only
                // this attempt so it cannot absorb a retry's pending cancel.
                if let Ok(mut map) = cancels().lock() {
                    map.remove(&key);
                }
                return Err(anyhow::Error::msg(cancel_msg));
            }
            // A writer already owns the part file. Do not release the
            // caller until that writer has stopped and dropped its file.
            done.await
        }
    };
    match result {
        Ok(result) => result,
        Err(_) => Err(anyhow!("download job was dropped by the hub worker")),
    }
}

/// Flag the queued or running job(s) under `(kind, id)` for
/// cancellation. The running attempt interrupts pending network I/O,
/// keeps its part file (resume base for a later retry) and fails with
/// the request's `cancel_msg`; a still-queued job fails without waiting
/// for the active download. When no job is registered yet — the caller's
/// resolve phase (version probes, manifest fetches) runs BEFORE `transfer` — the
/// request is remembered and consumed by the next `transfer` under the
/// same key, so a cancel pressed during resolution is never lost.
/// The kind scopes the match: a mod-hub entry literally named "update"
/// must never cancel the app-update pass.
pub fn cancel(kind: &str, id: &str) {
    let scope = format!("{kind}/{id}");
    let prefix = format!("{scope}#");
    if let Ok(map) = cancels().lock() {
        let mut matched = false;
        for (key, flag) in map.iter() {
            if key.starts_with(&prefix) {
                flag.store(true, Ordering::SeqCst);
                matched = true;
            }
        }
        if !matched {
            // No live job under this scope — leave a sticky request for
            // the resolve phase that precedes the next transfer.
            if let Ok(mut pending) = pending_cancels().lock() {
                pending.insert(scope);
            }
        }
    }
}

/// Scopes with a cancel requested while no job was registered (consumed
/// by the next [`transfer`] under the same scope).
fn pending_cancels() -> &'static Mutex<std::collections::HashSet<String>> {
    PENDING_CANCELS.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

/// Drop a stale pending cancel for `(kind, id)`. Every cancellable pass
/// calls this at its ENTRY — before its resolve phase — so a cancel that
/// landed while no job existed (pressed during the previous pass's
/// apply/assemble tail, after its job was deregistered) can never poison
/// THIS user-initiated attempt. Cancels pressed after the entry — during
/// resolution or the transfer itself — are unaffected: they target the
/// pass that is now visibly running.
pub fn clear_pending(kind: &str, id: &str) {
    let scope = format!("{kind}/{id}");
    if let Ok(mut pending) = pending_cancels().lock() {
        pending.remove(&scope);
    }
}

/// Whether a cancel request is currently pending for `(kind, id)` before
/// any transfer job has registered (checked during resolve phases such as
/// manifest / delta-edge lookups).
pub fn is_pending_cancel(kind: &str, id: &str) -> bool {
    let scope = format!("{kind}/{id}");
    pending_cancels()
        .lock()
        .map(|pending| pending.contains(&scope))
        .unwrap_or(false)
}

/// Completes as soon as a pending cancel appears for `(kind, id)`. Lets
/// resolve phases (manifest fetches, delta discovery) abort within
/// [`CANCEL_TICK`] when the user clicks × instead of stranding the card
/// until network timeouts expire.
pub async fn cancelled_scope(kind: &str, id: &str) {
    while !is_pending_cancel(kind, id) {
        tokio::time::sleep(CANCEL_TICK).await;
    }
}

async fn worker(mut rx: tokio::sync::mpsc::UnboundedReceiver<Job>) {
    while let Some(job) = rx.recv().await {
        if job
            .state
            .compare_exchange(JOB_QUEUED, JOB_RUNNING, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            if let Ok(mut map) = cancels().lock() {
                map.remove(&job.key);
            }
            let _ = job.waiter.send(Err(anyhow::Error::msg(job.req.cancel_msg)));
            continue;
        }
        HUB_BUSY.store(true, Ordering::SeqCst);
        // Run the body in its own task: a panic inside one download must
        // fail that job, not kill the queue (every later job would hang).
        let ran = tokio::spawn(run_transfer(
            job.app.clone(),
            job.req.clone(),
            Arc::clone(&job.cancel),
        ))
        .await;
        let result = match ran {
            Ok(r) => r,
            Err(e) => Err(anyhow!("download task panicked: {e}")),
        };
        HUB_BUSY.store(false, Ordering::SeqCst);
        if let Ok(mut map) = cancels().lock() {
            map.remove(&job.key);
        }
        let _ = job.waiter.send(result);
    }
}

// ── Pure helpers ──────────────────────────────────────────────────────────

/// Parse a `Content-Range: bytes <start>-<end>/<len|*>` header value.
/// `None` on any other shape; `Some((start, None))` for an unknown total.
fn parse_content_range(value: &str) -> Option<(u64, Option<u64>)> {
    let value = value.trim().strip_prefix("bytes ")?;
    let (range, total) = value.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start: u64 = start.trim().parse().ok()?;
    let end: u64 = end.trim().parse().ok()?;
    if end < start {
        return None;
    }
    let total = match total.trim() {
        "*" => None,
        n => Some(n.parse().ok()?),
    };
    Some((start, total))
}

/// The 416 flavour of Content-Range — `bytes */<total>` — carries no
/// range, only the size the request failed against.
fn parse_unsatisfiable_total(value: &str) -> Option<u64> {
    let value = value.trim().strip_prefix("bytes */")?;
    value.trim().parse().ok()
}

/// Instantaneous speed in bytes/sec over the elapsed window; a zero
/// window yields 0 instead of infinity.
fn speed_bps(delta: u64, elapsed: Duration) -> f64 {
    if elapsed.is_zero() {
        0.0
    } else {
        delta as f64 / elapsed.as_secs_f64()
    }
}

/// Exponential moving average: `prev + alpha * (sample - prev)`. Seeded
/// at 0 the estimate climbs toward a steady sample without overshooting.
fn ewma(prev: f64, sample: f64, alpha: f64) -> f64 {
    prev + alpha * (sample - prev)
}

/// The displayed `received` for a progress tick: while a sha256 still has
/// to confirm the body, a tick must never claim received == total — a
/// mismatch restart would briefly repaint the "finished, then restarted"
/// picture this hub exists to kill. Only the terminal event (post-verify,
/// in [`run_transfer`]) shows the full count.
fn tick_received(expected: &Option<String>, total: Option<u64>, committed: u64) -> u64 {
    match (expected, total) {
        (Some(_), Some(t)) if committed >= t => t.saturating_sub(1),
        _ => committed,
    }
}

/// Probe score for the race window: bytes/second; failures rank last
/// forever (they stay ladder-ordered last-resort failovers).
fn probe_score(result: Option<(u64, Duration)>) -> f64 {
    result.map_or(f64::NEG_INFINITY, |(bytes, elapsed)| {
        speed_bps(bytes, elapsed)
    })
}

/// Ladder order after probing: successful probes by throughput (ties
/// keep ladder order), failures after in ladder order.
fn order_by_probe(results: &[Option<(u64, Duration)>]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..results.len()).collect();
    order.sort_by(|&a, &b| {
        probe_score(results[b])
            .partial_cmp(&probe_score(results[a]))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    order
}

// ── Progress emission ─────────────────────────────────────────────────────

/// EWMA speed tracker shared across the failover attempts of one job.
/// A mirror switch to the NEXT offset keeps the window open (the rate
/// stays continuous); any REGRESSION of the byte counter (a 200-restart,
/// a rollback, a sha-mismatch restart) re-seeds it via [`reset`] so the
/// old anchor cannot saturate every delta to zero.
struct SpeedTracker {
    last_bytes: u64,
    last_tick: Instant,
    speed: f64,
}

impl SpeedTracker {
    /// Tracker for a resumed pass: the anchor is the on-disk resume base,
    /// so the first tick's delta covers only the NEWLY fetched bytes (a
    /// zero anchor would bill the whole pre-existing prefix to the first
    /// window and paint a huge speed spike).
    fn new_seeded(anchor: u64) -> Self {
        Self {
            last_bytes: anchor,
            last_tick: Instant::now(),
            speed: 0.0,
        }
    }

    /// Re-seed after a mirror failure, 200-restart, or sha-mismatch rollback.
    /// Anchoring at `anchor` (the surviving on-disk offset, e.g. `rollback_to`)
    /// prevents a resumed failover from billing the whole pre-existing prefix
    /// to the next mirror's first tick.
    fn reset_to(&mut self, anchor: u64) {
        self.last_bytes = anchor;
        self.last_tick = Instant::now();
        self.speed = 0.0;
    }

    /// Anchor the sampling window when response headers arrive so slow DNS/TLS
    /// /header waits are never billed against the first streamed body tick.
    fn mark_stream_start(&mut self, committed: u64) {
        self.last_bytes = committed;
        self.last_tick = Instant::now();
    }

    /// Fold the committed byte count into the EWMA once at least `min_dt` has
    /// elapsed since the previous sample, and return the current estimate.
    fn sample_with_floor(&mut self, committed: u64, min_dt: Duration) -> f64 {
        let now = Instant::now();
        let dt = now.saturating_duration_since(self.last_tick);
        if dt >= min_dt {
            let sample = speed_bps(committed.saturating_sub(self.last_bytes), dt);
            self.speed = ewma(self.speed, sample, SPEED_EWMA_ALPHA);
            self.last_bytes = committed;
            self.last_tick = now;
        }
        self.speed
    }

    /// Fold the committed byte count into the EWMA from a tick-gated caller
    /// (500 ms cadence). Uses [`SPEED_MIN_WINDOW`] as a noise floor rather than
    /// a strict `>= PROGRESS_TICK` cliff so minor timer jitter (e.g. 499.9 ms)
    /// never drops every second speed sample.
    fn sample(&mut self, committed: u64) -> f64 {
        self.sample_with_floor(committed, SPEED_MIN_WINDOW)
    }

    /// The current estimate without folding a new sample (used when headers
    /// arrive before the first chunk window closes).
    fn current(&self) -> f64 {
        self.speed
    }

    /// Estimate for a heartbeat tick:
    /// - If bytes arrived since the last sample (slow chunky stream whose
    ///   chunks arrive slightly slower than [`PROGRESS_TICK`]), fold the
    ///   real sample so the readout never stays pinned at 0 B/s.
    /// - If no bytes have arrived for at least [`SPEED_DECAY_AFTER`], fold
    ///   a zero-delta sample so a genuinely stalled mirror decays toward 0
    ///   instead of freezing its pre-stall rate until stall failover.
    /// - Otherwise (one quiet tick on a healthy chunky stream), keep the
    ///   last estimate steady.
    fn heartbeat(&mut self, committed: u64, last_byte_at: Instant) -> f64 {
        if committed > self.last_bytes {
            return self.sample(committed);
        }
        if last_byte_at.elapsed() >= SPEED_DECAY_AFTER {
            let speed = self.sample(committed);
            if speed < 1.0 {
                self.speed = 0.0;
            }
        }
        self.speed
    }
}

/// Minimum sampling interval inside tick-gated [`SpeedTracker::sample`] calls
/// (avoids division-by-tiny-dt spikes on sub-millisecond terminal finishes
/// while never dropping a 500 ms tick that landed a few microseconds early).
const SPEED_MIN_WINDOW: Duration = Duration::from_millis(50);

/// Silence window before heartbeat ticks start decaying the displayed speed
/// toward zero: short pauses on chunky streams hold steady, while genuinely
/// stalled links decay instead of showing a frozen historical speed.
const SPEED_DECAY_AFTER: Duration = Duration::from_secs(2);

fn emit(
    app: Option<&AppHandle>,
    req: &DownloadRequest,
    phase_name: &str,
    received: u64,
    total: u64,
    speed_bps: f64,
    error: Option<String>,
) {
    let Some(app) = app else { return };
    let progress = DownloadProgress {
        id: req.id.clone(),
        kind: req.kind.clone(),
        phase: phase_name.to_string(),
        received: req.base_received + received,
        total: if total > 0 { req.base_total + total } else { 0 },
        speed_bps,
        detail: req.detail.clone(),
        error,
    };
    let _ = app.emit(DOWNLOAD_PROGRESS_EVENT, progress);
}

// ── The transfer engine ───────────────────────────────────────────────────

/// Run one job: optional race → ladder walk with per-attempt atomic
/// rollback → verification. The part file keeps its pre-pass length on
/// every failure path (that is the resume base of the next try).
async fn run_transfer(
    app: Option<AppHandle>,
    req: DownloadRequest,
    cancel: Arc<AtomicBool>,
) -> anyhow::Result<TransferDone> {
    if cancel.load(Ordering::SeqCst) {
        return Err(anyhow::Error::msg(req.cancel_msg.clone()));
    }
    let clients = HttpPair::build(|b| b)?;

    if let Some(parent) = req.part.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| anyhow!("create {}: {e}", parent.display()))?;
        }
    }

    // Resume base: the on-disk part length when the request vouches for
    // its content (versioned name or verified sha); otherwise a fresh
    // start (a scratch part may hold a previous, different artifact).
    let mut committed = 0u64;
    if req.resume {
        committed = tokio::fs::metadata(&req.part)
            .await
            .map(|m| m.len())
            .unwrap_or(0);
    } else if tokio::fs::try_exists(&req.part).await.unwrap_or(false) {
        truncate_part(&req.part, 0).await?;
    }
    let mut hasher = Sha256::new();
    if req.expected_sha256.is_some() && committed > 0 {
        hash_prefix(&req.part, committed, &mut hasher).await?;
    }

    let raced = req.race_window.is_some() && req.sources.len() > 1;
    let sources = match req.race_window.filter(|_| req.sources.len() > 1) {
        Some(window) => {
            tokio::select! {
                biased;
                () = cancelled(&cancel) => return Err(anyhow::Error::msg(req.cancel_msg.clone())),
                sources = race_reorder(&clients, &req.sources, committed, window, app.as_ref(), &req) => sources,
            }
        },
        None => req.sources.clone(),
    };

    if !raced && !sources.is_empty() {
        // Transition out of any prior `queued` / `verify` phase as soon as
        // this job owns the worker (including single-source requests whose
        // `race_window` was skipped) so slow header waits never appear stuck
        // waiting on another download.
        emit(
            app.as_ref(),
            &req,
            phase::RACE,
            committed,
            req.total_hint,
            0.0,
            None,
        );
    }

    let mut tracker = SpeedTracker::new_seeded(committed);
    let mut last_err = anyhow!("no mirror attempted");
    for (idx, url) in sources.iter().enumerate() {
        let mut retried_clean = false;
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err(anyhow::Error::msg(req.cancel_msg.clone()));
            }
            let attempt_start = committed;
            let hasher_snapshot = hasher.clone();
            let mut restarted = false;
            let mut retry_same_source = false;
            match attempt(
                &clients,
                url,
                &req,
                &cancel,
                app.as_ref(),
                &mut committed,
                &mut hasher,
                &mut tracker,
                &mut restarted,
                &mut retry_same_source,
            )
            .await
            {
                Ok(()) => {
                    if let Some(expected) = &req.expected_sha256 {
                        // Finalize a CLONE: a mismatch is treated as one more
                        // failed attempt (a stale mirror cache can be outrun
                        // by the next candidate), so the running hasher must
                        // survive for the retry.
                        let got = hex::encode(hasher.clone().finalize());
                        if !got.eq_ignore_ascii_case(expected) {
                            last_err = anyhow!(
                                "sha256 mismatch (got {}, expected {expected}) — likely a truncated or corrupted mirror copy",
                                &got[..got.len().min(12)]
                            );
                            // The bytes on disk (resume prefix included) are
                            // untrustworthy: empty the part before resetting
                            // the hasher. Ignoring a failed delete (e.g. a
                            // Windows scanner holding a deny-delete handle)
                            // would append clean bytes after an unhashed prefix.
                            truncate_part(&req.part, 0).await?;
                            committed = 0;
                            hasher = Sha256::new();
                            tracker.reset_to(0);
                            if attempt_start > 0 && !restarted && !retried_clean {
                                // The mismatch may have come from a stale
                                // on-disk resume prefix rather than this
                                // mirror (skip if `restarted` — the mirror
                                // already ignored Range and served the full
                                // corrupt body from byte 0) — give this source
                                // one clean pass from byte 0 before abandoning.
                                retried_clean = true;
                                emit(
                                    app.as_ref(),
                                    &req,
                                    phase::RACE,
                                    0,
                                    req.total_hint,
                                    0.0,
                                    None,
                                );
                                continue;
                            }
                            if idx + 1 < sources.len() {
                                emit(
                                    app.as_ref(),
                                    &req,
                                    phase::RACE,
                                    0,
                                    req.total_hint,
                                    0.0,
                                    None,
                                );
                            }
                            break;
                        }
                    }
                    // Terminal download event: the only moment received may
                    // equal total — the file is complete and verified.
                    emit(
                        app.as_ref(),
                        &req,
                        phase::DOWNLOAD,
                        committed,
                        committed,
                        tracker.sample(committed),
                        None,
                    );
                    tracing::info!(id = %req.id, bytes = committed, "download complete");
                    return Ok(TransferDone {
                        bytes: committed,
                        path: req.part.clone(),
                    });
                },
                Err(e) if e.to_string() == req.cancel_msg => {
                    // A cancelled attempt keeps its bytes — they are the
                    // resume base of the next try.
                    return Err(e);
                },
                Err(e) => {
                    // Roll the part back to a consistent pre-attempt state so
                    // the next mirror appends onto clean bytes. A normal
                    // failure rewinds to the attempt's start offset (the
                    // resume base stays valid); an attempt that RESTARTED from
                    // byte 0 (mirror ignored Range, or an oversized stale part
                    // drew HTTP 416) already discarded that base — rewinding
                    // to `attempt_start` would only extend the file with a
                    // zero-filled hole or preserve the oversized part, so it
                    // rewinds to 0 with a fresh hasher instead. `committed`
                    // follows the file in both cases: a later ranged GET must
                    // never start beyond what is actually on disk.
                    let rollback_to = if restarted { 0 } else { attempt_start };
                    truncate_part(&req.part, rollback_to).await?;
                    hasher = if restarted {
                        Sha256::new()
                    } else {
                        hasher_snapshot
                    };
                    committed = rollback_to;
                    tracker.reset_to(rollback_to);
                    // The support-log fork: every failed attempt (a stalled
                    // mirror in particular) leaves one line, so "the update
                    // sat at 0 KB/s" has an answer in a player's bundle.
                    tracing::warn!(url = %url, error = %e, "download attempt failed");
                    last_err = e;
                    if retry_same_source && attempt_start > 0 && !retried_clean {
                        // Oversized stale resume base (HTTP 416) was just
                        // cleared to 0 — retry the same source cleanly once.
                        retried_clean = true;
                        emit(
                            app.as_ref(),
                            &req,
                            phase::RACE,
                            committed,
                            req.total_hint,
                            0.0,
                            None,
                        );
                        continue;
                    }
                    if idx + 1 < sources.len() {
                        // Moving to the next mirror: reset the UI out of the
                        // failed mirror's pre-rollback progress while waiting
                        // for the next mirror's headers.
                        emit(
                            app.as_ref(),
                            &req,
                            phase::RACE,
                            committed,
                            req.total_hint,
                            0.0,
                            None,
                        );
                    }
                    break;
                },
            }
        }
    }
    bail!("download {}: {last_err}", req.id)
}

/// One mirror attempt: a ranged GET from `committed`, streamed to the
/// part file (the single writer). Fails without corrupting the part —
/// the caller truncates back to the attempt's start offset on error
/// (byte 0 when this attempt reports `restarted`, see there).
#[allow(clippy::too_many_arguments)]
async fn attempt(
    clients: &HttpPair,
    url: &str,
    req: &DownloadRequest,
    cancel: &Arc<AtomicBool>,
    app: Option<&AppHandle>,
    committed: &mut u64,
    hasher: &mut Sha256,
    tracker: &mut SpeedTracker,
    restarted: &mut bool,
    retry_same_source: &mut bool,
) -> anyhow::Result<()> {
    // The ranged GET is replayable (headers only), so it rides the
    // proxy→direct chain INSIDE the cancellation select — a stalled
    // proxy arm fails over at the transport level instead of eating the
    // whole per-attempt timeout, and cancel still aborts whichever arm
    // is in flight. The streamed body afterwards is read once, off the
    // response the chain landed on.
    //
    // The header wait itself is stall-capped at double the body-read
    // bound: `connect_timeout` covers only TCP/TLS/tunnel setup, so a
    // proxy or mirror that accepts the connection and then never
    // returns headers would otherwise pin the attempt until the
    // whole-request timeout.
    let host = upstream_health::host_of_url(url).to_string();
    let header_cap = req.stall_timeout.map(|t| t.saturating_mul(2));
    let mut response = tokio::select! {
        biased;
        () = cancelled(cancel) => return Err(anyhow::Error::msg(req.cancel_msg.clone())),
        response = async {
            let wait =
                upstream_health::send_with_fallback(clients, &host, "download", |client| {
                    let mut request = client.get(url);
                    if *committed > 0 {
                        request = request
                            .header(reqwest::header::RANGE, format!("bytes={}-", *committed));
                    }
                    if let Some(timeout) = req.timeout {
                        request = request.timeout(timeout);
                    }
                    request
                });
            match header_cap {
                Some(cap) => tokio::time::timeout(cap, wait)
                    .await
                    .map_err(|_| anyhow!("{url}: no response headers within {cap:?}"))?
                    .map_err(|e| anyhow!("{url}: {e}")),
                None => wait.await.map_err(|e| anyhow!("{url}: {e}")),
            }
        } => response?,
    };
    let status = response.status();

    let mut local_restarted = false;
    let total: Option<u64> = if status == reqwest::StatusCode::PARTIAL_CONTENT {
        let header = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let (start, total) = parse_content_range(header)
            .ok_or_else(|| anyhow!("{url}: unparseable Content-Range `{header}`"))?;
        if start != *committed {
            return Err(anyhow!(
                "{url}: mirror resumed at byte {start}, expected {committed}"
            ));
        }
        total
    } else if status == reqwest::StatusCode::OK {
        // A plain 200 over a resume request: the mirror ignored Range —
        // the body starts at byte 0 and the part must restart clean.
        local_restarted = *committed > 0;
        response.content_length()
    } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        // "Offset beyond the end of the file": a previous pass already
        // pulled the whole artifact and only the follow-up (rename /
        // install) failed. Nothing more to stream — accept the part as
        // complete. Guards: the min-bytes floor keeps error pages out,
        // and the 416's `Content-Range: bytes */<total>` (RFC SHOULD, not
        // MUST) must confirm the size — mandatory for callers that set
        // no `expected_sha256` to catch a truncated body afterwards
        // (every current app-channel transfer carries the official
        // digest, but a header-less 416 here could still spawn a
        // cut-off artifact for a future caller without one).
        let declared = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_unsatisfiable_total);
        let size_confirmed = declared.is_some_and(|t| t == *committed);
        let sha_backstops = req.expected_sha256.is_some();
        if *committed >= req.min_bytes && (size_confirmed || (declared.is_none() && sha_backstops))
        {
            return Ok(());
        }
        if declared.is_some_and(|t| *committed > t) {
            // Local part exceeds the remote artifact (e.g. a leftover part
            // from an older, larger version): force rollback to 0 and allow
            // one clean retry of this source from byte 0.
            *restarted = true;
            *retry_same_source = true;
        }
        return Err(anyhow!("{url}: HTTP 416 at offset {committed}"));
    } else {
        return Err(anyhow!("{url}: HTTP {status}"));
    };
    if let Some(max) = req.max_bytes {
        if let Some(declared) = total {
            if declared > max {
                return Err(anyhow!(
                    "{url}: {declared} bytes exceeds the {max}-byte cap"
                ));
            }
        }
    }
    // Only a SERVER-declared size is enforced (short read / overshoot);
    // the caller's total_hint is display-only — catalog sizes can be
    // KiB-rounded, and a rounded hint must not fail an honest body.
    let server_total = total.filter(|t| *t > 0);
    let total = server_total.or(if req.total_hint > 0 {
        Some(req.total_hint)
    } else {
        None
    });

    if local_restarted {
        truncate_part(&req.part, 0).await?;
        *committed = 0;
        *hasher = Sha256::new();
        tracker.reset_to(0);
        *restarted = true;
    }

    let mut file = tokio::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&req.part)
        .await
        .map_err(|e| anyhow!("open {}: {e}", req.part.display()))?;

    // Anchor speed sampling at header arrival (never bill header latency to
    // the first body tick) and announce the streaming phase immediately.
    tracker.mark_stream_start(*committed);
    emit(
        app,
        req,
        phase::DOWNLOAD,
        tick_received(&req.expected_sha256, total, *committed),
        total.unwrap_or(0),
        tracker.current(),
        None,
    );

    let mut last_emit = Instant::now();
    let mut last_byte_at = Instant::now();
    let mut next_heartbeat = tokio::time::Instant::now() + PROGRESS_TICK;
    let stall = req.stall_timeout;
    let mut stall_deadline = stall.map(|bound| tokio::time::Instant::now() + bound);
    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            drop(file);
            return Err(anyhow::Error::msg(req.cancel_msg.clone()));
        }
        let next_chunk = tokio::select! {
            biased;
            () = cancelled(cancel) => {
                let _ = file.flush().await;
                return Err(anyhow::Error::msg(req.cancel_msg.clone()));
            },
            // The stall bound lives outside the loop and only advances when
            // non-empty bytes arrive: heartbeat ticks must NEVER reset it
            // (wrapping `response.chunk()` in a per-iteration `timeout` let
            // the 500 ms heartbeat disarm the 30 s stall bound forever).
            () = async {
                match stall_deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending().await,
                }
            } => {
                let bound = stall.unwrap_or(DEFAULT_STALL_TIMEOUT);
                let _ = file.flush().await;
                drop(file);
                return Err(anyhow!("{url}: mirror stalled — no bytes for {bound:?}"));
            },
            chunk = response.chunk() => chunk,
            // Heartbeat: keep the progress channel ticking even on slow or
            // silent mirrors. Slow chunky streams that received bytes since
            // the last sample fold their real rate here; prolonged silence
            // decays the speed toward zero instead of freezing a stale rate.
            () = tokio::time::sleep_until(next_heartbeat) => {
                let speed = tracker.heartbeat(*committed, last_byte_at);
                last_emit = Instant::now();
                next_heartbeat = tokio::time::Instant::now() + PROGRESS_TICK;
                emit(
                    app,
                    req,
                    phase::DOWNLOAD,
                    tick_received(&req.expected_sha256, total, *committed),
                    total.unwrap_or(0),
                    speed,
                    None,
                );
                continue;
            },
        };
        match next_chunk {
            Ok(Some(chunk)) => {
                if !chunk.is_empty() {
                    last_byte_at = Instant::now();
                    stall_deadline = stall.map(|bound| tokio::time::Instant::now() + bound);
                }
                if let Some(max) = req.max_bytes {
                    if *committed + chunk.len() as u64 > max {
                        return Err(anyhow!("{url}: body exceeds the {max}-byte cap"));
                    }
                }
                file.write_all(&chunk)
                    .await
                    .map_err(|e| anyhow!("write {}: {e}", req.part.display()))?;
                if req.expected_sha256.is_some() {
                    hasher.update(&chunk);
                }
                *committed += chunk.len() as u64;
                if server_total.is_some_and(|t| *committed > t) {
                    // More bytes than the mirror declared: a mixed/garbage
                    // body — fail the attempt before it corrupts further.
                    return Err(anyhow!("{url}: stream exceeded its declared size"));
                }
                if last_emit.elapsed() >= PROGRESS_TICK {
                    let speed = tracker.sample(*committed);
                    last_emit = Instant::now();
                    next_heartbeat = tokio::time::Instant::now() + PROGRESS_TICK;
                    emit(
                        app,
                        req,
                        phase::DOWNLOAD,
                        tick_received(&req.expected_sha256, total, *committed),
                        total.unwrap_or(0),
                        speed,
                        None,
                    );
                }
            },
            Ok(None) => {
                file.flush()
                    .await
                    .map_err(|e| anyhow!("flush {}: {e}", req.part.display()))?;
                drop(file);
                if let Some(t) = server_total.filter(|t| *committed != *t) {
                    return Err(anyhow!("{url}: short read — {committed} of {t} bytes"));
                }
                if *committed < req.min_bytes {
                    return Err(anyhow!(
                        "{url}: {} bytes is below the {}-byte floor — the mirror returned an error page, not the artifact",
                        *committed,
                        req.min_bytes
                    ));
                }
                return Ok(());
            },
            Err(e) => {
                let _ = file.flush().await;
                drop(file);
                return Err(anyhow!("{url}: {e}"));
            },
        }
    }
}

// ── Race window ───────────────────────────────────────────────────────────

/// One parallel probe: open a ranged GET and read up to
/// [`RACE_PROBE_BYTES`] or the window, whichever ends first. Returns the
/// bytes read and how long they took (the throughput proxy for
/// ordering). `None` = the source did not serve usable bytes in time.
async fn probe_source(
    clients: &HttpPair,
    url: &str,
    offset: u64,
    window: Duration,
) -> Option<(u64, Duration)> {
    let started = Instant::now();
    let probe = async {
        // Same chain as the real attempt: the race window measures
        // whichever path serves bytes, and a dead proxy arm fails over
        // instead of stalling the probe silent.
        let host = upstream_health::host_of_url(url).to_string();
        let mut response =
            upstream_health::send_with_fallback(clients, &host, "download", |client| {
                let mut request = client.get(url);
                if offset > 0 {
                    request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
                }
                request
            })
            .await
            .ok()?;
        let status = response.status();
        if status != reqwest::StatusCode::OK && status != reqwest::StatusCode::PARTIAL_CONTENT {
            return None;
        }
        let mut read = 0u64;
        while read < RACE_PROBE_BYTES {
            match response.chunk().await {
                Ok(Some(chunk)) => read += chunk.len() as u64,
                Ok(None) => break,
                Err(_) => return None,
            }
        }
        Some(read)
    };
    let read = tokio::time::timeout(window, probe).await.ok().flatten()?;
    Some((read, started.elapsed()))
}

/// Probe every source in parallel and reorder the ladder by throughput.
/// Emits one `race` event first so the UI can render the indeterminate
/// racing state while the probes settle.
async fn race_reorder(
    clients: &HttpPair,
    sources: &[String],
    offset: u64,
    window: Duration,
    app: Option<&AppHandle>,
    req: &DownloadRequest,
) -> Vec<String> {
    emit(app, req, phase::RACE, offset, 0, 0.0, None);
    let mut probes: futures::stream::FuturesUnordered<_> = sources
        .iter()
        .enumerate()
        .map(|(idx, url)| async move {
            let result = probe_source(clients, url, offset, window).await;
            (idx, result)
        })
        .collect();
    let mut results: Vec<Option<(u64, Duration)>> = vec![None; sources.len()];
    while let Some((idx, result)) = probes.next().await {
        results[idx] = result;
    }
    order_by_probe(&results)
        .into_iter()
        .map(|i| sources[i].clone())
        .collect()
}

// ── Disk helpers ──────────────────────────────────────────────────────────

/// Cut the part file down to `len` bytes (a no-op when it already is).
async fn truncate_part(part: &Path, len: u64) -> anyhow::Result<()> {
    let current = tokio::fs::metadata(part)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    if current == len {
        return Ok(());
    }
    // tokio's File lacks set_len; go through std (truncation is a cheap
    // O(1) operation on NTFS and the mobile filesystems alike).
    let file = std::fs::OpenOptions::new()
        .write(true)
        .open(part)
        .map_err(|e| anyhow!("open {}: {e}", part.display()))?;
    file.set_len(len)
        .map_err(|e| anyhow!("truncate {}: {e}", part.display()))?;
    Ok(())
}

/// Feed the first `len` bytes of an existing file into the hasher so a
/// resumed transfer verifies the WHOLE file, prefix included.
async fn hash_prefix(part: &Path, len: u64, hasher: &mut Sha256) -> anyhow::Result<()> {
    use tokio::io::AsyncReadExt;
    let mut file = tokio::fs::File::open(part)
        .await
        .map_err(|e| anyhow!("open {}: {e}", part.display()))?;
    let mut remaining = len;
    let mut buf = vec![0u8; 256 * 1024];
    while remaining > 0 {
        let want = buf.len().min(remaining as usize);
        let read = file
            .read(&mut buf[..want])
            .await
            .map_err(|e| anyhow!("read {}: {e}", part.display()))?;
        if read == 0 {
            return Err(anyhow!(
                "part {} shrank while hashing its resume prefix",
                part.display()
            ));
        }
        hasher.update(&buf[..read]);
        remaining -= read as u64;
    }
    Ok(())
}

// ── Tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn test_directory() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "wowsp-hub-test-{}-{}",
            std::process::id(),
            JOB_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    async fn read_request(socket: &mut tokio::net::TcpStream) {
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(socket.read_u8().await.unwrap());
        }
    }

    #[tokio::test]
    async fn running_cancellation_waits_for_worker_completion() {
        let scope = format!("test-running-{}", JOB_SEQ.fetch_add(1, Ordering::Relaxed));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let hub = Hub { tx };
        let req = DownloadRequest::new("running", &scope, Vec::new(), PathBuf::new());
        let mut transfer = Box::pin(transfer_on(&hub, None, req));
        assert!(futures::poll!(transfer.as_mut()).is_pending());
        // Hold the worker's completion acknowledgment after it has claimed
        // this job, as a writer still dropping its file would do.
        let job = rx.try_recv().unwrap();
        job.state
            .compare_exchange(JOB_QUEUED, JOB_RUNNING, Ordering::SeqCst, Ordering::SeqCst)
            .unwrap();
        cancel(&scope, "running");
        tokio::time::sleep(CANCEL_TICK * 2).await;
        assert!(futures::poll!(transfer.as_mut()).is_pending());
        assert!(cancels().lock().unwrap().contains_key(&job.key));
        cancels().lock().unwrap().remove(&job.key);
        job.waiter.send(Err(anyhow!("writer has stopped"))).unwrap();
        assert_eq!(
            transfer.await.unwrap_err().to_string(),
            "writer has stopped"
        );
    }

    #[tokio::test]
    async fn queued_cancellation_releases_the_waiter_without_starting_a_writer() {
        let dir = test_directory();
        let first_part = dir.join("first.part");
        let queued_part = dir.join("queued.part");
        let scope = format!("test-queue-{}", JOB_SEQ.fetch_add(1, Ordering::Relaxed));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (release_first, released) = tokio::sync::oneshot::channel();
        let (started, first_started) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\npre")
                .await
                .unwrap();
            started.send(()).unwrap();
            released.await.unwrap();
            socket.write_all(b"fix").await.unwrap();
            socket.shutdown().await.unwrap();
            // No cancelled job may reach the network after dequeue.
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await.unwrap());
            }
            assert!(request.starts_with(b"GET /retry-success "));
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
            socket.shutdown().await.unwrap();
        });
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let hub = Hub { tx };
        let worker = tokio::spawn(worker(rx));
        let first = DownloadRequest::new(
            "first",
            &scope,
            vec![format!("{base}/first")],
            first_part.clone(),
        );
        let mut first = Box::pin(transfer_on(&hub, None, first));
        assert!(futures::poll!(first.as_mut()).is_pending());
        tokio::time::timeout(Duration::from_secs(3), first_started)
            .await
            .unwrap()
            .unwrap();

        let request = |path: &str| {
            DownloadRequest::new(
                "retry",
                &scope,
                vec![format!("{base}/{path}")],
                queued_part.clone(),
            )
        };
        let mut second = Box::pin(transfer_on(&hub, None, request("cancelled")));
        assert!(futures::poll!(second.as_mut()).is_pending());
        cancel(&scope, "retry");
        let result = tokio::time::timeout(Duration::from_secs(1), second)
            .await
            .expect("queued cancel must finish before the unrelated writer is released");
        assert_eq!(result.unwrap_err().to_string(), "download cancelled");
        assert!(!queued_part.exists());
        assert!(
            cancels()
                .lock()
                .unwrap()
                .keys()
                .all(|key| !key.starts_with(&format!("{scope}/retry#")))
        );

        // A retry has its own registry key. It must neither inherit the old
        // cancel nor lose a new click to the cancelled queue tombstone.
        let mut retry = Box::pin(transfer_on(&hub, None, request("retry-cancelled")));
        assert!(futures::poll!(retry.as_mut()).is_pending());
        tokio::time::sleep(CANCEL_TICK * 2).await;
        assert!(futures::poll!(retry.as_mut()).is_pending());
        cancel(&scope, "retry");
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), retry)
                .await
                .unwrap()
                .unwrap_err()
                .to_string(),
            "download cancelled"
        );
        assert!(!queued_part.exists());

        // A cancel during retry resolution must become pending even while
        // the old cancelled jobs remain in the worker's queue.
        cancel(&scope, "retry");
        let retry = transfer_on(&hub, None, request("cancelled-during-resolution"));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), retry)
                .await
                .unwrap()
                .unwrap_err()
                .to_string(),
            "download cancelled"
        );
        assert!(!queued_part.exists());

        let mut successful_retry = Box::pin(transfer_on(&hub, None, request("retry-success")));
        assert!(futures::poll!(successful_retry.as_mut()).is_pending());
        release_first.send(()).unwrap();
        let (first_result, retry_result) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(first, successful_retry)
        })
        .await
        .unwrap();
        first_result.unwrap();
        retry_result.unwrap();
        assert_eq!(std::fs::read(&first_part).unwrap(), b"prefix");
        assert_eq!(std::fs::read(&queued_part).unwrap(), b"ok");
        server.await.unwrap();
        drop(hub);
        worker.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn cancellation_interrupts_a_stalled_body_and_keeps_the_prefix() {
        let dir = test_directory();
        let part = dir.join("update.part");
        let prefix = b"downloaded prefix";
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}/installer", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n")
                .await
                .unwrap();
            socket.write_all(prefix).await.unwrap();
            std::future::pending::<()>().await;
        });
        let cancel = Arc::new(AtomicBool::new(false));
        let mut req = DownloadRequest::new("stall", "update", vec![url], part.clone());
        req.timeout = Some(Duration::from_secs(60));
        let stop = async {
            while tokio::fs::metadata(&part)
                .await
                .map(|m| m.len())
                .unwrap_or(0)
                < prefix.len() as u64
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            cancel.store(true, Ordering::SeqCst);
        };
        let outcome = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(run_transfer(None, req, Arc::clone(&cancel)), stop)
        })
        .await;
        server.abort();
        let (result, ()) = outcome.expect("cancellation must wake a stalled response body");
        assert_eq!(result.unwrap_err().to_string(), "download cancelled");
        assert_eq!(tokio::fs::read(&part).await.unwrap(), prefix);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn mismatch_clears_untrusted_bytes_even_when_windows_denies_deletion() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = test_directory();
        let part = dir.join("update.part");
        let locked = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            // Permit reads/writes but omit FILE_SHARE_DELETE, as a scanner can.
            .share_mode(0x1 | 0x2)
            .open(&part)
            .unwrap();
        let good = b"official installer bytes";
        let bad = b"untrusted executable prefix";
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for body in [bad.as_slice(), good.as_slice()] {
                let (mut socket, _) = listener.accept().await.unwrap();
                read_request(&mut socket).await;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(header.as_bytes()).await.unwrap();
                socket.write_all(body).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });
        let mut req = DownloadRequest::new(
            "digest",
            "update",
            vec![format!("{base}/bad"), format!("{base}/good")],
            part.clone(),
        );
        req.expected_sha256 = Some(hex::encode(Sha256::digest(good)));
        req.timeout = Some(Duration::from_secs(3));
        let done = run_transfer(None, req, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap();
        assert_eq!(done.bytes, good.len() as u64);
        assert_eq!(
            tokio::fs::read(&part).await.unwrap(),
            good,
            "verified bytes must be the entire on-disk installer"
        );
        server.await.unwrap();
        drop(locked);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn content_range_parses_shapes() {
        assert_eq!(
            parse_content_range("bytes 100-999/1234"),
            Some((100, Some(1234)))
        );
        assert_eq!(parse_content_range("bytes 0-99/*"), Some((0, None)));
        assert_eq!(parse_content_range(" bytes 5-9/10 "), Some((5, Some(10))));
        assert_eq!(parse_content_range("bytes 10-5/20"), None, "end < start");
        assert_eq!(parse_content_range("bytes abc-9/20"), None);
        assert_eq!(parse_content_range("items 1-2/3"), None);
        assert_eq!(parse_content_range(""), None);
    }

    #[test]
    fn probe_order_ranks_throughput_then_keeps_failures_last() {
        let a = Duration::from_secs(2);
        let b = Duration::from_secs(1);
        // Fastest probe first, ties keep ladder order.
        assert_eq!(
            order_by_probe(&[Some((10, a)), Some((10, b)), None]),
            vec![1, 0, 2]
        );
        assert_eq!(order_by_probe(&[None, None]), vec![0, 1]);
        // Equal throughput → ladder order.
        assert_eq!(order_by_probe(&[Some((5, a)), Some((5, a))]), vec![0, 1]);
        // More bytes in the same window wins.
        assert_eq!(
            order_by_probe(&[Some((100, a)), Some((900, a))]),
            vec![1, 0]
        );
    }

    #[test]
    fn speed_bps_divides_bytes_by_seconds() {
        assert!((speed_bps(1_500, Duration::from_millis(500)) - 3_000.0).abs() < f64::EPSILON);
        assert_eq!(speed_bps(0, Duration::from_secs(1)), 0.0);
        assert_eq!(speed_bps(100, Duration::ZERO), 0.0, "zero window, no inf");
    }

    #[test]
    fn ewma_seeded_at_zero_climbs_without_overshooting() {
        let mut estimate = 0.0;
        for _ in 0..30 {
            let next = ewma(estimate, 100.0, SPEED_EWMA_ALPHA);
            assert!(next >= estimate, "EWMA must be monotonic while climbing");
            assert!(next <= 100.0, "EWMA must not overshoot the sample");
            estimate = next;
        }
        assert!((estimate - 100.0).abs() < 0.01, "converges to the sample");
        assert!((ewma(0.0, 100.0, 0.3) - 30.0).abs() < 1e-9);
        assert!((ewma(50.0, 80.0, 1.0) - 80.0).abs() < 1e-9);
    }

    #[test]
    fn request_defaults_are_conservative() {
        let req = DownloadRequest::new(
            wowsp_tauri_shared::download::kind::UPDATE,
            wowsp_tauri_shared::download::kind::UPDATE,
            vec!["https://example.invalid/a.exe".into()],
            PathBuf::from("a.part"),
        );
        assert!(
            !req.resume,
            "resume is opt-in — scratch names restart clean"
        );
        assert_eq!(req.min_bytes, 0);
        assert_eq!(req.cancel_msg, "download cancelled");
        assert!(req.race_window.is_none());
        assert_eq!(
            req.stall_timeout,
            Some(DEFAULT_STALL_TIMEOUT),
            "the stall bound is on by default — a silent mirror must fail over, not pin the queue"
        );
    }

    #[test]
    fn tick_received_never_claims_total_before_verification() {
        let expected = Some("deadbeef".to_string());
        // At/past total with a pending digest: clamp to one byte below.
        assert_eq!(tick_received(&expected, Some(10), 10), 9);
        assert_eq!(tick_received(&expected, Some(10), 12), 9);
        // No digest: ticks show the committed count as-is.
        assert_eq!(tick_received(&None, Some(10), 10), 10);
        assert_eq!(tick_received(&expected, None, 7), 7);
    }

    /// A mirror that serves headers and a first chunk then goes silent
    /// must fail its attempt on the stall bound — not hang until the
    /// whole-request timeout — and the ladder must move on to the next
    /// source, which completes the artifact.
    #[tokio::test]
    async fn stalled_mirror_fails_over_to_the_next_source() {
        let dir = test_directory();
        let part = dir.join("installer.part");
        const GOOD: &[u8] = b"stall-free artifact bytes";
        let first = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let second = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let first_url = format!("http://{}/slow", first.local_addr().unwrap());
        let second_url = format!("http://{}/fast", second.local_addr().unwrap());
        let server = tokio::spawn(async move {
            // Mirror 1: headers + one chunk, then silence — the stall
            // shape that used to pin the queue until the request timeout.
            let (mut socket, _) = first.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", GOOD.len()).as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(&GOOD[..5]).await.unwrap();
            // Hold the socket open-but-silent so the STALL bound (not an
            // EOF or a transport error) is what ends the attempt.
            let hold = tokio::spawn(async move {
                let _ = socket;
                std::future::pending::<()>().await;
            });
            // Mirror 2 completes the artifact. The failed attempt rolled
            // its bytes back to the attempt start, so no Range header
            // rides the retry.
            let (mut socket, _) = second.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await.unwrap());
            }
            assert!(
                !request
                    .to_ascii_lowercase()
                    .windows(6)
                    .any(|window| window == b"range:"),
                "a rolled-back attempt must not send a resume range"
            );
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        GOOD.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(GOOD).await.unwrap();
            socket.shutdown().await.unwrap();
            hold.abort();
        });
        let mut req = DownloadRequest::new(
            "stall-failover",
            wowsp_tauri_shared::download::kind::UPDATE,
            vec![first_url, second_url],
            part.clone(),
        );
        req.stall_timeout = Some(Duration::from_millis(400));
        req.timeout = Some(Duration::from_secs(30));
        req.min_bytes = GOOD.len() as u64;
        let started = Instant::now();
        let done = run_transfer(None, req, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap();
        assert_eq!(done.bytes, GOOD.len() as u64);
        assert_eq!(tokio::fs::read(&part).await.unwrap(), GOOD);
        // The stall bound, not the (30 s) whole-request timeout, ended
        // the first attempt.
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the stall bound must fail the dead mirror in seconds, took {:?}",
            started.elapsed()
        );
        server.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A mirror that accepts the connection but never returns response
    /// headers is stalled too: the doubled header cap ends the attempt
    /// instead of the whole-request timeout.
    #[tokio::test]
    async fn missing_response_headers_stall_out() {
        let dir = test_directory();
        let part = dir.join("installer.part");
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}/silent", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            // Read the request, then hold the socket silent forever.
            let _ = &socket;
            std::future::pending::<()>().await;
        });
        let mut req = DownloadRequest::new(
            "header-stall",
            wowsp_tauri_shared::download::kind::UPDATE,
            vec![url],
            part.clone(),
        );
        req.stall_timeout = Some(Duration::from_millis(200));
        req.timeout = Some(Duration::from_secs(30));
        let started = Instant::now();
        let err = run_transfer(None, req, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap_err();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the header cap, not the 30 s whole-request timeout, must end the attempt, took {:?}",
            started.elapsed()
        );
        assert!(
            err.to_string().contains("no response headers"),
            "unexpected error: {err}"
        );
        server.abort();
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Regression test for the production stall-timeout bug: when
    /// `stall_timeout > PROGRESS_TICK` (500 ms), heartbeat ticks must NOT
    /// reset the stall deadline — a mirror silent past `stall_timeout` must
    /// still fail over instead of pinning the queue until `req.timeout`.
    #[tokio::test]
    async fn stalled_mirror_exceeding_heartbeat_tick_still_fails_over() {
        let dir = test_directory();
        let part = dir.join("installer.part");
        const GOOD: &[u8] = b"recovered-after-heartbeat-ticks";
        let first = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let second = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let first_url = format!("http://{}/slow", first.local_addr().unwrap());
        let second_url = format!("http://{}/fast", second.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = first.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", GOOD.len()).as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(&GOOD[..4]).await.unwrap();
            let hold = tokio::spawn(async move {
                let _ = socket;
                std::future::pending::<()>().await;
            });

            let (mut socket, _) = second.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        GOOD.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(GOOD).await.unwrap();
            socket.shutdown().await.unwrap();
            hold.abort();
        });
        let mut req = DownloadRequest::new(
            "stall-over-heartbeat",
            wowsp_tauri_shared::download::kind::RES_PACK,
            vec![first_url, second_url],
            part.clone(),
        );
        // Strictly greater than PROGRESS_TICK (500 ms) so at least one
        // heartbeat tick fires while the mirror sits silent.
        req.stall_timeout = Some(Duration::from_millis(850));
        req.timeout = Some(Duration::from_secs(30));
        let started = Instant::now();
        let done = run_transfer(None, req, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap();
        assert_eq!(done.bytes, GOOD.len() as u64);
        assert_eq!(tokio::fs::read(&part).await.unwrap(), GOOD);
        assert!(
            started.elapsed() < Duration::from_secs(6),
            "heartbeat ticks must not disarm stall_timeout, took {:?}",
            started.elapsed()
        );
        server.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn speed_tracker_heartbeat_samples_slow_stream_and_decays_on_stall() {
        let mut tracker = SpeedTracker::new_seeded(0);
        // Backdate last_tick by 600 ms: simulates bytes arriving right after a
        // previous heartbeat so the chunk path skipped sampling.
        tracker.last_tick = Instant::now() - Duration::from_millis(600);
        let rate = tracker.heartbeat(16_384, Instant::now());
        assert!(
            rate > 0.0,
            "slow chunky stream with new bytes must report a non-zero speed, got {rate}"
        );

        // One quiet tick within SPEED_DECAY_AFTER keeps the rate steady.
        tracker.last_tick = Instant::now() - Duration::from_millis(600);
        let held = tracker.heartbeat(16_384, Instant::now());
        assert_eq!(held, rate);

        // Prolonged silence past SPEED_DECAY_AFTER decays the stale rate down.
        let stalled_since = Instant::now() - SPEED_DECAY_AFTER - Duration::from_millis(200);
        tracker.last_tick = Instant::now() - Duration::from_millis(600);
        let decayed = tracker.heartbeat(16_384, stalled_since);
        assert!(
            decayed < rate,
            "prolonged stall must decay displayed speed ({decayed} should be < {rate})"
        );
    }

    #[tokio::test]
    async fn oversized_stale_part_recovers_from_http_416_on_same_source() {
        let dir = test_directory();
        let part = dir.join("pack.part");
        const GOOD: &[u8] = b"fresh-smaller-archive-ok";
        // Pre-populate a stale part file LARGER than the new archive.
        tokio::fs::write(&part, vec![b'x'; GOOD.len() + 20])
            .await
            .unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}/pack", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            // Attempt 1: ranged GET past EOF draws HTTP 416 with total size.
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req1 = Vec::new();
            while !req1.ends_with(b"\r\n\r\n") {
                req1.push(socket.read_u8().await.unwrap());
            }
            assert!(
                req1.to_ascii_lowercase().windows(6).any(|w| w == b"range:"),
                "first attempt must send Range for the stale part"
            );
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        GOOD.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.shutdown().await.unwrap();

            // Attempt 2: clean retry from byte 0 without Range header.
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req2 = Vec::new();
            while !req2.ends_with(b"\r\n\r\n") {
                req2.push(socket.read_u8().await.unwrap());
            }
            assert!(
                !req2.to_ascii_lowercase().windows(6).any(|w| w == b"range:"),
                "clean retry after oversized 416 must omit Range"
            );
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        GOOD.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(GOOD).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let mut req = DownloadRequest::new("416-recover", "res-pack", vec![url], part.clone());
        req.resume = true;
        req.expected_sha256 = Some(hex::encode(Sha256::digest(GOOD)));
        let done = run_transfer(None, req, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap();
        assert_eq!(done.bytes, GOOD.len() as u64);
        assert_eq!(tokio::fs::read(&part).await.unwrap(), GOOD);
        server.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn stale_resume_prefix_sha_mismatch_retries_cleanly_on_same_source() {
        let dir = test_directory();
        let part = dir.join("pack-sha.part");
        const GOOD: &[u8] = b"clean-verified-archive-bytes";
        tokio::fs::write(&part, b"stale").await.unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}/pack", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            // Attempt 1: serves tail from offset 5 → combined bytes fail sha256.
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            let tail = &GOOD[5..];
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 5-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        GOOD.len() - 1,
                        GOOD.len(),
                        tail.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(tail).await.unwrap();
            socket.shutdown().await.unwrap();

            // Attempt 2: clean retry from byte 0 succeeds.
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        GOOD.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(GOOD).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let mut req = DownloadRequest::new("sha-recover", "res-pack", vec![url], part.clone());
        req.resume = true;
        req.expected_sha256 = Some(hex::encode(Sha256::digest(GOOD)));
        let done = run_transfer(None, req, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap();
        assert_eq!(done.bytes, GOOD.len() as u64);
        assert_eq!(tokio::fs::read(&part).await.unwrap(), GOOD);
        server.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn truncated_part_resumes_from_its_length_with_a_range_request() {
        let dir = test_directory();
        let part = dir.join("pack-resume.part");
        const GOOD: &[u8] = b"a-truncated-package-prefix-plus-the-tail";
        // A previous run died after the first 11 bytes; the retry must ask
        // for the rest instead of truncating the file and downloading it all.
        tokio::fs::write(&part, &GOOD[..11]).await.unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}/pack", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await.unwrap());
            }
            let head = String::from_utf8_lossy(&request).to_ascii_lowercase();
            assert!(
                head.lines().any(|line| line == "range: bytes=11-"),
                "retry must resume from the on-disk prefix: {head}"
            );
            let tail = &GOOD[11..];
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 11-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        GOOD.len() - 1,
                        GOOD.len(),
                        tail.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(tail).await.unwrap();
            socket.shutdown().await.unwrap();
        });
        let mut req = DownloadRequest::new("resume-prefix", "res-pack", vec![url], part.clone());
        req.resume = true;
        req.expected_sha256 = Some(hex::encode(Sha256::digest(GOOD)));
        let done = run_transfer(None, req, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap();
        assert_eq!(done.bytes, GOOD.len() as u64);
        assert_eq!(tokio::fs::read(&part).await.unwrap(), GOOD);
        server.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn pending_cancel_short_circuits_transfer_before_enqueue() {
        let scope = format!(
            "test-pre-cancel-{}",
            JOB_SEQ.fetch_add(1, Ordering::Relaxed)
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let hub = Hub { tx };
        cancel(&scope, "job");
        assert!(is_pending_cancel(&scope, "job"));
        let req = DownloadRequest::new("job", &scope, Vec::new(), PathBuf::new());
        let err = transfer_on(&hub, None, req).await.unwrap_err();
        assert_eq!(err.to_string(), "download cancelled");
        assert!(!is_pending_cancel(&scope, "job"));
        assert!(
            rx.try_recv().is_err(),
            "an already-cancelled job must never be queued to the worker"
        );
    }

    #[test]
    fn speed_tracker_reset_to_keeps_resume_anchor_and_handles_jittered_ticks() {
        // H3: resetting after a non-restarted mirror failover must anchor at
        // the surviving on-disk offset (600 MiB), not 0 — otherwise the first
        // 16 KiB tick on the next mirror bills 600 MiB to 0.5 s.
        let anchor = 600 * 1024 * 1024;
        let mut tracker = SpeedTracker::new_seeded(anchor);
        tracker.reset_to(anchor);
        tracker.last_tick = Instant::now() - Duration::from_millis(500);
        let rate = tracker.sample(anchor + 16_384);
        assert!(
            rate < 1_000_000.0,
            "resumed failover must not bill the 600 MiB prefix as speed, got {rate}"
        );
        assert!(rate > 0.0, "new 16 KiB chunk must still produce a rate");

        // H4: a tick arriving at 495 ms (sub-millisecond timer jitter below
        // PROGRESS_TICK = 500 ms) must still fold its sample instead of being
        // skipped every other tick.
        tracker.last_tick = Instant::now() - Duration::from_millis(495);
        let next = tracker.sample(anchor + 16_384 + 512_000);
        assert!(
            next > rate,
            "495 ms jittered tick must fold new bytes ({next} should be > {rate})"
        );
    }

    /// H5: a mirror that ignores Range (HTTP 200 restart) and then stalls must
    /// fail over directly to Mirror 2 instead of retrying Mirror 1 a second
    /// time from byte 0.
    #[tokio::test]
    async fn mirror_that_ignores_range_and_stalls_moves_directly_to_next_mirror() {
        let dir = test_directory();
        let part = dir.join("resume-200-stall.part");
        const GOOD: &[u8] = b"healthy-mirror-two-payload";
        tokio::fs::write(&part, b"prefix").await.unwrap();

        let first = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let second = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let first_url = format!("http://{}/m1", first.local_addr().unwrap());
        let second_url = format!("http://{}/m2", second.local_addr().unwrap());
        let m1_hits = Arc::new(AtomicUsize::new(0));
        let m1_hits_server = Arc::clone(&m1_hits);

        let server = tokio::spawn(async move {
            let m1_task = tokio::spawn(async move {
                loop {
                    let Ok((mut socket, _)) = first.accept().await else {
                        break;
                    };
                    m1_hits_server.fetch_add(1, Ordering::SeqCst);
                    read_request(&mut socket).await;
                    // Ignores Range: replies 200 OK, sends 4 bytes, then stalls.
                    let _ = socket
                        .write_all(
                            format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", GOOD.len())
                                .as_bytes(),
                        )
                        .await;
                    let _ = socket.write_all(&GOOD[..4]).await;
                    tokio::spawn(async move {
                        let _ = socket;
                        std::future::pending::<()>().await;
                    });
                }
            });

            let (mut socket, _) = second.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        GOOD.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(GOOD).await.unwrap();
            socket.shutdown().await.unwrap();
            m1_task.abort();
        });

        let mut req = DownloadRequest::new(
            "no-double-200",
            wowsp_tauri_shared::download::kind::RES_PACK,
            vec![first_url, second_url],
            part.clone(),
        );
        req.resume = true;
        req.stall_timeout = Some(Duration::from_millis(300));
        req.timeout = Some(Duration::from_secs(30));
        let done = run_transfer(None, req, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap();
        assert_eq!(done.bytes, GOOD.len() as u64);
        assert_eq!(tokio::fs::read(&part).await.unwrap(), GOOD);
        assert_eq!(
            m1_hits.load(Ordering::SeqCst),
            1,
            "a 200-restarted mirror that stalls must be tried only once before moving to mirror 2"
        );
        server.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }
}
