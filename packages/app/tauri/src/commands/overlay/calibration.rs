//! Persistent anchor-calibration store for the Tab overlay — the layer that
//! turns "the detector agrees with itself" into "stop re-detecting".
//!
//! The watcher already keeps the table geometry OUT of the per-press path
//! via the in-memory [`GeometryCacheEntry`] (one full scan per game-window
//! mode, cheap band verifies afterwards). This module adds the two things
//! that cache cannot do:
//!
//! - SURVIVE RESTARTS: the geometry is persisted under the appdata root, so
//!   the first Tab press of a new session verifies the stored band instead
//!   of paying the full-frame scan.
//! - RETIRE THE PERIODIC RE-DETECTION once the geometry has proven STABLE:
//!   every Tab press that confirms the cached band (capture + verify, no
//!   scan) casts one vote; after [`STABLE_PRESSES_TO_CERTIFY`] consecutive
//!   presses the entry is CERTIFIED and the watcher slows the periodic
//!   anchor revalidation to the certified cadence (the reactive paths —
//!   the sink probe's 500 ms band gate, `BattleChanged` voiding the pin,
//!   a window-mode change voiding the cache — heal every real table move;
//!   the certified watchdog exists only for grid-level drift the band
//!   verify cannot see).
//!
//! The store is keyed so that everything the pixel geometry actually
//! depends on — plus everything the OWNER asked to treat as a hard
//! invalidation — must match before an entry is reused:
//!
//! - CLIENT ISOLATION: one file per game install
//!   (`overlay-anchors/<install-key>.toml`), so twin installs (a WG and a
//!   Lesta client, two Steam libraries) never share coordinates;
//! - SCREEN SCHEME (schema v2): the monitor-layout fingerprint
//!   (`game_window::screen_fingerprint()`) selects a
//!   [`SchemeCalibration`] record — docking/undocking or a resolution /
//!   scale change switches schemes instead of wiping the calibration, and
//!   every layout the machine has seen keeps its OWN measured geometry
//!   (the registry of known schemes lives in
//!   `overlay-anchors/screen-schemes.toml`, see `screen_schemes.rs`);
//! - SHARED BAND TOP: within one scheme, PvP and PvE Tab tables sit at the
//!   SAME vertical position — the header band's top/height is ONE shared
//!   value both classes use, and each class's entry keeps only the
//!   horizontal identity (bar x-spans, roster rect, row grid). The first
//!   detection of a class establishes the shared top; the sibling class's
//!   first detection then runs its header search in a narrow vertical
//!   window around it (the prior) instead of the full scan, and a class
//!   flip re-seeds from that class's own stored entry — a pure band-verify
//!   hit. A manual calibration editor write pins its class's
//!   band top/height as an explicit override and the shared record DEFERS
//!   to it; automatic detections move the shared top only within a small
//!   tolerance ([`SchemeCalibration::shared_tolerance`]), a beyond-tolerance
//!   divergence re-measures that class wholesale (the entry pins its own
//!   measured placement as the override) instead of silently dragging the
//!   sibling;
//! - BATTLE CLASS: PvP and PvE tables are still different layouts in the
//!   horizontal half (the PvE variant renders a single centered team
//!   header), so each class keeps its OWN entry inside the scheme;
//! - GAME-WINDOW GEOMETRY: origin, size and style bits — a moved, resized
//!   or re-styled window re-arms detection (the origin deliberately IS
//!   part of the identity here, unlike the in-memory cache, whose
//!   capture-relative geometry is origin-independent);
//! - CLIENT KIND: the Lesta scoreboard pitches differently than WG's at
//!   the same window size.
//!
//! All decision logic here is pure and platform-free (Win32 callers
//! assemble a [`LiveKey`] and feed it in), so the whole stability contract
//! is unit-testable off-Windows. Disk I/O is best-effort: a missing,
//! unreadable or corrupt file resolves to an empty store — the watcher
//! falls back to plain uncached detection and rebuilds the entry from the
//! next successful detection.

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::overlay_detect::{self, DetectProfile, DetectedRoster, HeaderBand, MAX_WORK_WIDTH};
use super::rect_from_win32;
use wowsp_tauri_shared::{CommandResult, GameInstallKind, Rect};

/// Stable presses required before an entry is certified (its periodic
/// revalidations stand down). Three mirrors the cache's own
/// `GEOMETRY_VERIFY_MAX_FAILS` symmetry: one press is an anecdote, three
/// consecutive presses with the band verifying at the same spot is a
/// layout the client actually renders.
pub(super) const STABLE_PRESSES_TO_CERTIFY: u32 = 3;

/// Directory (under the appdata root) holding one calibration file per
/// game install — plus the screen-scheme registry file
/// (screen_schemes.rs).
pub(super) const CALIBRATION_DIR: &str = "overlay-anchors";

/// DWM frame-bounds jitter the origin comparison tolerates — the same
/// tolerance the pin and manual-anchor checks apply, so a phantom 1–4 px
/// shift must not retire an otherwise stable entry (and a REAL move, far
/// beyond it, always does).
const ORIGIN_JITTER_PX: i32 = 8;

/// Which of the two independently-detected table layouts a battle uses.
/// PvP-class battles (random / ranked / clan …) render the classic
/// two-team table; PvE-class ones (co-op / scenarios / operations) render
/// the single-team variant — different geometry, different entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum BattleClass {
    Pvp,
    Pve,
}

impl BattleClass {
    /// Pure classification mirror of `note_arena_seen`'s PvE rule
    /// (unit-tested): operations are PvE by construction, and co-op
    /// battles carry `matchGroup: "pve"` on the arena file — everything
    /// else (random, ranked, clan, brawls) is the two-team PvP table.
    #[cfg(test)]
    pub(super) fn classify(operation: bool, match_group: Option<&str>) -> Self {
        if operation || matches!(match_group, Some("pve")) {
            BattleClass::Pve
        } else {
            BattleClass::Pvp
        }
    }

    /// The live battle's class off the process-global arena state.
    pub(super) fn current() -> Self {
        if super::super::arena_info::last_battle_pve() {
            BattleClass::Pve
        } else {
            BattleClass::Pvp
        }
    }
}

/// The strip-layout profile selection as persisted — the client-kind base,
/// or the WG next-generation rework a detection measured. Round-trips
/// through the two constants that matter (see [`DetectProfile`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum StoredProfile {
    /// [`DetectProfile::for_kind`] of the entry's client kind.
    Kind,
    /// [`DetectProfile::WG_NEXT`] — measured by `resolve_wg_strip_profile`.
    WgNext,
}

impl StoredProfile {
    /// Persist the profile a detection resolved to.
    pub(super) fn of(profile: &DetectProfile) -> Self {
        if *profile == DetectProfile::WG_NEXT {
            StoredProfile::WgNext
        } else {
            StoredProfile::Kind
        }
    }

    /// Restore the profile for a client kind.
    pub(super) fn resolve(self, kind: &GameInstallKind) -> DetectProfile {
        match self {
            StoredProfile::Kind => DetectProfile::for_kind(kind),
            StoredProfile::WgNext => DetectProfile::WG_NEXT,
        }
    }
}

/// [`HeaderBand`] as persisted (working-px coordinates, end-exclusive
/// spans — identical shape, serde-friendly).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct StoredBand {
    pub top: usize,
    pub height: usize,
    pub green: (usize, usize),
    pub red: Option<(usize, usize)>,
}

impl From<HeaderBand> for StoredBand {
    fn from(b: HeaderBand) -> Self {
        StoredBand {
            top: b.top,
            height: b.height,
            green: b.green,
            red: b.red,
        }
    }
}

impl From<StoredBand> for HeaderBand {
    fn from(b: StoredBand) -> Self {
        HeaderBand {
            top: b.top,
            height: b.height,
            green: b.green,
            red: b.red,
        }
    }
}

/// [`DetectedRoster`] as persisted (capture-relative physical px).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct StoredRoster {
    pub rect: wowsp_tauri_shared::Rect,
    pub row_centers: Vec<i32>,
    pub team_split: f32,
}

impl From<DetectedRoster> for StoredRoster {
    fn from(r: DetectedRoster) -> Self {
        StoredRoster {
            rect: r.rect,
            row_centers: r.row_centers,
            team_split: r.team_split,
        }
    }
}

impl From<StoredRoster> for DetectedRoster {
    fn from(r: StoredRoster) -> Self {
        DetectedRoster {
            rect: r.rect,
            row_centers: r.row_centers,
            team_split: r.team_split,
            // Grounding is per-frame detection evidence; a store
            // round-trip carries none.
            text_grounded: false,
        }
    }
}

/// One battle class's calibrated geometry plus the identity it is valid
/// under. `stable_presses` counts consecutive press-votes since the
/// geometry was (re)established; at [`STABLE_PRESSES_TO_CERTIFY`] the
/// entry is certified.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct AnchorEntry {
    pub kind: GameInstallKind,
    /// Install-identity key of the client this was measured on.
    pub client_key: String,
    /// Game-window ORIGIN (physical px) — a real move re-arms detection.
    pub origin: (i32, i32),
    pub size: (i32, i32),
    pub style_bits: u64,
    /// Monitor-layout fingerprint the entry was measured under (schema v1
    /// only — v2 keys entries by scheme, so this is read for the MIGRATION
    /// and never written back).
    #[serde(default, skip_serializing)]
    pub screen: String,
    /// The entry's band; top/height always mirror the EFFECTIVE placement
    /// (the scheme's shared value, or this entry's explicit override
    /// below), so verification and cache seeding can read them directly.
    pub band: StoredBand,
    pub roster: StoredRoster,
    pub team_sizes: (usize, usize),
    pub profile: StoredProfile,
    pub stable_presses: u32,
    /// Set when the stored band kept failing verification (the cache was
    /// retired): the entry no longer seeds or certifies — but its
    /// PROPORTIONS stay valid as the remap fallback's input, so the
    /// geometry is kept. A later successful detection clears the flag
    /// wholesale (see [`CalibrationCtx::note_geometry`]).
    #[serde(default)]
    pub suspect: bool,
    /// True when the entry was hand-drawn in the settings calibration
    /// editor (not measured by the detector). Manual entries start
    /// certified and are WRITE-PROTECTED: the detector never overwrites,
    /// re-shapes or suspects them (feedback 2026-11-05 — a hand-calibrated
    /// entry was marked suspect by a battle-start fade frame and then
    /// clobbered by the next automatic detection, so every battle after
    /// the manual recalibration went crooked). Only the editor (or a new
    /// manual draw) rewrites a manual entry.
    #[serde(default)]
    pub manual: bool,
    /// Explicit per-class band-top override (working px). 0/absent = the
    /// entry FOLLOWS the scheme's shared top/height (the stored band
    /// mirrors them). Only the manual calibration editor (and a fresh
    /// detection diverging beyond the scheme's shared tolerance, see
    /// [`SchemeCalibration::shared_tolerance`]) writes one — the stored
    /// [`band`] always carries the same values so every consumer reads the
    /// effective placement off the band.
    #[serde(default)]
    pub band_top: usize,
    #[serde(default)]
    pub band_height: usize,
}

impl AnchorEntry {
    pub(super) fn certified(&self) -> bool {
        !self.suspect && self.stable_presses >= STABLE_PRESSES_TO_CERTIFY
    }

    /// Whether this entry explicitly pins its own band placement (vs
    /// following the scheme's shared record).
    pub(super) fn pins_top(&self) -> bool {
        self.band_top != 0
    }
}

/// One screen scheme's calibration slice (schema v2): the SHARED header
/// band every battle class of this monitor layout anchors to, plus the
/// per-class horizontal entries. The shared top/height is the unify
/// contract — PvP and PvE tables sit at the SAME vertical position, so the
/// vertical half is ONE value per scheme while each class keeps its own
/// bar x-spans / roster rect / row grid.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct SchemeCalibration {
    /// Game-window mode the geometry was measured under (physical px).
    #[serde(default)]
    pub size: (i32, i32),
    /// Window-style bits captured with the geometry.
    #[serde(default)]
    pub style_bits: u64,
    /// THE shared header-band top, working px — the vertical anchor both
    /// classes use (and the prior a first-time sibling detection searches
    /// around, see `capture.rs`).
    #[serde(default)]
    pub shared_top: usize,
    /// Shared header-band height, working px.
    #[serde(default)]
    pub shared_height: usize,
    /// Newest write stamp (unix ms) — orders the schemes in the settings
    /// calibration list.
    #[serde(default)]
    pub updated_at_ms: u64,
    #[serde(default)]
    pub pvp: Option<AnchorEntry>,
    #[serde(default)]
    pub pve: Option<AnchorEntry>,
}

