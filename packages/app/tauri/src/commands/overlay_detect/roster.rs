use super::band::{
    HeaderBand, find_header_band_detect, find_header_band_prior, refine_roster_native,
};
use super::pixel::{downscale_rgba, is_text_white};
use super::profile::DetectProfile;
use super::*;

/// Detector output: everything needed to anchor the overlay chips, in
/// physical pixels relative to the capture (game window) origin.
#[derive(Debug, Clone)]
pub(crate) struct DetectedRoster {
    /// The team-list rectangle (header bar top → last row bottom,
    /// green bar left → red bar right).
    pub rect: Rect,
    /// Vertical center of each player row, per TEAM BLOCK: the ally block
    /// top→bottom, then the enemy block (also top→bottom — both hang under
    /// the shared header, so the concatenation descends once at the block
    /// boundary; see `roster_plausible`'s ROWS gate). Length equals
    /// `expected_players` when the arena hint was available (short counts
    /// are extended with the median pitch).
    pub row_centers: Vec<i32>,
    /// Allies/enemies column split as a fraction (0–1) of the rect width.
    /// Exactly 1.0 marks the single-team PVE variant: the table IS one
    /// full-width team, so the backend name-strip math (half width =
    /// `roster.width * split`) covers the whole table — where the PVE
    /// nickname column lives — and the frontend never reads this field
    /// anyway (rows map by the Tab sort key + the row centers).
    pub team_split: f32,
    /// Whether the row grid was GROUNDED in this frame's own row text (each
    /// populated side fitted at least two white-text bands — see
    /// [`fit_row_grid`]). `false` marks a detection whose grid rests on the
    /// header-derived PRIOR pitch — returned verbatim, or phase-shifted
    /// after the measured pitch was rejected: a fade-in/countdown frame
    /// whose rows are not rendered yet, or an all-dim table. The geometry is
    /// plausible but unproven, so the Tab watcher refuses to pin, cache or
    /// persist such detections (feedback 2026-11-05: battle-start fade
    /// frames kept "succeeding" with a slightly-too-small pitch, poisoning
    /// the calibration store ratchet-style while the chips slid a full row
    /// out at the bottom). Cache rebuilds and store round-trips leave the
    /// flag `false` — it describes THIS detection's evidence only.
    pub text_grounded: bool,
}

/// Detect the team-list panel and its row grid in an RGBA frame.
///
/// `expected_players` is the per-team player count from `tempArenaInfo.json`
/// (0 = unknown). It cross-checks the detected text rows and drives the
/// uniform extension of partially occluded rosters.
pub(crate) fn detect_roster(
    rgba: &[u8],
    width: u32,
    height: u32,
    team_sizes: (usize, usize),
    profile: &DetectProfile,
) -> Option<DetectedRoster> {
    detect_roster_with_band(rgba, width, height, team_sizes, profile, None).map(|(_, det)| det)
}

