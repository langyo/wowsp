use super::*;

/// The exact game rect the anchors below were drawn against.
fn game_rect() -> Rect {
    Rect {
        x: -1280,
        y: 216,
        width: 2560,
        height: 1440,
    }
}

fn manual_anchor(battle: i64, rect: Rect) -> ManualAnchor {
    ManualAnchor {
        battle,
        game_rect: rect,
        rect: Rect {
            x: 640,
            y: 300,
            width: 1200,
            height: 620,
        },
        team_sizes: (7, 7),
    }
}

/// DWM frame-bounds jitter (±1–4 px, no real move) must NOT expire a
/// manual anchor the user just drew — the old exact-equality check died
/// to it silently.
#[test]
fn manual_anchor_survives_dwm_jitter() {
    let m = manual_anchor(42, game_rect());
    for (dx, dy) in [(0, 1), (2, -2), (-4, 0), (3, 3)] {
        let mut jittered = game_rect();
        jittered.x += dx;
        jittered.y += dy;
        assert!(
            matches!(
                manual_anchor_check(Some(&m), 42, Some(jittered)),
                ManualAnchorCheck::Live(_, _)
            ),
            "jitter ({dx},{dy}) must keep the anchor live"
        );
    }
}

#[test]
fn manual_anchor_expires_on_real_moves_and_new_battles() {
    let m = manual_anchor(42, game_rect());
    // A real move (beyond the tolerance) and a resize both expire.
    let mut moved = game_rect();
    moved.x += 40;
    assert!(matches!(
        manual_anchor_check(Some(&m), 42, Some(moved)),
        ManualAnchorCheck::Stale
    ));
    let mut resized = game_rect();
    resized.width -= 120;
    assert!(matches!(
        manual_anchor_check(Some(&m), 42, Some(resized)),
        ManualAnchorCheck::Stale
    ));
    // New battle expires regardless of the rect.
    assert!(matches!(
        manual_anchor_check(Some(&m), 43, Some(game_rect())),
        ManualAnchorCheck::Stale
    ));
    // Nothing stored / no rect this tick stay inert (never stale).
    assert!(matches!(
        manual_anchor_check(None, 42, Some(game_rect())),
        ManualAnchorCheck::Inert
    ));
    assert!(matches!(
        manual_anchor_check(Some(&m), 42, None),
        ManualAnchorCheck::Inert
    ));
}