impl SchemeCalibration {
    pub(super) fn entry(&self, class: BattleClass) -> Option<&AnchorEntry> {
        match class {
            BattleClass::Pvp => self.pvp.as_ref(),
            BattleClass::Pve => self.pve.as_ref(),
        }
    }

    pub(super) fn entry_mut(&mut self, class: BattleClass) -> &mut Option<AnchorEntry> {
        match class {
            BattleClass::Pvp => &mut self.pvp,
            BattleClass::Pve => &mut self.pve,
        }
    }

    /// How far a fresh detection's band top may sit from the shared value
    /// and still count as "the same band, re-measured" — automatic
    /// detections move the shared record only within this window: twice
    /// the band height (a one-row-scale slide; the real bar is ~14 working
    /// px tall) with a working-px floor of 8. Anything beyond it is a
    /// different layout, not jitter: the diverging class re-measures
    /// wholesale (its entry pins the measured placement as an explicit
    /// override) instead of silently dragging the sibling's shared anchor.
    fn shared_tolerance(&self) -> usize {
        (2 * self.shared_height).max(8)
    }

    /// Whether ANY entry in the scheme pins a MANUAL band override — the
    /// shared record DEFERS to the hand-drawn placement and automatic
    /// detections (of either class) may never move it away from that.
    fn manual_pinned(&self) -> bool {
        [BattleClass::Pvp, BattleClass::Pve]
            .into_iter()
            .any(|c| self.entry(c).is_some_and(|e| e.manual && e.pins_top()))
    }

    /// Adopt a fresh detection's band placement under the unify contract
    /// (see the module docs): returns true when the detection FOLLOWS the
    /// shared record (which — freshly established, re-measured within the
    /// tolerance, or already equal to it — is (re)written to the measured
    /// values and every non-pinning sibling entry re-synced), false when
    /// the detection pins its own measured placement as an explicit
    /// override (beyond the tolerance, or a manual pin forbids the move).
    fn adopt_shared_band(&mut self, top: usize, height: usize) -> bool {
        let fresh = self.shared_top == 0 && self.shared_height == 0;
        let within = fresh || top.abs_diff(self.shared_top) <= self.shared_tolerance();
        let manual = self.manual_pinned();
        let use_shared = if manual {
            // Manual pin: the shared record may not move. The detection
            // follows it only when it measured exactly the pinned value.
            top == self.shared_top && height == self.shared_height
        } else {
            within
        };
        if use_shared && !manual {
            self.shared_top = top;
            self.shared_height = height;
        }
        if use_shared {
            // The INVARIANT: every non-pinning entry's effective band
            // equals the scheme's shared value — re-sync the sibling(s)
            // the way the shared record just moved.
            for slot in [&mut self.pvp, &mut self.pve] {
                if let Some(e) = slot
                    && !e.pins_top()
                {
                    e.band.top = top;
                    e.band.height = height;
                }
            }
        }
        use_shared
    }
}

/// One client's calibration file (schema v2): the scheme-keyed map is the
/// store; the flat `pvp`/`pve` pair is the schema v1 shape, kept ONLY as
/// the migration input (never serialized — see `normalize`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct ClientCalibration {
    /// Schema version on disk (2 = scheme-keyed). Defaults to 1 when
    /// absent so a v1 file reads, migrates and rewrites as v2.
    #[serde(default = "default_schema")]
    pub schema: u8,
    /// Per-screen-scheme calibration slices, keyed by the monitor-layout
    /// fingerprint (a BTreeMap so the TOML quoted keys round-trip in a
    /// stable order).
    #[serde(default)]
    pub schemes: BTreeMap<String, SchemeCalibration>,
    /// Legacy flat entries (schema v1) — migration input only.
    #[serde(default, skip_serializing)]
    pub pvp: Option<AnchorEntry>,
    #[serde(default, skip_serializing)]
    pub pve: Option<AnchorEntry>,
}

fn default_schema() -> u8 {
    1
}

impl Default for ClientCalibration {
    fn default() -> Self {
        ClientCalibration {
            schema: 2,
            schemes: BTreeMap::new(),
            pvp: None,
            pve: None,
        }
    }
}

impl ClientCalibration {
    pub(super) fn scheme(&self, fingerprint: &str) -> Option<&SchemeCalibration> {
        self.schemes.get(fingerprint)
    }

    /// The live scheme's record, created on first use (only mutation paths
    /// call this — lookups keep `scheme`).
    pub(super) fn scheme_mut(&mut self, fingerprint: &str) -> &mut SchemeCalibration {
        self.schemes.entry(fingerprint.to_string()).or_default()
    }

    /// Normalize a parsed file in place: a store already carrying scheme
    /// records is v2 as-is; a v1 flat pair ({pvp}/{pve}, each entry with a
    /// `screen` field) migrates into schemes keyed by each entry's stored
    /// screen — shared top/height taken from whichever entry exists, and
    /// empty-screen placeholder entries (the settings editor's pre-edit
    /// creations) land under the scheme key `""`. The next save writes v2.
    fn normalize(&mut self) {
        if !self.schemes.is_empty() {
            // Presence-driven: scheme records win over any legacy pair.
            self.schema = 2;
            self.pvp = None;
            self.pve = None;
            return;
        }
        if self.pvp.is_some() || self.pve.is_some() {
            self.schemes = migrate_v1(self.pvp.take(), self.pve.take());
        }
        self.schema = 2;
    }
}

/// Schema v1 → v2 migration: one scheme per distinct stored `screen`
/// fingerprint; the class entry lands under its own scheme and donates the
/// shared band placement (whichever entry exists establishes it). Entries
/// migrate WITHOUT an explicit override (band_top/band_height stay 0): the
/// v1 per-entry tops become the shared records verbatim, which is exactly
/// the unify contract's starting state.
fn migrate_v1(
    pvp: Option<AnchorEntry>,
    pve: Option<AnchorEntry>,
) -> BTreeMap<String, SchemeCalibration> {
    let mut out: BTreeMap<String, SchemeCalibration> = BTreeMap::new();
    for (class, entry) in [(BattleClass::Pvp, pvp), (BattleClass::Pve, pve)] {
        let Some(entry) = entry else {
            continue;
        };
        // Empty-screen placeholder entries (editor creations) land under
        // the scheme key "" — they never match a live window and are
        // replaced wholesale by the next real detection.
        let key = entry.screen.clone();
        let scheme = out.entry(key).or_default();
        if scheme.entry_mut(class).is_none() {
            // First class entry under this scheme: it donates the shared
            // band placement.
            if scheme.shared_top == 0 && scheme.shared_height == 0 {
                scheme.shared_top = entry.band.top;
                scheme.shared_height = entry.band.height;
            }
            scheme.size = entry.size;
            scheme.style_bits = entry.style_bits;
            *scheme.entry_mut(class) = Some(entry);
        }
    }
    out
}

/// Everything the watcher knows about the current moment, assembled per
/// capture/tick and matched against the stored entries. `screen` is the
/// LIVE scheme id (the current monitor-layout fingerprint) — it selects
/// the [`SchemeCalibration`] the class entry is looked up in, so the
/// entry comparison itself never needs to compare screens (the scheme
/// addressing implies them).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LiveKey {
    pub class: BattleClass,
    pub kind: GameInstallKind,
    pub client_key: String,
    pub origin: (i32, i32),
    pub size: (i32, i32),
    pub style_bits: u64,
    pub screen: String,
}

/// Strict identity: every field must match (origin within jitter). This is
/// the CERTIFICATION check — an entry may only stand in for the live
/// geometry when the window sits where the entry was measured, under the
/// scheme the entry is stored in.
pub(super) fn entry_matches_strict(entry: &AnchorEntry, key: &LiveKey) -> bool {
    entry_matches_geometry(entry, key) && origin_within_jitter(entry.origin, key.origin)
}

/// Geometry identity WITHOUT the origin: class, client, kind, window size
/// and style bits — the screen fingerprint is deliberately NOT compared
/// (schema v2 addresses entries BY scheme; the caller looks the entry up
/// under the live scheme, which implies the screen). The in-memory
/// geometry cache is capture-relative (origin-independent), so a press
/// that verifies the band after a pure window MOVE still confirms the
/// geometry — but the streak re-baselines at the new origin (see
/// [`CalibrationCtx::note_stable`]).
pub(super) fn entry_matches_geometry(entry: &AnchorEntry, key: &LiveKey) -> bool {
    entry.client_key == key.client_key
        && entry.kind == key.kind
        && entry.size == key.size
        && entry.style_bits == key.style_bits
}

fn origin_within_jitter(a: (i32, i32), b: (i32, i32)) -> bool {
    (a.0 - b.0).abs() <= ORIGIN_JITTER_PX && (a.1 - b.1).abs() <= ORIGIN_JITTER_PX
}

// ─────────────────────────────────────────────────────────────────────────
// Disk persistence (one file per client install)
// ─────────────────────────────────────────────────────────────────────────

/// File name for a client's calibration: the install key sanitized to
/// `[a-z0-9-]` plus a short FNV-1a suffix of the RAW key, so two installs
/// whose sanitized paths collide can never share a file.
pub(super) fn client_file_name(client_key: &str) -> String {
    let mut stem: String = client_key
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    while stem.contains("--") {
        stem = stem.replace("--", "-");
    }
    let stem = stem.trim_matches('-');
    let stem = if stem.is_empty() { "client" } else { stem };
    // Cap the stem so even a deep install path stays a legal Windows file
    // name once the suffix lands.
    let capped: String = stem.chars().take(120).collect();
    format!("{capped}-{:08x}.toml", fnv1a(client_key.as_bytes()))
}

fn fnv1a(bytes: &[u8]) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

/// Wall-clock unix-ms stamp for the scheme records' newest-write ordering.
pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Path of a client's calibration file under the given data root.
pub(super) fn client_file_path(data_dir: &Path, client_key: &str) -> PathBuf {
    data_dir
        .join(CALIBRATION_DIR)
        .join(client_file_name(client_key))
}

/// Load a client's calibration; any missing/corrupt file resolves to an
/// empty store (the watcher detects fresh and rewrites it). A schema v1
/// file (flat `{pvp}/{pve}` with per-entry screens) migrates into the
/// scheme-keyed v2 shape on load — the next save writes v2.
pub(super) fn load(path: &Path) -> ClientCalibration {
    match std::fs::read_to_string(path) {
        Ok(raw) => match toml::from_str::<ClientCalibration>(&raw) {
            Ok(mut cal) => {
                cal.normalize();
                cal
            },
            Err(e) => {
                tracing::warn!(file = %path.display(), error = %e, "anchor calibration unreadable — starting empty");
                ClientCalibration::default()
            },
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => ClientCalibration::default(),
        Err(e) => {
            tracing::warn!(file = %path.display(), error = %e, "anchor calibration unreadable — starting empty");
            ClientCalibration::default()
        },
    }
}

/// Modification stamp of a calibration file (`None` when unreadable —
/// treated as "unknown", which forces one reload on the next compare).
fn file_stamp(path: &Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(path).ok().and_then(|m| m.modified().ok())
}

/// Best-effort atomic write; failures are logged, never propagated — a
/// calibration that cannot persist still works for this session.
pub(super) fn save(path: &Path, cal: &ClientCalibration) {
    let body = match toml::to_string_pretty(cal) {
        Ok(body) => body,
        Err(e) => {
            tracing::warn!(error = %e, "anchor calibration serialization failed");
            return;
        },
    };
    let content = format!(
        "# WoWSP anchor calibration (schema 2: per-screen-scheme geometry; each\n\
         # scheme shares ONE header-band top between the PvP and PvE entries).\n\
         # Auto-managed — safe to delete, the app re-detects and rewrites it.\n{body}"
    );
    if let Err(e) = crate::atomic_file::write(path, &content) {
        tracing::warn!(file = %path.display(), error = %e, "anchor calibration write failed");
    }
}

// ─────────────────────────────────────────────────────────────────────────
// Settings-editor IPC surface (the 游戏内显示校准 subpage)
// ─────────────────────────────────────────────────────────────────────────

/// Display name of a client kind.
fn kind_name(kind: &GameInstallKind) -> &'static str {
    match kind {
        GameInstallKind::Wargaming => "wargaming",
        GameInstallKind::Steam => "steam",
        GameInstallKind::Lesta => "lesta",
        GameInstallKind::Cn360 => "cn360",
        GameInstallKind::CnKongzhong => "kongzhong",
        GameInstallKind::Manual => "manual",
    }
}