/// [`detect_roster`] plus the located [`HeaderBand`] — the cacheable
/// geometry half the Tab watcher stores so later captures only need a cheap
/// band re-verification ([`verify_header_band`]) and a geometric rebuild
/// ([`rebuild_roster_from_band`]) instead of a full-frame scan.
///
/// `top_hint` threads the SHARED-TOP prior (the capture path passes the
/// live scheme's shared band top when the sibling class already
/// established it): the header search then runs in a narrow vertical
/// window around the hint ([`find_header_band_prior`]) instead of the
/// full 6%-55% scan, falling back to the full scan when the narrow pass
/// refuses. `None` (or 0 — a placeholder band) keeps the historical
/// full-frame search. The hint only ever moves WHERE the header is
/// searched; the acceptance gates and the result shape are identical.
pub(crate) fn detect_roster_with_band(
    rgba: &[u8],
    width: u32,
    height: u32,
    team_sizes: (usize, usize),
    profile: &DetectProfile,
    top_hint: Option<usize>,
) -> Option<(HeaderBand, DetectedRoster)> {
    let (expected_allies, expected_enemies) = team_sizes;
    let scale = width.div_ceil(MAX_WORK_WIDTH).max(1);
    let (px, w, h) = downscale_rgba(rgba, width, height, scale);
    if w < 64 || h < 64 {
        super::record_detect_failure(super::DetectFailure::FrameTooSmall {
            w: w as u32,
            h: h as u32,
        });
        return None;
    }
    let rgb = |x: usize, y: usize| -> (i16, i16, i16) {
        let i = (y * w + x) * 3;
        (px[i] as i16, px[i + 1] as i16, px[i + 2] as i16)
    };

    // ── 1. Header: a THICK band of consecutive scan rows each carrying the
    //    green bar plus either the adjacent red one or nothing at all (see
    //    `find_header_band`; the band's bar height — the row pitch's
    //    source — is measured inside it too) ────────────────────────────────
    //    With a shared-top hint the search runs in a narrow vertical
    //    window around the prior first (cheap sibling-class first
    //    detection); the prior HEIGHT uses the measured fixture bar height
    //    (~14 working px — the tolerance window doubles it) since the
    //    threaded hint carries the top alone.
    let band = match top_hint {
        Some(top) if top > 0 => find_header_band_prior(&px, w, h, top, PRIOR_BAND_HEIGHT),
        _ => find_header_band_detect(&px, w, h),
    }?;
    let (prof_top, pitch, first) = grid_origin(band, h, profile);
    let gx0 = band.green.0;
    let gx1 = band.green.1;

    // ── 2. Player rows by pure GEOMETRY (no pixel row-counting) ───────────
    // Seven anchor points pin the table: THREE on top (green-bar top-left,
    // seam top, red-bar top-right — the header band) and FOUR at the bottom
    // (each sub-table's own bottom corners, derived from ITS row count —
    // asymmetrical battles like 12v6 have two sub-tables of different
    // heights and row pitches). The real row pitch ≈ the header-bar height
    // (measured 52/55 ≈ 0.95 and 48/54 ≈ 0.89 — bars and rows share the
    // same UI scale); each side's grid starts half a pitch under the shared
    // header. White-text bands only fine-tune the PHASE of each side's
    // grid independently (± pitch/3) — they never gate the RESULT (the
    // Option stays Some either way), but their presence does gate the
    // detection's TRUST via `text_grounded` (see `fit_row_grid`).
    // White-text density profiles over the generous window below the header,
    // one per side — used ONLY for the per-side phase refinement below. A
    // GREEN-ONLY (single-team PVE) band has no right half: its enemy
    // profile stays empty and its enemy grid below is forced to zero rows.
    let prof_cap = (prof_top + (h as f32 * ROW_SCAN_MAX_SPAN_FRAC) as usize).min(h);
    let mut profile_l = vec![0u32; prof_cap.saturating_sub(prof_top)];
    let mut profile_r: Vec<u32> = Vec::new();
    for (dy, slot) in profile_l.iter_mut().enumerate() {
        let y = prof_top + dy;
        let mut n = 0u32;
        for x in gx0..gx1 {
            let (r, g, b) = rgb(x, y);
            if is_text_white(r, g, b) {
                n += 1;
            }
        }
        *slot = n;
    }
    if let Some((rx0, rx1)) = band.red {
        profile_r = profile_l.clone();
        for (dy, slot) in profile_r.iter_mut().enumerate() {
            let y = prof_top + dy;
            let mut n = 0u32;
            for x in rx0..rx1 {
                let (r, g, b) = rgb(x, y);
                if is_text_white(r, g, b) {
                    n += 1;
                }
            }
            *slot = n;
        }
    }
    // Row counts: each side's arena hint is authoritative; without any hint
    // fall back to a conservative 5-row grid (real flows always pass it).
    // EXCEPT on a green-only band: there IS no enemy half, so the hint's
    // enemy count must not conjure one (the arena-info path already parks
    // every player of these modes on the ally side — ignore it regardless).
    let rows_wanted = |hint: usize| if hint > 0 { hint } else { 5 };
    let enemies_wanted = if band.red.is_none() {
        0
    } else {
        rows_wanted(expected_enemies)
    };
    let (centers_l, pitch_l, grounded_l) = fit_row_grid(
        rows_wanted(expected_allies),
        &profile_l,
        prof_top,
        first,
        pitch,
    );
    let (centers_r, pitch_r, grounded_r) =
        fit_row_grid(enemies_wanted, &profile_r, prof_top, first, pitch);
    let mut centers = centers_l;
    centers.extend(centers_r);

    // ── 3. Rectangle + team split, back to physical px — then a NATIVE-
    //    resolution refinement of the anchor features inside a small ROI
    //    (the working frame quantizes every edge to `scale`-px steps; on a
    //    3072-px capture that alone is a ±4-px grid) ────────────────────────
    let det = finish_roster(band, h, scale, centers, pitch_l.max(pitch_r));
    let header_bottom_prior = ((band.top + band.height) as f32 * scale as f32).round() as i32;
    // Success clears the diagnostics slot (H-2): a stale refusal reason
    // must not outlive the detection that overcame it.
    super::clear_detect_failure();
    // Grounding verdict set AFTER the native refinement (which clones the
    // struct around): both populated sides must carry their own row-text
    // evidence. An empty enemy side (green-only PVE band) fit zero rows on
    // purpose — `fit_row_grid` reports it vacuously grounded.
    let mut out = refine_roster_native(rgba, width, height, &det, header_bottom_prior);
    out.text_grounded = grounded_l && grounded_r;
    Some((band, out))
}

