//! Content-addressed cache for catalog packages.
//!
//! Catalog packages are immutable by sha256, and the same handful of support
//! packages (ModsInstaller / ModForge / TTaroModUtils / TeamHP, ...) are
//! referenced by dozens of entries - every "update all" pass used to download
//! those bytes again for every mod and every client. The verified archive is
//! therefore cached once under <app cache dir>/mods/pkg/<sha256>.zip
//! (crate::paths::cache_dir, so portable mode resolves it under
//! <exe>/data/cache) and reused by later installs of any entry that pins the
//! same hash.
//!
//! Safety: a hit is only served after re-hashing the cached file (chunked
//! SHA-256), so a corrupted or truncated cache entry is discarded and the
//! caller falls back to the normal download. The cache never becomes part of
//! the trust chain - the expected hash still comes from the verified catalog
//! index (super::checked_package_sha256), and a miss/store failure is never
//! fatal to an install.
//!
//! Resume lives here too: the download hub writes a package's in-flight bytes
//! to a content-addressed `<sha256>.zip.part` beside the archive (see
//! [`part_path_in`]). The name pins the part to the exact payload a retry
//! expects, so an interrupted install, preview or stage pass can continue from
//! where it stopped, and a version bump (new hash) simply picks a new part
//! instead of appending onto bytes of the old one. The hub takes over the file
//! on a verified success (`promote_verified_part_in`) - the caller never has
//! to copy a multi-hundred-MB download into the cache.

use anyhow::anyhow;
use sha2::{Digest as _, Sha256};
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Best-effort cap on the cache directory. Verified packages are shared and
/// small (a few MB at most); the cap only keeps abandoned families from
/// growing the cache unboundedly. Eviction is oldest-mtime first (LRU).
const MAX_CACHE_BYTES: u64 = 1024 * 1024 * 1024;

/// Resume parts older than this are swept by cache housekeeping. A part that
/// is still wanted is rewritten on its next attempt (mtime refreshed); only
/// truly abandoned partials expire, so they cannot grow the cache forever.
const PART_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// <app cache dir>/mods/pkg/, created on demand. None when the cache root
/// cannot be resolved or created - every caller then behaves like a miss.
fn cache_root() -> Option<PathBuf> {
    let root = crate::paths::ensure_cache_dir()
        .ok()?
        .join("mods")
        .join("pkg");
    match fs::create_dir_all(&root) {
        Ok(()) => Some(root),
        Err(e) => {
            tracing::debug!(dir = %root.display(), error = %e, "package cache directory unavailable");
            None
        },
    }
}

/// The catalog pins a well-formed sha256 already (checked_package_sha256);
/// this guard keeps a malformed caller argument from becoming a file name.
fn valid_sha(sha: &str) -> Option<String> {
    (sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| sha.to_ascii_lowercase())
}

/// Streaming SHA-256 of one file (None on a read failure).
fn file_sha256(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let read = file.read(&mut buf).ok()?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Some(hex::encode(hasher.finalize()))
}

/// Bump the cache entry's mtime so the LRU eviction keeps recently used
/// packages (best effort - a failed touch only skews the eviction order).
fn touch(path: &Path) {
    let now = SystemTime::now();
    match fs::OpenOptions::new().write(true).open(path) {
        Ok(file) => {
            let _ = file.set_modified(now);
        },
        Err(e) => tracing::debug!(path = %path.display(), error = %e, "package cache touch failed"),
    }
}

/// Content-addressed part file for one package sha: `<root>/<sha>.zip.part`.
/// The name pins the partial to the exact payload a retry expects, so a
/// second install of the same entry (or a sibling entry sharing the
/// package) resumes the interrupted bytes instead of starting over, while a
/// republished package (new sha) never appends onto the old artifact.
/// Malformed sha values are refused - they never become file names.
pub(crate) fn part_path_in(root: &Path, sha: &str) -> Option<PathBuf> {
    valid_sha(sha).map(|sha| root.join(format!("{sha}.zip.part")))
}

