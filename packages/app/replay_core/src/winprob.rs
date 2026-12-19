//! Live win-probability battle state — the PURE half.
//!
//! The estimate's inputs are the in-progress replay container's battle state
//! (who is still afloat, how much hull is left, who holds the capture points)
//! plus the roster's career numbers. The roster half is the frontend's own
//! business; this module folds the CONTAINER half into a compact per-side
//! summary, so no window has to ship thousands of position samples to two
//! consumers every few seconds.
//!
//! Why the fold lives here rather than in the app crate: it is pure (a
//! `LiveSelfStream` in, a frame out), it is the part worth pinning with
//! tests, and the app crate cannot be compiled on the development hosts
//! (its Tauri/Windows dependency chain is Windows-only). The app keeps the
//! thin tail — locate the container, decode it, call [`fold_state`], emit.

use std::collections::HashMap;

use wowsp_tauri_shared::{EntityTrajectory, LiveSelfStream, WinprobFrame, WinprobSideState};

/// Ship entity type (the decoder's vehicle index — the same constant every
/// other consumer of `EntityTrajectory` filters on).
const SHIP_ENTITY_TYPE: i16 = 2;

/// Fold one decoded battle snapshot into the compact per-side state.
///
/// Returns `None` when either side has no ships at all — a mid-write read, a
/// version the decoder does not cover, or a roster that never joined. The
/// caller keeps its previous frame and retries on the next container growth;
/// an all-zero frame would read as a battle where everyone already sank.
pub fn fold_state(stream: &LiveSelfStream, battle: &str) -> Option<WinprobFrame> {
    let self_player = stream.arena_players.iter().find(|p| p.is_self)?;
    let self_team = self_player.team_id;
    // The ship -> side join rides the arena's own entity ids. A ship the
    // arena never listed (a scripted spawn, a drifted layout) cannot be
    // placed, so it is counted OUT rather than guessed onto a side.
    let team_of: HashMap<i32, i8> = stream
        .arena_players
        .iter()
        .map(|p| (p.entity_id, p.team_id))
        .collect();
    let ships = stream
        .trajectories
        .iter()
        .filter(|t| is_ship(t))
        .collect::<Vec<_>>();
    // The newest battle second the container carries — the frame's own clock.
    // Ships alone are not enough: a capture flip can be the latest thing that
    // happened (a quiet phase at the end of a battle), and a frame clock that
    // ignored it would under-read the time gate on the last state it ever
    // sees.
    let mut t = 0f32;
    let latest =
        |samples: &[wowsp_tauri_shared::HpSample]| samples.last().map(|s| s.time).unwrap_or(0.0);
    for traj in &stream.trajectories {
        t = t.max(latest(&traj.hp_samples));
        t = t.max(latest(&traj.cap_samples));
        t = t.max(latest(&traj.cap_progress));
        if let Some(death) = traj.death_time {
            t = t.max(death);
        }
    }
    let mut us = WinprobSideState::default();
    let mut them = WinprobSideState::default();
    let mut unjoined = 0u32;
    for traj in &ships {
        let Some(team) = team_of.get(&traj.entity_id).copied() else {
            unjoined += 1;
            continue;
        };
        let side = if team == self_team {
            &mut us
        } else {
            &mut them
        };
        side.roster += 1;
        // A ship's starting health is its FIRST sampled value: the arena's
        // `max_health` is zero on the builds these containers come from, and
        // the first property update a recorder sees is the hull at full.
        let start = traj
            .hp_samples
            .first()
            .map(|s| f64::from(s.value))
            .unwrap_or(0.0);
        side.hp_max += start;
        if traj.death_time.is_some_and(|d| d <= t) {
            continue;
        }
        side.alive += 1;
        // A living ship not yet re-sampled keeps its starting hull — a
        // visibility gap must not read as damage.
        side.hp += traj
            .hp_samples
            .last()
            .map(|s| f64::from(s.value))
            .unwrap_or(start);
    }
    for traj in &stream.trajectories {
        let Some(owner) = capture_owner(traj, self_team) else {
            continue;
        };
        if owner == self_team {
            us.caps += 1;
        } else {
            them.caps += 1;
        }
    }
    if us.roster == 0 || them.roster == 0 {
        return None;
    }
    Some(WinprobFrame {
        battle: battle.to_string(),
        t,
        us,
        them,
        unjoined,
    })
}

fn is_ship(traj: &EntityTrajectory) -> bool {
    traj.kind.as_ref().map(|k| k.entity_type) == Some(SHIP_ENTITY_TYPE)
}