/// Parse a client-kind string back into a [`GameInstallKind`] — accepts
/// [`kind_name`]'s spellings plus the shared DTO's camelCase `cnKongzhong`,
/// so the webui can forward whichever spelling it holds. `None` on anything
/// else.
fn kind_from_name(name: &str) -> Option<GameInstallKind> {
    match name {
        "wargaming" => Some(GameInstallKind::Wargaming),
        "steam" => Some(GameInstallKind::Steam),
        "lesta" => Some(GameInstallKind::Lesta),
        "cn360" => Some(GameInstallKind::Cn360),
        "kongzhong" | "cnKongzhong" => Some(GameInstallKind::CnKongzhong),
        "manual" => Some(GameInstallKind::Manual),
        _ => None,
    }
}

/// Placeholder team shape for a CREATED entry (pre-edited before any battle
/// measured one): the classic 12v12 randoms grid for PvP, the 9-row single
/// team for PvE — the likeliest table the class renders. Only the row
/// re-spread and the synthetic band consume them before the next real
/// battle's detection replaces the entry wholesale.
fn placeholder_team_sizes(class: BattleClass) -> (usize, usize) {
    match class {
        BattleClass::Pvp => (12, 12),
        BattleClass::Pve => (9, 0),
    }
}

/// Validate the calibration editor's per-team count override (the
/// bottom-right control): allies 1..=12; enemies 1..=12 on the two-team
/// PvP table, exactly 0 on the single-team PvE layout. `None` = no
/// override — the entry's stored shape stands. Rosters actually fielded
/// between battles differ (12v12 one match, 10v10 the next), so the editor
/// must be able to re-shape the grid the drawing is aligned to.
fn editor_team_sizes(
    class: BattleClass,
    sizes: Option<(u32, u32)>,
) -> anyhow::Result<Option<(usize, usize)>> {
    let Some((allies, enemies)) = sizes else {
        return Ok(None);
    };
    let ok = (1..=12).contains(&allies)
        && match class {
            BattleClass::Pvp => (1..=12).contains(&enemies),
            BattleClass::Pve => enemies == 0,
        };
    if !ok {
        return Err(anyhow!(
            "team sizes ({allies},{enemies}) out of range — allies 1..=12, enemies 1..=12 (PvE: 0)"
        ));
    }
    Ok(Some((allies as usize, enemies as usize)))
}

/// Placeholder column split matching [`placeholder_team_sizes`] — PvE's
/// single-team layout carries no red half.
fn placeholder_team_split(class: BattleClass) -> f32 {
    match class {
        BattleClass::Pvp => 0.5,
        BattleClass::Pve => 1.0,
    }
}

fn entry_info(class: BattleClass, e: &AnchorEntry) -> wowsp_tauri_shared::CalibrationEntryInfo {
    wowsp_tauri_shared::CalibrationEntryInfo {
        class: match class {
            BattleClass::Pvp => "pvp",
            BattleClass::Pve => "pve",
        }
        .into(),
        game_origin: e.origin,
        game_size: e.size,
        top_override: e.pins_top(),
        // The stored band always mirrors the EFFECTIVE placement (shared,
        // or the entry's own override) — read it straight off the band.
        effective_top: e.band.top,
        certified: e.certified(),
        manual: e.manual,
        suspect: e.suspect,
        stable_presses: e.stable_presses,
        roster_rect: e.roster.rect,
        row_centers: e.roster.row_centers.clone(),
        team_split: e.roster.team_split,
        team_sizes: (e.team_sizes.0 as u32, e.team_sizes.1 as u32),
    }
}

/// The settings calibration list: one row per client install that has a
/// stored calibration file, newest write first; each client's schemes
/// sorted newest scheme write first inside it. Pure read — the watcher's
/// own store is untouched.
#[tauri::command]
pub async fn overlay_calibration_list()
-> CommandResult<Vec<wowsp_tauri_shared::CalibrationClientInfo>> {
    let dir = match crate::paths::data_dir() {
        Ok(dir) => dir.join(CALIBRATION_DIR),
        Err(_) => return Ok(Vec::new()),
    };
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for ent in entries.flatten() {
            let path = ent.path();
            if path.extension().and_then(|e| e.to_str()) != Some("toml") {
                // The screen-scheme registry (screen-schemes.toml) and any
                // future neighbor files are skipped by the same extension
                // + shape check the flat pair used to make.
                continue;
            }
            let updated_at_ms = ent
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64);
            let cal = load(&path);
            // Client identity off the newest scheme's first entry (every
            // entry in the file describes the same install).
            let identity = cal
                .schemes
                .values()
                .flat_map(|s| [s.entry(BattleClass::Pvp), s.entry(BattleClass::Pve)])
                .flatten()
                .next()
                .map(|e| (e.client_key.clone(), e.kind))
                .or_else(|| {
                    cal.pvp
                        .as_ref()
                        .or(cal.pve.as_ref())
                        .map(|e| (e.client_key.clone(), e.kind))
                });
            let Some((client_key, kind)) = identity else {
                continue;
            };
            let mut schemes: Vec<(u64, wowsp_tauri_shared::CalibrationSchemeInfo)> = cal
                .schemes
                .iter()
                .map(|(fp, s)| {
                    (
                        s.updated_at_ms,
                        wowsp_tauri_shared::CalibrationSchemeInfo {
                            screen: fp.clone(),
                            game_size: s.size,
                            style_bits: s.style_bits,
                            shared_top: s.shared_top,
                            shared_height: s.shared_height,
                            pvp: s
                                .entry(BattleClass::Pvp)
                                .map(|e| entry_info(BattleClass::Pvp, e)),
                            pve: s
                                .entry(BattleClass::Pve)
                                .map(|e| entry_info(BattleClass::Pve, e)),
                        },
                    )
                })
                .collect();
            schemes.sort_by_key(|(stamp, _)| std::cmp::Reverse(*stamp));
            out.push(wowsp_tauri_shared::CalibrationClientInfo {
                client_key,
                kind: kind_name(&kind).into(),
                schemes: schemes.into_iter().map(|(_, info)| info).collect(),
                updated_at_ms,
            });
        }
    }
    out.sort_by(|a, b| {
        b.updated_at_ms
            .unwrap_or(0)
            .cmp(&a.updated_at_ms.unwrap_or(0))
    });
    Ok(out)
}

/// Submit the calibration editor's hand-drawn box for one client's stored
/// entry: the selection (plus the reference frame's detected band, or a
/// synthetic approximation when the frame carried no readable table) is
/// scaled from the REFERENCE IMAGE's pixels onto the ENTRY's window size —
/// the entry's identity (origin/size/style/screen/kind) is deliberately
/// KEPT, so editing never depends on the client currently running. The
/// entry restarts CERTIFIED and flagged `manual`; a still-running watcher
/// bound to this client reloads the file through the FIFO.
///
/// A target with NO stored entry yet (the settings list pre-edit button)
/// CREATES one here instead of refusing: the reference frame's pixel size
/// becomes the placeholder window size (identity scale — the box lands
/// exactly where drawn) with an empty identity elsewhere, and `kind`
/// (required only in this case — taken from the sibling class's entry when
/// one exists, else the caller's install-kind string) keys the client
/// family. That placeholder never certifies a live window (the strict and
/// geometry matches reject its empty screen/origin), but the remap fallback
/// — which compares only kind and proportions — adopts the drawing
/// immediately; the next successful detection replaces the entry wholesale.
///
/// `team_sizes` is the editor's per-team count override (the bottom-right
/// control): rosters differ between battles (12v12 one match, 10v10 the
/// next) and the stored shape can be stale, so the user re-shapes the grid
/// to the roster the drawing was aligned against. The override drives BOTH
/// the row re-spread AND the band detection's `rows_wanted`, and a zeroed
/// enemy half (PvE) pins the single-team split.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn set_calibration_anchor(
    client_key: String,
    class: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    source: Option<wowsp_tauri_shared::ManualLocateSource>,
    kind: Option<String>,
    team_sizes: Option<(u32, u32)>,
) -> CommandResult<()> {
    let class = if class == "pve" {
        BattleClass::Pve
    } else {
        BattleClass::Pvp
    };
    // Normalize the install key the way the watcher derives it
    // (game_detect::install_path_key): the caller passes whichever
    // spelling it holds — the file's stored key, or the install list's
    // display path — and a pre-edit CREATE must land on exactly the file
    // the running watcher binds (the file name hashes the RAW key, so case
    // drift would fork a second file). Idempotent for already-normalized
    // keys.
    let client_key = super::super::game_detect::install_path_key(&client_key);
    let dir = crate::paths::data_dir()?;
    let path = client_file_path(&dir, &client_key);
    let mut cal = load(&path);
    // The write target's SCHEME: an EXISTING entry stays in the scheme it
    // was measured under (identity kept — editing never depends on the
    // client or layout currently live); a CREATED entry lands under the
    // CURRENT monitor-layout fingerprint (Windows) — never the old empty
    // string, which would strand it in the migration-placeholder scheme.
    let existing = cal
        .schemes
        .iter()
        .find_map(|(fp, s)| s.entry(class).map(|e| (fp.clone(), e.clone())));
    let scheme_key = existing.clone().map(|(fp, _)| fp).unwrap_or_else(|| {
        #[cfg(target_os = "windows")]
        {
            super::game_window::screen_fingerprint()
        }
        #[cfg(not(target_os = "windows"))]
        {
            String::new()
        }
    });
    // Resolve the reference frame the drawing was made against FIRST — a
    // created entry's placeholder window size comes from its pixels.
    let Some((rgba, fw, fh)) = resolve_reference_frame(&source)? else {
        return Err(anyhow!("reference frame unavailable — pick an image or retry").into());
    };
    // Validate in FRAME space, then scale onto the entry's window size.
    let frame_rect = Rect {
        x: 0,
        y: 0,
        width: fw as i32,
        height: fh as i32,
    };
    let sel_frame = Rect {
        x,
        y,
        width,
        height,
    };
    super::manual::validate_manual_selection(&sel_frame, &frame_rect)?;
    let (entry, created) = match existing.map(|(_, e)| e) {
        Some(entry) => (entry, false),
        None => {
            // No sibling entry to inherit the client kind from either, so
            // the caller's kind string is the only source — without it the
            // entry could never remap (kind is the remap's one identity
            // check).
            let kind = cal
                .schemes
                .values()
                .filter_map(|s| s.entry(match class {
                    BattleClass::Pvp => BattleClass::Pve,
                    BattleClass::Pve => BattleClass::Pvp,
                }))
                .next()
                .map(|sibling| sibling.kind)
                .or_else(|| kind.as_deref().and_then(kind_from_name))
                .ok_or_else(|| {
                    anyhow!("unknown client kind — register the client before pre-editing its calibration")
                })?;
            let placeholder = AnchorEntry {
                kind,
                client_key: client_key.clone(),
                origin: (0, 0),
                size: (fw as i32, fh as i32),
                style_bits: 0,
                screen: String::new(),
                band: StoredBand {
                    top: 0,
                    height: 0,
                    green: (0, 0),
                    red: None,
                },
                roster: StoredRoster {
                    rect: Rect {
                        x: 0,
                        y: 0,
                        width: 0,
                        height: 0,
                    },
                    row_centers: Vec::new(),
                    team_split: placeholder_team_split(class),
                },
                team_sizes: placeholder_team_sizes(class),
                profile: StoredProfile::Kind,
                stable_presses: 0,
                suspect: false,
                manual: false,
                band_top: 0,
                band_height: 0,
            };
            (placeholder, true)
        },
    };
    let (fx, fy) = (
        entry.size.0 as f32 / fw as f32,
        entry.size.1 as f32 / fh as f32,
    );
    let sel = Rect {
        x: (x as f32 * fx).round() as i32,
        y: (y as f32 * fy).round() as i32,
        width: ((width as f32 * fx).round() as i32).max(1),
        height: ((height as f32 * fy).round() as i32).max(1),
    };
    let team_sizes = match editor_team_sizes(class, team_sizes)? {
        Some(sizes) => sizes,
        None => entry.team_sizes,
    };
    let split = if team_sizes.1 == 0 {
        1.0
    } else {
        entry.roster.team_split
    };
    let rows = super::manual::manual_row_centers(&sel, team_sizes);
    // Band: prefer the REAL header bars detected on the reference frame,
    // scaled through the frame's working-px scale into the entry's; fall
    // back to a synthetic band derived from the drawn rect (verify will
    // validate or retire it later).
    let profile = entry.profile.resolve(&entry.kind);
    // No shared-top prior here: the editor's band is scaled from the
    // reference frame's own pixels, and a stale prior must never nudge a
    // hand-drawn placement.
    let detected =
        overlay_detect::detect_roster_with_band(&rgba, fw, fh, team_sizes, &profile, None);
    let band = match detected.as_ref().map(|(b, _)| *b) {
        Some(b) => scale_band(b, fw, fx, fy, entry.size.0),
        None => synthetic_band(&sel, split, team_sizes, entry.size.0),
    };
    let mut updated = AnchorEntry {
        band: band.into(),
        roster: StoredRoster {
            rect: sel,
            row_centers: rows,
            team_split: split,
        },
        stable_presses: STABLE_PRESSES_TO_CERTIFY,
        suspect: false,
        manual: true,
        ..entry
    };
    // MANUAL WRITE-PROTECTION, v2 form: the hand-drawn entry PINS its own
    // band placement (an explicit override — no automatic detection may
    // move it, see the manual guard in `CalibrationCtx::note_geometry`)
    // and the scheme's shared record DEFERS to it: the sibling class's
    // geometry re-aligns to the shared value the hand drew, instead of the
    // two classes' vertical anchors drifting apart.
    updated.band_top = updated.band.top;
    updated.band_height = updated.band.height;
    let band_top = updated.band.top;
    let band_height = updated.band.height;
    {
        let scheme = cal.scheme_mut(&scheme_key);
        scheme.size = updated.size;
        scheme.style_bits = updated.style_bits;
        *scheme.entry_mut(class) = Some(updated);
        scheme.shared_top = band_top;
        scheme.shared_height = band_height;
        // Re-sync any non-pinning sibling to the new shared record (the
        // entry just written pins, so this only ever touches the OTHER
        // class).
        for slot in [&mut scheme.pvp, &mut scheme.pve] {
            if let Some(e) = slot
                && !e.pins_top()
            {
                e.band.top = band_top;
                e.band.height = band_height;
            }
        }
        scheme.updated_at_ms = now_ms();
    }
    save(&path, &cal);
    super::manual::clear_picker_open();
    tracing::info!(client = %client_key, class = ?class, created,
        "calibration anchor hand-edited");
    // A running watcher bound to this client reloads through the FIFO; one
    // bound elsewhere (or none) ignores the note.
    super::push_watch_command(super::WatchCommand::CalibrationStoreChanged { client_key });
    Ok(())
}