/// Choose the download part for one catalog package and whether the hub may
/// resume from it. With a cache root the path is the stable content-addressed
/// `<root>/<sha>.zip.part` shared by every install / preview / stage pass;
/// without one (cache unavailable) the caller's per-pass `fallback` path is
/// used and resume is disabled, because a random work dir cannot outlive the
/// pass. `download_part` prefers the real cache root; `download_part_in` is
/// the explicit-root core the tests drive.
pub(crate) fn download_part(sha: &str, fallback: PathBuf) -> (PathBuf, bool) {
    download_part_in(cache_root().as_deref(), sha, fallback)
}

pub(crate) fn download_part_in(
    root: Option<&Path>,
    sha: &str,
    fallback: PathBuf,
) -> (PathBuf, bool) {
    match root.and_then(|root| part_path_in(root, sha)) {
        Some(path) => (path, true),
        None => (fallback, false),
    }
}

/// Validate the package sha argument and verify that `part` holds those exact
/// bytes, deleting the untrusted part on a mismatch. Shared by promotion and
/// by the no-cache fallback, so a cache failure can never smuggle unverified
/// bytes into the installer.
fn verify_part_bytes(sha: &str, part: &Path) -> anyhow::Result<String> {
    let sha = valid_sha(sha).ok_or_else(|| anyhow!("invalid package SHA-256 `{sha}`"))?;
    if file_sha256(part).as_deref() != Some(sha.as_str()) {
        let _ = fs::remove_file(part);
        return Err(anyhow!(
            "package {sha} failed the SHA-256 check after download; the part was discarded"
        ));
    }
    Ok(sha)
}

/// Move a hub-completed package part into its content-addressed archive slot
/// `<root>/<sha>.zip`, after re-checking the SHA-256 against the name it will
/// live under. The direct atomic rename avoids a second full copy; on a
/// mismatch the untrusted bytes are removed (so the next attempt starts clean
/// rather than resuming garbage) and the call fails. Returns the cached path.
pub(crate) fn promote_verified_part_in(
    root: &Path,
    sha: &str,
    part: &Path,
) -> anyhow::Result<PathBuf> {
    let sha = valid_sha(sha).ok_or_else(|| anyhow!("invalid package SHA-256 `{sha}`"))?;
    let cached = root.join(format!("{sha}.zip"));
    if !part.is_file() {
        // A concurrent pass may already have promoted the same immutable
        // bytes (the single hub serializes writers but callers resolve their
        // own promotions independently); reuse that verified entry.
        if cached.is_file() && file_sha256(&cached).as_deref() == Some(sha.as_str()) {
            return Ok(cached);
        }
        return Err(anyhow!("package part {} is missing", part.display()));
    }
    let part_sha = file_sha256(part);
    if part_sha.as_deref() != Some(sha.as_str()) {
        // A concurrent pass may have consumed the part between the existence
        // check and this read; if its promoted archive verifies, reuse it.
        if part_sha.is_none()
            && cached.is_file()
            && file_sha256(&cached).as_deref() == Some(sha.as_str())
        {
            return Ok(cached);
        }
        let _ = fs::remove_file(part);
        return Err(anyhow!(
            "package {sha} failed the SHA-256 check after download; the part was discarded"
        ));
    }
    fs::create_dir_all(root)
        .map_err(|e| anyhow!("create package cache {}: {e}", root.display()))?;
    if let Err(e) = fs::rename(part, &cached) {
        // Another concurrent pass may have promoted the same immutable bytes
        // first; prefer that verified entry and drop our duplicate part.
        if cached.is_file() && file_sha256(&cached).as_deref() == Some(sha.as_str()) {
            let _ = fs::remove_file(part);
        } else {
            return Err(anyhow!(
                "promote package {} to {}: {e}",
                part.display(),
                cached.display()
            ));
        }
    }
    evict_in(root, MAX_CACHE_BYTES, &cached);
    Ok(cached)
}