/// Resolve which WG strip layout a JUST-detected table uses: the classic
/// [`DetectProfile::WG`] columns or the next-generation
/// [`DetectProfile::WG_NEXT`] rework. The two share the header-anchored
/// geometry (bars, seam, grid — a detection cannot tell them apart), so the
/// discriminator is where the row text sits INSIDE the bars: the classic
/// rows carry stats columns across the whole bar span, filling the
/// seam-adjacent tail of the ally span (and head of the enemy span); the
/// rework's rows hold nothing there — the seam-adjacent gap between its
/// narrow tier+ship column and the seam stays empty (measured on the
/// fixtures: classic seam-side share 0.26/0.30 vs rework 0.01/0.02, per
/// side).
///
/// Non-WG bases return unchanged (the Lesta layout differs structurally,
/// not by mirroring), as do single-team green-only bands (the rework's PVE
/// table is unknown). A side with too little text to vote (an occluded or
/// all-sunk half) abstains; the resolution then follows the sides that did
/// vote, and only a voted CLASSIC side can keep the base — an all-dim table
/// abstains on both and keeps `base`, never guessing. Pure over the frame
/// (unit-testable).
pub(crate) fn resolve_wg_strip_profile(
    rgba: &[u8],
    width: u32,
    height: u32,
    band: HeaderBand,
    det: &DetectedRoster,
    base: &DetectProfile,
) -> DetectProfile {
    if *base != DetectProfile::WG || band.red.is_none() {
        return *base;
    }
    let scale = width.div_ceil(MAX_WORK_WIDTH).max(1);
    let (px, w, h) = downscale_rgba(rgba, width, height, scale);
    if w < 64 || h < 64 {
        return *base;
    }
    // The row band under the header, in working px: the detection's rect
    // bottom maps back through the same scale it was scaled up with.
    let y0 = (band.top + band.height).min(h);
    let y1 = (((det.rect.y + det.rect.height) as usize) / scale as usize).clamp(y0, h);
    let rgb = |x: usize, y: usize| -> (i16, i16, i16) {
        let i = (y * w + x) * 3;
        (px[i] as i16, px[i + 1] as i16, px[i + 2] as i16)
    };
    // One side's vote over its bar span: (text px total, seam-side share).
    // `seam_at_right` marks where the seam sits relative to the span — the
    // RIGHT end of the ally (green) bar, the LEFT end of the enemy (red)
    // one — and the counted window is the span's seam-adjacent slice: the
    // last STRIP_LAYOUT_SEAM_SIDE_PCT% of the ally bar, the first of the
    // enemy bar.
    let side = |span: (usize, usize), seam_at_right: bool| -> (u32, f32) {
        let span_w = span.1.saturating_sub(span.0);
        let seam_x = if seam_at_right {
            span.0 + span_w * STRIP_LAYOUT_SEAM_SIDE_PCT / 100
        } else {
            span.0 + span_w * (100 - STRIP_LAYOUT_SEAM_SIDE_PCT) / 100
        };
        let (mut total, mut seam_side) = (0u32, 0u32);
        for y in y0..y1 {
            for x in span.0..span.1 {
                let (r, g, b) = rgb(x, y);
                if is_text_white(r, g, b) {
                    total += 1;
                    if if seam_at_right {
                        x >= seam_x
                    } else {
                        x < seam_x
                    } {
                        seam_side += 1;
                    }
                }
            }
        }
        (total, seam_side as f32 / total.max(1) as f32)
    };
    let (total_l, seam_l) = side(band.green, true);
    let (total_r, seam_r) = side(band.red.expect("guarded above"), false);
    let vote_next = |total: u32, seam: f32| {
        total >= STRIP_LAYOUT_MIN_TEXT_PX && seam < STRIP_LAYOUT_SEAM_SIDE_SHARE
    };
    let vote_classic = |total: u32, seam: f32| {
        total >= STRIP_LAYOUT_MIN_TEXT_PX && seam >= STRIP_LAYOUT_SEAM_SIDE_SHARE
    };
    if (vote_next(total_l, seam_l) || vote_next(total_r, seam_r))
        && !vote_classic(total_l, seam_l)
        && !vote_classic(total_r, seam_r)
    {
        DetectProfile::WG_NEXT
    } else {
        *base
    }
}