/// Resolve the editor's reference image into raw RGBA: a gallery capture
/// (by stamp — a stamp that no longer exists is an ERROR, not a silent
/// re-target: the drawn box belongs to the pixels of the image it was
/// drawn on) or the custom base64 image. A chosen stamp resolves from the
/// memory ring OR the disk archive with no live game window — the frame
/// carries its own rect, and editing against the archive long after the
/// game closed is the whole point of the disk cache. With no chosen frame:
/// the freshest capture while the game is up, else the newest archived
/// one. `Ok(None)` when nothing is available at all (or a missing /
/// undecodable image).
#[cfg(target_os = "windows")]
fn resolve_reference_frame(
    source: &Option<wowsp_tauri_shared::ManualLocateSource>,
) -> anyhow::Result<Option<(Vec<u8>, u32, u32)>> {
    match source {
        Some(s) if s.kind == "image" => Ok(s.image_base64.as_deref().and_then(decode_image)),
        _ => {
            if let Some(at) = source.as_ref().and_then(|s| s.at_ms) {
                return match super::overlay_manual::frame_by_stamp(at) {
                    Some((rgba, w, h, _, _)) => Ok(Some((rgba, w, h))),
                    None => Err(anyhow!(
                        "the chosen capture is no longer available — pick an image again"
                    )),
                };
            }
            let fresh = match super::game_window::find_game_window() {
                Some(game) => super::overlay_manual::fresh_frame_for(&rect_from_win32(game.rect)),
                None => None,
            };
            Ok(fresh
                .or_else(super::overlay_manual::newest_frame_any_age)
                .map(|(rgba, w, h, _, _)| (rgba, w, h)))
        },
    }
}

#[cfg(not(target_os = "windows"))]
fn resolve_reference_frame(
    source: &Option<wowsp_tauri_shared::ManualLocateSource>,
) -> anyhow::Result<Option<(Vec<u8>, u32, u32)>> {
    match source {
        Some(s) if s.kind == "image" => Ok(s.image_base64.as_deref().and_then(decode_image)),
        _ => Ok(None),
    }
}

/// Decode a base64 image into raw RGBA (shared with the picker's
/// custom-image context in `overlay::manual`).
pub(super) fn decode_image(b64: &str) -> Option<(Vec<u8>, u32, u32)> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let img = image::load_from_memory(&bytes).ok()?.to_rgba8();
    let (w, h) = (img.width(), img.height());
    (w > 0 && h > 0).then(|| (img.into_raw(), w, h))
}

/// Scale a band measured on a reference frame (working px of THAT frame)
/// into the entry window's working px.
fn scale_band(b: HeaderBand, frame_w: u32, fx: f32, fy: f32, entry_w: i32) -> HeaderBand {
    let frame_scale = frame_w.div_ceil(MAX_WORK_WIDTH).max(1) as f32;
    let entry_scale = (entry_w.max(1) as u32).div_ceil(MAX_WORK_WIDTH).max(1) as f32;
    let conv_x = |v: usize| (((v as f32 * frame_scale * fx) / entry_scale).round() as usize).max(1);
    let conv_y = |v: usize| (((v as f32 * frame_scale * fy) / entry_scale).round() as usize).max(1);
    let green = (
        conv_x(b.green.0),
        conv_x(b.green.0) + conv_x(b.green.1 - b.green.0),
    );
    let red = b.red.map(|(r0, r1)| {
        let w = conv_x(r1.saturating_sub(r0));
        (conv_x(r0), conv_x(r0) + w)
    });
    HeaderBand {
        top: conv_y(b.top),
        height: conv_y(b.height).max(2),
        green,
        red,
    }
}

/// Approximate band for a hand-drawn rect the reference frame could not
/// detect a table on: the header is assumed to sit at the rect's top with
/// the bar split at the team seam. Verify will accept or retire it. The
/// working-px scale comes from the ENTRY WINDOW's width — the same space
/// `verify_header_band` measures in — NOT the rect's (a table-relative
/// scale put the synthetic band at ~2x the real bars and doomed the entry
/// to instant retirement).
fn synthetic_band(sel: &Rect, split: f32, team_sizes: (usize, usize), entry_w: i32) -> HeaderBand {
    let entry_scale = (entry_w.max(1) as u32).div_ceil(MAX_WORK_WIDTH).max(1) as f32;
    let to_work = |v: i32| ((v as f32 / entry_scale).round() as usize).max(1);
    let rows = team_sizes.0.max(team_sizes.1).max(1);
    let pitch = sel.height as f32 / rows as f32;
    let split = if split >= 0.999 { 1.0 } else { split };
    let green_w = ((sel.width as f32 * split) / entry_scale).round() as usize;
    let x0 = to_work(sel.x);
    let red = if split >= 0.999 {
        None
    } else {
        Some((
            x0 + green_w,
            x0 + green_w + ((sel.width as f32 * (1.0 - split)) / entry_scale).round() as usize,
        ))
    };
    HeaderBand {
        top: to_work(sel.y),
        height: (((pitch * 0.25) / entry_scale).round() as usize).max(2),
        green: (x0, x0 + green_w),
        red,
    }
}

/// The watcher FSM's calibration state: which client's file is loaded,
/// the latest screen fingerprint, the battle class the in-memory geometry
/// cache belongs to, and the per-press vote flag. Only the watcher thread
/// touches it (inside [`super::watch::WatchFsm`]) — no locking needed —
/// EXCEPT that the settings calibration editor (`set_calibration_anchor`)
/// writes the same file from the Tauri async runtime. Every mutating pass
/// therefore re-checks the file's modification stamp first and reloads
/// when the editor wrote in between, so a watcher save can never clobber
/// a hand-drawn entry with its own stale copy (the residual race window —
/// an editor write landing between the check and the watcher's own rename
/// — is milliseconds and self-heals on the next pass).
#[derive(Default)]
pub(super) struct CalibrationCtx {
    /// Modification stamp of the file the in-memory store was loaded
    /// from; `None` until a load ran (or when the file did not exist).
    disk_stamp: Option<std::time::SystemTime>,
    /// Install-identity key of the loaded store; `None` until a game
    /// window resolved (and when even the appdata root is unavailable —
    /// the store then runs memory-only and never certifies).
    pub client_key: Option<String>,
    /// Path of the loaded client's file.
    path: Option<PathBuf>,
    /// The loaded store.
    pub store: ClientCalibration,
    /// Latest monitor-configuration fingerprint.
    pub screen: String,
    /// Battle class the in-memory geometry cache + streak belong to.
    pub cache_class: Option<BattleClass>,
    /// Whether the CURRENT Tab press already cast its vote (one vote per
    /// press episode — a long hold must not certify itself).
    pub hold_counted: bool,
}

impl CalibrationCtx {
    /// Point the store at a client, loading its file. No-op when the
    /// client is already bound; a failing appdata root leaves the store
    /// empty and unbound (uncached detection, no certification).
    pub(super) fn bind_client(&mut self, client_key: &str) {
        if self.client_key.as_deref() == Some(client_key) {
            return;
        }
        self.client_key = Some(client_key.to_string());
        self.cache_class = None;
        match crate::paths::data_dir() {
            Ok(dir) => {
                let path = client_file_path(&dir, client_key);
                self.store = load(&path);
                self.disk_stamp = file_stamp(&path);
                self.path = Some(path);
            },
            Err(_) => {
                self.store = ClientCalibration::default();
                self.disk_stamp = None;
                self.path = None;
            },
        }
    }

    /// Re-read the bound client's file from disk (the settings calibration
    /// editor wrote it behind the watcher's back — see
    /// `WatchCommand::CalibrationStoreChanged`).
    pub(super) fn force_reload(&mut self) {
        let Some(path) = self.path.clone() else {
            return;
        };
        self.store = load(&path);
        self.disk_stamp = file_stamp(&path);
    }

    /// Reload the store when the file changed on disk since the last
    /// load — called at the top of every mutating pass (see the struct
    /// docs for the editor-writer coordination).
    fn sync_with_disk(&mut self) {
        let Some(path) = self.path.clone() else {
            return;
        };
        let stamp = file_stamp(&path);
        if stamp != self.disk_stamp {
            self.store = load(&path);
            self.disk_stamp = stamp;
        }
    }

    /// Save and record the new on-disk stamp as OURS.
    fn persist(&mut self) {
        let Some(path) = self.path.clone() else {
            return;
        };
        save(&path, &self.store);
        self.disk_stamp = file_stamp(&path);
    }