/// The side holding this capture zone, or `None` when the entity is not a
/// zone, holds nothing, or is mid-capture.
///
/// A zone is identified by the decoder's own zone markers (`radius` /
/// `control_point_index` / `initial_team` are only ever walked out of an
/// InteractiveZone create state) rather than a hardcoded entity type: the
/// InteractiveZone index is VERSION-dependent (13 before client 14.5.0, 14
/// after), and a constant here would silently miss one client family's
/// points. The ship exclusion is the other half — a SHIP's property 0 is a
/// different quantity entirely, and reading it as zone ownership used to
/// hand one side 20+ "points".
fn capture_owner(traj: &EntityTrajectory, self_team: i8) -> Option<i8> {
    let kind = traj.kind.as_ref()?;
    if kind.entity_type == SHIP_ENTITY_TYPE {
        return None;
    }
    if kind.initial_team.is_none() && kind.control_point_index.is_none() {
        return None;
    }
    if traj.cap_samples.is_empty() && traj.cap_progress.is_empty() {
        return None;
    }
    // A point being taken is not yet owned: the corpus scored it through the
    // progress term instead, and the two readings must agree.
    if traj.cap_progress.last().is_some_and(|s| s.value > 0) {
        return None;
    }
    let owner = traj.cap_samples.last().map(|s| s.value as i8)?;
    // Ownership rides the arena's ABSOLUTE team slot — the same namespace
    // `ArenaPlayer.team_id` speaks. Anything that is neither slot is neutral
    // or unknown and counts for nobody.
    if owner == self_team || owner == 0 || owner == 1 {
        Some(owner)
    } else {
        None
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use wowsp_tauri_shared::{ArenaPlayer, EntityKind, HpSample};

    fn kind(entity_type: i16) -> EntityKind {
        EntityKind {
            entity_type,
            vehicle_id: 0,
            initial_x: 0.0,
            initial_y: 0.0,
            initial_z: 0.0,
            creation_time: 0.0,
            ship_id: None,
            max_health: None,
            control_point_index: None,
            initial_team: None,
            radius: None,
            team_id: None,
        }
    }

    fn zone(index: i32) -> EntityKind {
        EntityKind {
            control_point_index: Some(index),
            initial_team: Some(-1),
            radius: Some(220.0),
            ..kind(14)
        }
    }

    fn player(entity_id: i32, team_id: i8, is_self: bool) -> ArenaPlayer {
        ArenaPlayer {
            entity_id,
            team_id,
            player_id: i64::from(entity_id),
            ship_params_id: 0,
            max_health: 0,
            name: format!("p{entity_id}"),
            is_bot: false,
            avatar_id: None,
            is_self,
            prebattle: 0,
        }
    }

    fn ship(entity_id: i32, hp: &[(f32, u32)], death: Option<f32>) -> EntityTrajectory {
        EntityTrajectory {
            entity_id,
            kind: Some(kind(SHIP_ENTITY_TYPE)),
            samples: Vec::new(),
            death_time: death,
            hp_samples: hp
                .iter()
                .map(|(time, value)| HpSample {
                    time: *time,
                    value: *value,
                })
                .collect(),
            cap_samples: Vec::new(),
            cap_progress: Vec::new(),
            cruise_samples: Vec::new(),
        }
    }

    fn capture(entity_id: i32, owners: &[(f32, u32)], progress: &[(f32, u32)]) -> EntityTrajectory {
        EntityTrajectory {
            entity_id,
            kind: Some(zone(entity_id)),
            samples: Vec::new(),
            death_time: None,
            hp_samples: Vec::new(),
            cap_samples: owners
                .iter()
                .map(|(time, value)| HpSample {
                    time: *time,
                    value: *value,
                })
                .collect(),
            cap_progress: progress
                .iter()
                .map(|(time, value)| HpSample {
                    time: *time,
                    value: *value,
                })
                .collect(),
            cruise_samples: Vec::new(),
        }
    }

    fn stream() -> LiveSelfStream {
        LiveSelfStream {
            trajectories: vec![
                // Two allies, two enemies; ship 1 sank at 600 s.
                ship(
                    1,
                    &[(0.0, 50_000), (300.0, 20_000), (600.0, 0)],
                    Some(600.0),
                ),
                ship(2, &[(0.0, 50_000), (900.0, 45_000)], None),
                ship(3, &[(0.0, 50_000)], None),
                ship(4, &[(0.0, 50_000)], None),
                capture(90, &[(0.0, 0), (120.0, 1)], &[]),
            ],
            arena_players: vec![
                player(1, 0, true),
                player(2, 0, false),
                player(3, 1, false),
                player(4, 1, false),
            ],
            ..LiveSelfStream::default()
        }
    }

    #[test]
    fn folds_both_sides_and_the_battle_clock() {
        let frame = fold_state(&stream(), "battle-1").expect("a joinable stream folds");
        assert_eq!(frame.battle, "battle-1");
        // The newest observation in the stream is ship 2's 900 s HP sample.
        assert_eq!(frame.t, 900.0);
        assert_eq!(frame.us.roster, 2);
        assert_eq!(frame.them.roster, 2);
        assert_eq!(frame.unjoined, 0);
    }

    #[test]
    fn the_clock_advances_on_a_capture_flip_too() {
        // A quiet phase can leave the last capture change as the newest
        // thing in the container; the frame clock has to see it or the time
        // gate under-reads the state it is scoring.
        let mut s = stream();
        s.trajectories = vec![
            ship(1, &[(0.0, 50_000)], None),
            ship(3, &[(0.0, 50_000)], None),
            capture(90, &[(0.0, 1), (1_200.0, 0)], &[]),
        ];
        s.arena_players = vec![player(1, 0, true), player(3, 1, false)];
        let frame = fold_state(&s, "b").expect("folds");
        assert_eq!(
            frame.t, 1_200.0,
            "the capture flip is the newest event: {}",
            frame.t
        );
    }

    #[test]
    fn a_ship_sunk_at_the_frames_own_second_is_already_gone() {
        // The death time IS the frame's clock whenever the sinking is the
        // newest event in the container (`t` is the max over the death
        // times too). The bound must therefore be <=: with < the just-sunk
        // ship would still count as afloat, carrying its last hull sample.
        let s = stream();
        let frame = fold_state(&s, "b").expect("folds");
        // Ship 1 died at 600 s, but the frame's clock is 900 s here, so this
        // asserts the surviving case; the boundary case is asserted below.
        assert_eq!(frame.us.alive, 1);

        // Now make the sinking the newest thing in the container: the frame
        // clock lands exactly on the death time.
        let mut at_death = stream();
        at_death.trajectories = vec![
            ship(1, &[(0.0, 50_000)], Some(100.0)),
            ship(3, &[(0.0, 50_000)], None),
        ];
        at_death.arena_players = vec![player(1, 0, true), player(3, 1, false)];
        let frame = fold_state(&at_death, "b").expect("folds");
        assert_eq!(frame.t, 100.0, "the death time drives the frame clock");
        assert_eq!(
            frame.us.alive, 0,
            "a ship sunk at the frame's second is gone"
        );
        assert_eq!(frame.us.hp, 0.0, "and its hull is not counted");
    }

    #[test]
    fn a_sunk_ship_leaves_alive_and_the_hull_sum() {
        let frame = fold_state(&stream(), "b").expect("folds");
        // Ship 1 sank at 600 s, so at the frame's 900 s the ally side is one
        // ship down and only ship 2's 45 000 hull remains.
        assert_eq!(frame.us.alive, 1);
        assert_eq!(frame.us.hp, 45_000.0);
        // The roster denominator still counts the sunk ship: it is what the
        // side STARTED with.
        assert_eq!(frame.us.roster, 2);
        // Starting health is the FIRST sample, not the last.
        assert_eq!(frame.us.hp_max, 100_000.0);
    }

    #[test]
    fn places_capture_points_on_their_owner() {
        let frame = fold_state(&stream(), "b").expect("folds");
        // The zone flips to team 1 at 120 s; the newest sample is the frame's
        // reading, so it belongs to the ENEMY side here.
        assert_eq!(frame.us.caps, 0);
        assert_eq!(frame.them.caps, 1);
    }

    #[test]
    fn an_unowned_point_streams_no_owner_and_counts_for_nobody() {
        // Ownership samples only ever carry the arena's 0/1 team slots (a
        // 200-replay probe: values {0, 1}, 284 flips, never a third code). A
        // point nobody holds simply has NO ownership sample, so it must count
        // for neither side — and a stray out-of-range value is dropped too.
        let mut s = stream();
        s.trajectories[4] = capture(90, &[], &[]);
        let frame = fold_state(&s, "b").expect("folds");
        assert_eq!(frame.us.caps, 0);
        assert_eq!(frame.them.caps, 0);

        let mut odd = stream();
        odd.trajectories[4] = capture(90, &[(0.0, 7)], &[]);
        let frame = fold_state(&odd, "b").expect("folds");
        assert_eq!(frame.us.caps, 0);
        assert_eq!(frame.them.caps, 0);
    }

    #[test]
    fn a_point_held_by_the_recorders_own_slot_counts_for_us() {
        // Team slot 0 IS the recorder's side in this fixture, so a zone whose
        // last ownership sample is 0 is OURS (not "neutral").
        let mut s = stream();
        s.trajectories[4] = capture(90, &[(0.0, 1), (200.0, 0)], &[]);
        let frame = fold_state(&s, "b").expect("folds");
        assert_eq!(frame.us.caps, 1);
        assert_eq!(frame.them.caps, 0);
    }

    #[test]
    fn a_contested_point_is_not_yet_owned() {
        let mut s = stream();
        // Owned by team 1 but mid-capture: the progress term is what the
        // corpus scored, and the owner must not also claim the point.
        s.trajectories[4] = capture(90, &[(0.0, 1)], &[(200.0, 500)]);
        let frame = fold_state(&s, "b").expect("folds");
        assert_eq!(frame.us.caps, 0);
        assert_eq!(frame.them.caps, 0);
    }

    #[test]
    fn a_ship_whose_team_never_joined_is_counted_out() {
        let mut s = stream();
        s.trajectories.push(ship(99, &[(0.0, 50_000)], None));
        let frame = fold_state(&s, "b").expect("folds");
        assert_eq!(frame.unjoined, 1);
        // The unplaced ship must not land on either side by accident.
        assert_eq!(frame.us.roster + frame.them.roster, 4);
    }

    #[test]
    fn refuses_a_stream_with_no_self_entry() {
        let mut s = stream();
        s.arena_players.iter_mut().for_each(|p| p.is_self = false);
        assert!(fold_state(&s, "b").is_none());
    }

    #[test]
    fn refuses_a_stream_where_one_side_is_empty() {
        let mut s = stream();
        // The enemy ships survive, but their arena entries vanish — without
        // both sides there is no differential to read.
        s.arena_players.retain(|p| p.team_id == 0);
        assert!(fold_state(&s, "b").is_none());
    }

    #[test]
    fn ignores_a_ships_own_property_zero_as_a_capture_point() {
        let mut s = stream();
        // A SHIP's property 0 streams something entirely different; reading
        // it as zone ownership used to hand one side 20+ "points".
        let mut impostor = ship(5, &[(0.0, 50_000)], None);
        impostor.cap_samples = vec![HpSample {
            time: 100.0,
            value: 0,
        }];
        s.trajectories.push(impostor);
        let frame = fold_state(&s, "b").expect("folds");
        // Only the real zone (the enemy-held point) counts — the impostor
        // ship's property-0 sample must add nothing to either side.
        assert_eq!(frame.us.caps, 0);
        assert_eq!(frame.them.caps, 1);
    }

    #[test]
    fn a_zone_without_decoder_markers_is_not_a_capture_point() {
        let mut s = stream();
        // A plane/torpedo entity that happens to stream property 0 has no
        // zone geometry, so it can never be a point.
        let mut stray = capture(91, &[(0.0, 0)], &[]);
        stray.kind = Some(kind(4));
        s.trajectories.push(stray);
        let frame = fold_state(&s, "b").expect("folds");
        // Only the real zone (owned by team 1) counts.
        assert_eq!(frame.us.caps + frame.them.caps, 1);
    }

    #[test]
    fn a_living_ship_keeps_its_starting_hull_when_unobserved() {
        let mut s = stream();
        // Ship 3 has a single sample; it must not read as zero hull.
        s.trajectories[2] = ship(3, &[(0.0, 50_000)], None);
        let frame = fold_state(&s, "b").expect("folds");
        assert_eq!(frame.them.hp, 100_000.0);
    }

    #[test]
    fn a_sunk_ships_stale_hull_is_not_counted() {
        // The fixture's sunk ship ends at 0, which would hide a regression
        // that kept adding hull after death. Give it a stale NON-zero last
        // sample so only the death check can keep it out of the sum.
        let mut s = stream();
        s.trajectories[0] = ship(1, &[(0.0, 50_000), (300.0, 40_000)], Some(300.0));
        let frame = fold_state(&s, "b").expect("folds");
        assert_eq!(frame.us.alive, 1, "the sunk ship must not count as afloat");
        assert_eq!(
            frame.us.hp, 45_000.0,
            "only the living ship's hull counts: {}",
            frame.us.hp
        );
    }
}