/// Pin validity mirrors the manual anchor's: jitter keeps it, a real
/// move or a new battle voids it (re-arming the Searching report).
#[test]
fn pin_validity_uses_the_jitter_tolerance() {
    let r = game_rect();
    let mut jitter = r;
    jitter.y -= 3;
    assert!(pin_matches(
        7,
        &r,
        true,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        7,
        Some(jitter),
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    let mut moved = r;
    moved.x -= 12;
    assert!(!pin_matches(
        7,
        &r,
        true,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        7,
        Some(moved),
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    assert!(!pin_matches(
        7,
        &r,
        true,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        8,
        Some(r),
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    assert!(!pin_matches(
        7,
        &r,
        false,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        7,
        Some(r),
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    assert!(!pin_matches(
        7,
        &r,
        true,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        7,
        None,
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    // Client switch voids the pin even with everything else matching.
    assert!(!pin_matches(
        7,
        &r,
        true,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        7,
        Some(r),
        Some(wowsp_tauri_shared::GameInstallKind::Lesta)
    ));
}
/// Hand-built anchor for the watcher tests: only the fields those
/// decisions read are varied.
fn anchor_with(rows: usize, detected: bool, alive: Option<Vec<bool>>) -> OverlayAnchor {
    OverlayAnchor {
        game_rect: Rect {
            x: 0,
            y: 0,
            width: 2560,
            height: 1440,
        },
        overlay_rect: Rect {
            x: 100,
            y: 100,
            width: 1200,
            height: 500,
        },
        roster_rect: Rect {
            x: 150,
            y: 24,
            width: 900,
            height: 400,
        },
        row_centers: vec![50; rows],
        team_split: 0.5,
        table_detected: detected,
        row_alive: alive,
        roster_mode: String::new(),
    }
}

#[test]
fn manual_row_centers_split_two_even_blocks() {
    let rect = Rect {
        x: 100,
        y: 200,
        width: 500,
        height: 300,
    };
    // 3 allies vs 2 enemies: the pitch comes from the TALLER side
    // (300 / 3 = 100), allies fill the box, the enemy block ends early.
    let rows = manual_row_centers(&rect, (3, 2));
    assert_eq!(rows.len(), 5, "allies block + enemies block");
    // Allies: y + pitch * (i + 0.5).
    assert_eq!(&rows[..3], &[250, 350, 450]);
    // Enemies share the same pitch and box, just fewer rows.
    assert_eq!(&rows[3..], &[250, 350]);
}

#[test]
fn manual_row_centers_handles_asymmetric_and_minimal() {
    let rect = Rect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    };
    // 12v6: pitch = 1080 / 12 = 90; 18 rows total.
    let rows = manual_row_centers(&rect, (12, 6));
    assert_eq!(rows.len(), 18);
    assert_eq!(rows[0], 45);
    assert_eq!(rows[11], 45 + 90 * 11);
    assert_eq!(rows[12], 45, "enemy block restarts at the first row center");

    // Degenerate (0, 0) roster: no rows at all (the command path
    // rejects an empty roster before an anchor is ever stored).
    let rows = manual_row_centers(&rect, (0, 0));
    assert!(rows.is_empty());
}

#[test]
fn manual_selection_validation_bounds() {
    let game = Rect {
        x: 0,
        y: 0,
        width: 2560,
        height: 1440,
    };
    // Happy path.
    let sel = Rect {
        x: 600,
        y: 300,
        width: 1200,
        height: 500,
    };
    assert!(validate_manual_selection(&sel, &game).is_ok());
    // Too small (per axis).
    let tiny = Rect {
        x: 10,
        y: 10,
        width: 20,
        height: 400,
    };
    assert!(validate_manual_selection(&tiny, &game).is_err());
    // Escapes the game window.
    let outside = Rect {
        x: 2000,
        y: 300,
        width: 1200,
        height: 500,
    };
    assert!(validate_manual_selection(&outside, &game).is_err());
    // Negative origin.
    let negative = Rect {
        x: -5,
        y: 10,
        width: 1200,
        height: 500,
    };
    assert!(validate_manual_selection(&negative, &game).is_err());
}

#[test]
fn manual_anchor_check_liveness_and_staleness() {
    let game = Rect {
        x: 0,
        y: 0,
        width: 2560,
        height: 1440,
    };
    let stored = ManualAnchor {
        battle: 111,
        game_rect: game,
        rect: Rect {
            x: 600,
            y: 300,
            width: 1200,
            height: 500,
        },
        team_sizes: (12, 12),
    };
    let armed = Some(&stored);

    // Same battle + same window → live.
    assert!(matches!(
        manual_anchor_check(armed, 111, Some(game)),
        ManualAnchorCheck::Live(_, r) if r == game
    ));
    // New battle → stale.
    assert!(matches!(
        manual_anchor_check(armed, 222, Some(game)),
        ManualAnchorCheck::Stale
    ));
    // Window moved → stale.
    let moved = Rect {
        x: 10,
        y: 0,
        width: 2560,
        height: 1440,
    };
    assert!(matches!(
        manual_anchor_check(armed, 111, Some(moved)),
        ManualAnchorCheck::Stale
    ));
    // No game rect this tick → inert (NOT stale: a transient HWND miss
    // must not nuke the box).
    assert!(matches!(
        manual_anchor_check(armed, 111, None),
        ManualAnchorCheck::Inert
    ));

    // While stored, the anchor's row total backs the automatic status
    // reports' manual flag (the panel badge survives Idle/Searching).
    assert_eq!(stored_manual_rows(armed), Some(24)); // 12 + 12

    // Empty store → inert, and no manual rows to report.
    assert!(matches!(
        manual_anchor_check(None, 111, Some(game)),
        ManualAnchorCheck::Inert
    ));
    assert_eq!(stored_manual_rows(None), None);
}

#[test]
fn build_manual_anchor_rebases_to_the_overlay_origin() {
    let game = Rect {
        x: 0,
        y: 0,
        width: 2560,
        height: 1440,
    };
    let m = ManualAnchor {
        battle: 7,
        game_rect: game,
        rect: Rect {
            x: 600,
            y: 300,
            width: 1200,
            height: 250,
        },
        team_sizes: (5, 5),
    };
    let anchor = build_manual_anchor(&m, game, 1.0);
    // A manual anchor is always a CONFIRMED table.
    assert!(anchor.table_detected);
    // row_alive stays None on purpose — no luma read on a hand-drawn box.
    assert!(anchor.row_alive.is_none());
    assert_eq!(anchor.row_centers.len(), 10);
    // The overlay window covers the selection inflated by the shared
    // padding, and the anchor coordinates are re-based to ITS origin
    // (same contract as the auto detector's anchor): game-relative
    // centers 325..525 (pitch 250/5 = 50) shift up by dy = rect.y - pad.
    let pad = overlay_detect::overlay_padding(&m.rect);
    let padx = overlay_detect::overlay_padding_x(&m.rect, 1.0);
    let dy = m.rect.y - pad; // 300 - 31 = 269
    assert_eq!(anchor.row_centers[0], 325 - dy);
    assert_eq!(anchor.row_centers[4], 525 - dy);
    assert_eq!(
        anchor.row_centers[5],
        325 - dy,
        "enemy block shares the grid"
    );
    assert_eq!(anchor.overlay_rect.x, m.rect.x - padx);
    assert_eq!(anchor.overlay_rect.y, m.rect.y - pad);
    assert_eq!(anchor.roster_rect.x, padx);
    assert_eq!(anchor.roster_rect.y, pad);
    assert_eq!(anchor.team_split, 0.5);
}

// ── Status no-flicker rule ────────────────────────────────────────────

#[test]
fn detected_pin_never_degrades_to_searching() {
    let game = Rect {
        x: 0,
        y: 0,
        width: 2560,
        height: 1440,
    };
    // With a pin valid for the current battle + rect the report is
    // ALWAYS the pin path (Detected) — a Tab re-press within one battle
    // must not flash Searching before the chips come back.
    assert!(pin_matches(
        7,
        &game,
        true,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        7,
        Some(game),
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    assert_eq!(held_status(true, false), HeldStatus::Pin);
    // Even a leftover Fallback label cannot outrank a live pin.
    assert_eq!(held_status(true, true), HeldStatus::Pin);
    // Battle changed → the pin is void, Searching (or the fallback
    // continuation) is the honest report.
    assert!(!pin_matches(
        7,
        &game,
        true,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        8,
        Some(game),
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    assert_eq!(held_status(false, false), HeldStatus::Searching);
    // Game rect changed (moved/resized window) → same.
    let moved = Rect {
        x: 5,
        y: 0,
        width: 2560,
        height: 1440,
    };
    assert!(!pin_matches(
        7,
        &game,
        true,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        7,
        Some(moved),
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    assert!(
        !pin_matches(
            7,
            &game,
            true,
            wowsp_tauri_shared::GameInstallKind::Wargaming,
            7,
            None,
            Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
        ),
        "no rect to match"
    );
    // A fallback anchor never counts as a pin (hint keeps acquiring).
    assert!(!pin_matches(
        7,
        &game,
        false,
        wowsp_tauri_shared::GameInstallKind::Wargaming,
        7,
        Some(game),
        Some(wowsp_tauri_shared::GameInstallKind::Wargaming)
    ));
    // Fallback continuation: the hint is on screen, keep labeling it.
    assert_eq!(held_status(false, true), HeldStatus::Fallback);
}

// ── Move replacement carries the old mapping ─────────────────────────

// ── Stale lifecycle ──────────────────────────────────────────────────

#[test]
fn alive_changed_only_fires_on_comparable_data() {
    // No baseline (recognition never ran) → never fires.
    assert!(!alive_changed(None, &[true, false]));
    // Length mismatch (different grids) → never fires.
    assert!(!alive_changed(Some(&[true]), &[true, false]));
    // Identical vectors → no change.
    assert!(!alive_changed(Some(&[true, false]), &[true, false]));
    // Any single flipped row fires (a ship sank, or a row re-read).
    assert!(alive_changed(Some(&[true, true]), &[true, false]));
    assert!(alive_changed(Some(&[false, false]), &[false, true]));
}

#[test]
fn sink_probe_applies_sinks_now_and_debounces_revivals() {
    let t0 = Instant::now();
    // Two sunk rows so several distinct pure-revival reads exist.
    let pinned = [true, false, false];
    // A SINK (alive→false) applies on the FIRST probe, candidate cleared.
    let (apply, cand) = sink_probe_confirm(Some(&pinned), None, &[false, false, false], t0);
    assert_eq!(apply.as_deref(), Some(&[false, false, false][..]));
    assert!(cand.is_none(), "sinks never arm a candidate");

    // A pure REVIVAL (glare on a sunk row) only arms a candidate.
    let revived_a = [true, true, false];
    let (apply, cand) = sink_probe_confirm(Some(&pinned), None, &revived_a, t0);
    assert_eq!(apply, None, "first revival read is not applied");
    let (cvec, cseen) = cand.expect("revival arms a candidate");
    assert_eq!(cvec, revived_a.to_vec());

    // A second agreeing probe within the TTL confirms it.
    let t1 = t0 + SINK_CANDIDATE_TTL;
    let (apply, cand) = sink_probe_confirm(Some(&pinned), Some((&cvec, cseen)), &revived_a, t1);
    assert_eq!(apply.as_deref(), Some(&[true, true, false][..]));
    assert!(cand.is_none(), "confirmation clears the candidate");

    // A DISAGREEING revival re-read resets the count to the newest
    // reading (the first glare described a different row)…
    let revived_b = [true, false, true];
    let (apply, cand) = sink_probe_confirm(Some(&pinned), Some((&cvec, cseen)), &revived_b, t1);
    assert_eq!(apply, None, "conflicting reads stay unapplied");
    let (nv, ns) = cand.expect("the newest reading re-arms the candidate");
    assert_eq!(nv, revived_b.to_vec());
    assert_eq!(ns, t1);
    // …and the re-armed candidate still needs its own second probe.
    let (apply, _) = sink_probe_confirm(Some(&pinned), Some((&nv, ns)), &revived_a, t1);
    assert_eq!(apply, None);

    // A read matching the pin drops a pending candidate (the glare
    // never repeated — nothing happened).
    let (apply, cand) = sink_probe_confirm(Some(&pinned), Some((&nv, ns)), &pinned, t1);
    assert_eq!(apply, None);
    assert!(cand.is_none(), "pin-matching read resets the debounce");

    // An EXPIRED candidate does not confirm a later agreeing read.
    let late = t0 + SINK_CANDIDATE_TTL + Duration::from_millis(1);
    let (apply, cand) = sink_probe_confirm(Some(&pinned), Some((&cvec, cseen)), &revived_a, late);
    assert_eq!(apply, None, "past the TTL the count restarts");
    assert_eq!(cand.unwrap().0, revived_a.to_vec());

    // Non-comparable data (no baseline / length mismatch) is quiet and
    // clears any pending candidate.
    let (apply, cand) = sink_probe_confirm(None, Some((&cvec, cseen)), &revived_a, t1);
    assert_eq!(apply, None);
    assert!(cand.is_none());
    let (apply, cand) = sink_probe_confirm(Some(&[true]), Some((&cvec, cseen)), &revived_a, t1);
    assert_eq!(apply, None);
    assert!(cand.is_none());
}

// ── FIFO command pipeline ────────────────────────────────────────────

#[test]
fn watch_command_queue_is_fifo() {
    // The queue must hand commands back strictly in push order — the
    // watcher loop's state transitions (and the badge order) depend on
    // it. Bounded too: the oldest command drops past the cap.
    let first = WatchCommand::ManualAnchorCleared;
    let second = WatchCommand::BattleChanged;
    push_watch_command(first);
    push_watch_command(second);
    let drained: Vec<WatchCommand> = WATCH_COMMANDS.lock().unwrap().drain(..).collect();
    assert_eq!(drained.len(), 2, "test owns the whole queue");
    assert!(matches!(drained[0], WatchCommand::ManualAnchorCleared));
    assert!(matches!(drained[1], WatchCommand::BattleChanged));
}

#[cfg(target_os = "windows")]
#[test]
fn watch_commands_apply_in_fifo_order_to_the_fsm() {
    let game = Rect {
        x: 0,
        y: 0,
        width: 2560,
        height: 1440,
    };
    let mut fsm = WatchFsm::default();
    // Set then clear, in order: the anchor must end up GONE (a direct
    // unordered application could leave it armed).
    let r1 = apply_watch_command(
        &mut fsm,
        WatchCommand::ManualAnchorSet {
            rect: Rect {
                x: 600,
                y: 300,
                width: 1200,
                height: 500,
            },
            game_rect: game,
            battle: 42,
            team_sizes: (5, 5),
        },
    );
    assert!(fsm.manual_anchor.is_some(), "set arms the anchor");
    assert_eq!(
        r1,
        Some((OverlayState::Manual, Some(10))),
        "the set reports the manual badge immediately"
    );
    // Clear while hidden → Idle report (an unconditional Searching
    // would stick forever — the hide branch only runs while shown).
    let r2 = apply_watch_command(&mut fsm, WatchCommand::ManualAnchorCleared);
    assert!(fsm.manual_anchor.is_none(), "clear disarms the anchor");
    assert_eq!(r2, Some((OverlayState::Idle, None)));
    // Clear while shown WITHOUT a pin → Searching.
    fsm.overlay_shown = true;
    let r3 = apply_watch_command(&mut fsm, WatchCommand::ManualAnchorCleared);
    assert_eq!(r3, Some((OverlayState::Searching, None)));
    // Clear while shown WITH a confirmed pin → Detected (no flicker).
    fsm.pinned_anchor = Some(PinnedAnchor {
        battle: 42,
        game_rect: game,
        kind: wowsp_tauri_shared::GameInstallKind::Wargaming,
        profile: overlay_detect::DetectProfile::WG,
        anchor: anchor_with(10, true, None),
    });
    let r4 = apply_watch_command(&mut fsm, WatchCommand::ManualAnchorCleared);
    assert_eq!(r4, Some((OverlayState::Detected, None)));

    // BattleChanged voids the pin but KEEPS the geometry cache (same
    // window mode → same pixel geometry).
    fsm.geometry_cache = Some(GeometryCacheEntry {
        key: GeometryKey {
            game_size: (game.width, game.height),
            style_bits: 1,
            kind: wowsp_tauri_shared::GameInstallKind::Wargaming,
        },
        band: overlay_detect::HeaderBand {
            top: 10,
            height: 5,
            green: (20, 30),
            red: Some((30, 40)),
        },
        roster: overlay_detect::DetectedRoster {
            rect: game,
            row_centers: vec![1, 2, 3],
            team_split: 0.5,
            text_grounded: true,
        },
        team_sizes: (5, 5),
        profile: overlay_detect::DetectProfile::WG,
    });
    assert!(
        apply_watch_command(&mut fsm, WatchCommand::BattleChanged).is_none(),
        "the next tick re-derives the honest state"
    );
    assert!(fsm.pinned_anchor.is_none(), "pin voided");
    assert!(
        fsm.geometry_cache.is_some(),
        "the cache survives battle changes by design"
    );
}

// ── Tab hold tracking (the manual-locate cache's fade-in guard) ──

/// The tracker stamps the down-edge on the first `true` of a run, keeps it
/// across further polls, and clears it on release — so the cache store can
/// reject captures from the pre-fade-in instants of a press.
#[test]
fn tab_hold_tracker_stamps_and_clears_the_edge() {
    let mut t = placement::TabHoldTracker::default();
    assert_eq!(t.held_for(1_000), None, "up → no hold");

    assert!(t.observe(true, 1_000));
    assert_eq!(t.held_for(1_000), Some(Duration::from_millis(0)));
    assert_eq!(t.held_for(1_749), Some(Duration::from_millis(749)));
    assert_eq!(
        t.held_for(1_751),
        Some(Duration::from_millis(751)),
        "still the SAME edge — held time grows monotonically"
    );

    assert!(!t.observe(false, 1_800));
    assert_eq!(t.held_for(1_800), None, "release clears the hold");

    // A new press starts a NEW edge (not the accumulated one).
    assert!(t.observe(true, 2_000));
    assert_eq!(t.held_for(2_100), Some(Duration::from_millis(100)));
}

/// The store gate this tracker feeds: a capture just before the gate is
/// refused (the table may still be fading in), one at the gate is
/// cacheable — the boundary the constant promises.
#[test]
fn tab_store_min_hold_boundary() {
    let mut t = placement::TabHoldTracker::default();
    t.observe(true, 1_000);
    let gate = TAB_STORE_MIN_HOLD.as_millis() as u64;
    let cacheable = |now: u64| t.held_for(now).is_some_and(|h| h >= TAB_STORE_MIN_HOLD);
    assert!(!cacheable(1_000 + gate - 1), "pre-gate frame stays out");
    assert!(
        cacheable(1_000 + gate),
        "at the gate the frame is cacheable"
    );
}

/// A sample GAP longer than the continuity bound means the watcher was not
/// watching across that span (stopped/restarted, stalled): a release inside
/// the gap was never observed, so the old stamp must NOT be carried over —
/// the old tracker kept it, reporting an hours-long "hold" on the next
/// press and silently re-opening the pre-fade store. The next observed
/// press restamps instead.
#[test]
fn tab_hold_tracker_restamps_after_a_sample_gap() {
    let mut t = placement::TabHoldTracker::default();
    t.observe(true, 1_000);
    t.observe(true, 1_030);
    assert_eq!(t.held_for(4_000), Some(Duration::from_millis(3_000)));

    // The watcher stopped at ~1.03 s; the key was released (unseen) and is
    // held again at 4.00 s. The run must NOT be read as "held since 1.0 s".
    t.observe(true, 4_000);
    assert_eq!(
        t.held_for(4_000),
        Some(Duration::from_millis(0)),
        "a stale run is restamped at the first post-gap sample"
    );
    // And contiguity resumes from there.
    t.observe(true, 4_030);
    assert_eq!(t.held_for(4_030), Some(Duration::from_millis(30)));
}

/// The acquisition retry cadence: short while the hold is young (the first
/// capture can only photograph the pre-fade frame), the full cap once the
/// hold matured — and the full cap when no hold is observed at all.
#[cfg(target_os = "windows")]
#[test]
fn acquisition_retry_is_short_only_while_the_hold_is_young() {
    assert_eq!(
        watch::acquisition_retry_interval(None),
        CAPTURE_MIN_INTERVAL
    );
    assert_eq!(
        watch::acquisition_retry_interval(Some(Duration::from_millis(0))),
        CAPTURE_YOUNG_RETRY_INTERVAL
    );
    assert_eq!(
        watch::acquisition_retry_interval(Some(CAPTURE_MIN_INTERVAL - Duration::from_millis(1))),
        CAPTURE_YOUNG_RETRY_INTERVAL,
        "the young window ends exactly at the steady-state cap"
    );
    assert_eq!(
        watch::acquisition_retry_interval(Some(CAPTURE_MIN_INTERVAL)),
        CAPTURE_MIN_INTERVAL
    );
    assert_eq!(
        watch::acquisition_retry_interval(Some(CAPTURE_MIN_INTERVAL * 4)),
        CAPTURE_MIN_INTERVAL
    );
}

/// The pinned-anchor revalidation cadence under the calibration contract:
/// a FORCED pass (the cache was just dropped — `None`) always runs, even
/// over a certified geometry (the sink probe's band gate must be able to
/// heal a genuinely moved table); the PERIODIC 5 s arm runs while
/// uncertified, and CERTIFICATION SLOWS it to the 300 s watchdog cadence
/// instead of standing it down. With the persistent calibration in place
/// the reactive paths already heal every real move — the 500 ms sink
/// probe's band gate forces one immediate revalidation after three misses,
/// a battle change voids the pin, a window-mode change voids the cache —
/// so the certified watchdog exists only for the grid-level drift the band
/// verify cannot see, and five minutes bounds that heal.
#[test]
fn revalidation_slows_but_never_stands_down_when_certified() {
    // The certified cadence IS five minutes (the reduced-frequency
    // contract — a regression here silently re-pays a capture+detect every
    // 60 s for the whole steady state).
    assert_eq!(CERTIFIED_REVALIDATE_INTERVAL, Duration::from_secs(300));
    assert_eq!(ANCHOR_REVALIDATE_INTERVAL, Duration::from_secs(5));
    let now = Instant::now();
    // Forced: always due, certified or not.
    assert!(watch::revalidate_due(None, false, now));
    assert!(watch::revalidate_due(None, true, now));
    // Young pass: not due on either side.
    let young = now - ANCHOR_REVALIDATE_INTERVAL / 2;
    assert!(!watch::revalidate_due(Some(young), false, now));
    assert!(!watch::revalidate_due(Some(young), true, now));
    // Mature pass: due while uncertified (the historical watchdog), NOT
    // yet due once certified (the slow cadence has not elapsed).
    let mature = now - ANCHOR_REVALIDATE_INTERVAL;
    assert!(watch::revalidate_due(Some(mature), false, now));
    assert!(!watch::revalidate_due(Some(mature), true, now));
    // Between the two cadences: a certified geometry stays quiet even a
    // full uncertified interval later (the reactive paths own real moves).
    let between = now - ANCHOR_REVALIDATE_INTERVAL * 40;
    assert!(!watch::revalidate_due(Some(between), true, now));
    assert!(watch::revalidate_due(Some(between), false, now));
    // Slow cadence elapsed: due even when certified.
    let slow = now - CERTIFIED_REVALIDATE_INTERVAL;
    assert!(watch::revalidate_due(Some(slow), true, now));
    assert!(watch::revalidate_due(Some(slow), false, now));
}

/// The aim card's placement math: centered on the game window, hanging the
/// configured `aim_card_hang_px` (DPI-scaled) below the vertical center —
/// the crosshair's neighborhood — and clamped so the card never leaves the
/// game rect.
#[test]
fn aim_card_hangs_below_the_game_center() {
    let game = Rect {
        x: 0,
        y: 0,
        width: 3072,
        height: 1920,
    };
    let r = placement::aim_card_rect(&game, 1.0, 60);
    assert_eq!((r.width, r.height), (380, 120), "logical size at 1.0 DPI");
    assert_eq!(r.x, (3072 - 380) / 2, "centered horizontally");
    // 960 center + the 60-px default hang → top at 1020.
    assert_eq!(r.y, 1020);
    // DPI scaling grows the rect and the hang proportionally.
    let r2 = placement::aim_card_rect(&game, 2.0, 60);
    assert_eq!((r2.width, r2.height), (760, 240));
    assert_eq!(r2.y, 960 + 120);
    // A bigger hang moves the card further down; hang 0 puts the card's
    // top edge right on the crosshair.
    let r4 = placement::aim_card_rect(&game, 1.0, 240);
    assert_eq!(r4.y, 960 + 240);
    let r0 = placement::aim_card_rect(&game, 1.0, 0);
    assert_eq!(r0.y, 960);
    // An oversized hang (the edit box is deliberately unbounded above the
    // slider's 240) pins the card to the game window's bottom edge.
    let r_big = placement::aim_card_rect(&game, 1.0, 100_000);
    assert_eq!(r_big.y + r_big.height, game.y + game.height);
    // A short game window clamps the card's bottom edge to the window's
    // bottom (the hang never pushes it off-window).
    let small = Rect {
        x: 100,
        y: 100,
        width: 800,
        height: 300,
    };
    let r3 = placement::aim_card_rect(&small, 1.0, 60);
    assert_eq!(r3.y + r3.height, small.y + small.height);
    assert!(r3.x >= small.x && r3.x + r3.width <= small.x + small.width);
}
/// The chat panel placement math: parked at the game window BOTTOM-LEFT
/// corner, sized from the panel logical size DPI-scaled here, and clamped
/// so the panel never falls off the game rect at the top (the game rect is
/// already monitor-clamped; negative origins included). The size itself is
/// deliberately never shrunk - the same stance the aim card takes when its
/// hang overflows a tiny game window.
#[test]
fn chat_panel_parks_at_the_game_bottom_left() {
    let game = Rect {
        x: 0,
        y: 0,
        width: 2560,
        height: 1440,
    };
    let r = placement::chat_rect(&game, 1.0);
    assert_eq!((r.width, r.height), (520, 240), "logical size at 1.0 DPI");
    assert_eq!((r.x, r.y), (0, game.height - 240), "bottom-left corner");
    // A zero/negative DPI scale floors at 1.0 (the aim card same rule).
    assert_eq!(placement::chat_rect(&game, 0.0), r);
    // DPI scaling grows the panel and keeps it pinned to the bottom-left.
    let r2 = placement::chat_rect(&game, 2.0);
    assert_eq!((r2.width, r2.height), (1040, 480));
    assert_eq!((r2.x, r2.y), (0, game.height - 480));
    // A game window on another monitor / negative origin keeps the panel at
    // ITS bottom-left corner, not at screen coordinates.
    let off = Rect {
        x: -1280,
        y: 216,
        width: 1920,
        height: 1080,
    };
    let r3 = placement::chat_rect(&off, 1.0);
    assert_eq!((r3.x, r3.y), (off.x, off.y + off.height - 240));
    // A game window shorter than the panel pins the panel TOP edge to the
    // game window top instead of letting it fall off-window (the size is
    // not shrunk - a real client is never this short).
    let small = Rect {
        x: 100,
        y: 100,
        width: 800,
        height: 200,
    };
    let r4 = placement::chat_rect(&small, 1.0);
    assert_eq!((r4.x, r4.y), (small.x, small.y));
    assert_eq!((r4.width, r4.height), (520, 240));
}
/// The aim card's battle-class gate (the fold into `aim_card_on`): a PvE
/// battle OR an all-AI enemy side keeps the native window down; the mixed
/// event PvEvP case never reaches this layer as PvE — the arena flag vetoes
/// itself on a human enemy row — so the scheduler's own fold stays a plain
/// both-flags-clear check.
#[test]
fn aim_card_battle_class_gate_needs_both_flags_clear() {
    assert!(watch::aim_card_battle_class_allows(false, false));
    assert!(!watch::aim_card_battle_class_allows(true, false));
    assert!(!watch::aim_card_battle_class_allows(false, true));
    assert!(!watch::aim_card_battle_class_allows(true, true));
}

/// All flags permissive - the baseline every scheduler test perturbs.
fn overlay_ctx() -> watch::OverlayContext {
    watch::OverlayContext {
        focused_on_game: true,
        tab_down: true,
        battle_known: true,
        picker_open: false,
        table_off: false,
        aim_card_on: true,
        chat_panel_on: true,
        chat_input_focused: false,
        hint_active: false,
    }
}

/// The unified window scheduler (watch::schedule_windows) reproduces the
/// historical table + aim-card wants exactly, and gates the chat window on
/// EITHER a Tab hold with its own switch on OR the outgoing paste hint. Each
/// gate suppresses only the windows it owns: the chat panel survives
/// table_off (a table-off player keeps the translation panel), and the
/// reserved chat-input signal closes only the reading panel (the outgoing
/// hint is exactly what the player pastes while typing).
#[test]
fn window_scheduler_gates_each_window_independently() {
    // Tab held + every switch on: table and chat show, the aim card stands
    // down (it owns the Tab-up screen).
    let wants = watch::schedule_windows(overlay_ctx());
    assert!(wants.table && wants.chat && !wants.aim_card);

    // Tab released: the aim card takes over, the chat panel hides.
    let wants = watch::schedule_windows(watch::OverlayContext {
        tab_down: false,
        ..overlay_ctx()
    });
    assert!(!wants.table && !wants.chat && wants.aim_card);

    // The table switch is independent: the chat panel survives it.
    let wants = watch::schedule_windows(watch::OverlayContext {
        table_off: true,
        ..overlay_ctx()
    });
    assert!(!wants.table && wants.chat && !wants.aim_card);

    // The chat switch is independent: the table keeps its own want.
    let wants = watch::schedule_windows(watch::OverlayContext {
        chat_panel_on: false,
        ..overlay_ctx()
    });
    assert!(wants.table && !wants.chat);

    // The folded aim-card switch (config switch AND battle class) only
    // affects the card.
    let wants = watch::schedule_windows(watch::OverlayContext {
        tab_down: false,
        aim_card_on: false,
        ..overlay_ctx()
    });
    assert!(!wants.aim_card && !wants.chat);

    // The reserved in-game-chat-input gate closes ONLY the panel.
    let wants = watch::schedule_windows(watch::OverlayContext {
        chat_input_focused: true,
        ..overlay_ctx()
    });
    assert!(!wants.chat && wants.table);

    // The OUTGOING HINT alone shows the chat window with Tab UP and the
    // reading panel switched off — the window becomes the paste card.
    let wants = watch::schedule_windows(watch::OverlayContext {
        tab_down: false,
        chat_panel_on: false,
        hint_active: true,
        ..overlay_ctx()
    });
    // Table needs Tab; the aim card owns the Tab-up screen as usual and
    // simply coexists with the hint card (different screen corners).
    assert!(!wants.table && wants.aim_card && wants.chat);

    // Hint + Tab hold together: both roles, one window — no conflict.
    let wants = watch::schedule_windows(watch::OverlayContext {
        tab_down: true,
        hint_active: true,
        ..overlay_ctx()
    });
    assert!(wants.table && wants.chat);

    // The hint is independent of the table switch (a table-off player still
    // gets the paste card).
    let wants = watch::schedule_windows(watch::OverlayContext {
        table_off: true,
        hint_active: true,
        ..overlay_ctx()
    });
    assert!(!wants.table && wants.chat);

    // The reserved in-game-chat-input gate closes only the READING panel:
    // while the player is typing, the outgoing hint must still show.
    let wants = watch::schedule_windows(watch::OverlayContext {
        chat_input_focused: true,
        hint_active: true,
        ..overlay_ctx()
    });
    assert!(wants.chat && wants.table);

    // The hint never overrides focus / battle / picker: no card over
    // another app, in port, or under the manual-locate picker.
    for ctx in [
        watch::OverlayContext {
            focused_on_game: false,
            hint_active: true,
            ..overlay_ctx()
        },
        watch::OverlayContext {
            battle_known: false,
            hint_active: true,
            ..overlay_ctx()
        },
        watch::OverlayContext {
            picker_open: true,
            hint_active: true,
            ..overlay_ctx()
        },
    ] {
        let wants = watch::schedule_windows(ctx);
        assert!(
            !wants.chat,
            "the hint must stay gated by focus/battle/picker: {ctx:?}"
        );
    }

    // Focus, battle and the picker layer gate all three windows.
    for ctx in [
        watch::OverlayContext {
            focused_on_game: false,
            ..overlay_ctx()
        },
        watch::OverlayContext {
            battle_known: false,
            ..overlay_ctx()
        },
        watch::OverlayContext {
            picker_open: true,
            ..overlay_ctx()
        },
    ] {
        let wants = watch::schedule_windows(ctx);
        assert!(
            !wants.table && !wants.aim_card && !wants.chat,
            "ctx must gate every window: {ctx:?}"
        );
    }
}
/// The overlay window registry is the single source of the window family:
/// three kinds, unique labels, and the creation facts the old hand-written
/// builders carried (titles, URLs, sizes) preserved verbatim for the two
/// pre-existing windows.
#[test]
fn overlay_window_registry_covers_the_whole_family() {
    assert_eq!(
        OVERLAY_WINDOWS.len(),
        3,
        "one registry entry per OverlayWindowKind"
    );
    for kind in [
        OverlayWindowKind::Table,
        OverlayWindowKind::AimCard,
        OverlayWindowKind::Chat,
    ] {
        let spec = kind.spec();
        assert_eq!(spec.kind, kind);
        assert_eq!(
            OVERLAY_WINDOWS.iter().filter(|s| s.kind == kind).count(),
            1,
            "{kind:?} must be registered exactly once"
        );
    }
    let labels: std::collections::BTreeSet<&str> =
        OVERLAY_WINDOWS.iter().map(|spec| spec.label).collect();
    assert_eq!(labels.len(), OVERLAY_WINDOWS.len(), "labels are unique");

    // Table: anchor-placed - its create size is only a first paint, so the
    // registry carries no fixed logical size for it.
    let table = OverlayWindowKind::Table.spec();
    assert!(!table.fixed_size);
    assert_eq!(table.logical_size, None);
    assert_eq!(
        (table.label, table.url_path),
        (OVERLAY_LABEL, "/overlay.html")
    );
    assert_eq!(table.title, "WoWSP Overlay");

    // Aim card: spec-placed, historical label/url/size untouched.
    let aim = OverlayWindowKind::AimCard.spec();
    assert!(aim.fixed_size);
    assert_eq!(aim.logical_size, Some(AIM_CARD_LOGICAL_SIZE));
    assert_eq!((aim.label, aim.url_path), (AIM_CARD_LABEL, "/aimcard.html"));
    assert_eq!(aim.title, "WoWSP Aim Card");

    // Chat: the third window - spec-placed at the bottom-left corner.
    let chat = OverlayWindowKind::Chat.spec();
    assert!(chat.fixed_size);
    assert_eq!(chat.logical_size, Some(CHAT_LOGICAL_SIZE));
    assert_eq!((chat.label, chat.url_path), (CHAT_LABEL, "/chat.html"));
    assert_eq!(chat.title, "WoWSP Chat Panel");
}