/// Verify + promote + copy the completed part to the work-dir `dest` this
/// pass reads. The cache slot holds the verified archive for every later
/// pass; with no cache root (or a cache write failure) the verified part
/// simply moves to `dest` — caching is best-effort and never fails an
/// install. A hash mismatch still fails: those bytes must not be unpacked.
pub(crate) fn adopt_verified_part(sha: &str, part: &Path, dest: &Path) -> anyhow::Result<()> {
    let move_part = || -> anyhow::Result<()> {
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| anyhow!("create {}: {e}", parent.display()))?;
        }
        if dest.is_file() {
            let _ = fs::remove_file(dest);
        }
        fs::rename(part, dest)
            .map_err(|e| anyhow!("move {} to {}: {e}", part.display(), dest.display()))
    };
    let Some(root) = cache_root() else {
        // No cache slot: still verify the transfer (the hub's expected sha is
        // not a reason to trust a file handed to us by a caller).
        verify_part_bytes(sha, part)?;
        return move_part();
    };
    let cached = match promote_verified_part_in(&root, sha, part) {
        Ok(cached) => cached,
        Err(e) => {
            // promote_verified_part_in deletes a mismatching part; if it
            // still exists, the failure was cache I/O, so re-verify once and
            // fall through to the work-dir copy without the cache slot.
            if !part.is_file() {
                return Err(e);
            }
            verify_part_bytes(sha, part)?;
            tracing::warn!(sha = %sha, error = %e, "package cache promotion failed - using the verified part directly");
            return move_part();
        },
    };
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| anyhow!("create {}: {e}", parent.display()))?;
    }
    if dest.is_file() {
        let _ = fs::remove_file(dest);
    }
    fs::copy(&cached, dest)
        .map_err(|e| anyhow!("copy {} to {}: {e}", cached.display(), dest.display()))?;
    touch(&cached);
    Ok(())
}

/// Copy the hash-verified cached archive for sha to dest (the install's
/// work-dir archive path). Returns false on a miss or when the cached bytes
/// no longer match their name - the caller then downloads normally.
pub(crate) fn copy_hit(sha: &str, dest: &Path) -> bool {
    cache_root().is_some_and(|root| copy_hit_in(&root, sha, dest))
}

/// copy_hit against an explicit cache root (tests drive their own dir).
pub(crate) fn copy_hit_in(root: &Path, sha: &str, dest: &Path) -> bool {
    let Some(sha) = valid_sha(sha) else {
        return false;
    };
    let cached = root.join(format!("{sha}.zip"));
    if !cached.is_file() {
        return false;
    }
    if file_sha256(&cached).as_deref() != Some(sha.as_str()) {
        tracing::warn!(path = %cached.display(), "discarding corrupt package cache entry");
        let _ = fs::remove_file(&cached);
        return false;
    }
    if let Some(parent) = dest.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            tracing::debug!(dir = %parent.display(), error = %e, "package cache hit could not prepare the install dir");
            return false;
        }
    }
    if let Err(e) = fs::copy(&cached, dest) {
        tracing::warn!(
            from = %cached.display(),
            to = %dest.display(),
            error = %e,
            "package cache copy failed - falling back to the download"
        );
        let _ = fs::remove_file(dest);
        return false;
    }
    touch(&cached);
    tracing::debug!(sha = %sha, "package cache hit");
    true
}

/// store against an explicit cache root and byte cap (tests drive their own
/// dir and a tiny cap). Production writes go through the verified promotion
/// path (`promote_verified_part_in`) instead of a second copy.
#[cfg(test)]
pub(crate) fn store_in(root: &Path, sha: &str, archive: &Path, max_bytes: u64) -> Option<PathBuf> {
    let sha = valid_sha(sha)?;
    if !archive.is_file() {
        return None;
    }
    if let Err(e) = fs::create_dir_all(root) {
        tracing::warn!(dir = %root.display(), error = %e, "package cache store failed (install continues)");
        return None;
    }
    let cached = root.join(format!("{sha}.zip"));
    // Content-addressed: an existing entry holds the same immutable bytes.
    if cached.is_file() {
        return Some(cached);
    }
    // Copy beside the destination first so a crashed store never leaves a
    // truncated archive under the sha256 name.
    let tmp = root.join(format!(".{sha}.tmp"));
    let stored = fs::copy(archive, &tmp).and_then(|_| fs::rename(&tmp, &cached));
    if let Err(e) = stored {
        let _ = fs::remove_file(&tmp);
        // A concurrent install may have stored the same sha first.
        if cached.is_file() {
            return Some(cached);
        }
        tracing::warn!(sha = %sha, error = %e, "package cache store failed (install continues)");
        return None;
    }
    evict_in(root, max_bytes, &cached);
    Some(cached)
}