    /// Assemble the live identity for a capture, or `None` while no
    /// battle class / client is resolved yet (calibration inactive).
    pub(super) fn live_key(
        &self,
        class: BattleClass,
        kind: &GameInstallKind,
        origin: (i32, i32),
        size: (i32, i32),
        style_bits: u64,
    ) -> Option<LiveKey> {
        Some(LiveKey {
            class,
            kind: *kind,
            client_key: self.client_key.clone()?,
            origin,
            size,
            style_bits,
            screen: self.screen.clone(),
        })
    }

    /// Whether the live geometry's entry is CERTIFIED — the watcher's
    /// signal to slow its periodic anchor revalidation to the certified
    /// cadence. The lookup is SCHEME-SCOPED: the live screen fingerprint
    /// selects the scheme record the class entry is read from.
    pub(super) fn certified(&self, key: &LiveKey) -> bool {
        self.scheme_of(key.class)
            .is_some_and(|e| entry_matches_strict(e, key) && e.certified())
    }

    /// The live scheme's entry for a battle class, if the scheme record
    /// exists.
    fn scheme_of(&self, class: BattleClass) -> Option<&AnchorEntry> {
        self.store.scheme(&self.screen)?.entry(class)
    }

    /// The shared band placement of the live scheme — the detection prior
    /// the capture path feeds the header search when the OTHER class
    /// already established it. `None` while the scheme is unknown or has
    /// no band yet (and the placeholder 0/0 band reads as none — a real
    /// header never sits at working y=0).
    pub(super) fn shared_top_prior(&self, class: BattleClass) -> Option<usize> {
        let scheme = self.store.scheme(&self.screen)?;
        let sibling = match class {
            BattleClass::Pvp => BattleClass::Pve,
            BattleClass::Pve => BattleClass::Pvp,
        };
        scheme
            .entry(sibling)
            .filter(|_| scheme.shared_top > 0)
            .map(|_| scheme.shared_top)
    }

    /// Cast the current press's STABLE vote: a detection pass confirmed
    /// the cached band at the live geometry. One vote per press episode;
    /// a SUSPECT entry never accumulates votes (its geometry already
    /// failed verification and waits to be re-measured); a
    /// geometry-identical entry at a DIFFERENT origin re-baselines there
    /// with this press as the first vote (the window moved — detection
    /// re-arms until the new position proves itself too).
    pub(super) fn note_stable(&mut self, key: &LiveKey) {
        if self.hold_counted {
            return;
        }
        self.hold_counted = true;
        if self.path.is_none() {
            return;
        }
        self.sync_with_disk();
        let class = key.class;
        // (streak re-baselined at a moved origin, new press count) — the
        // borrow ends before the disk write below.
        let outcome = {
            let Some(scheme) = self.store.schemes.get_mut(&self.screen) else {
                return;
            };
            let Some(entry) = scheme.entry_mut(class).as_mut() else {
                return;
            };
            if entry.suspect || !entry_matches_geometry(entry, key) {
                return;
            }
            if origin_within_jitter(entry.origin, key.origin) {
                let before = entry.stable_presses;
                entry.stable_presses = entry
                    .stable_presses
                    .saturating_add(1)
                    .min(STABLE_PRESSES_TO_CERTIFY);
                (entry.stable_presses != before).then_some((false, entry.stable_presses))
            } else {
                entry.origin = key.origin;
                entry.stable_presses = 1;
                Some((true, 1))
            }
        };
        if outcome.is_some() {
            self.store.scheme_mut(&self.screen).updated_at_ms = now_ms();
        }
        if let Some((moved, presses)) = outcome {
            self.persist();
            if moved {
                tracing::info!(
                    class = ?class,
                    "anchor calibration: window moved — streak re-baselined at the new position"
                );
            } else {
                tracing::debug!(
                    class = ?class,
                    stable_presses = presses,
                    "anchor calibration: stable press recorded"
                );
            }
        }
    }

    /// Store a FRESH detection's geometry (the full scan ran and found the
    /// table): the entry takes the live identity wholesale and the streak
    /// restarts — this press established the geometry, the next ones vote
    /// on it. (The settings editor's hand-drawn entries are written to
    /// disk directly by `set_calibration_anchor` and reach the watcher via
    /// `WatchCommand::CalibrationStoreChanged`'s file reload — never
    /// through here.)
    pub(super) fn note_geometry(
        &mut self,
        key: &LiveKey,
        band: HeaderBand,
        roster: DetectedRoster,
        team_sizes: (usize, usize),
        profile: StoredProfile,
    ) {
        if self.path.is_none() {
            return;
        }
        self.sync_with_disk();
        // WRITE-PROTECTION for hand-drawn entries: the player positioned
        // those rows by eye against the real table, so a detector
        // measurement — which on fade-in frames carries a header-derived
        // pitch the human eye would never confirm — must not silently
        // replace them (feedback 2026-11-05: each manual recalibration
        // aligned exactly one battle, the next battle's automatic
        // detection overwrote it and the chips went crooked again).
        if self
            .scheme_of(key.class)
            .is_some_and(|e| e.manual && entry_matches_geometry(e, key))
        {
            tracing::info!(
                class = ?key.class,
                "anchor calibration: manual entry kept — automatic detection not stored"
            );
            return;
        }
        // SHARED-BAND UNIFY (see the module docs): adopt the detected
        // placement under the scheme's shared record. `use_shared == true`
        // means the detection follows the shared band (which this call
        // established or re-measured within tolerance, re-syncing the
        // non-pinning siblings); `false` means the divergence is beyond the
        // tolerance — or a manual pin forbids the move — so the entry pins
        // its own measured placement as an explicit override and the
        // shared record stays where it is.
        let stored_band: StoredBand = band.into();
        let use_shared = {
            let scheme = self.store.scheme_mut(&key.screen);
            scheme.size = key.size;
            scheme.style_bits = key.style_bits;
            scheme.adopt_shared_band(stored_band.top, stored_band.height)
        };
        let entry = AnchorEntry {
            kind: key.kind,
            client_key: key.client_key.clone(),
            origin: key.origin,
            size: key.size,
            style_bits: key.style_bits,
            // v2 keeps no per-entry screen: the SCHEME addressing carries
            // the layout identity (the field exists for the v1 migration
            // read only).
            screen: String::new(),
            band: stored_band,
            roster: roster.into(),
            team_sizes,
            profile,
            stable_presses: 0,
            suspect: false,
            manual: false,
            band_top: if use_shared { 0 } else { stored_band.top },
            band_height: if use_shared { 0 } else { stored_band.height },
        };
        {
            let scheme = self.store.scheme_mut(&key.screen);
            *scheme.entry_mut(key.class) = Some(entry);
            scheme.updated_at_ms = now_ms();
        }
        self.persist();
        tracing::info!(
            class = ?key.class,
            shared = use_shared,
            "anchor calibration: fresh geometry stored"
        );
    }

    /// Record INSTABILITY — the cached band kept failing verification. The
    /// entry is kept but marked SUSPECT: it no longer seeds the geometry
    /// cache or certifies (both would re-buy the failed verifies), while
    /// its proportions remain available to the remap fallback — a
    /// historically measured layout is still the best proportional prior
    /// when detection cannot run at all. Manual entries are exempt: a
    /// hand-drawn band misses verification on every battle-start fade or
    /// HUD-phase frame (the table is not where the entry says YET), and
    /// those transient misses must not retire the player's own geometry.
    pub(super) fn note_unstable(&mut self, key: &LiveKey) {
        if self.path.is_none() {
            return;
        }
        self.sync_with_disk();
        let slot = self
            .store
            .schemes
            .get_mut(&self.screen)
            .and_then(|s| s.entry_mut(key.class).as_mut());
        if let Some(entry) =
            slot.filter(|e| entry_matches_geometry(e, key) && !e.suspect && !e.manual)
        {
            entry.suspect = true;
            entry.stable_presses = 0;
            self.store.scheme_mut(&self.screen).updated_at_ms = now_ms();
            self.persist();
            tracing::info!(
                class = ?key.class,
                "anchor calibration: entry marked suspect — geometry kept for the remap fallback only"
            );
        }
    }

    /// Re-shape the stored entry after the geometry cache rebuilt its grid
    /// for a battle whose roster size differs from the stored one (10v10
    /// after a calibrated 12v12 — the arena hint the rebuild used is the
    /// live truth). Band, proportions and split stay; team sizes and the
    /// row grid take the rebuilt shape, so the remap fallback's shape
    /// comparison and the settings list keep describing the battles
    /// actually played instead of the ones long gone. No-op on any identity
    /// mismatch, a suspect entry, a MANUAL entry (write-protected — the
    /// remap fallback re-spreads other shapes from its proportions
    /// anyway), or an unchanged shape.
    pub(super) fn note_shape(
        &mut self,
        key: &LiveKey,
        team_sizes: (usize, usize),
        roster: &DetectedRoster,
    ) {
        if self.path.is_none() {
            return;
        }
        self.sync_with_disk();
        let class = key.class;
        let changed = {
            let Some(scheme) = self.store.schemes.get_mut(&self.screen) else {
                return;
            };
            let Some(entry) = scheme.entry_mut(class).as_mut() else {
                return;
            };
            if entry.suspect
                || entry.manual
                || !entry_matches_geometry(entry, key)
                || entry.team_sizes == team_sizes
            {
                return;
            }
            // Same window geometry is the match contract above, so the
            // rebuilt roster lives in the entry's own coordinate space.
            entry.team_sizes = team_sizes;
            entry.roster.rect = roster.rect;
            entry.roster.row_centers = roster.row_centers.clone();
            true
        };
        if changed {
            self.store.scheme_mut(&self.screen).updated_at_ms = now_ms();
            self.persist();
            tracing::info!(
                class = ?class,
                allies = team_sizes.0,
                enemies = team_sizes.1,
                "anchor calibration: entry re-shaped to the current battle's roster size"
            );
        }
    }

    /// Proportional remap of the class's stored geometry onto the CURRENT
    /// window — the persistent-failure fallback (detection keeps failing,
    /// or its result was vetoed): the stored band/roster proportions scale
    /// per-axis onto the live window, so the hint at least lands where the
    /// table historically sits. Suspect entries are still usable here —
    /// their PROPORTIONS are exactly what survives a failed verification.
    pub(super) fn remap_geometry(
        &self,
        class: BattleClass,
        kind: &GameInstallKind,
        size: (i32, i32),
        team_sizes: (usize, usize),
    ) -> Option<(wowsp_tauri_shared::Rect, Vec<i32>, f32)> {
        let entry = self.scheme_of(class)?;
        if entry.kind != *kind || entry.size.0 <= 0 || entry.size.1 <= 0 {
            return None;
        }
        let (fx, fy) = (
            size.0 as f32 / entry.size.0 as f32,
            size.1 as f32 / entry.size.1 as f32,
        );
        let src = &entry.roster.rect;
        let rect = wowsp_tauri_shared::Rect {
            x: (src.x as f32 * fx).round() as i32,
            y: (src.y as f32 * fy).round() as i32,
            width: ((src.width as f32 * fx).round() as i32).max(1),
            height: ((src.height as f32 * fy).round() as i32).max(1),
        };
        // Row grid: with the same team shape, scale the stored centers
        // relative to the table's top edge; with a different shape,
        // re-spread the blocks evenly over the remapped rect (the manual
        // anchor's row math — two side-by-side blocks, the taller one
        // fills the box).
        let rows = if entry.team_sizes == team_sizes {
            entry
                .roster
                .row_centers
                .iter()
                .map(|c| (src.y as f32 + (*c as f32 - src.y as f32) * fy).round() as i32)
                .collect()
        } else {
            let tallest = team_sizes.0.max(team_sizes.1).max(1) as f32;
            let pitch = rect.height as f32 / tallest;
            let mut rows = Vec::with_capacity(team_sizes.0 + team_sizes.1);
            for count in [team_sizes.0, team_sizes.1] {
                for i in 0..count {
                    rows.push(rect.y + (pitch * (i as f32 + 0.5)).round() as i32);
                }
            }
            rows
        };
        Some((rect, rows, entry.roster.team_split))
    }