/// Fit one side's row grid to its white-text density profile. The PRIOR grid
/// comes from [`grid_origin`] (header-anchored, constant ratio); the text
/// bands then correct it in two steps, in this order:
///
/// 1. PITCH from the bands' consecutive GAPS — index-free, so it is immune
///    to exactly the drift being fixed (with a wrong prior pitch, far-down
///    bands sit closer to the WRONG grid index, and a naive nearest-index
///    assignment would mispair them). Each gap is divided by its nearest
///    integer multiple of the prior pitch (an occluded row leaves a 2× gap);
///    the median of the contributions is the estimate, clamped to a
///    plausible band around the prior.
/// 2. ORIGIN by least squares over the bands re-assigned against the
///    corrected pitch (a half-pitch consistency filter + per-index dedupe
///    keeps strays — HUD text, our own hint box — from voting).
///
/// Fewer than two bands (occlusion, all-sunk dim rows) degrades to the
/// prior grid verbatim; two bands keep the corrected pitch but only shift
/// the phase (the old refinement behavior). Returns the centers, the
/// pitch actually used (both in working px), and whether the grid is
/// TEXT-GROUNDED — `true` only when the returned grid carries this
/// profile's own text evidence: a slope-fitted multi-band grid, or a
/// phase shift against a MEASURED (gap-median) pitch, or a side with no
/// rows to ground. Prior-verbatim degradations — and offset shifts whose
/// gap median was rejected, leaving the prior pitch in force — report
/// `false`: the caller must not pin, cache or persist those (a fade-in
/// frame's rows are not rendered yet, so the prior pitch is a guess that
/// can be off by fractions of a row per row — feedback 2026-11-05).
pub(crate) fn fit_row_grid(
    rows: usize,
    profile: &[u32],
    prof_top: usize,
    first0: f32,
    pitch0: f32,
) -> (Vec<f32>, f32, bool) {
    let uniform = |first: f32, pitch: f32| -> Vec<f32> {
        (0..rows).map(|i| first + pitch * i as f32).collect()
    };
    if rows == 0 {
        // No side to ground (green-only PVE bands force zero enemy rows).
        return (Vec::new(), pitch0, true);
    }
    if pitch0 <= 0.0 {
        return (Vec::new(), pitch0, false);
    }
    let prof_max = profile.iter().copied().max().unwrap_or(0);
    if prof_max == 0 {
        return (uniform(first0, pitch0), pitch0, false);
    }
    // Text-band centers (working px), half-px resolution.
    let thr = prof_max as f32 * ROW_TEXT_FRACTION;
    let mut bands: Vec<f32> = Vec::new();
    let mut band_start: Option<usize> = None;
    let flush = |band_start: &mut Option<usize>, dy: usize, bands: &mut Vec<f32>| {
        if let Some(s) = band_start.take()
            && dy - s >= ROW_BAND_MIN_H
        {
            bands.push(prof_top as f32 + (s + dy - 1) as f32 / 2.0);
        }
    };
    for (dy, &v) in profile.iter().enumerate() {
        let in_band = v as f32 > thr;
        if in_band && band_start.is_none() {
            band_start = Some(dy);
        }
        if !in_band {
            flush(&mut band_start, dy, &mut bands);
        }
    }
    flush(&mut band_start, profile.len(), &mut bands);
    if bands.len() < 2 {
        return (uniform(first0, pitch0), pitch0, false);
    }
    // ── Step 1: pitch from consecutive band gaps ──────────────────────────
    let mut contributions: Vec<f32> = bands
        .windows(2)
        .map(|w| {
            let gap = w[1] - w[0];
            let multiples = ((gap / pitch0).round() as i32).max(1) as f32;
            gap / multiples
        })
        .collect();
    contributions.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mut pitch = contributions[contributions.len() / 2];
    let plausible = 0.80 * pitch0..=1.05 * pitch0;
    // `true` when the gap median was rejected and the grid's pitch fell
    // back to the header-height prior: the offsets below may still phase-
    // align real bands, but the PITCH itself stays the unmeasured
    // heuristic — such a grid is not text-grounded (a prior pitch can be
    // off by ~6% per row, drifting the table tail by more than a row).
    let mut pitch_clamped = false;
    if !plausible.contains(&pitch) {
        pitch = pitch0;
        pitch_clamped = true;
    }
    // ── Step 2: origin by least squares over re-assigned bands ────────────
    let mut pairs: Vec<(f32, f32)> = bands
        .iter()
        .map(|&b| (((b - first0) / pitch).round(), b))
        .filter(|&(k, b)| {
            k >= 0.0 && (k as usize) < rows && (b - (first0 + pitch * k)).abs() <= pitch * 0.45
        })
        .collect();
    // One band per grid row: when strays crowd a real row's index, the band
    // closest to the (corrected-pitch) grid wins.
    pairs.sort_by(|a, b| {
        a.0.partial_cmp(&b.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(
                (a.1 - (first0 + pitch * a.0))
                    .abs()
                    .partial_cmp(&(b.1 - (first0 + pitch * b.0)).abs())
                    .unwrap_or(std::cmp::Ordering::Equal),
            )
    });
    pairs.dedup_by(|a, b| a.0 == b.0);
    if pairs.len() >= 3 {
        let n = pairs.len() as f32;
        let kmean = pairs.iter().map(|(k, _)| k).sum::<f32>() / n;
        let bmean = pairs.iter().map(|(_, b)| b).sum::<f32>() / n;
        let (mut cov, mut var) = (0.0f32, 0.0f32);
        for (k, b) in &pairs {
            cov += (k - kmean) * (b - bmean);
            var += (k - kmean) * (k - kmean);
        }
        if var > 0.0 {
            let fit_pitch = cov / var;
            let fit_first = bmean - fit_pitch * kmean;
            if plausible.contains(&fit_pitch) && (fit_first - first0).abs() <= pitch0 {
                return (uniform(fit_first, fit_pitch), fit_pitch, true);
            }
        }
        // The slope fit misbehaved (stray-dominated sample): keep the
        // gap-median pitch, refine only the origin as a shared offset.
        let mut offsets: Vec<f32> = pairs
            .iter()
            .map(|(k, b)| b - (first0 + pitch * k))
            .collect();
        offsets.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let shift = offsets[offsets.len() / 2];
        return (uniform(first0 + shift, pitch), pitch, !pitch_clamped);
    }
    if pairs.len() == 2 {
        let mut offsets: Vec<f32> = pairs
            .iter()
            .map(|(k, b)| b - (first0 + pitch * k))
            .collect();
        offsets.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let shift = offsets[offsets.len() / 2];
        return (uniform(first0 + shift, pitch), pitch, !pitch_clamped);
    }
    // Bands exist but none paired with the grid (strays only): the prior
    // grid stands ungrounded.
    (uniform(first0, pitch), pitch, false)
}

/// Pure geometry shared by the full detector and the cache rebuild: header
/// band → the row-grid origin, in working px. `prof_top` is where the
/// player rows start (clamped to the working frame, as the original inline
/// computation was), `pitch` the row pitch prior (header-bar height × the
/// profile's [`DetectProfile::pitch_per_header`] — bars and rows share the
/// UI scale, but the exact ratio is per-client), `first` the first row's
/// center (half a pitch below the header).
pub(crate) fn grid_origin(
    band: HeaderBand,
    h: usize,
    profile: &DetectProfile,
) -> (usize, f32, f32) {
    let prof_top = (band.top + band.height).min(h);
    let pitch = band.height as f32 * profile.pitch_per_header;
    let first = prof_top as f32 + pitch * 0.5;
    (prof_top, pitch, first)
}

/// Shared detector tail (pure): row centers in working px → the physical-px
/// [`DetectedRoster`] (table rect + team split + scaled centers). Used by
/// both the full detection and [`rebuild_roster_from_band`] so the two can
/// never drift apart geometrically. `pitch_eff` is the row pitch the grid
/// actually used (the fitted one, or the constant prior on the rebuild
/// fallback) — it sizes the window-height floor and the bottom padding.
pub(crate) fn finish_roster(
    band: HeaderBand,
    h: usize,
    scale: u32,
    centers: Vec<f32>,
    pitch_eff: f32,
) -> DetectedRoster {
    // Rows start right under the header — profile-independent geometry.
    let prof_top = (band.top + band.height).min(h);
    let last = *centers.last().unwrap_or(&(prof_top as f32));
    // Window height floor: 12v12 is the largest standard roster, and the
    // overlay window must never be shorter than that even when the current
    // battle is smaller — extra height is transparent and click-through, but
    // a short window CLIPS the chips of a larger table (seen live).
    let y1w = (last + pitch_eff * 0.75)
        .max(prof_top as f32 + pitch_eff * MIN_WINDOW_ROWS)
        .min(h as f32 - 1.0) as usize;
    // Rect right edge + team split. GREEN-ONLY (single-team PVE): the
    // table ends at the lone bar's right edge and the split is EXACTLY
    // 1.0 — the PVE table IS one full-width team, so 1.0 makes the backend
    // name-strip math (half width = roster.width * split) cover the whole
    // table (its nickname column sits in the left ~2-40% of that), and the
    // frontend never reads the split (rows map by Tab sort key + centers).
    // The two-bar path keeps the seam-approximation split clamped to a
    // plausible half.
    let (right, team_split) = match band.red {
        Some((rx0, rx1)) => {
            let split_raw = ((band.green.1 + rx0) as f32 * 0.5 - band.green.0 as f32)
                / (rx1.saturating_sub(band.green.0)).max(1) as f32;
            let split = if (0.30..=0.70).contains(&split_raw) {
                split_raw
            } else {
                0.5
            };
            (rx1, split)
        },
        None => (band.green.1, 1.0),
    };
    let to_phys = |v: usize| (v as f32 * scale as f32).round() as i32;
    DetectedRoster {
        rect: Rect {
            x: to_phys(band.green.0),
            y: to_phys(band.top),
            width: to_phys(right.saturating_sub(band.green.0)),
            height: to_phys(y1w.saturating_sub(band.top)),
        },
        row_centers: centers
            .iter()
            .map(|&c| (c * scale as f32).round() as i32)
            .collect(),
        team_split,
        // The caller (a cache rebuild or the full detector's pre-refine
        // stage) owns the grounding verdict; rebuilds never set it.
        text_grounded: false,
    }
}

/// Cache-reuse GRID probe (overlay review H-1): `verify_header_band`
/// proves the header still sits at the cached spot, but the ROW GRID
/// below it is what the chips anchor to — a right-band/wrong-grid cache
/// (a manual calibration off by rows, a client UI tweak) used to pass
/// every band verify while CERTIFIED geometry had stopped re-detecting
/// entirely, so the misalignment hardened itself for a whole battle.
///
/// The probe samples a spread of the cached row centers in the NICKNAME
/// column (left ~35% of the table, inset past the header bar) and
/// requires white-ish text pixels in at least half the sampled rows —
/// the exact row signature the full detector keys on. Native-resolution
/// sampling (a strided handful of rows; no downscale pass), so it stays
/// cheap next to the band verify it accompanies.
pub(crate) fn verify_row_grid(
    rgba: &[u8],
    width: u32,
    height: u32,
    roster: &DetectedRoster,
) -> bool {
    if roster.row_centers.is_empty() || roster.rect.width <= 0 {
        return false;
    }
    // Name-column window: 10%–35% across the table (the bar edge itself
    // and the far stat columns are not nickname text).
    let x0 = (roster.rect.x as i64 + roster.rect.width as i64 / 10).max(0);
    let x1 = (roster.rect.x as i64 + roster.rect.width as i64 * 35 / 100)
        .min(width as i64 - 1)
        .max(x0 + 1);
    // Sample at most 6 rows, evenly spread across the grid.
    let step = roster.row_centers.len().div_ceil(6).max(1);
    let sampled: Vec<i32> = roster.row_centers.iter().step_by(step).copied().collect();
    let mut hits = 0usize;
    for &y in &sampled {
        if y < 0 || y as u32 >= height {
            continue;
        }
        let y = y as u32;
        let mut white = 0usize;
        let mut x = x0 as u32;
        while x <= x1 as u32 {
            let i = ((y * width + x) * 4) as usize;
            if i + 2 < rgba.len() {
                let (r, g, b) = (rgba[i] as i16, rgba[i + 1] as i16, rgba[i + 2] as i16);
                if is_text_white(r, g, b) {
                    white += 1;
                }
            }
            x += 2;
        }
        if white >= 2 {
            hits += 1;
        }
    }
    // Empty-name rows do not exist (every row is a player), but antialias
    // straddling can dim one row's text: half the sampled rows hitting
    // keeps the pass robust without re-opening the self-hardening hole.
    hits * 2 >= sampled.len() && hits > 0
}
