//! Per-replay battle outcomes for the replay list — the persistent cache,
//! the single-file decode and the budgeted `resolve_replay_outcomes`
//! command behind [`ReplayMetaLite::outcome`].
//!
//! The header-only listing never touches a packet stream (see
//! `listing.rs`), so a list of a few hundred replays stays fast; the
//! verdict arrives out-of-band:
//!
//! * `resolve_replay_outcomes` answers the paths it is given — from the
//!   cache when known, else from a LIGHT decode
//!   ([`wowsp_replay_core::scan_battle_results`]: decrypt → tolerant
//!   inflate → walk for the BattleResults packet ONLY, no positions) —
//!   under a per-call budget so one call never holds the blocking pool for
//!   minutes; the paths it did not reach come back in `pending` for a
//!   follow-up round, in their original order. The budget counts the decodes
//!   that produce (or could produce) a verdict; a file whose read fails on
//!   I/O is bounded separately and never spends it, so a run of locked
//!   files cannot starve the readable ones behind them. A path that is not
//!   a replay container (a renamed pick) is IGNORED — neither resolved nor
//!   pending — so one odd path never poisons the whole call.
//! * Every decode is cached in `replay-outcomes.json` under the AppData
//!   root, keyed by absolute path and validated on the file's `len` +
//!   `mtimeMs` — the same identity the local battle log's cache uses. A
//!   file with NO results packet is cached as `null` (a NEGATIVE entry: a
//!   replay whose recording stopped before settlement, or a torn / corrupt
//!   container, is never decoded again) and answered as `truncated`. A
//!   file that cannot be READ right now (a sharing violation, a deny-read
//!   ACE) is `pending` and caches nothing — a transient lock must never
//!   freeze into a verdict. Entries whose file vanished are pruned when
//!   the cache is next written.
//! * The listing loads the cache once per scan and attaches every hit to
//!   its row ([`cached_outcome`]). The cache is DERIVED data (a replay's
//!   payload is the truth): a damaged / foreign / stale-version file
//!   rebuilds instead of failing the listing or the resolver.
//!
//! The verdict rules themselves (`commonList[3]` winning team, `[4]` finish
//! type, the recorder's `playersPublicInfo` team slot, the operations'
//! finish-only reading) live in
//! `wowsp_tauri_shared::replay_outcome_from_battle_results` — the single
//! source every consumer reads.

use anyhow::{Context, Result, anyhow};

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use wowsp_tauri_shared::{
    BattleOutcome, CommandResult, ReplayOutcome, ReplayOutcomeResolution, ReplayOutcomeResolved,
    replay_outcome_from_battle_results,
};

/// The outcome cache under the AppData root.
const CACHE_FILE: &str = "replay-outcomes.json";
/// Bump when a cached verdict's SEMANTICS change (the wire rules, the
/// negative-entry meaning) — a stale cache re-decodes once.
///
/// v2: an UNREADABLE file is pending, never a cached negative entry, and an
/// unknown result carries no reason — a v1 file may hold a sharing
/// violation frozen as `null`, so it is rebuilt.
const CACHE_VERSION: u32 = 2;
/// Decodes that produce (or could produce) a verdict allowed per call — the
/// `budget` argument's default. A list longer than this answers what it has
/// (`pending` = the rest) so one call never holds the blocking pool for
/// minutes; the webui's follow-up rounds finish the list, every cached file
/// being free from then on. A read that fails on I/O does not count here
/// (see [`MAX_IO_FAILURES_PER_CALL`]).
const DEFAULT_DECODE_BUDGET: u32 = 24;
/// Per-call bound on I/O failures (a stat-able file whose READ fails — a
/// sharing violation, a deny-read ACE). The failure is instant and spends
/// none of the decode budget, so a run of locked files cannot starve the
/// readable ones behind them; but a pathological list must not loop forever
/// either: once this many happened, further paths that need a fresh decode
/// go to `pending` — cache hits keep resolving.
const MAX_IO_FAILURES_PER_CALL: u32 = 64;
/// Wall-clock stop for one call: past this mark no further decode starts
/// once at least one has run — a slow disk (a network share, a spinning
/// HDD waking up) must not hold the command open.
const MAX_CALL_DURATION: Duration = Duration::from_secs(5);
/// Same decode-size ceiling as the stream views (review M-6): the largest
/// real capture is a few dozen MB; 512 MiB is two orders of headroom, and a
/// pairing-pulled "replay" can claim any size.
const MAX_DECODE_FILE_BYTES: u64 = 512 * 1024 * 1024;

// ── persistent outcome cache ──────────────────────────────────────────────

/// One cached verdict. Identity = the file's `len` + `mtime_ms` (BOTH must
/// match the current stat, so any rewrite / copy re-decodes — the accepted
/// stale corner is a same-length replacement within the same millisecond,
/// which the game's write-once replay files never produce). `outcome` of
/// `None` is the NEGATIVE entry: the file was decoded and carries no
/// results packet, i.e. it resolves as truncated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutcomeCacheEntry {
    pub len: u64,
    pub mtime_ms: u64,
    pub outcome: Option<ReplayOutcome>,
}

/// The cache file: absolute replay path → its verdict. Not a history —
/// only live files are ever answered — so stale entries cost a few hundred
/// bytes, never correctness.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutcomeCache {
    version: u32,
    #[serde(default)]
    entries: BTreeMap<String, OutcomeCacheEntry>,
}

impl Default for OutcomeCache {
    fn default() -> Self {
        Self {
            version: CACHE_VERSION,
            entries: BTreeMap::new(),
        }
    }
}

impl OutcomeCache {
    /// The entry for `path` when its cached identity still matches the
    /// on-disk `len` + `mtime_ms`; `None` on a miss or a stale entry.
    pub(crate) fn hit(&self, path: &Path, len: u64, mtime_ms: u64) -> Option<&OutcomeCacheEntry> {
        self.entries
            .get(&cache_key(path))
            .filter(|entry| entry.len == len && entry.mtime_ms == mtime_ms)
    }

    /// Upsert one fresh verdict under the file's current identity.
    pub(crate) fn store(
        &mut self,
        path: &Path,
        len: u64,
        mtime_ms: u64,
        outcome: Option<ReplayOutcome>,
    ) {
        self.entries.insert(
            cache_key(path),
            OutcomeCacheEntry {
                len,
                mtime_ms,
                outcome,
            },
        );
    }