    /// Seed value for the in-memory geometry cache: the stored entry's
    /// cache fields when its window mode matches the live one. Suspect
    /// entries never seed (their band is the one that kept failing).
    pub(super) fn seed_geometry(
        &self,
        class: BattleClass,
        kind: &GameInstallKind,
        size: (i32, i32),
        style_bits: u64,
    ) -> Option<(HeaderBand, DetectedRoster, (usize, usize), DetectProfile)> {
        let entry = self.scheme_of(class)?;
        if entry.suspect
            || entry.kind != *kind
            || entry.size != size
            || entry.style_bits != style_bits
        {
            return None;
        }
        Some((
            entry.band.into(),
            entry.roster.clone().into(),
            entry.team_sizes,
            entry.profile.resolve(kind),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(class: BattleClass) -> LiveKey {
        LiveKey {
            class,
            kind: GameInstallKind::Wargaming,
            client_key: "d:\\games\\world of warships".into(),
            origin: (0, 0),
            size: (2560, 1440),
            style_bits: 0x1234,
            screen: "2560x1440@0,0".into(),
        }
    }

    fn entry(key: &LiveKey, stable_presses: u32) -> AnchorEntry {
        AnchorEntry {
            kind: key.kind,
            client_key: key.client_key.clone(),
            origin: key.origin,
            size: key.size,
            style_bits: key.style_bits,
            screen: key.screen.clone(),
            band: StoredBand {
                top: 40,
                height: 14,
                green: (300, 500),
                red: Some((502, 700)),
            },
            roster: StoredRoster {
                rect: wowsp_tauri_shared::Rect {
                    x: 300,
                    y: 40,
                    width: 400,
                    height: 600,
                },
                row_centers: vec![100, 150, 200],
                team_split: 0.5,
            },
            team_sizes: (7, 7),
            profile: StoredProfile::Kind,
            stable_presses,
            suspect: false,
            manual: false,
            band_top: 0,
            band_height: 0,
        }
    }

    fn ctx_with_entry(key: &LiveKey, stable_presses: u32) -> CalibrationCtx {
        let mut ctx = CalibrationCtx {
            client_key: Some(key.client_key.clone()),
            path: Some(PathBuf::from("N:/nonexistent/ignored.toml")),
            ..Default::default()
        };
        ctx.screen = key.screen.clone();
        let scheme = ctx.store.scheme_mut(&ctx.screen);
        scheme.size = key.size;
        scheme.style_bits = key.style_bits;
        scheme.shared_top = 40;
        scheme.shared_height = 14;
        *scheme.entry_mut(key.class) = Some(entry(key, stable_presses));
        ctx
    }

    /// Scheme-scoped entry read (the live scheme's record for the class).
    fn ent(ctx: &CalibrationCtx, class: BattleClass) -> &AnchorEntry {
        ctx.store
            .scheme(&ctx.screen)
            .expect("live scheme record")
            .entry(class)
            .expect("entry exists")
    }

    #[test]
    fn battle_class_classification() {
        assert_eq!(BattleClass::classify(false, Some("pvp")), BattleClass::Pvp);
        assert_eq!(BattleClass::classify(false, None), BattleClass::Pvp);
        assert_eq!(
            BattleClass::classify(false, Some("ranked")),
            BattleClass::Pvp
        );
        assert_eq!(BattleClass::classify(false, Some("pve")), BattleClass::Pve);
        // Operations are PvE even when the match group is missing.
        assert_eq!(BattleClass::classify(true, None), BattleClass::Pve);
    }

    #[test]
    fn kind_names_round_trip() {
        for kind in [
            GameInstallKind::Wargaming,
            GameInstallKind::Steam,
            GameInstallKind::Lesta,
            GameInstallKind::Cn360,
            GameInstallKind::CnKongzhong,
            GameInstallKind::Manual,
        ] {
            assert_eq!(kind_from_name(kind_name(&kind)), Some(kind));
        }
        // The shared DTO's camelCase spelling parses too (the webui forwards
        // the install list's kind when pre-editing an empty entry).
        assert_eq!(
            kind_from_name("cnKongzhong"),
            Some(GameInstallKind::CnKongzhong)
        );
        assert_eq!(kind_from_name("unknown"), None);
    }

    #[test]
    fn placeholder_shapes_match_their_class() {
        // PvP pre-edits draw a two-team grid; PvE a single-team one — the
        // synthetic band keys its red half off the split, so the pair must
        // stay consistent.
        assert_eq!(placeholder_team_sizes(BattleClass::Pvp), (12, 12));
        assert_eq!(placeholder_team_split(BattleClass::Pvp), 0.5);
        assert_eq!(placeholder_team_sizes(BattleClass::Pve), (9, 0));
        assert!(placeholder_team_split(BattleClass::Pve) >= 0.999);
    }

    #[test]
    fn editor_team_sizes_validate_per_class() {
        // No override passes through as None.
        assert_eq!(editor_team_sizes(BattleClass::Pvp, None).unwrap(), None);
        // The 12v12-after-a-10v10 reshaping the control exists for…
        assert_eq!(
            editor_team_sizes(BattleClass::Pvp, Some((12, 12))).unwrap(),
            Some((12, 12))
        );
        assert_eq!(
            editor_team_sizes(BattleClass::Pvp, Some((10, 10))).unwrap(),
            Some((10, 10))
        );
        // Asymmetric rosters are legal on the two-team table…
        assert_eq!(
            editor_team_sizes(BattleClass::Pvp, Some((12, 6))).unwrap(),
            Some((12, 6))
        );
        // …but a zeroed enemy half is PvE-only, and both halves have the
        // same 1..=12 span.
        assert!(editor_team_sizes(BattleClass::Pvp, Some((10, 0))).is_err());
        assert!(editor_team_sizes(BattleClass::Pvp, Some((0, 10))).is_err());
        assert!(editor_team_sizes(BattleClass::Pvp, Some((13, 12))).is_err());
        assert!(editor_team_sizes(BattleClass::Pvp, Some((12, 13))).is_err());
        // PvE carries the ally count only; any enemy is refused.
        assert_eq!(
            editor_team_sizes(BattleClass::Pve, Some((9, 0))).unwrap(),
            Some((9, 0))
        );
        assert!(editor_team_sizes(BattleClass::Pve, Some((9, 9))).is_err());
    }

    #[test]
    fn note_shape_reshapes_a_matching_entry() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, STABLE_PRESSES_TO_CERTIFY);
        // A 10v10 battle after the stored 7v7: the rebuilt roster replaces
        // the shape and the grid, the streak and suspect flag stay.
        let rebuilt = DetectedRoster {
            rect: wowsp_tauri_shared::Rect {
                x: 300,
                y: 40,
                width: 400,
                height: 500,
            },
            row_centers: vec![90, 140, 190, 240],
            team_split: 0.5,
            text_grounded: true,
        };
        ctx.note_shape(&k, (10, 10), &rebuilt);
        let e = ent(&ctx, BattleClass::Pvp);
        assert_eq!(e.team_sizes, (10, 10));
        assert_eq!(e.roster.row_centers, rebuilt.row_centers);
        assert_eq!(e.roster.rect, rebuilt.rect);
        assert_eq!(e.stable_presses, STABLE_PRESSES_TO_CERTIFY);
        assert!(!e.suspect);
        // An unchanged shape is a no-op (no rewrite)…
        ctx.note_shape(&k, (10, 10), &rebuilt);
        // …and so is a different client geometry: another window size never
        // reshapes this entry.
        let mut resized = k.clone();
        resized.size = (1920, 1080);
        ctx.note_shape(&resized, (8, 8), &rebuilt);
        assert_eq!(ent(&ctx, BattleClass::Pvp).team_sizes, (10, 10));
    }

    #[test]
    fn client_file_names_isolate_installs() {
        let a = client_file_name("d:\\games\\wows");
        let b = client_file_name("e:\\steamapps\\common\\world of warships");
        assert_ne!(a, b);
        assert!(a.ends_with(".toml"));
        for name in [a, b] {
            assert!(
                name.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.'),
                "sanitized name {name}"
            );
        }
        // A key with no alphanumeric content still yields a legal stem,
        // and distinct raw keys never collapse onto one file.
        assert_ne!(client_file_name("///"), client_file_name("\\\\\\"));
    }

    #[test]
    fn strict_match_requires_origin_but_tolerates_jitter() {
        let k = key(BattleClass::Pvp);
        let e = entry(&k, 0);
        let mut jittered = k.clone();
        jittered.origin = (3, -4);
        assert!(entry_matches_strict(&e, &jittered));
        let mut moved = k.clone();
        moved.origin = (40, 0);
        assert!(!entry_matches_strict(&e, &moved));
        // The geometry match stays origin-blind.
        assert!(entry_matches_geometry(&e, &moved));
    }

    #[test]
    fn geometry_match_keys_on_everything_else() {
        let k = key(BattleClass::Pvp);
        let e = entry(&k, 0);
        for mutated in [
            LiveKey {
                kind: GameInstallKind::Lesta,
                ..k.clone()
            },
            LiveKey {
                client_key: "e:\\other".into(),
                ..k.clone()
            },
            LiveKey {
                size: (1920, 1080),
                ..k.clone()
            },
            LiveKey {
                style_bits: 99,
                ..k.clone()
            },
        ] {
            assert!(
                !entry_matches_geometry(&e, &mutated),
                "mutation must break the geometry match"
            );
        }
        // The screen fingerprint is NOT part of the entry match anymore —
        // schema v2 addresses entries BY scheme, so the caller looks the
        // entry up under the live scheme and the fingerprint cannot drift.
        let mut other_screen = k.clone();
        other_screen.screen = "1920x1080@0,0".into();
        assert!(entry_matches_geometry(&e, &other_screen));
        // The battle class selects a different entry, not a mismatch.
        let pve = key(BattleClass::Pve);
        assert!(!entry_matches_geometry(&e, &pve) || pve.client_key == e.client_key);
    }

    #[test]
    fn stable_presses_certify_after_threshold_votes() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, 0);
        for expected in 1..=STABLE_PRESSES_TO_CERTIFY {
            ctx.hold_counted = false; // a new Tab press
            ctx.note_stable(&k);
            assert_eq!(ent(&ctx, BattleClass::Pvp).stable_presses, expected);
        }
        assert!(ctx.certified(&k));
        // Extra presses neither overflow the counter nor re-vote within
        // one press episode.
        ctx.hold_counted = false;
        ctx.note_stable(&k);
        assert_eq!(
            ent(&ctx, BattleClass::Pvp).stable_presses,
            STABLE_PRESSES_TO_CERTIFY
        );
        ctx.note_stable(&k);
        assert_eq!(
            ent(&ctx, BattleClass::Pvp).stable_presses,
            STABLE_PRESSES_TO_CERTIFY
        );
    }

    #[test]
    fn one_vote_per_press_episode() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, 0);
        ctx.note_stable(&k);
        ctx.note_stable(&k);
        assert_eq!(ent(&ctx, BattleClass::Pvp).stable_presses, 1);
        // The key coming up re-arms the vote.
        ctx.hold_counted = false;
        ctx.note_stable(&k);
        assert_eq!(ent(&ctx, BattleClass::Pvp).stable_presses, 2);
    }

    #[test]
    fn moved_window_rebaselines_the_streak() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, STABLE_PRESSES_TO_CERTIFY);
        assert!(ctx.certified(&k));
        ctx.hold_counted = false;
        let mut moved = k.clone();
        moved.origin = (600, 200);
        // Not certified at the new origin…
        assert!(!ctx.certified(&moved));
        // …and the first stable press there re-baselines.
        ctx.note_stable(&moved);
        let e = ent(&ctx, BattleClass::Pvp);
        assert_eq!(e.origin, (600, 200));
        assert_eq!(e.stable_presses, 1);
    }

    #[test]
    fn fresh_detection_replaces_geometry_and_restarts_the_streak() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, STABLE_PRESSES_TO_CERTIFY);
        let mut resized = k.clone();
        resized.size = (1920, 1080);
        let band = HeaderBand {
            top: 30,
            height: 12,
            green: (200, 400),
            red: None,
        };
        let roster = DetectedRoster {
            rect: wowsp_tauri_shared::Rect {
                x: 200,
                y: 30,
                width: 200,
                height: 400,
            },
            row_centers: vec![80, 120],
            team_split: 1.0,
            text_grounded: true,
        };
        ctx.note_geometry(
            &resized,
            band,
            roster.clone(),
            (7, 0),
            StoredProfile::WgNext,
        );
        let e = ent(&ctx, BattleClass::Pvp);
        assert_eq!(e.size, (1920, 1080));
        assert_eq!(e.stable_presses, 0);
        assert_eq!(e.team_sizes, (7, 0));
        assert_eq!(e.profile, StoredProfile::WgNext);
        assert_eq!(e.roster.row_centers, roster.row_centers);
        assert!(!ctx.certified(&resized));
    }

    #[test]
    fn instability_suspects_only_the_matching_entry() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, STABLE_PRESSES_TO_CERTIFY);
        let other = key(BattleClass::Pve);
        *ctx.store
            .scheme_mut(&ctx.screen)
            .entry_mut(BattleClass::Pve) = Some(entry(&other, 0));
        ctx.note_unstable(&k);
        // The geometry is KEPT (it feeds the remap fallback) but suspect:
        // not certified, never re-seeded, never re-voted.
        let e = ent(&ctx, BattleClass::Pvp);
        assert!(e.suspect);
        assert_eq!(e.stable_presses, 0);
        assert!(!ctx.certified(&k));
        assert!(
            !ctx.seed_geometry(
                BattleClass::Pvp,
                &GameInstallKind::Wargaming,
                (2560, 1440),
                0x1234
            )
            .is_some()
        );
        assert!(!ent(&ctx, BattleClass::Pve).manual);
        ctx.hold_counted = false;
        ctx.note_stable(&k);
        assert_eq!(
            ent(&ctx, BattleClass::Pvp).stable_presses,
            0,
            "a suspect entry never accumulates votes"
        );
        // A repeated unstable note on an already-suspect entry is a no-op,
        // and so is one with no stored entry at all.
        ctx.note_unstable(&k);
    }

    #[test]
    fn manual_entries_survive_automatic_measurements() {
        // Feedback 2026-11-05: the player hand-calibrated the table, the
        // first battle aligned, and the NEXT battle's automatic detection
        // (a fade-in frame) silently overwrote the hand-drawn entry —
        // every following battle went crooked until the next manual redraw.
        // A manual entry is the player's own ground truth: automatic
        // measurements must not touch it.
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, STABLE_PRESSES_TO_CERTIFY);
        ctx.store
            .scheme_mut(&ctx.screen)
            .entry_mut(BattleClass::Pvp)
            .as_mut()
            .unwrap()
            .manual = true;
        let band = HeaderBand {
            top: 30,
            height: 12,
            green: (200, 400),
            red: None,
        };
        let det = DetectedRoster {
            rect: wowsp_tauri_shared::Rect {
                x: 200,
                y: 30,
                width: 200,
                height: 400,
            },
            row_centers: vec![80, 120],
            team_split: 1.0,
            text_grounded: true,
        };
        ctx.note_geometry(&k, band, det, (12, 12), StoredProfile::WgNext);
        let e = ent(&ctx, BattleClass::Pvp);
        assert!(e.manual, "the manual flag survives");
        assert_eq!(
            e.roster.row_centers,
            vec![100, 150, 200],
            "the hand-drawn grid survives"
        );
        assert_eq!(e.team_sizes, (7, 7), "the hand-drawn shape survives");
        assert_eq!(e.stable_presses, STABLE_PRESSES_TO_CERTIFY);
        // A fade-driven instability note must not retire it either…
        ctx.note_unstable(&k);
        assert!(!ent(&ctx, BattleClass::Pvp).suspect);
        // …and neither must a shape rewrite.
        ctx.note_shape(
            &k,
            (12, 12),
            &DetectedRoster {
                rect: wowsp_tauri_shared::Rect {
                    x: 200,
                    y: 30,
                    width: 200,
                    height: 400,
                },
                row_centers: vec![80, 120],
                team_split: 1.0,
                text_grounded: true,
            },
        );
        assert_eq!(
            ent(&ctx, BattleClass::Pvp).team_sizes,
            (7, 7),
            "manual entries are never re-shaped"
        );
        // The protection is identity-scoped: a DIFFERENT window mode may
        // still measure and store its own entry (the manual one stays).
        let mut resized = k.clone();
        resized.size = (1920, 1080);
        ctx.note_geometry(
            &resized,
            band,
            DetectedRoster {
                rect: wowsp_tauri_shared::Rect {
                    x: 200,
                    y: 30,
                    width: 200,
                    height: 400,
                },
                row_centers: vec![80, 120],
                team_split: 1.0,
                text_grounded: true,
            },
            (12, 12),
            StoredProfile::WgNext,
        );
        assert_eq!(
            ent(&ctx, BattleClass::Pvp).size,
            (1920, 1080),
            "a different window mode overwrites as before"
        );
        assert!(!ent(&ctx, BattleClass::Pvp).manual);
    }

    #[test]
    fn remap_falls_back_to_stored_proportions() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, 0);
        // Same team shape, window halved: the stored rect scales per-axis.
        let (rect, rows, split) = ctx
            .remap_geometry(
                BattleClass::Pvp,
                &GameInstallKind::Wargaming,
                (1280, 720),
                (7, 7),
            )
            .expect("remap from the stored entry");
        assert_eq!(split, 0.5);
        assert_eq!(rect.width, 200, "the stored 400 px table halves");
        assert_eq!(rect.x, 150, "the stored x=300 halves");
        assert_eq!(rows.len(), 3);
        assert_eq!(
            rows[0], 70,
            "row y=100, kept relative to the table top y=40 at half scale"
        );
        // A different team shape re-spreads the blocks over the rect.
        let (_, rows7, _) = ctx
            .remap_geometry(
                BattleClass::Pvp,
                &GameInstallKind::Wargaming,
                (2560, 1440),
                (9, 9),
            )
            .expect("remap with a different shape");
        assert_eq!(rows7.len(), 18);
        // Suspect entries still remap — that is their one remaining job.
        ctx.note_unstable(&k);
        assert!(
            ctx.remap_geometry(
                BattleClass::Pvp,
                &GameInstallKind::Wargaming,
                (1280, 720),
                (7, 7)
            )
            .is_some()
        );
        // A different client kind never remaps (per-client isolation), and
        // a class with no entry has nothing to remap.
        assert!(
            ctx.remap_geometry(
                BattleClass::Pvp,
                &GameInstallKind::Lesta,
                (1280, 720),
                (7, 7)
            )
            .is_none()
        );
        assert!(
            ctx.remap_geometry(
                BattleClass::Pve,
                &GameInstallKind::Wargaming,
                (1280, 720),
                (7, 7)
            )
            .is_none()
        );
    }

    #[test]
    fn manual_entries_start_certified() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, 0);
        // The settings editor's write path (set_calibration_anchor) marks
        // the entry manual + certified; model the same fields here.
        {
            let slot = ctx
                .store
                .scheme_mut(&ctx.screen)
                .entry_mut(BattleClass::Pvp);
            let e = slot.as_mut().expect("entry exists");
            e.manual = true;
            e.stable_presses = STABLE_PRESSES_TO_CERTIFY;
        }
        let e = ent(&ctx, BattleClass::Pvp);
        assert!(e.manual);
        assert!(e.certified(), "a hand-drawn entry starts certified");
        assert!(ctx.certified(&k));
        // Manual entries are WRITE-PROTECTED: a failed band verify (the
        // battle-start fade, a HUD-phase move) must not retire the
        // player's own geometry (feedback 2026-11-05).
        ctx.note_unstable(&k);
        assert!(
            ctx.certified(&k),
            "an instability note never suspects a manual entry"
        );
    }

    #[test]
    fn seed_geometry_requires_window_mode_match() {
        let k = key(BattleClass::Pvp);
        let ctx = ctx_with_entry(&k, 0);
        assert!(
            ctx.seed_geometry(
                BattleClass::Pvp,
                &GameInstallKind::Wargaming,
                (2560, 1440),
                0x1234
            )
            .is_some()
        );
        assert!(
            ctx.seed_geometry(
                BattleClass::Pvp,
                &GameInstallKind::Wargaming,
                (1920, 1080),
                0x1234
            )
            .is_none()
        );
        assert!(
            ctx.seed_geometry(
                BattleClass::Pvp,
                &GameInstallKind::Lesta,
                (2560, 1440),
                0x1234
            )
            .is_none()
        );
        // The other battle class has no entry here.
        assert!(
            ctx.seed_geometry(
                BattleClass::Pve,
                &GameInstallKind::Wargaming,
                (2560, 1440),
                0x1234
            )
            .is_none()
        );
    }

    #[test]
    fn store_round_trips_through_disk() {
        let dir = std::env::temp_dir().join(format!(
            "wowsp-test-calibration-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = client_file_path(&dir, "d:\\games\\wows");
        let k = key(BattleClass::Pvp);
        let mut cal = ClientCalibration::default();
        let scheme = cal.scheme_mut(&k.screen);
        scheme.shared_top = 40;
        scheme.shared_height = 14;
        let stored = {
            let slot = scheme.entry_mut(BattleClass::Pvp);
            *slot = Some(entry(&k, 2));
            // v2 keeps NO per-entry screen on disk (the scheme addressing
            // carries it) — the field is the v1 migration read only.
            slot.as_mut().unwrap().screen = String::new();
            slot.as_ref().unwrap().clone()
        };
        save(&path, &cal);
        assert_eq!(load(&path), cal);
        assert_eq!(stored.screen, "");
        // A v2 save writes the schema marker and NO legacy flat pair.
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("schema = 2"), "v2 schema marker: {raw}");
        assert!(!raw.contains("pvp = "), "no legacy flat pair on disk");
        // And the saved file TOML-round-trips the quoted scheme key.
        assert!(
            raw.contains(&format!("schemes.\"{}\"", k.screen)),
            "quoted key: {raw}"
        );
        // A corrupt file degrades to an empty store instead of erroring.
        std::fs::write(&path, "not = [a toml document").unwrap();
        assert_eq!(load(&path), ClientCalibration::default());
        // A missing file too.
        let missing = dir.join("missing.toml");
        assert_eq!(load(&missing), ClientCalibration::default());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The editor's band conversions must land in the ENTRY WINDOW's
    /// working-px space (window width / ceil(w/800)) — a table-relative or
    /// frame-relative scale put synthetic bands at ~2x the real bars.
    #[test]
    fn editor_bands_land_in_the_entry_working_space() {
        // A 1280-wide reference frame (working scale 2) carrying a band at
        // working (150..450) green, scaled onto a 2560-wide entry window
        // (working scale 4, fx = fy = 2): frame-native 300..900 → entry
        // working 150..450.
        let scaled = scale_band(
            HeaderBand {
                top: 10,
                height: 7,
                green: (150, 450),
                red: Some((452, 640)),
            },
            1280,
            2.0,
            2.0,
            2560,
        );
        assert_eq!(scaled.green, (150, 450));
        assert_eq!(scaled.red, Some((452, 640)));
        assert_eq!(scaled.top, 10);
        assert_eq!(scaled.height, 7);

        // The synthetic band derives from the drawn rect directly in the
        // entry window's space: a 1280-wide rect at x=640 in a 2560 window
        // (scale 4) starts at working x=160 and halves for the seam.
        let sel = Rect {
            x: 640,
            y: 440,
            width: 1280,
            height: 640,
        };
        let synth = synthetic_band(&sel, 0.5, (7, 7), 2560);
        assert_eq!(synth.green.0, 160);
        assert_eq!(synth.green.1 - synth.green.0, 160, "half the table width");
        assert!(synth.red.is_some(), "a two-team split draws the red bar");
        assert_eq!(synth.top, 110);
        assert!(synth.height >= 2);

        // The single-team PvE layout draws no red bar.
        let pve = synthetic_band(&sel, 1.0, (7, 0), 2560);
        assert!(pve.red.is_none());
        assert_eq!(pve.green.1 - pve.green.0, 320, "the whole table width");
    }

    #[test]
    fn profile_selection_round_trips() {
        assert_eq!(
            StoredProfile::of(&DetectProfile::WG_NEXT),
            StoredProfile::WgNext
        );
        for kind in [
            GameInstallKind::Wargaming,
            GameInstallKind::Steam,
            GameInstallKind::Lesta,
            GameInstallKind::Cn360,
            GameInstallKind::CnKongzhong,
            GameInstallKind::Manual,
        ] {
            let base = DetectProfile::for_kind(&kind);
            assert_eq!(StoredProfile::of(&base), StoredProfile::Kind);
            assert_eq!(StoredProfile::Kind.resolve(&kind), base);
        }
        assert_eq!(
            StoredProfile::WgNext.resolve(&GameInstallKind::Steam),
            DetectProfile::WG_NEXT
        );
    }

    /// A realistic schema v1 file: PvP measured on one monitor layout,
    /// PvE as an editor-created placeholder (empty screen), different
    /// band placements per class. Migration keys each entry's OWN stored
    /// screen, donates the shared band per scheme, and the next save
    /// writes v2 with no legacy pair left on disk.
    #[test]
    fn v1_file_migrates_into_scheme_keyed_v2() {
        let k = key(BattleClass::Pvp);
        let mut pvp = entry(&k, STABLE_PRESSES_TO_CERTIFY);
        pvp.screen = "p2560x1440@0,0:96;1920x1080@2560,0:144".into();
        // The PvE side: a placeholder the settings editor pre-created —
        // empty screen, zero band, never matched a live window.
        let mut pve_key = key(BattleClass::Pve);
        pve_key.screen = String::new();
        let mut pve = entry(&pve_key, 0);
        pve.band = StoredBand {
            top: 0,
            height: 0,
            green: (0, 0),
            red: None,
        };
        pve.origin = (0, 0);
        pve.style_bits = 0;
        let mut v1 = ClientCalibration {
            schema: 1,
            schemes: BTreeMap::new(),
            pvp: Some(pvp.clone()),
            pve: Some(pve.clone()),
        };
        v1.normalize();
        assert_eq!(v1.schema, 2);
        assert!(v1.pvp.is_none() && v1.pve.is_none());
        assert_eq!(v1.schemes.len(), 2, "one scheme per distinct screen");
        // v2 semantics: the migration CONSUMED the per-entry screens — the
        // scheme keys carry them from here on, so clear the (now unused)
        // fields before the save/load comparison below.
        for s in v1.schemes.values_mut() {
            for slot in [&mut s.pvp, &mut s.pve] {
                if let Some(e) = slot {
                    e.screen = String::new();
                }
            }
        }
        let docked = v1
            .scheme("p2560x1440@0,0:96;1920x1080@2560,0:144")
            .expect("pvp scheme under its own fingerprint");
        assert_eq!(
            docked.entry(BattleClass::Pvp).unwrap().client_key,
            pvp.client_key
        );
        assert_eq!(docked.shared_top, pvp.band.top);
        assert_eq!(docked.shared_height, pvp.band.height);
        assert!(docked.entry(BattleClass::Pve).is_none());
        let placeholder = v1
            .scheme("")
            .expect("empty-screen entry lands under key \"\"");
        let pe = placeholder.entry(BattleClass::Pve).unwrap();
        assert_eq!(pe.band, pve.band);
        assert_eq!(
            placeholder.shared_top, 0,
            "placeholder donates its zero band"
        );
        // Migrated entries carry NO explicit override: the v1 per-entry
        // tops BECAME the shared records.
        assert!(!docked.entry(BattleClass::Pvp).unwrap().pins_top());
        // And the migrated store saves + reloads identically (v2 shape).
        let dir = std::env::temp_dir().join(format!(
            "wowsp-test-calibration-mig-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = client_file_path(&dir, "d:\\games\\wows");
        save(&path, &v1);
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("schema = 2"));
        assert!(!raw.contains("pvp = "), "legacy pair not rewritten");
        assert_eq!(load(&path), v1, "migration result round-trips");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The shared-top unify contract: PvP establishes the scheme's band,
    /// then a fresh PvE detection WITHIN the shared tolerance re-measures
    /// the same band — the shared record moves, the PvP entry (no explicit
    /// override) re-syncs to it, and the sibling lookup exposes the shared
    /// top as the detection prior.
    #[test]
    fn fresh_detection_within_tolerance_unifies_the_shared_top() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, 0);
        assert_eq!(ctx.shared_top_prior(BattleClass::Pve), Some(40));
        // PvE measures at top 48 (within ±max(2*14, 8) = ±28 of 40):
        let mut pve_key = k.clone();
        pve_key.class = BattleClass::Pve;
        let band = HeaderBand {
            top: 48,
            height: 14,
            green: (310, 510),
            red: None,
        };
        let roster = DetectedRoster {
            rect: wowsp_tauri_shared::Rect {
                x: 310,
                y: 48,
                width: 200,
                height: 400,
            },
            row_centers: vec![80, 120],
            team_split: 1.0,
            text_grounded: true,
        };
        ctx.note_geometry(&pve_key, band, roster.clone(), (9, 0), StoredProfile::Kind);
        let scheme = ctx.store.scheme(&ctx.screen).unwrap();
        assert_eq!(
            scheme.shared_top, 48,
            "shared moved to the fresh measurement"
        );
        let pvp = scheme.entry(BattleClass::Pvp).unwrap();
        assert_eq!(
            pvp.band.top, 48,
            "non-pinning sibling re-synced to the shared"
        );
        assert_eq!(pvp.band.height, 14);
        assert!(!pvp.pins_top(), "within tolerance = no explicit override");
        let pve = scheme.entry(BattleClass::Pve).unwrap();
        assert!(!pve.pins_top());
        assert_eq!(pve.band.top, 48);
        // The prior stays exposed for the NEXT first-time class.
        assert_eq!(ctx.shared_top_prior(BattleClass::Pvp), Some(48));
    }

    /// A detection diverging BEYOND the shared tolerance never drags the
    /// shared record (the sibling class keeps its anchor): the diverging
    /// class re-measures wholesale and pins its own placement as an
    /// explicit override instead.
    #[test]
    fn beyond_tolerance_divergence_pins_an_override() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, 0);
        let mut pve_key = k.clone();
        pve_key.class = BattleClass::Pve;
        let band = HeaderBand {
            top: 220,
            height: 16,
            green: (310, 510),
            red: None,
        };
        let roster = DetectedRoster {
            rect: wowsp_tauri_shared::Rect {
                x: 310,
                y: 220,
                width: 200,
                height: 400,
            },
            row_centers: vec![250, 290],
            team_split: 1.0,
            text_grounded: true,
        };
        ctx.note_geometry(&pve_key, band, roster, (9, 0), StoredProfile::Kind);
        let scheme = ctx.store.scheme(&ctx.screen).unwrap();
        assert_eq!(
            scheme.shared_top, 40,
            "shared untouched by the divergent detection"
        );
        assert_eq!(scheme.shared_height, 14);
        let pve = scheme.entry(BattleClass::Pve).unwrap();
        assert!(pve.pins_top(), "the divergence pins its own placement");
        assert_eq!(pve.band_top, 220);
        assert_eq!(pve.band_height, 16);
        assert_eq!(
            pve.band.top, 220,
            "stored band mirrors the effective placement"
        );
        let pvp = scheme.entry(BattleClass::Pvp).unwrap();
        assert_eq!(pvp.band.top, 40, "sibling keeps its anchor");
    }

    /// Manual write-protection, v2 form: the hand-drawn entry pins its own
    /// band placement AND the shared record defers to it — a later sibling
    /// automatic detection (even one measuring elsewhere) may not move the
    /// shared top away from the manual value.
    #[test]
    fn manual_pin_defers_the_shared_record() {
        let k = key(BattleClass::Pvp);
        let mut ctx = ctx_with_entry(&k, STABLE_PRESSES_TO_CERTIFY);
        // The editor's write: the PvP entry pins its hand-drawn band.
        {
            let scheme = ctx.store.scheme_mut(&ctx.screen);
            let e = scheme.entry_mut(BattleClass::Pvp).as_mut().unwrap();
            e.manual = true;
            e.band.top = 44;
            e.band_top = 44;
            e.band_height = 14;
            scheme.shared_top = 44;
        }
        // A PvE automatic detection measuring at 70 (within tolerance of
        // nothing) must neither move the shared record nor the manual pin:
        let mut pve_key = k.clone();
        pve_key.class = BattleClass::Pve;
        let band = HeaderBand {
            top: 70,
            height: 14,
            green: (310, 510),
            red: None,
        };
        let roster = DetectedRoster {
            rect: wowsp_tauri_shared::Rect {
                x: 310,
                y: 70,
                width: 200,
                height: 400,
            },
            row_centers: vec![100, 140],
            team_split: 1.0,
            text_grounded: true,
        };
        ctx.note_geometry(&pve_key, band, roster, (9, 0), StoredProfile::Kind);
        let scheme = ctx.store.scheme(&ctx.screen).unwrap();
        assert_eq!(
            scheme.shared_top, 44,
            "the manual pin holds the shared record"
        );
        let pvp = scheme.entry(BattleClass::Pvp).unwrap();
        assert!(pvp.manual && pvp.pins_top());
        assert_eq!(pvp.band.top, 44, "the hand-drawn geometry survives");
        let pve = scheme.entry(BattleClass::Pve).unwrap();
        assert!(pve.pins_top() && pve.band_top == 70);
        // A detection that measures EXACTLY the pinned shared value follows
        // it (no override needed) without moving anything.
        let mut pve_key2 = pve_key.clone();
        pve_key2.size = (1920, 1080);
        let band2 = HeaderBand {
            top: 44,
            height: 14,
            green: (240, 400),
            red: None,
        };
        let roster2 = DetectedRoster {
            rect: wowsp_tauri_shared::Rect {
                x: 240,
                y: 44,
                width: 160,
                height: 300,
            },
            row_centers: vec![70, 100],
            team_split: 1.0,
            text_grounded: true,
        };
        ctx.note_geometry(&pve_key2, band2, roster2, (9, 0), StoredProfile::Kind);
        let scheme = ctx.store.scheme(&ctx.screen).unwrap();
        assert_eq!(scheme.shared_top, 44);
        let pve2 = scheme.entry(BattleClass::Pve).unwrap();
        assert!(
            !pve2.pins_top(),
            "measured the pinned value: follows the shared"
        );
    }

    /// The sibling prior is unavailable until the OTHER class established
    /// a scheme record (and a 0/0 placeholder band reads as none).
    #[test]
    fn shared_prior_requires_a_sibling_entry() {
        let k = key(BattleClass::Pvp);
        let mut ctx = CalibrationCtx {
            client_key: Some(k.client_key.clone()),
            path: Some(PathBuf::from("N:/nonexistent/ignored.toml")),
            ..Default::default()
        };
        ctx.screen = k.screen.clone();
        assert_eq!(
            ctx.shared_top_prior(BattleClass::Pve),
            None,
            "no scheme yet"
        );
        {
            let scheme = ctx.store.scheme_mut(&ctx.screen);
            scheme.shared_top = 40;
            scheme.shared_height = 14;
        }
        assert_eq!(
            ctx.shared_top_prior(BattleClass::Pve),
            None,
            "scheme exists but the sibling class has no entry"
        );
        {
            let scheme = ctx.store.scheme_mut(&ctx.screen);
            *scheme.entry_mut(BattleClass::Pvp) = Some(entry(&k, 0));
        }
        assert_eq!(ctx.shared_top_prior(BattleClass::Pve), Some(40));
        // The mirror direction: the prior serves the class whose sibling
        // holds the entry — it never reads the class's OWN entry.
        let mut suspect = entry(&k, 0);
        suspect.suspect = true;
        *ctx.store
            .scheme_mut(&ctx.screen)
            .entry_mut(BattleClass::Pvp) = Some(suspect);
        assert_eq!(
            ctx.shared_top_prior(BattleClass::Pve),
            Some(40),
            "a suspect sibling still donates the (once-confirmed) shared top as the prior"
        );
    }
}