/// Drop oldest-by-mtime files until the cache holds at most max_bytes. The
/// keep entry (just stored) is never evicted; stale .tmp leftovers of
/// interrupted stores are removed unconditionally. Returns the removed count.
fn evict_in(root: &Path, max_bytes: u64, keep: &Path) -> usize {
    let Ok(entries) = fs::read_dir(root) else {
        return 0;
    };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    let mut total = 0u64;
    for ent in entries.flatten() {
        let path = ent.path();
        let Ok(meta) = ent.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tmp"))
        {
            let _ = fs::remove_file(&path);
            continue;
        }
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("part"))
        {
            // Resume bases are not cache entries: they never count against
            // the archive cap and are never evicted mid-retry. Only a part
            // abandoned for PART_MAX_AGE is swept.
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let expired = SystemTime::now()
                .duration_since(mtime)
                .is_ok_and(|age| age > PART_MAX_AGE);
            if expired {
                let _ = fs::remove_file(&path);
            }
            continue;
        }
        total = total.saturating_add(meta.len());
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        files.push((mtime, meta.len(), path));
    }
    if total <= max_bytes {
        return 0;
    }
    // LRU: oldest by mtime first; the path is only a deterministic tiebreak.
    files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.2.cmp(&b.2)));
    let mut removed = 0usize;
    for (_, len, path) in files {
        if total <= max_bytes {
            break;
        }
        if path == *keep {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
            removed += 1;
        }
    }
    if removed > 0 {
        tracing::info!(
            removed,
            remaining_bytes = total,
            "evicted old package cache entries"
        );
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("wowsp-pkgcache-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sha_of(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn archive(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn download_part_is_content_addressed_stable_and_opts_into_resume() {
        let root = tmp("partpath");
        let cache = root.join("cache");
        let first = sha_of(b"package version one");
        let second = sha_of(b"package version two");
        assert_ne!(first, second);

        // The part lives beside the verified cache archive and is keyed by
        // the whole digest: a retry of the same package picks the SAME path
        // (the stable resume base), while a new catalog version gets its own.
        let fallback_a = root.join("work-a/pkg-00.zip.part");
        let (part_a, resume_a) = download_part_in(Some(&cache), &first, fallback_a.clone());
        assert!(resume_a, "a content-addressed part opts into resume");
        assert_eq!(part_a, cache.join(format!("{first}.zip.part")));
        let (part_a_retry, resume_retry) =
            download_part_in(Some(&cache), &first, root.join("work-b/pkg-00.zip.part"));
        assert_eq!(part_a_retry, part_a, "a retry must reuse the same part");
        assert!(resume_retry);
        let (part_b, _) = download_part_in(Some(&cache), &second, fallback_a.clone());
        assert_ne!(part_b, part_a, "a republished package never collides");
        assert_eq!(part_b, cache.join(format!("{second}.zip.part")));

        // Without a usable cache root (or with a malformed digest) the
        // fallback is a per-pass random work-dir path and resume stays off,
        // because those bytes cannot outlive the pass.
        let (fallback, resume) = download_part_in(None, &first, fallback_a.clone());
        assert_eq!(fallback, fallback_a);
        assert!(!resume, "a per-pass fallback must not claim resume");
        let (fallback, resume) = download_part_in(Some(&cache), "../escape", fallback_a.clone());
        assert_eq!(fallback, fallback_a);
        assert!(!resume, "a malformed digest must not become a part name");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn promote_verified_part_renames_a_matching_part_and_rejects_a_mismatch() {
        let root = tmp("promote");
        let cache = root.join("cache");
        let bytes = b"verified package bytes";
        let sha = sha_of(bytes);
        let part = root.join("dl.part");
        fs::write(&part, bytes).unwrap();
        let cached = promote_verified_part_in(&cache, &sha, &part).unwrap();
        assert_eq!(cached, cache.join(format!("{sha}.zip")));
        assert_eq!(fs::read(&cached).unwrap(), bytes);
        assert!(
            !part.exists(),
            "the verified part is renamed into the cache"
        );
        assert!(copy_hit_in(&cache, &sha, &root.join("work/00.zip")));

        // A part whose bytes do not match its name is untrusted: it must
        // never become a cache hit, and the bad bytes are discarded so the
        // next pass starts from zero rather than resuming garbage.
        let bad = root.join("bad.part");
        fs::write(&bad, b"corrupted package bytes").unwrap();
        let other_sha = sha_of(b"what the catalog expects");
        let err = promote_verified_part_in(&cache, &other_sha, &bad).unwrap_err();
        assert!(
            err.to_string().contains("failed the SHA-256 check"),
            "{err}"
        );
        assert!(!bad.exists(), "a mismatching part is removed");
        assert!(!cache.join(format!("{other_sha}.zip")).exists());
        assert!(!copy_hit_in(&cache, &other_sha, &root.join("work/01.zip")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn store_then_hit_roundtrip_serves_identical_bytes() {
        let root = tmp("roundtrip");
        let src = archive(&root, "download.zip", b"package payload");
        let sha = sha_of(b"package payload");
        let cache = root.join("cache");
        let cached = store_in(&cache, &sha, &src, MAX_CACHE_BYTES).expect("store succeeds");
        assert!(cached.is_file());
        assert_eq!(
            cached.file_name().unwrap().to_string_lossy(),
            format!("{sha}.zip")
        );

        let dest = root.join("work/00.zip");
        assert!(copy_hit_in(&cache, &sha, &dest));
        assert_eq!(fs::read(&dest).unwrap(), b"package payload");

        // Re-storing the same immutable sha is a no-op that still succeeds.
        assert!(store_in(&cache, &sha, &src, MAX_CACHE_BYTES).is_some());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_cache_entry_is_rejected_and_discarded() {
        let root = tmp("corrupt");
        let cache = root.join("cache");
        fs::create_dir_all(&cache).unwrap();
        let sha = sha_of(b"the real bytes");
        // A file named for the sha but holding different bytes (truncated
        // download, disk corruption) must never reach the work dir.
        fs::write(cache.join(format!("{sha}.zip")), b"the fake bytes").unwrap();
        let dest = root.join("work/00.zip");
        assert!(!copy_hit_in(&cache, &sha, &dest));
        assert!(!dest.exists());
        assert!(
            !cache.join(format!("{sha}.zip")).exists(),
            "a corrupt entry is removed so the next install re-downloads"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn wrong_sha_never_hits_and_malformed_sha_is_ignored() {
        let root = tmp("wrongsha");
        let cache = root.join("cache");
        let src = archive(&root, "download.zip", b"payload");
        let stored_sha = sha_of(b"payload");
        store_in(&cache, &stored_sha, &src, MAX_CACHE_BYTES).unwrap();

        // Asking for a different sha (catalog drift) must not serve the
        // entry cached under another hash.
        let other_sha = sha_of(b"a different payload");
        assert!(!copy_hit_in(&cache, &other_sha, &root.join("work/00.zip")));
        assert!(cache.join(format!("{stored_sha}.zip")).is_file());

        // Malformed hashes never become cache file names.
        assert!(!copy_hit_in(&cache, "../escape", &root.join("work/01.zip")));
        assert!(
            store_in(&cache, "not-a-sha", &src, MAX_CACHE_BYTES).is_none(),
            "a non-sha argument is refused"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn eviction_drops_oldest_entries_and_keeps_the_just_stored_one() {
        let root = tmp("evict");
        let cache = root.join("cache");
        let payload = [7u8; 128];
        let shas: Vec<String> = (0..3)
            .map(|i| {
                let mut bytes = payload.to_vec();
                bytes.push(i as u8);
                sha_of(&bytes)
            })
            .collect();
        let archives: Vec<PathBuf> = (0..3)
            .map(|i| {
                let mut bytes = payload.to_vec();
                bytes.push(i as u8);
                archive(&root, &format!("{i}.zip"), &bytes)
            })
            .collect();
        // Store all three under a cap that fits only two of them.
        store_in(&cache, &shas[0], &archives[0], MAX_CACHE_BYTES).unwrap();
        store_in(&cache, &shas[1], &archives[1], MAX_CACHE_BYTES).unwrap();
        // Make the eviction order unambiguous: entry 0 is the oldest.
        let set_mtime = |sha: &str, secs: u64| {
            let file = fs::OpenOptions::new()
                .write(true)
                .open(cache.join(format!("{sha}.zip")))
                .unwrap();
            file.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(secs))
                .unwrap();
        };
        set_mtime(&shas[0], 100);
        set_mtime(&shas[1], 200);
        store_in(&cache, &shas[2], &archives[2], 2 * 129).unwrap();

        assert!(
            !cache.join(format!("{}.zip", shas[0])).exists(),
            "oldest evicted"
        );
        assert!(cache.join(format!("{}.zip", shas[1])).exists());
        assert!(cache.join(format!("{}.zip", shas[2])).exists());

        // LRU touch: a hit on the older survivor protects it from the next
        // eviction; the untouched one goes instead.
        set_mtime(&shas[1], 100);
        set_mtime(&shas[2], 200);
        assert!(copy_hit_in(&cache, &shas[1], &root.join("work/hit.zip")));
        evict_in(&cache, 129, &root.join("no-keep"));
        assert!(
            cache.join(format!("{}.zip", shas[1])).exists(),
            "touched entry survives"
        );
        assert!(!cache.join(format!("{}.zip", shas[2])).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resume_parts_are_never_evicted_as_archives_only_expired_parts_sweep() {
        let root = tmp("partevict");
        let cache = root.join("cache");
        fs::create_dir_all(&cache).unwrap();
        let payload = b"active partial download";
        let sha = sha_of(payload);
        let part = cache.join(format!("{sha}.zip.part"));
        fs::write(&part, &payload[..6]).unwrap();
        // A tiny cap with an unrelated archive forces eviction; the active
        // part must not be counted or removed, so its resume bytes survive.
        let other = archive(&root, "other.zip", b"other archive bytes");
        let other_sha = sha_of(b"other archive bytes");
        store_in(&cache, &other_sha, &other, MAX_CACHE_BYTES).unwrap();
        evict_in(&cache, 1, &cache.join("keep.zip"));
        assert_eq!(fs::read(&part).unwrap(), &payload[..6]);
        assert!(!cache.join(format!("{other_sha}.zip")).exists());

        // A part abandoned past PART_MAX_AGE is housekeeping debris and is
        // swept; the active part stays.
        let old_part = cache.join(format!("{}.zip.part", sha_of(b"abandoned")));
        fs::write(&old_part, b"old").unwrap();
        let old_time = SystemTime::now() - PART_MAX_AGE - std::time::Duration::from_secs(1);
        fs::OpenOptions::new()
            .write(true)
            .open(&old_part)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
        evict_in(&cache, MAX_CACHE_BYTES, &cache.join("keep.zip"));
        assert!(!old_part.exists(), "abandoned expired part is swept");
        assert_eq!(fs::read(&part).unwrap(), &payload[..6]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_temp_files_are_swept_without_counting_against_the_cap() {
        let root = tmp("tmpfiles");
        let cache = root.join("cache");
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join(".deadbeef.tmp"), b"partial").unwrap();
        let src = archive(&root, "download.zip", b"payload");
        let sha = sha_of(b"payload");
        store_in(&cache, &sha, &src, MAX_CACHE_BYTES).unwrap();
        assert!(!cache.join(".deadbeef.tmp").exists());
        assert!(cache.join(format!("{sha}.zip")).is_file());
        let _ = fs::remove_dir_all(&root);
    }
}