    /// Drop the entries whose file no longer exists. The cache is not a
    /// history and every listing parses the whole file, so vanished replays
    /// must not accumulate: one `metadata` per entry (local, cheap), run at
    /// save time only. A merely unreadable file still stats, so it keeps
    /// its entry; a temporarily unmounted folder loses its entries and
    /// re-decodes once when it is back — derived data, never correctness.
    pub(crate) fn prune_missing(&mut self) {
        self.entries
            .retain(|key, _| fs::metadata(Path::new(key)).is_ok());
    }
}

/// The cache's path key — the replay's path exactly as the listing
/// surfaces it (never canonicalized: the webui hands those strings back,
/// and canonicalizing would break the join on Windows' `\\?\` prefixes).
fn cache_key(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A file's mtime as unix milliseconds (0 before the epoch / unavailable —
/// the identity the walk's `SystemTime` carries).
fn mtime_ms_of(mtime: SystemTime) -> u64 {
    mtime
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// The cached verdict of `path` when its on-disk identity (len + mtime)
/// still matches the entry: the decoded outcome, or the `truncated`
/// verdict for a NEGATIVE entry. `None` on a miss or a stale identity —
/// nothing is decoded here; this is the listing's free lookup.
pub(crate) fn cached_outcome(
    cache: &OutcomeCache,
    path: &Path,
    len: u64,
    mtime: SystemTime,
) -> Option<ReplayOutcome> {
    cache.hit(path, len, mtime_ms_of(mtime)).map(|entry| {
        entry
            .outcome
            .clone()
            .unwrap_or_else(ReplayOutcome::truncated)
    })
}

fn load_cache_in(dir: &Path) -> Result<OutcomeCache> {
    let raw = match crate::commands::appdata::read_json_in(dir, CACHE_FILE) {
        Ok(Some(raw)) => raw,
        Ok(None) => return Ok(OutcomeCache::default()),
        // Derived data: an unreadable cache file (locked by a scanner,
        // denied by permissions) must not fail the listing or the resolver —
        // rebuild it from the replays instead.
        Err(error) => {
            tracing::warn!(%error, "replay outcome cache unreadable — rebuilding it from replays");
            return Ok(OutcomeCache::default());
        },
    };
    match serde_json::from_str::<OutcomeCache>(&raw) {
        Ok(cache) if cache.version == CACHE_VERSION => Ok(cache),
        Ok(cache) => {
            tracing::info!(
                version = cache.version,
                "replay outcome cache schema stale — rebuilding it from replays"
            );
            Ok(OutcomeCache::default())
        },
        Err(error) => {
            tracing::warn!(%error, "replay outcome cache unreadable — rebuilding it from replays");
            Ok(OutcomeCache::default())
        },
    }
}

fn save_cache_in(dir: &Path, cache: &OutcomeCache) -> Result<()> {
    let json =
        serde_json::to_string(cache).map_err(|e| anyhow!("serialize replay outcome cache: {e}"))?;
    crate::commands::appdata::write_json_in(dir, CACHE_FILE, &json)
}

/// The listing's cache: the AppData root's `replay-outcomes.json`, or an
/// empty cache when the root or the file cannot be read — a listing never
/// fails and never decodes for an outcome (the header-only rule).
pub(super) fn load_cache_for_listing() -> OutcomeCache {
    let dir = match crate::commands::appdata::appdata_dir_path() {
        Ok(dir) => dir,
        Err(error) => {
            tracing::debug!(%error, "replay outcome cache: AppData root unavailable; listing without outcomes");
            return OutcomeCache::default();
        },
    };
    load_cache_in(&dir).unwrap_or_else(|error| {
        tracing::debug!(%error, "replay outcome cache: load failed; listing without outcomes");
        OutcomeCache::default()
    })
}

// ── single-file decode ────────────────────────────────────────────────────

/// Decode one replay's outcome: bounded read → packet stream → the LIGHT
/// BattleResults scan → the shared verdict rule. The descriptor supplies
/// the raw client version (the legacy packet-id remap) and `battleDuration`
/// (the timeout fallback's clock). No results packet — or one whose body is
/// not UTF-8 — is `truncated`; an unparseable results JSON is `unknown`.
///
/// Two error classes, which the resolver tells apart through
/// [`is_io_error`]: an I/O failure on the file itself (a `std::io::Error`
/// in the chain — a sharing violation, a deny-read ACE, the file vanishing
/// mid-call) means "not readable right now" and is retried on a later
/// call; every other error (no packet stream, the size ceiling, an
/// undecodable stream) is a property of the file and is cached as
/// truncated, so a corrupt file is decoded once, not on every call.
fn decode_replay_outcome(path: &Path) -> Result<ReplayOutcome> {
    let meta = fs::metadata(path).with_context(|| format!("read {}", path.display()))?;
    if meta.len() > MAX_DECODE_FILE_BYTES {
        return Err(anyhow!(
            "{}: {} bytes exceeds the {} MiB replay decode ceiling",
            path.display(),
            meta.len(),
            MAX_DECODE_FILE_BYTES / (1024 * 1024)
        ));
    }
    let bytes = fs::read(path).with_context(|| format!("read {}", path.display()))?;
    let stream = super::streams::packet_stream_after_blocks(&bytes).ok_or_else(|| {
        anyhow!(
            "{}: not a valid wowsreplay (no packet stream)",
            path.display()
        )
    })?;
    let (client_version, battle_duration) = descriptor_fields(&bytes);
    Ok(
        match wowsp_replay_core::scan_battle_results(stream, client_version.as_deref())? {
            Some(json) => replay_outcome_from_battle_results(&json, battle_duration)
                .unwrap_or_else(ReplayOutcome::unknown),
            None => ReplayOutcome::truncated(),
        },
    )
}

/// Whether `error` is an I/O failure on the file itself — a
/// `std::io::Error` anywhere in its chain — rather than a verdict about the
/// container. The resolver keeps such a file pending instead of caching it.
fn is_io_error(error: &anyhow::Error) -> bool {
    error
        .chain()
        .any(|cause| cause.downcast_ref::<std::io::Error>().is_some())
}

/// The descriptor fields the scan and the verdict rule need: the raw
/// `clientVersionFromExe` (`"15,8,0,13187581"` — selects the packet-id
/// layout) and the battle duration in seconds (`battleDuration`).
fn descriptor_fields(bytes: &[u8]) -> (Option<String>, Option<i64>) {
    let Some(json) = super::meta::extract_descriptor_json(bytes) else {
        return (None, None);
    };
    let Ok(raw) = serde_json::from_str::<serde_json::Value>(&json) else {
        return (None, None);
    };
    let client_version = raw
        .get("clientVersionFromExe")
        .and_then(|value| value.as_str())
        .map(str::to_owned);
    let battle_duration = raw
        .get("battleDuration")
        .and_then(|value| value.as_i64().or_else(|| value.as_f64().map(|f| f as i64)));
    (client_version, battle_duration)
}

// ── resolver ──────────────────────────────────────────────────────────────

/// Whether `path` names a replay container of either client family (the
/// compat registry's extension test, case-insensitive) — the resolver's
/// admission test: anything else is ignored, never answered.
fn is_replay_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(super::game_client::is_replay_extension)
}

/// The resolver's pure core: answer `paths` in order — duplicates once,
/// non-replay paths never — from `cache` or a fresh decode, upserting every
/// fresh verdict. Returns the answer plus the number of verdicts it cached
/// (so the caller saves the cache only when something changed).
///
/// * a path that is not a replay container is IGNORED — neither resolved
///   nor pending (a debug log per path) — so one odd path never poisons the
///   whole call;
/// * a missing / non-regular / unreadable file goes to `pending` and caches
///   nothing (it may be a file the game is still writing, or one another
///   process holds open): a stat failure here, or an I/O error out of the
///   read itself ([`is_io_error`]) — such a failure spends none of the
///   budget, up to [`MAX_IO_FAILURES_PER_CALL`] per call;
/// * a cache hit (a negative entry included) is resolved for free;
/// * once `budget` decodes ran (a decode that produced or could produce a
///   verdict), or the I/O-failure bound was hit, or the wall-clock stop
///   passed with at least one decode done — the rest goes to `pending`, in
///   order;
/// * any OTHER decode error on a readable file (no packet stream, the size
///   ceiling, a torn / corrupt / undecodable stream) resolves as
///   `truncated` and is cached like any verdict.
fn resolve_cached(
    cache: &mut OutcomeCache,
    paths: Vec<String>,
    budget: u32,
) -> (ReplayOutcomeResolution, u32) {
    let mut resolution = ReplayOutcomeResolution::default();
    let mut seen: HashSet<String> = HashSet::with_capacity(paths.len());
    let started = Instant::now();
    // Decodes that produced (or could produce) a verdict — what the budget,
    // the wall-clock stop and the persistence all count — vs I/O failures,
    // which are bounded separately and never spend the budget.
    let (mut fresh, mut io_failures) = (0u32, 0u32);
    for path in paths {
        // Not a replay container (a renamed pick, a stray file): not this
        // command's business — ignored, neither resolved nor pending. Logged
        // so drift between the webui's filter and this rule stays diagnosable.
        if !is_replay_path(Path::new(&path)) {
            tracing::debug!(path = %path, "replay outcome: not a replay container — ignored");
            continue;
        }
        if !seen.insert(path.clone()) {
            continue;
        }
        let file = Path::new(&path);
        let Ok(meta) = fs::metadata(file) else {
            resolution.pending.push(path);
            continue;
        };
        if !meta.is_file() {
            resolution.pending.push(path);
            continue;
        }
        let Ok(mtime) = meta.modified() else {
            resolution.pending.push(path);
            continue;
        };
        let len = meta.len();
        if let Some(outcome) = cached_outcome(cache, file, len, mtime) {
            resolution
                .resolved
                .push(ReplayOutcomeResolved { path, outcome });
            continue;
        }
        let out_of_budget = fresh >= budget
            || io_failures >= MAX_IO_FAILURES_PER_CALL
            || (fresh >= 1 && started.elapsed() >= MAX_CALL_DURATION);
        if out_of_budget {
            resolution.pending.push(path);
            continue;
        }
        let outcome = match decode_replay_outcome(file) {
            Ok(outcome) => outcome,
            // Unreadable RIGHT NOW (sharing violation, deny-read ACE,
            // vanished mid-call): nothing is cached and no budget is spent,
            // the next call retries. `{:#}` keeps the cause chain — the
            // os-error kind is the diagnosis.
            Err(error) if is_io_error(&error) => {
                io_failures += 1;
                let error = format!("{error:#}");
                tracing::debug!(
                    path = %path,
                    %error,
                    "replay outcome: file unreadable — leaving it pending"
                );
                resolution.pending.push(path);
                continue;
            },
            Err(error) => {
                tracing::debug!(
                    path = %path,
                    %error,
                    "replay outcome: decode failed — resolving as truncated"
                );
                ReplayOutcome::truncated()
            },
        };
        // Only a decode that yielded a verdict (even a truncated one) counts
        // against the budget — the I/O arm above returned before this.
        fresh += 1;
        // The negative entry: a truncated verdict is stored as `null`, so
        // a file without a results packet is never decoded again.
        let stored = (outcome.result != BattleOutcome::Truncated).then_some(outcome.clone());
        cache.store(file, len, mtime_ms_of(mtime), stored);
        resolution
            .resolved
            .push(ReplayOutcomeResolved { path, outcome });
    }
    (resolution, fresh)
}

/// Serialize every load → resolve → write-back: two concurrent calls (two
/// windows, or the webui's follow-up rounds) must not clobber each other's
/// fresh entries. The command runs this blocking work on the pool.
static OUTCOME_SCAN_GATE: Mutex<()> = Mutex::new(());

/// The blocking body of the command: resolve the AppData root, load the
/// cache, resolve, and write the cache back once when a decode changed it.
fn resolve_in(paths: Vec<String>, budget: u32) -> Result<ReplayOutcomeResolution> {
    let dir = crate::commands::appdata::appdata_dir_path()?;
    resolve_in_dir(&dir, paths, budget)
}

/// [`resolve_in`]'s core with the cache directory as a parameter — the
/// injectable form the tests run against a temp dir instead of the real
/// AppData root: load the cache, resolve, and write it back once when a
/// decode changed it (pruning the entries of vanished files first — the
/// cache is not a history). A failed write is warned about and the answer
/// stands: the cache is derived data.
fn resolve_in_dir(dir: &Path, paths: Vec<String>, budget: u32) -> Result<ReplayOutcomeResolution> {
    let _scan = OUTCOME_SCAN_GATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut cache = load_cache_in(dir)?;
    let (resolution, fresh) = resolve_cached(&mut cache, paths, budget);
    if fresh > 0 {
        // Not a history: drop the entries of files that vanished since the
        // last write before persisting (one stat per entry, local).
        cache.prune_missing();
        // Derived data — a failed write costs the next call its cache hits
        // but must never fail the answer.
        if let Err(error) = save_cache_in(dir, &cache) {
            tracing::warn!(%error, "replay outcome cache write failed — answering uncached");
        }
    }
    Ok(resolution)
}

/// Battle outcomes (win / loss / draw / unknown / truncated + how the
/// battle was decided) for the given replay paths — the replay list's
/// per-card verdict, resolved behind the persistent outcome cache (see the
/// module docs). Paths answered from the cache are free; at most `budget`
/// decodes run per call (default 24) — a decode that fails on I/O does not
/// count against it (those are bounded separately at 64 per call); the
/// paths not reached come back in `pending`, original order preserved, for a
/// follow-up call. A missing / unreadable file is `pending` (nothing is
/// cached for it); a
/// readable file that decodes without a results packet — or fails to
/// decode — is `truncated` and cached as such. A path that is not a replay
/// container is ignored — neither resolved nor pending — so a renamed pick
/// never fails the call.
///
/// Async command + [`tokio::task::spawn_blocking`]: the file reads and the
/// packet-stream decodes are blocking I/O that must never run on the UI
/// thread (same rule as [`super::listing::list_replays_meta`]).
#[tauri::command]
pub async fn resolve_replay_outcomes(
    paths: Vec<String>,
    budget: Option<u32>,
) -> CommandResult<ReplayOutcomeResolution> {
    let budget = budget.unwrap_or(DEFAULT_DECODE_BUDGET);
    Ok(
        tokio::task::spawn_blocking(move || resolve_in(paths, budget))
            .await
            .map_err(|e| anyhow!("replay outcome task failed: {e}"))??,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::io::Write as _;
    use std::path::PathBuf;
    use wowsp_tauri_shared::WinReason;

    /// Unique temp directory per test (this crate has no tempfile dev-dep),
    /// the same nonce pattern the local battle log tests use.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock after epoch")
                .as_nanos();
            let dir = std::env::temp_dir().join(format!("wowsp-replay-outcome-{tag}-{nonce}"));
            fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// The replay scheme's inverse (Blowfish-ECB + the plaintext XOR chain,
    /// `decrypt_stream` run backwards) behind the 8-byte marker block the
    /// decryptor skips — the wire mirror `wowsp_replay_core`'s own tests
    /// use, with the same hardcoded game key as `packets::WOWS_BLOWFISH_KEY`.
    fn encrypted_stream(plain: &[u8]) -> Vec<u8> {
        use blowfish::cipher::{Block, BlockCipherEncrypt, KeyInit};
        type WowsBlowfish = blowfish::Blowfish<byteorder::BigEndian>;
        const WOWS_BLOWFISH_KEY: [u8; 16] = [
            0x29, 0xB7, 0xC9, 0x09, 0x38, 0x3F, 0x84, 0x88, 0xFA, 0x98, 0xEC, 0x4E, 0x13, 0x19,
            0x79, 0xFB,
        ];
        let cipher = WowsBlowfish::new_from_slice(&WOWS_BLOWFISH_KEY).unwrap();
        let mut out = vec![0u8; 8];
        let mut prev_plain: i64 = 0;
        for chunk in plain.chunks(8) {
            let mut block = [0u8; 8];
            block[..chunk.len()].copy_from_slice(chunk);
            let v = i64::from_le_bytes(block);
            let mut buf: [u8; 8] = (v ^ prev_plain).to_le_bytes();
            let mut block: Block<WowsBlowfish> = buf.into();
            cipher.encrypt_block(&mut block);
            buf = block.into();
            out.extend_from_slice(&buf);
            prev_plain = v;
        }
        out
    }

    /// zlib-compress + encrypt a frame stream: the packet region the game
    /// writes behind the header blocks.
    fn packet_region(frames: &[u8]) -> Vec<u8> {
        let mut plain = Vec::new();
        let mut encoder =
            flate2::write::ZlibEncoder::new(&mut plain, flate2::Compression::default());
        encoder.write_all(frames).expect("deflate frames");
        encoder.finish().expect("finish zlib stream");
        encrypted_stream(&plain)
    }

    /// One wire frame `[u32 size][u32 type][f32 time][payload]`.
    fn wire_frame(ptype: u32, time: f32, payload: &[u8]) -> Vec<u8> {
        let mut frame = Vec::with_capacity(12 + payload.len());
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&ptype.to_le_bytes());
        frame.extend_from_slice(&time.to_le_bytes());
        frame.extend_from_slice(payload);
        frame
    }

    /// A BattleResults (0x22) frame: u32 length + UTF-8 JSON body.
    fn results_frame(json: &str) -> Vec<u8> {
        let mut payload = (json.len() as u32).to_le_bytes().to_vec();
        payload.extend_from_slice(json.as_bytes());
        wire_frame(0x22, 735.0, &payload)
    }

    /// A results payload for recorder 42 on team 0 (`winner` is
    /// `commonList[3]`, `finish` `commonList[4]`, `elapsed` `commonList[8]`);
    /// `with_loser` adds one surviving row on the other side.
    fn battle_results_json(winner: i64, finish: i64, elapsed: i64, with_loser: bool) -> String {
        let mut players = serde_json::Map::new();
        players.insert(
            "42".into(),
            serde_json::json!([42, "langyo", 0, 0, 0, 0, 0, 4182828960_i64]),
        );
        if with_loser {
            players.insert(
                "77".into(),
                serde_json::json!([77, "foe", 0, 0, 0, 0, 1, 4182828960_i64]),
            );
        }
        serde_json::json!({
            "accountDBID": 42,
            "commonList": [0, 0, 0, winner, finish, 0, 0, 0, elapsed],
            "playersPublicInfo": players,
        })
        .to_string()
    }

    /// A modern-client descriptor carrying the two fields the decode reads.
    fn descriptor() -> serde_json::Value {
        serde_json::json!({
            "matchGroup": "pvp",
            "clientVersionFromExe": "15,8,0,13187581",
            "battleDuration": 1200,
        })
    }

    /// Write a synthetic `.wowsreplay`: magic + one descriptor block + the
    /// packet region built from `frames`.
    fn write_replay(path: &Path, descriptor: &serde_json::Value, frames: &[u8]) {
        write_replay_with_region(path, descriptor, &packet_region(frames));
    }

    /// The same container over an arbitrary packet region (the corrupt-
    /// but-readable shapes).
    fn write_replay_with_region(path: &Path, descriptor: &serde_json::Value, region: &[u8]) {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&[0x12, 0x32, 0x34, 0x11]);
        bytes.extend_from_slice(&1u32.to_le_bytes());
        let json = descriptor.to_string().into_bytes();
        bytes.extend_from_slice(&(json.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&json);
        bytes.extend_from_slice(region);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, bytes).expect("write synthetic replay");
    }

    fn win_by_points() -> ReplayOutcome {
        ReplayOutcome {
            result: BattleOutcome::Win,
            reason: Some(WinReason::Points),
        }
    }

    fn path_strings(paths: &[PathBuf]) -> Vec<String> {
        paths
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect()
    }

    fn resolved_paths(resolution: &ReplayOutcomeResolution) -> Vec<String> {
        resolution
            .resolved
            .iter()
            .map(|entry| entry.path.clone())
            .collect()
    }

    /// Identity is len + mtime: either half moving misses, a negative entry
    /// serves the truncated verdict, the on-disk shape is the pinned one,
    /// and a damaged / stale-version file rebuilds (derived data).
    #[test]
    fn cache_hits_on_identity_and_rebuilds_damaged_files() {
        let dir = TempDir::new("cache");
        let won = dir.0.join("won.wowsreplay");
        let torn = dir.0.join("torn.wowsreplay");
        fs::write(&won, b"x").unwrap();
        fs::write(&torn, b"xx").unwrap();
        let identity = |path: &Path| {
            let meta = fs::metadata(path).unwrap();
            (meta.len(), meta.modified().unwrap())
        };
        let (won_len, won_mtime) = identity(&won);
        let (torn_len, torn_mtime) = identity(&torn);
        let mut cache = OutcomeCache::default();
        cache.store(&won, won_len, mtime_ms_of(won_mtime), Some(win_by_points()));
        cache.store(&torn, torn_len, mtime_ms_of(torn_mtime), None);
        save_cache_in(&dir.0, &cache).expect("save cache");

        // The on-disk contract: version + entries keyed by path, each
        // carrying len / mtimeMs / outcome (null = the negative entry).
        let raw: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.0.join(CACHE_FILE)).unwrap()).unwrap();
        assert_eq!(raw["version"], CACHE_VERSION);
        let entries = raw["entries"].as_object().unwrap();
        assert_eq!(entries.len(), 2);
        let won_entry = &entries[&cache_key(&won)];
        assert_eq!(won_entry.as_object().unwrap().len(), 3);
        assert_eq!(won_entry["len"], won_len);
        assert_eq!(won_entry["mtimeMs"], mtime_ms_of(won_mtime));
        assert_eq!(won_entry["outcome"]["result"], "win");
        assert!(
            entries[&cache_key(&torn)]["outcome"].is_null(),
            "a negative entry is stored as null"
        );

        let loaded = load_cache_in(&dir.0).expect("load cache");
        assert_eq!(
            cached_outcome(&loaded, &won, won_len, won_mtime),
            Some(win_by_points())
        );
        assert_eq!(
            cached_outcome(&loaded, &torn, torn_len, torn_mtime),
            Some(ReplayOutcome::truncated()),
            "a negative entry serves the truncated verdict"
        );
        // Either identity half moving misses; an unknown path is a miss.
        assert_eq!(cached_outcome(&loaded, &won, won_len + 1, won_mtime), None);
        assert_eq!(
            cached_outcome(&loaded, &won, won_len, won_mtime + Duration::from_millis(1)),
            None
        );
        assert_eq!(
            cached_outcome(&loaded, &dir.0.join("unknown.wowsreplay"), 1, won_mtime),
            None
        );

        // Damaged / stale-version / foreign files rebuild empty instead of
        // failing the listing or the resolver.
        for damaged in [b"not json".as_slice(), b"{\"version\":1,".as_slice()] {
            fs::write(dir.0.join(CACHE_FILE), damaged).unwrap();
            assert!(load_cache_in(&dir.0).expect("recover").entries.is_empty());
        }
        fs::write(dir.0.join(CACHE_FILE), br#"{"version":99,"entries":{}}"#).unwrap();
        let rebuilt = load_cache_in(&dir.0).expect("recover");
        assert!(rebuilt.entries.is_empty());
        assert_eq!(rebuilt.version, CACHE_VERSION);
        assert!(load_cache_in(&dir.0).expect("present").entries.is_empty());
    }

    /// The budget leaves the paths it did not reach in `pending`, in
    /// order; every later round answers the cached files for free, the
    /// default budget finishes the rest in one go, and a duplicate path is
    /// answered once.
    #[test]
    fn resolver_budget_leaves_the_rest_pending_in_order() {
        let dir = TempDir::new("budget");
        let appdata = TempDir::new("budget-appdata");
        let mut files = Vec::new();
        for i in 0..5 {
            let path = dir.0.join(format!("20261026_12000{i}_a.wowsreplay"));
            write_replay(
                &path,
                &descriptor(),
                &results_frame(&battle_results_json(i64::from(i % 2), 8, 1000, false)),
            );
            files.push(path);
        }
        // The sixth file decodes cleanly but carries no results packet.
        let torn = dir.0.join("20261026_120009_torn.wowsreplay");
        write_replay(&torn, &descriptor(), &wire_frame(0x0a, 1.0, &[0u8; 32]));
        files.push(torn.clone());
        let paths = path_strings(&files);

        // Round 1 (budget 2): the first two resolve, the rest wait in order.
        let first = resolve_in_dir(&appdata.0, paths.clone(), 2).expect("resolve");
        assert_eq!(resolved_paths(&first), paths[..2]);
        assert_eq!(first.pending, &paths[2..]);
        assert_eq!(first.resolved[0].outcome.result, BattleOutcome::Win);
        assert_eq!(first.resolved[1].outcome.result, BattleOutcome::Loss);
        // Round 2 (budget 0): nothing fresh — the two cached files answer
        // for free, everything else is still pending.
        let cached_only = resolve_in_dir(&appdata.0, paths.clone(), 0).expect("resolve");
        assert_eq!(resolved_paths(&cached_only), paths[..2]);
        assert_eq!(cached_only.pending, &paths[2..]);
        // Round 3 (default budget): everything else resolves in one go —
        // the no-results file as truncated — and nothing is pending.
        let rest =
            resolve_in_dir(&appdata.0, paths.clone(), DEFAULT_DECODE_BUDGET).expect("resolve");
        assert_eq!(resolved_paths(&rest), paths);
        assert!(rest.pending.is_empty());
        assert_eq!(rest.resolved[5].outcome, ReplayOutcome::truncated());
        // A duplicate in the input answers once.
        let mut doubled = paths.clone();
        doubled.push(paths[0].clone());
        let once = resolve_in_dir(&appdata.0, doubled, 0).expect("resolve");
        assert_eq!(resolved_paths(&once), paths);
        assert!(once.pending.is_empty());
        // Every decode was persisted (the truncated one as a negative entry).
        let persisted = load_cache_in(&appdata.0).expect("reload");
        assert_eq!(persisted.entries.len(), 6);
        let (torn_len, torn_mtime) = {
            let meta = fs::metadata(&torn).unwrap();
            (meta.len(), meta.modified().unwrap())
        };
        assert!(
            persisted
                .hit(&torn, torn_len, mtime_ms_of(torn_mtime))
                .is_some_and(|entry| entry.outcome.is_none())
        );
    }

    /// A missing file is pending and caches nothing (no cache file is even
    /// written); a readable file whose packet region is garbage resolves
    /// as truncated and is cached as a NEGATIVE entry the next call serves
    /// without a decode.
    #[test]
    fn resolver_defers_missing_files_and_caches_corrupt_ones_as_truncated() {
        let dir = TempDir::new("missing");
        let appdata = TempDir::new("missing-appdata");
        let missing = dir.0.join("20261026_120000_gone.wowsreplay");
        let missing = missing.to_string_lossy().into_owned();
        let resolution = resolve_in_dir(&appdata.0, vec![missing.clone()], 8).expect("resolve");
        assert!(resolution.resolved.is_empty());
        assert_eq!(resolution.pending, vec![missing]);
        assert!(
            !appdata.0.join(CACHE_FILE).exists(),
            "nothing decoded -> no cache write"
        );

        // A complete header over an undecodable (zero-filled) region: the
        // readable cousin of a torn container.
        let corrupt = dir.0.join("20261026_120001_corrupt.wowsreplay");
        write_replay_with_region(&corrupt, &descriptor(), &[0u8; 4096]);
        let corrupt_path = corrupt.to_string_lossy().into_owned();
        let first = resolve_in_dir(&appdata.0, vec![corrupt_path.clone()], 8).expect("resolve");
        assert_eq!(
            first.resolved,
            vec![ReplayOutcomeResolved {
                path: corrupt_path.clone(),
                outcome: ReplayOutcome::truncated(),
            }]
        );
        let meta = fs::metadata(&corrupt).unwrap();
        let persisted = load_cache_in(&appdata.0).expect("reload");
        assert!(
            persisted
                .hit(&corrupt, meta.len(), mtime_ms_of(meta.modified().unwrap()))
                .is_some_and(|entry| entry.outcome.is_none()),
            "the corrupt file is a negative entry"
        );
        // The next call serves it from the cache, with no budget at all.
        let again = resolve_in_dir(&appdata.0, vec![corrupt_path.clone()], 0).expect("resolve");
        assert_eq!(again.resolved[0].outcome, ReplayOutcome::truncated());
        assert!(again.pending.is_empty());
    }

    /// The single-file decode reads the verdict out of synthetic
    /// containers: a results packet → the wire rule's verdict; none →
    /// truncated; the descriptor's client version drives the legacy
    /// remap and its battleDuration the timeout fallback.
    #[test]
    fn decode_replay_outcome_reads_the_verdict() {
        let dir = TempDir::new("decode");
        let won = dir.0.join("20261026_120000_won.wowsreplay");
        write_replay(
            &won,
            &descriptor(),
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        assert_eq!(
            decode_replay_outcome(&won).expect("decode"),
            win_by_points()
        );

        let lost = dir.0.join("20261026_120001_lost.wowsreplay");
        write_replay(
            &lost,
            &descriptor(),
            &results_frame(&battle_results_json(1, 1, 900, true)),
        );
        assert_eq!(
            decode_replay_outcome(&lost).expect("decode"),
            ReplayOutcome {
                result: BattleOutcome::Loss,
                reason: Some(WinReason::Extermination)
            }
        );

        // A recording that stopped before settlement: other frames, no 0x22.
        let torn = dir.0.join("20261026_120002_torn.wowsreplay");
        write_replay(&torn, &descriptor(), &wire_frame(0x0a, 1.0, &[0u8; 32]));
        assert_eq!(
            decode_replay_outcome(&torn).expect("decode"),
            ReplayOutcome::truncated()
        );

        // An unknown finish on a win whose losers survive: the descriptor's
        // battleDuration (1200) against commonList[8] (1200) → timeout.
        let late = dir.0.join("20261026_120003_late.wowsreplay");
        write_replay(
            &late,
            &descriptor(),
            &results_frame(&battle_results_json(0, 0, 1200, true)),
        );
        assert_eq!(
            decode_replay_outcome(&late).expect("decode").reason,
            Some(WinReason::Timeout)
        );

        // A legacy client's raw 0x22 is a nested-property packet: never read.
        let legacy = dir.0.join("20261026_120004_legacy.wowsreplay");
        let mut legacy_descriptor = descriptor();
        legacy_descriptor["clientVersionFromExe"] = "12,5,0,12345".into();
        write_replay(
            &legacy,
            &legacy_descriptor,
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        assert_eq!(
            decode_replay_outcome(&legacy).expect("decode"),
            ReplayOutcome::truncated()
        );

        // Not a container at all: an error, which the resolver caches as
        // truncated.
        let junk = dir.0.join("20261026_120005_junk.wowsreplay");
        fs::write(&junk, b"not a replay").unwrap();
        assert!(decode_replay_outcome(&junk).is_err());
    }

    /// Paths that are not replay containers are IGNORED — neither resolved
    /// nor pending — so one odd path never poisons the whole call: a mixed
    /// list resolves its valid paths and omits the odd ones; an all-invalid
    /// list answers empty with no decode and no cache write.
    #[test]
    fn resolver_ignores_non_replay_paths() {
        let dir = TempDir::new("ignore");
        let appdata = TempDir::new("ignore-appdata");
        assert!(is_replay_path(Path::new(r"C:\replays\a.wowsreplay")));
        assert!(is_replay_path(Path::new(r"C:\replays\b.KORABLIREPLAY")));
        for odd in [
            r"C:\replays\notes.txt",
            r"C:\replays\tempArenaInfo.json",
            r"C:\replays\replay",
            "",
        ] {
            assert!(!is_replay_path(Path::new(odd)), "{odd:?}");
        }
        // An all-invalid list: nothing to resolve, nothing pending, no
        // decode attempted, no cache file.
        let odd = vec![r"C:\replays\notes.txt".to_string(), String::new()];
        let empty = resolve_in_dir(&appdata.0, odd, DEFAULT_DECODE_BUDGET).expect("resolve");
        assert!(empty.resolved.is_empty());
        assert!(empty.pending.is_empty());
        assert!(
            !appdata.0.join(CACHE_FILE).exists(),
            "no decode -> no cache write"
        );
        // A mixed list resolves its valid paths and omits the odd ones.
        let won = dir.0.join("20261026_120000_won.wowsreplay");
        write_replay(
            &won,
            &descriptor(),
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        let won_path = won.to_string_lossy().into_owned();
        let mixed = vec![
            r"C:\replays\notes.txt".to_string(),
            won_path.clone(),
            String::new(),
        ];
        let resolution = resolve_in_dir(&appdata.0, mixed, DEFAULT_DECODE_BUDGET).expect("resolve");
        assert_eq!(resolved_paths(&resolution), vec![won_path.clone()]);
        assert!(resolution.pending.is_empty());
        assert_eq!(resolution.resolved[0].outcome, win_by_points());
    }

    /// A file that stats but cannot be READ right now — here another
    /// handle holds it sharing nothing — is pending and caches nothing: a
    /// sharing violation must never freeze into a "truncated" verdict.
    /// Once the handle is released the same call resolves it, which proves
    /// the negative cache was not poisoned.
    #[cfg(windows)]
    #[test]
    fn resolver_leaves_an_unreadable_file_pending_without_caching_it() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = TempDir::new("locked");
        let appdata = TempDir::new("locked-appdata");
        let locked = dir.0.join("20261026_120000_locked.wowsreplay");
        write_replay(
            &locked,
            &descriptor(),
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        let path = locked.to_string_lossy().into_owned();

        // Open for write and share NOTHING: a stat (attributes only) still
        // succeeds, the read fails with a sharing violation.
        let handle = fs::OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(&locked)
            .expect("lock the replay");
        let resolution = resolve_in_dir(&appdata.0, vec![path.clone()], 8).expect("resolve");
        assert!(
            resolution.resolved.is_empty(),
            "an unreadable file is never answered: {:?}",
            resolution.resolved
        );
        assert_eq!(resolution.pending, vec![path.clone()]);
        assert!(
            !appdata.0.join(CACHE_FILE).exists(),
            "nothing decoded -> no cache write, so no negative entry either"
        );
        drop(handle);

        let resolution = resolve_in_dir(&appdata.0, vec![path.clone()], 8).expect("resolve");
        assert_eq!(
            resolution.resolved,
            vec![ReplayOutcomeResolved {
                path,
                outcome: win_by_points(),
            }]
        );
        assert!(resolution.pending.is_empty());
    }

    /// Locks every replay in `dir` sharing nothing and returns their paths
    /// in order; the handles stay open until the caller drops them.
    #[cfg(windows)]
    fn locked_replays(dir: &Path, count: usize) -> (Vec<String>, Vec<std::fs::File>) {
        use std::os::windows::fs::OpenOptionsExt;

        let mut paths = Vec::new();
        let mut handles = Vec::new();
        for i in 0..count {
            let path = dir.join(format!("20261026_{i:06}_locked.wowsreplay"));
            write_replay(
                &path,
                &descriptor(),
                &results_frame(&battle_results_json(0, 8, 1000, false)),
            );
            handles.push(
                fs::OpenOptions::new()
                    .write(true)
                    .share_mode(0)
                    .open(&path)
                    .expect("lock the replay"),
            );
            paths.push(path.to_string_lossy().into_owned());
        }
        (paths, handles)
    }

    /// Starvation: an I/O failure spends none of the decode budget, so 30
    /// locked files ahead of a readable one leave it its turn — with a
    /// budget of 24 it still resolves in the same call, the locked ones stay
    /// pending, and nothing is cached for them.
    #[cfg(windows)]
    #[test]
    fn io_failures_do_not_consume_the_decode_budget() {
        let dir = TempDir::new("starve");
        let appdata = TempDir::new("starve-appdata");
        let (locked, handles) = locked_replays(&dir.0, 30);
        let won = dir.0.join("20261026_120000_won.wowsreplay");
        write_replay(
            &won,
            &descriptor(),
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        let won_path = won.to_string_lossy().into_owned();
        let mut paths = locked.clone();
        paths.push(won_path.clone());

        let resolution = resolve_in_dir(&appdata.0, paths, DEFAULT_DECODE_BUDGET).expect("resolve");
        assert_eq!(
            resolved_paths(&resolution),
            vec![won_path.clone()],
            "the readable file behind 30 locked ones still gets its decode"
        );
        assert_eq!(resolution.resolved[0].outcome, win_by_points());
        assert_eq!(
            resolution.pending,
            locked.as_slice(),
            "the locked files stay pending"
        );
        let cache = load_cache_in(&appdata.0).expect("reload");
        assert_eq!(cache.entries.len(), 1, "only the readable file is cached");
        assert!(cache.entries.contains_key(&cache_key(&won)));
        drop(handles);
    }

    /// The I/O failures have their own bound: past MAX_IO_FAILURES_PER_CALL
    /// no further fresh decode starts (a stat-able locked file is pending
    /// without even an attempt, and so is a readable one behind it), while
    /// a cache hit behind them all still resolves for free.
    #[cfg(windows)]
    #[test]
    fn io_failures_are_bounded_per_call_but_cache_hits_still_resolve() {
        let dir = TempDir::new("io-cap");
        let appdata = TempDir::new("io-cap-appdata");
        let cached = dir.0.join("20261026_000000_cached.wowsreplay");
        write_replay(
            &cached,
            &descriptor(),
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        let cached_path = cached.to_string_lossy().into_owned();
        resolve_in_dir(&appdata.0, vec![cached_path.clone()], DEFAULT_DECODE_BUDGET)
            .expect("resolve");

        let cap = MAX_IO_FAILURES_PER_CALL as usize;
        let (locked, handles) = locked_replays(&dir.0, cap + 1);
        let fresh = dir.0.join("20261026_120000_fresh.wowsreplay");
        write_replay(
            &fresh,
            &descriptor(),
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        let fresh_path = fresh.to_string_lossy().into_owned();
        let mut paths = locked.clone();
        paths.push(fresh_path.clone());
        paths.push(cached_path.clone());

        let resolution = resolve_in_dir(&appdata.0, paths, DEFAULT_DECODE_BUDGET).expect("resolve");
        assert_eq!(
            resolved_paths(&resolution),
            vec![cached_path],
            "the cache hit behind every locked file still resolves"
        );
        let mut expected_pending = locked.clone();
        expected_pending.push(fresh_path);
        assert_eq!(resolution.pending, expected_pending);
        assert_eq!(
            load_cache_in(&appdata.0).expect("reload").entries.len(),
            1,
            "nothing new was cached"
        );
        drop(handles);
    }

    /// The cache is pruned at save time: when the next decode writes the
    /// file, the entries of replays that vanished are dropped — the
    /// listing's per-scan parse never grows with deleted files. A call that
    /// decodes nothing neither rewrites nor prunes the cache.
    #[test]
    fn cache_prunes_entries_of_vanished_files_at_save_time() {
        let dir = TempDir::new("prune");
        let appdata = TempDir::new("prune-appdata");
        let mut files = Vec::new();
        for name in [
            "20261026_120000_a.wowsreplay",
            "20261026_120001_b.wowsreplay",
        ] {
            let path = dir.0.join(name);
            write_replay(
                &path,
                &descriptor(),
                &results_frame(&battle_results_json(0, 8, 1000, false)),
            );
            files.push(path);
        }
        resolve_in_dir(&appdata.0, path_strings(&files), DEFAULT_DECODE_BUDGET).expect("resolve");
        assert_eq!(load_cache_in(&appdata.0).expect("reload").entries.len(), 2);

        // `a` is deleted; resolving `c` is a fresh decode -> a save, which
        // drops `a`'s entry and keeps `b`'s.
        fs::remove_file(&files[0]).unwrap();
        let c = dir.0.join("20261026_120002_c.wowsreplay");
        write_replay(
            &c,
            &descriptor(),
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        let resolution = resolve_in_dir(
            &appdata.0,
            vec![c.to_string_lossy().into_owned()],
            DEFAULT_DECODE_BUDGET,
        )
        .expect("resolve");
        assert_eq!(
            resolved_paths(&resolution),
            vec![c.to_string_lossy().into_owned()]
        );
        let pruned = load_cache_in(&appdata.0).expect("reload");
        assert_eq!(
            pruned.entries.len(),
            2,
            "b and c survive; the deleted a is gone"
        );
        assert!(!pruned.entries.contains_key(&cache_key(&files[0])));
        assert!(pruned.entries.contains_key(&cache_key(&files[1])));

        // No fresh decode -> no save: `b` vanishing alone never rewrites
        // the file (the next real save prunes it).
        fs::remove_file(&files[1]).unwrap();
        let gone = files[1].to_string_lossy().into_owned();
        let resolution = resolve_in_dir(&appdata.0, vec![gone.clone()], 0).expect("resolve");
        assert!(resolution.resolved.is_empty());
        assert_eq!(resolution.pending, vec![gone]);
        assert_eq!(load_cache_in(&appdata.0).expect("reload").entries.len(), 2);
    }

    /// A cache that cannot be written must not fail the answer: with the
    /// cache directory replaced by a FILE the resolver still resolves and
    /// merely answers uncached (the failed write is warned about) — the
    /// next call pays the decode again instead of losing the verdict.
    #[test]
    fn resolver_still_answers_when_the_cache_cannot_be_written() {
        let dir = TempDir::new("save-fail");
        let holder = TempDir::new("save-fail-appdata");
        let blocked = holder.0.join("blocked");
        fs::write(&blocked, b"not a directory").unwrap();
        let won = dir.0.join("20261026_120000_won.wowsreplay");
        write_replay(
            &won,
            &descriptor(),
            &results_frame(&battle_results_json(0, 8, 1000, false)),
        );
        let path = won.to_string_lossy().into_owned();

        let resolution = resolve_in_dir(&blocked, vec![path.clone()], DEFAULT_DECODE_BUDGET)
            .expect("the answer survives a failed cache write");
        assert_eq!(
            resolution.resolved,
            vec![ReplayOutcomeResolved {
                path: path.clone(),
                outcome: win_by_points(),
            }]
        );
        assert!(resolution.pending.is_empty());
        // Nothing was persisted: a zero-budget call has nothing to answer
        // from, and a budgeted one decodes again rather than failing.
        let again = resolve_in_dir(&blocked, vec![path.clone()], 0).expect("resolve");
        assert_eq!(again.pending, vec![path.clone()]);
        let again = resolve_in_dir(&blocked, vec![path], DEFAULT_DECODE_BUDGET).expect("resolve");
        assert_eq!(again.resolved[0].outcome, win_by_points());
    }

    /// A results packet whose body is not UTF-8 is no result at all — the
    /// scan skips it and the replay resolves as truncated, never a panic or
    /// a half-decoded verdict. A results JSON that parses but says nothing
    /// (no `commonList`) resolves as unknown, as the contract pins.
    #[test]
    fn decode_replay_outcome_treats_a_non_utf8_results_body_as_truncated() {
        let dir = TempDir::new("non-utf8");
        let mut payload = 4u32.to_le_bytes().to_vec();
        payload.extend_from_slice(&[0xff, 0xfe, 0xc3, 0x28]);
        let replay = dir.0.join("20261026_120000_bad.wowsreplay");
        write_replay(&replay, &descriptor(), &wire_frame(0x22, 735.0, &payload));
        assert_eq!(
            decode_replay_outcome(&replay).expect("decode"),
            ReplayOutcome::truncated()
        );

        // A length prefix running past the payload yields an empty body:
        // present but unparseable -> unknown.
        let mut payload = 1_000u32.to_le_bytes().to_vec();
        payload.extend_from_slice(b"{}");
        let replay = dir.0.join("20261026_120001_short.wowsreplay");
        write_replay(&replay, &descriptor(), &wire_frame(0x22, 735.0, &payload));
        assert_eq!(
            decode_replay_outcome(&replay).expect("decode"),
            ReplayOutcome::unknown()
        );
    }
}
