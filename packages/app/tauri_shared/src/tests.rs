//! Wire-contract round-trip tests. The TS side hand-mirrors every type
//! here in packages/webui/src/api/client.ts (the manual-locate picker
//! layer included) — these tests pin the
//! JSON keys serde produces so a dropped `rename_all`, a renamed field,
//! or a changed `skip_serializing_if` fails CI instead of silently
//! drifting the IPC contract.
//!
//! Scope: EVERY pub type of this crate whose definition or any field
//! carries a serde attribute (`rename_all`, `rename`, `default`,
//! `skip_serializing_if`, `alias`, or an enum tag) has a round-trip test
//! pinning its renamed keys — types with no serde attributes at all are
//! out of scope by design (nothing on their wire shape can drift through
//! serde). The wire-critical payloads (replay metadata, arena info,
//! player stats, pairing/overlay/res status, the mod catalog entry, the
//! manual-locate context, ...) additionally pin the EXACT top-level key
//! set via `assert_exact_keys`, so an ADDITIVE field fails too until the
//! TS mirror learns it.

use super::*;
use serde::Serialize;

/// Serialize → deserialize → re-serialize must be the identity on the
/// JSON `Value` level. Returns the wire shape for key assertions.
fn round_trips<T>(value: T) -> serde_json::Value
where
    T: Serialize + serde::de::DeserializeOwned,
{
    let first = serde_json::to_value(&value).expect("serializes");
    let back: T = serde_json::from_value(first.clone()).expect("parses its own shape");
    let second = serde_json::to_value(&back).expect("re-serializes");
    assert_eq!(first, second, "JSON round-trip must be stable");
    first
}

/// Pins the EXACT top-level key set: same count, same names. A field
/// merely ADDED on the Rust side (which a `contains_key` list would
/// silently ignore, and the TS interface would silently drop) fails
/// here until the mirror is updated too.
fn assert_exact_keys(v: &serde_json::Value, keys: &[&str]) {
    let obj = v.as_object().unwrap();
    assert_eq!(obj.len(), keys.len(), "key set drifted: {v}");
    for key in keys {
        assert!(obj.contains_key(*key), "missing {key} in {v}");
    }
}

// ── game detection (client.ts: GameInstall / GameProcessInfo) ──────────

/// `GameInstallKind::CnKongzhong` is the drift-prone variant: camelCase
/// yields "cnKongzhong", not "cn_kongzhong" / "CnKongzhong".
#[test]
fn game_install_renames_fields_and_enum_variants() {
    let install = GameInstall {
        kind: GameInstallKind::CnKongzhong,
        path: r"C:\Games\WoWS".into(),
        realm: Some("cn".into()),
    };
    let v = round_trips(install);
    assert_eq!(v["kind"], "cnKongzhong");
    assert_eq!(v["path"], r"C:\Games\WoWS");
    assert_eq!(v["realm"], "cn");
    assert_eq!(v.as_object().unwrap().len(), 3);
}

#[test]
fn game_process_info_renames_exe_path_and_matched_install() {
    let info = GameProcessInfo {
        running: true,
        pid: Some(4242),
        kind: Some(GameInstallKind::Steam),
        realm: None,
        exe_path: Some(r"C:\Steam\...\WorldOfWarships64.exe".into()),
        matched_install: None,
        display_mode: Some(GameDisplayMode::ExclusiveFullscreen),
    };
    let v = round_trips(info);
    for key in [
        "running",
        "pid",
        "kind",
        "realm",
        "exePath",
        "matchedInstall",
        "displayMode",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    assert_eq!(v["pid"], 4242);
    assert_eq!(v["exePath"], r"C:\Steam\...\WorldOfWarships64.exe");
    assert_eq!(v["displayMode"], "exclusiveFullscreen");
}

/// Every variant of the display-mode enum, spelled as the TS union members
/// (game.ts: `GameDisplayMode`) — camelCase, no underscores.
#[test]
fn game_display_mode_covers_every_variant() {
    assert_eq!(
        round_trips(GameDisplayMode::ExclusiveFullscreen),
        "exclusiveFullscreen"
    );
    assert_eq!(round_trips(GameDisplayMode::Borderless), "borderless");
    assert_eq!(round_trips(GameDisplayMode::Windowed), "windowed");
}

/// Every variant of the detection enum, spelled as the TS union members
/// (client.ts: `GameInstallKind = GameInstall["kind"]`).
#[test]
fn game_install_kind_covers_every_variant() {
    assert_eq!(round_trips(GameInstallKind::Wargaming), "wargaming");
    assert_eq!(round_trips(GameInstallKind::Steam), "steam");
    assert_eq!(round_trips(GameInstallKind::Lesta), "lesta");
    assert_eq!(round_trips(GameInstallKind::Cn360), "cn360");
    assert_eq!(round_trips(GameInstallKind::CnKongzhong), "cnKongzhong");
    assert_eq!(round_trips(GameInstallKind::Manual), "manual");
}

// ── replays (client.ts: ReplayMeta / ReplayMetaLite) ────────────────────

#[test]
fn replay_meta_renames_every_multi_word_field() {
    let meta = ReplayMeta {
        path: "replays/20250622.wowsreplay".into(),
        match_group: Some("pvp".into()),
        date_time: Some("20250622_152405".into()),
        map_id: Some(15),
        map_name: Some("15_NE_north".into()),
        scenario: Some("domination_3point".into()),
        event_type: Some("PCVE027".into()),
        bot_count: 2,
        scripted_unit_count: 2,
        enemy_count: 2,
        vehicles: vec![VehicleEntry {
            id: 7,
            name: ":Bot:".into(),
            relation: 2,
            ship_id: 4282948544,
            ship_name: Some("Montana".into()),
        }],
        raw: serde_json::json!({ "playerName": "recorder" }),
    };
    let v = round_trips(meta);
    for key in [
        "path",
        "matchGroup",
        "dateTime",
        "mapId",
        "mapName",
        "scenario",
        "eventType",
        "botCount",
        "scriptedUnitCount",
        "enemyCount",
        "vehicles",
        "raw",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    let vehicle = &v["vehicles"][0];
    assert_eq!(vehicle["shipId"], 4_282_948_544_i64);
    assert_eq!(vehicle["shipName"], "Montana");
    // The roster counts are serde-defaulted: an old payload without them
    // parses (the Option fields already default to None; `raw` stays
    // required).
    let legacy = serde_json::json!({ "path": "p", "vehicles": [], "raw": {} });
    let legacy: ReplayMeta = serde_json::from_value(legacy).unwrap();
    assert_eq!(legacy.enemy_count, 0, "enemyCount is serde-defaulted");
}

#[test]
fn replay_meta_lite_renames_player_and_install_fields() {
    let lite = ReplayMetaLite {
        path: "r.wowsreplay".into(),
        date_time: Some("20250622".into()),
        match_group: Some("ranked".into()),
        map_name: Some("15_NE_north".into()),
        map_id: Some(15),
        scenario: None,
        event_type: None,
        bot_count: 0,
        scripted_unit_count: 0,
        enemy_count: 1,
        own_ship_id: Some(4282948544),
        player_name: Some("langyo".into()),
        player_names: vec!["langyo".into(), "teammate".into()],
        player_count: 12,
        install_path: Some(r"C:\Games\World of Warships".into()),
        install_kind: Some(GameInstallKind::Steam),
        install_realm: Some("asia".into()),
        outcome: None,
    };
    let v = round_trips(lite);
    for key in [
        "ownShipId",
        "playerName",
        "playerNames",
        "playerCount",
        "dateTime",
        "matchGroup",
        "scriptedUnitCount",
        "enemyCount",
        "installPath",
        "installKind",
        "installRealm",
        "outcome",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    assert_eq!(v["ownShipId"], 4_282_948_544_i64);
    assert_eq!(v["playerName"], "langyo");
    assert_eq!(v["playerNames"][0], "langyo");
    assert_eq!(v["playerNames"][1], "teammate");
    assert_eq!(v["installKind"], "steam");
    // An unresolved replay still carries the key (never skipped): the TS
    // mirror's `outcome?: ReplayOutcome | null` reads it as "not known yet".
    assert!(
        v["outcome"].is_null(),
        "an unresolved replay carries a null outcome"
    );
    // The install tags are serde-defaulted: a payload from before they
    // existed parses instead of failing the whole list.
    let legacy = serde_json::json!({
        "path": "p", "playerCount": 0, "ownShipId": null, "playerName": null,
    });
    let legacy: ReplayMetaLite = serde_json::from_value(legacy).unwrap();
    assert_eq!(legacy.enemy_count, 0, "enemyCount is serde-defaulted");
    assert!(
        legacy.player_names.is_empty(),
        "playerNames is serde-defaulted"
    );
}

/// Wire-critical payload: pin the EXACT key set so an additive field
/// (which the TS interface would silently drop) fails here too.
#[test]
fn replay_meta_pins_the_exact_wire_key_set() {
    let v = round_trips(ReplayMeta {
        path: "pin.wowsreplay".into(),
        match_group: Some("clan".into()),
        date_time: Some("20260926_101112".into()),
        map_id: Some(40),
        map_name: Some("spaces/40_Okinawa".into()),
        scenario: Some("domination_3point".into()),
        event_type: Some("PCVE027".into()),
        bot_count: 9,
        scripted_unit_count: 0,
        enemy_count: 3,
        vehicles: Vec::new(),
        raw: serde_json::json!({ "pin": true }),
    });
    assert_exact_keys(
        &v,
        &[
            "path",
            "matchGroup",
            "dateTime",
            "mapId",
            "mapName",
            "scenario",
            "eventType",
            "botCount",
            "scriptedUnitCount",
            "enemyCount",
            "vehicles",
            "raw",
        ],
    );
}

/// Wire-critical payload: pin the EXACT key set of the list view's DTO.
#[test]
fn replay_meta_lite_pins_the_exact_wire_key_set() {
    let v = round_trips(ReplayMetaLite {
        path: "pin-lite.wowsreplay".into(),
        date_time: Some("20260926_101113".into()),
        match_group: Some("event".into()),
        map_name: Some("14_ATL_north".into()),
        map_id: Some(14),
        scenario: Some("epic_3point".into()),
        event_type: Some("PCVE999".into()),
        bot_count: 8,
        scripted_unit_count: 0,
        enemy_count: 0,
        own_ship_id: Some(4_279_574_672_i64),
        player_name: Some("Kremlin".into()),
        player_names: vec!["Kremlin".into()],
        player_count: 7,
        install_path: Some(r"C:\Games\World of Warships".into()),
        install_kind: Some(GameInstallKind::Cn360),
        install_realm: Some("cn".into()),
        outcome: Some(ReplayOutcome {
            result: BattleOutcome::Win,
            reason: Some(WinReason::Points),
        }),
    });
    assert_exact_keys(
        &v,
        &[
            "path",
            "dateTime",
            "matchGroup",
            "mapName",
            "mapId",
            "scenario",
            "eventType",
            "botCount",
            "scriptedUnitCount",
            "enemyCount",
            "ownShipId",
            "playerName",
            "playerNames",
            "playerCount",
            "installPath",
            "installKind",
            "installRealm",
            "outcome",
        ],
    );
    assert_eq!(
        v["outcome"],
        serde_json::json!({ "result": "win", "reason": "points" })
    );
}
// ── replay outcome (the list cards' win / loss verdict) ───────────────────

/// The recording account the synthetic BattleResults payloads below name.
const OUTCOME_RECORDER: i64 = 42;

/// A BattleResults payload: `commonList` carrying the winner ([3]), finish
/// type ([4]) and elapsed-seconds ([8]) slots, plus one positional
/// `playersPublicInfo` row per `(account, team, survived)` — the early
/// slots ([0] id, [6] team, [21] survived) the verdict reads.
fn battle_results_payload(
    winner: i64,
    finish: i64,
    elapsed: i64,
    rows: &[(i64, i64, bool)],
) -> String {
    let players: serde_json::Map<String, serde_json::Value> = rows
        .iter()
        .map(|(account, team, survived)| {
            let mut row = vec![serde_json::Value::from(0); 22];
            row[0] = (*account).into();
            row[1] = "player".into();
            row[6] = (*team).into();
            row[7] = 4_182_828_960_i64.into();
            row[21] = (*survived).into();
            (account.to_string(), serde_json::Value::Array(row))
        })
        .collect();
    let mut common = vec![serde_json::Value::from(0); 9];
    common[3] = winner.into();
    common[4] = finish.into();
    common[8] = elapsed.into();
    serde_json::json!({
        "accountDBID": OUTCOME_RECORDER,
        "commonList": common,
        "playersPublicInfo": players,
    })
    .to_string()
}

/// Every variant spells the TS union members (replay.ts: `BattleOutcome` /
/// `WinReason`), and the verdict object pins its exact two-key shape with
/// an explicit `null` reason (never a skipped key).
#[test]
fn replay_outcome_variants_spell_the_wire_names() {
    for (outcome, name) in [
        (BattleOutcome::Win, "win"),
        (BattleOutcome::Loss, "loss"),
        (BattleOutcome::Draw, "draw"),
        (BattleOutcome::Unknown, "unknown"),
        (BattleOutcome::Truncated, "truncated"),
    ] {
        assert_eq!(round_trips(outcome), name);
    }
    for (reason, name) in [
        (WinReason::Points, "points"),
        (WinReason::Base, "base"),
        (WinReason::Extermination, "extermination"),
        (WinReason::Timeout, "timeout"),
        (WinReason::MissionSuccess, "missionSuccess"),
        (WinReason::MissionFailed, "missionFailed"),
    ] {
        assert_eq!(round_trips(reason), name);
    }
    let v = round_trips(ReplayOutcome {
        result: BattleOutcome::Loss,
        reason: Some(WinReason::Base),
    });
    assert_exact_keys(&v, &["result", "reason"]);
    assert_eq!(v["result"], "loss");
    assert_eq!(v["reason"], "base");
    let v = round_trips(ReplayOutcome::unknown());
    assert_exact_keys(&v, &["result", "reason"]);
    assert!(
        v["reason"].is_null(),
        "an unknown verdict keeps an explicit null reason"
    );
}

/// The resolver's answer DTO: `resolved` rows carry `path` + `outcome`,
/// `pending` the paths a later round finishes.
#[test]
fn replay_outcome_resolution_round_trips() {
    let v = round_trips(ReplayOutcomeResolution {
        resolved: vec![ReplayOutcomeResolved {
            path: "replays/20260926_101113.wowsreplay".into(),
            outcome: ReplayOutcome {
                result: BattleOutcome::Win,
                reason: Some(WinReason::Extermination),
            },
        }],
        pending: vec!["replays/20260926_101114.wowsreplay".into()],
    });
    assert_exact_keys(&v, &["resolved", "pending"]);
    assert_exact_keys(&v["resolved"][0], &["path", "outcome"]);
    assert_eq!(v["resolved"][0]["outcome"]["result"], "win");
    assert_eq!(v["pending"][0], "replays/20260926_101114.wowsreplay");
    let empty = round_trips(ReplayOutcomeResolution::default());
    assert!(empty["resolved"].as_array().unwrap().is_empty());
    assert!(empty["pending"].as_array().unwrap().is_empty());
}

/// Win / loss follows the recorder's team against the winning team, for
/// every finish type the reason mapping knows: points (13 and the 12 cap
/// forms), extermination, score-on-timeout (9) and base capture (2).
#[test]
fn replay_outcome_from_results_decides_win_and_loss_by_reason() {
    // Both sides list a survivor, so the fallback reason never interferes.
    let rows = [(42, 0, true), (43, 1, true)];
    for (finish, reason) in [
        (13, WinReason::Points),
        (12, WinReason::Points),
        (8, WinReason::Points),
        (1, WinReason::Extermination),
        (9, WinReason::Timeout),
        (2, WinReason::Base),
    ] {
        let win = replay_outcome_from_battle_results(
            &battle_results_payload(0, finish, 1000, &rows),
            None,
        )
        .expect("a results payload decides");
        assert_eq!(
            win,
            ReplayOutcome {
                result: BattleOutcome::Win,
                reason: Some(reason)
            },
            "finish {finish}"
        );
        let loss = replay_outcome_from_battle_results(
            &battle_results_payload(1, finish, 1000, &rows),
            None,
        )
        .expect("a results payload decides");
        assert_eq!(
            loss,
            ReplayOutcome {
                result: BattleOutcome::Loss,
                reason: Some(reason)
            },
            "finish {finish}"
        );
    }
}

/// Operations report the recorder's team as the winner whatever happened,
/// so their verdict comes from the finish type alone: 10 succeeds, 11
/// fails — whichever team the recorder row names.
#[test]
fn replay_outcome_from_results_reads_operations_from_the_finish_type() {
    for team in [0, 1] {
        let rows = [(42, team, true)];
        let won =
            replay_outcome_from_battle_results(&battle_results_payload(team, 10, 900, &rows), None)
                .unwrap();
        assert_eq!(
            won,
            ReplayOutcome {
                result: BattleOutcome::Win,
                reason: Some(WinReason::MissionSuccess)
            }
        );
        let lost =
            replay_outcome_from_battle_results(&battle_results_payload(team, 11, 900, &rows), None)
                .unwrap();
        assert_eq!(
            lost,
            ReplayOutcome {
                result: BattleOutcome::Loss,
                reason: Some(WinReason::MissionFailed)
            }
        );
    }
}

/// A timeout with no score decision and the client's draw marker answer a
/// draw; a winner / team outside the two real slots, or a payload without
/// the recorder's row, answers unknown.
#[test]
fn replay_outcome_from_results_draws_and_unknowns() {
    // FINISH_TYPE 3 with the BATTLE_RESULT draw marker (winner 2).
    let draw = replay_outcome_from_battle_results(
        &battle_results_payload(2, 3, 1200, &[(42, 0, true)]),
        None,
    )
    .unwrap();
    assert_eq!(
        draw,
        ReplayOutcome {
            result: BattleOutcome::Draw,
            reason: Some(WinReason::Timeout)
        }
    );
    // The draw marker alone, on an unknown finish, is still a draw.
    let draw = replay_outcome_from_battle_results(
        &battle_results_payload(2, 0, 600, &[(42, 0, true)]),
        None,
    )
    .unwrap();
    assert_eq!(
        draw,
        ReplayOutcome {
            result: BattleOutcome::Draw,
            reason: None
        }
    );
    // Rule order: a decidable winning team outranks the timeout's draw
    // reading.
    let win = replay_outcome_from_battle_results(
        &battle_results_payload(0, 3, 1200, &[(42, 0, true)]),
        None,
    )
    .unwrap();
    assert_eq!(
        win,
        ReplayOutcome {
            result: BattleOutcome::Win,
            reason: Some(WinReason::Timeout)
        }
    );
    // The winning team slot outside 0/1 (spectator / unset): unknown — and
    // an unknown result carries NO reason, even behind a known finish type.
    let unknown = replay_outcome_from_battle_results(
        &battle_results_payload(7, 8, 600, &[(42, 0, true)]),
        None,
    )
    .unwrap();
    assert_eq!(unknown, ReplayOutcome::unknown());
    // No recorder row at all: playersPublicInfo lists another account only.
    let unknown = replay_outcome_from_battle_results(
        &battle_results_payload(0, 0, 600, &[(77, 1, false)]),
        None,
    )
    .unwrap();
    assert_eq!(unknown, ReplayOutcome::unknown());
    // The recorder on a spectator slot (2) is not a side of the battle.
    let unknown = replay_outcome_from_battle_results(
        &battle_results_payload(0, 0, 600, &[(42, 2, true)]),
        None,
    )
    .unwrap();
    assert_eq!(unknown, ReplayOutcome::unknown());
}

/// Garbage and results without a `commonList` answer `None` — nothing is
/// guessed.
#[test]
fn replay_outcome_from_results_rejects_garbage() {
    assert_eq!(replay_outcome_from_battle_results("not json", None), None);
    assert_eq!(replay_outcome_from_battle_results("[]", None), None);
    assert_eq!(
        replay_outcome_from_battle_results(r#"{"accountDBID":42,"playersPublicInfo":{}}"#, None),
        None
    );
    assert_eq!(
        replay_outcome_from_battle_results(r#"{"commonList":5}"#, None),
        None
    );
    // An EMPTY commonList is still a payload: nothing decidable, no reason.
    assert_eq!(
        replay_outcome_from_battle_results(
            r#"{"accountDBID":42,"commonList":[],"playersPublicInfo":{"42":[42]}}"#,
            None
        ),
        Some(ReplayOutcome::unknown())
    );
}

/// An unknown finish type falls back to extermination when every listed
/// losing row is a non-survivor, else to timeout when the battle ran to
/// the clock, else to no reason.
#[test]
fn replay_outcome_from_results_falls_back_on_an_unknown_finish() {
    // Finish 0 (UNKNOWN): the losing team's rows are all non-survivors.
    let wiped = [(42, 0, true), (43, 0, true), (51, 1, false), (52, 1, false)];
    let outcome =
        replay_outcome_from_battle_results(&battle_results_payload(0, 0, 900, &wiped), None)
            .unwrap();
    assert_eq!(
        outcome,
        ReplayOutcome {
            result: BattleOutcome::Win,
            reason: Some(WinReason::Extermination)
        }
    );
    // From the other side the same battle is a loss by extermination.
    let rows = [(42, 1, false), (51, 0, true)];
    let outcome =
        replay_outcome_from_battle_results(&battle_results_payload(0, 0, 900, &rows), None)
            .unwrap();
    assert_eq!(
        outcome,
        ReplayOutcome {
            result: BattleOutcome::Loss,
            reason: Some(WinReason::Extermination)
        }
    );
    // One surviving loser rules the extermination out; the clock decides
    // (commonList[8] elapsed against the descriptor's battleDuration).
    let survivors = [(42, 0, true), (51, 1, true)];
    let reason_at = |elapsed: i64, duration: Option<i64>| {
        replay_outcome_from_battle_results(
            &battle_results_payload(0, 0, elapsed, &survivors),
            duration,
        )
        .unwrap()
        .reason
    };
    assert_eq!(reason_at(1200, Some(1200)), Some(WinReason::Timeout));
    assert_eq!(
        reason_at(1196, Some(1200)),
        Some(WinReason::Timeout),
        "within the 5 s slack"
    );
    assert_eq!(reason_at(1194, Some(1200)), None);
    assert_eq!(
        reason_at(1200, None),
        None,
        "no descriptor duration -> no timeout inference"
    );
    // No listed row for the losing team is not an extermination by vacuous
    // truth.
    let no_losers = [(42, 0, true)];
    let outcome =
        replay_outcome_from_battle_results(&battle_results_payload(0, 0, 600, &no_losers), None)
            .unwrap();
    assert_eq!(outcome.reason, None);
    // A draw keeps no reason, whatever its losing rows say.
    let outcome = replay_outcome_from_battle_results(
        &battle_results_payload(2, 0, 600, &[(42, 0, true), (51, 1, false)]),
        None,
    )
    .unwrap();
    assert_eq!(
        outcome,
        ReplayOutcome {
            result: BattleOutcome::Draw,
            reason: None
        }
    );
}

/// The recorder's row is found by its account key or by the row whose
/// index 0 repeats the account id (string-encoded ids included).
#[test]
fn replay_outcome_from_results_resolves_the_recorder_row() {
    // Keyed under another account: index 0 names the recorder (team 1).
    let raw = serde_json::json!({
        "accountDBID": 42,
        "commonList": [0, 0, 0, 1, 8, 0, 0, 0, 600],
        "playersPublicInfo": { "999": [42, "recorder", 0, 0, 0, 0, 1, 4182828960_i64] },
    })
    .to_string();
    assert_eq!(
        replay_outcome_from_battle_results(&raw, None),
        Some(ReplayOutcome {
            result: BattleOutcome::Win,
            reason: Some(WinReason::Points)
        })
    );
    // A string-encoded accountDBID resolves the same way.
    let raw = serde_json::json!({
        "accountDBID": "42",
        "commonList": [0, 0, 0, 0, 13],
        "playersPublicInfo": { "42": [42, "recorder", 0, 0, 0, 0, 1, 4182828960_i64] },
    })
    .to_string();
    assert_eq!(
        replay_outcome_from_battle_results(&raw, None),
        Some(ReplayOutcome {
            result: BattleOutcome::Loss,
            reason: Some(WinReason::Points)
        })
    );
}

// ── pairing (client.ts: PairingPathResult — the import command's result;
//    the PIN-pairing DTOs were retired on 2026-11-13) ────────────────────

/// Trivial result DTO whose camelCase is a no-op today — the attribute
/// is still load-bearing the day a multi-word field lands. The TS side
/// inlines `{ path: string }` (client.ts).
#[test]
fn pairing_path_result_round_trips() {
    let v = round_trips(PairingPathResult {
        path: "replays/20260926_101114.wowsreplay".into(),
    });
    assert_exact_keys(&v, &["path"]);
}

// ── overlay (client.ts: OverlayState / OverlayStatus) ───────────────────

/// `OverlayState` is serde-lowercase, not camelCase — the TS side spells
/// the union members "idle" | "searching" | ... exactly.
#[test]
fn overlay_state_serializes_lowercase() {
    assert_eq!(round_trips(OverlayState::Idle), "idle");
    assert_eq!(round_trips(OverlayState::Searching), "searching");
    assert_eq!(round_trips(OverlayState::Detected), "detected");
    assert_eq!(round_trips(OverlayState::Fallback), "fallback");
    assert_eq!(round_trips(OverlayState::Manual), "manual");
}

#[test]
fn overlay_status_nests_the_state_enum() {
    let v = round_trips(OverlayStatus {
        state: OverlayState::Detected,
        rows: Some(12),
        manual: false,
    });
    assert_eq!(v["state"], "detected");
    assert_eq!(v["rows"], 12);
    assert_eq!(v["manual"], false);
}

/// Wire-critical payload: exact key set (client.ts: OverlayStatus).
#[test]
fn overlay_status_pins_the_exact_wire_key_set() {
    let v = round_trips(OverlayStatus {
        state: OverlayState::Manual,
        rows: None,
        manual: true,
    });
    assert_exact_keys(&v, &["state", "rows", "manual"]);
}

// ── live arena + manual locate (client.ts: ArenaInfo / CaptureResult /
//    OverlayAnchor / Rect / ManualLocateContext / ManualLocateGuides)
//    ─────────────────────────────────────────────────────────

/// The live tempArenaInfo.json mirror of ReplayMeta (client.ts:
/// ArenaInfo). Wire-critical payload: exact key set, plus the nested
/// VehicleEntry's (the roster row the whole overlay joins against).
#[test]
fn arena_info_renames_match_group_date_time_and_map_name() {
    let arena = ArenaInfo {
        match_group: Some("ranked".into()),
        date_time: Some("20260926_202122".into()),
        map_name: Some("spaces/40_Okinawa".into()),
        scenario: Some("domination_tournament_3point".into()),
        event_type: Some("PCVO009_OP_02_02_s06_Atoll_MEDIUM_LVL".into()),
        bot_count: 3,
        scripted_unit_count: 0,
        vehicles: vec![VehicleEntry {
            id: 51_515_151,
            name: "arena-sentinel".into(),
            relation: 0,
            ship_id: 4_180_755_280_i64,
            ship_name: Some("Gearing".into()),
        }],
        raw: serde_json::json!({ "arenaSender": "sentinel" }),
    };
    let v = round_trips(arena);
    assert_exact_keys(
        &v,
        &[
            "matchGroup",
            "dateTime",
            "mapName",
            "scenario",
            "eventType",
            "botCount",
            "scriptedUnitCount",
            "vehicles",
            "raw",
        ],
    );
    let vehicle = &v["vehicles"][0];
    assert_exact_keys(vehicle, &["id", "name", "relation", "shipId", "shipName"]);
    assert_eq!(vehicle["shipId"], 4_180_755_280_i64);
}

/// `anchor` is `#[serde(default)]` WITHOUT `skip_serializing_if`: a
/// capture with no anchor ships `"anchor": null`, not a missing key —
/// the TS side types it optional-but-present. The nested OverlayAnchor
/// pins all eleven chip-alignment keys (client.ts: CaptureResult /
/// OverlayAnchor).
#[test]
fn capture_result_and_overlay_anchor_rename_every_multi_word_field() {
    let anchor = OverlayAnchor {
        game_rect: Rect {
            x: 1,
            y: 2,
            width: 1920,
            height: 1080,
        },
        overlay_rect: Rect {
            x: 3,
            y: 4,
            width: 800,
            height: 600,
        },
        roster_rect: Rect {
            x: 5,
            y: 6,
            width: 700,
            height: 500,
        },
        row_centers: vec![100, 140, 180],
        team_split: 0.5,
        table_detected: true,
        row_alive: Some(vec![true, false]),
        roster_mode: "inferred".into(),
    };
    let full = CaptureResult {
        image_base64: "aGVsbG8=".into(),
        roster_rect: Some(Rect {
            x: 11,
            y: 12,
            width: 640,
            height: 480,
        }),
        anchor: Some(anchor),
    };
    let v = round_trips(full);
    assert_exact_keys(&v, &["imageBase64", "rosterRect", "anchor"]);
    assert_exact_keys(
        &v["anchor"],
        &[
            "gameRect",
            "overlayRect",
            "rosterRect",
            "rowCenters",
            "teamSplit",
            "tableDetected",
            "rowAlive",
            "rosterMode",
        ],
    );

    let bare = CaptureResult {
        image_base64: String::new(),
        roster_rect: None,
        anchor: None,
    };
    let v = round_trips(bare);
    assert_exact_keys(&v, &["imageBase64", "rosterRect", "anchor"]);
    assert!(v["anchor"].is_null());
}

/// The picker's snap guides (client.ts: ManualLocateGuides) —
/// defaults keep absent keys parsing as empty.
#[test]
fn manual_locate_guides_renames_table_rect_row_lines_and_seam_x() {
    let v = round_trips(ManualLocateGuides {
        table_rect: Some(Rect {
            x: 21,
            y: 22,
            width: 420,
            height: 330,
        }),
        row_lines: vec![310, 350],
        seam_x: Some(430),
    });
    assert_exact_keys(&v, &["tableRect", "rowLines", "seamX"]);
}

/// Wire-critical payload: exact key set of the picker layer's
/// context (client.ts: ManualLocateContext).
#[test]
fn manual_locate_context_pins_the_exact_wire_key_set() {
    let ctx = ManualLocateContext {
        image_base64: Some("cGlja2Vy".into()),
        image_width: Some(1280),
        image_height: Some(720),
        phys_width: 2560,
        phys_height: 1440,
        captured_at_ms: Some(1_777_777_777_777),
        captured_game_rect: Some(Rect {
            x: 31,
            y: 32,
            width: 2560,
            height: 1440,
        }),
        guides: ManualLocateGuides {
            table_rect: Some(Rect {
                x: 33,
                y: 34,
                width: 510,
                height: 405,
            }),
            row_lines: vec![510, 550],
            seam_x: None,
        },
    };
    let v = round_trips(ctx);
    assert_exact_keys(
        &v,
        &[
            "imageBase64",
            "imageWidth",
            "imageHeight",
            "physWidth",
            "physHeight",
            "capturedAtMs",
            "capturedGameRect",
            "guides",
        ],
    );
    assert_eq!(v["physWidth"], 2560);
    assert!(v["guides"]["seamX"].is_null());
}

/// Single-word pixel tuple — camelCase is a no-op today; the attribute
/// still guards the rect against a future multi-word field (client.ts:
/// Rect).
#[test]
fn rect_keeps_the_four_pixel_keys() {
    let v = round_trips(Rect {
        x: 41,
        y: 42,
        width: 43,
        height: 44,
    });
    assert_exact_keys(&v, &["x", "y", "width", "height"]);
}

/// The sink-attribution event payload (client.ts: SinkAttribution):
/// pre-sink alive-row indices per side, camelCased.
#[test]
fn sink_attribution_renames_both_sides() {
    let v = round_trips(SinkAttribution {
        ally_rows: vec![2],
        enemy_rows: vec![],
    });
    assert_exact_keys(&v, &["allyRows", "enemyRows"]);
    assert_eq!(v["allyRows"][0], 2);
    assert!(v["enemyRows"].as_array().is_some_and(|a| a.is_empty()));
}

// ── replay stream (client.ts: ReplayStream — skip_serializing_if
//    cluster) ─────────────────────────────────────────────────────────────

/// The stream DTO omits every empty optional section: a minimal stream
/// serializes to `{"trajectories":[...]}` alone, and the TS side reads
/// the missing keys as absent (not null).
#[test]
fn replay_stream_omits_empty_sections() {
    let minimal = ReplayStream {
        trajectories: vec![EntityTrajectory {
            entity_id: 7,
            kind: None,
            samples: vec![PositionSample {
                time: 1.5,
                entity_id: 7,
                vehicle_id: 10513,
                x: 100.0,
                y: 0.0,
                z: -200.0,
                yaw: 1.25,
            }],
            death_time: None,
            hp_samples: Vec::new(),
            cap_samples: Vec::new(),
            cap_progress: Vec::new(),
            cruise_samples: Vec::new(),
        }],
        recorder_vehicle_id: None,
        shell_launches: Vec::new(),
        explosions: Vec::new(),
        torpedoes: Vec::new(),
        depth_charges: Vec::new(),
        plane_bombs: Vec::new(),
        torpedo_steers: Vec::new(),
        weapon_locks: Vec::new(),
        battle_results: None,
        version: None,
        map_name: None,
        camera: Vec::new(),
        net_stats: Vec::new(),
        leaves: std::collections::BTreeMap::new(),
        camera_modes: Vec::new(),
        diagnostics: DiagnosticCounts::default(),
        squadron_creates: Vec::new(),
        squadron_planes: Vec::new(),
        minimap_squadron_adds: Vec::new(),
        minimap_squadron_moves: Vec::new(),
        minimap_squadron_removes: Vec::new(),
        wards: Vec::new(),
        ward_removes: Vec::new(),
        shot_kills: Vec::new(),
        damage_stats: Vec::new(),
        chat_messages: Vec::new(),
        achievements: Vec::new(),
        arena_players: Vec::new(),
        weather_transitions: Vec::new(),
        weather_notifications: Vec::new(),
        ally_builds: Vec::new(),
        self_team: None,
        consumable_uses: Vec::new(),
        shield_damage_events: Vec::new(),
        shield_state_events: Vec::new(),
        shield_markers: Vec::new(),
        gun_overheats: Vec::new(),
        battle_tasks: Vec::new(),
        score_events: Vec::new(),
        team_win_score: None,
    };
    let v = round_trips(minimal);
    let obj = v.as_object().unwrap();
    assert_eq!(obj.len(), 1, "only trajectories survives: {v}");
    assert!(obj.contains_key("trajectories"));
    assert_eq!(obj["trajectories"][0]["samples"][0]["entityId"], 7);

    // Operation battle tasks: one full snapshot per event, camelCase keys;
    // the empty list is omitted from the minimal stream above, a populated
    // list rides `battleTasks` with the raw TaskType / value fields.
    let task = BattleTaskEvent {
        time: 36.244,
        index: 1,
        category: 2,
        id: "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME".into(),
        name: "SECONDARY_TASK_1_ESCORT_IN_TIME".into(),
        icon: "icon_task_move_to".into(),
        status: 3,
        task_type: 3,
        start_time: 6,
        current_value: 620,
        target_value: 0,
        target_value_achieved: 3,
        close_time: 0,
    };
    let v = round_trips(task.clone());
    assert_exact_keys(
        &v,
        &[
            "time",
            "index",
            "category",
            "id",
            "name",
            "icon",
            "status",
            "taskType",
            "startTime",
            "currentValue",
            "targetValue",
            "targetValueAchieved",
            "closeTime",
        ],
    );
    assert_eq!(v["taskType"], 3);
    assert_eq!(v["currentValue"], 620);
    assert_eq!(v["name"], "SECONDARY_TASK_1_ESCORT_IN_TIME");
    let with_tasks = ReplayStream {
        battle_tasks: vec![task],
        ..serde_json::from_value::<ReplayStream>(serde_json::json!({
            "trajectories": []
        }))
        .unwrap()
    };
    let v = round_trips(with_tasks);
    assert_eq!(
        v["battleTasks"][0]["id"],
        "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME"
    );
    assert_eq!(v["battleTasks"][0]["currentValue"], 620);

    // Battle score timeline: the event shape mirrors ScoreTimelineEvent
    // (time, teamId, score) and the stream carries scoreEvents/teamWinScore.
    let score = ScoreTimelineEvent {
        time: 30.532,
        team_id: 0,
        score: 302,
    };
    let v = round_trips(score);
    assert_exact_keys(&v, &["time", "teamId", "score"]);
    assert_eq!(v["teamId"], 0);
    assert_eq!(v["score"], 302);
    let with_scores = ReplayStream {
        score_events: vec![ScoreTimelineEvent {
            time: 0.0,
            team_id: 1,
            score: 300,
        }],
        team_win_score: Some(1000),
        ..serde_json::from_value::<ReplayStream>(serde_json::json!({
            "trajectories": []
        }))
        .unwrap()
    };
    let v = round_trips(with_scores);
    assert_eq!(v["scoreEvents"][0]["teamId"], 1);
    assert_eq!(v["scoreEvents"][0]["score"], 300);
    assert_eq!(v["teamWinScore"], 1000);
    assert!(v.get("score_events").is_none());
    assert!(v.get("team_win_score").is_none());

    // The live slim projection CARRIES the score timeline (the card's score
    // readout must survive the live→settled hand-off): from_full keeps both
    // fields, the wire stays camelCase, and an empty timeline stays omitted.
    let slim = LiveSelfStream::from_full(serde_json::from_value::<ReplayStream>(serde_json::json!({
        "trajectories": [],
        "scoreEvents": [{ "time": 30.5, "teamId": 1, "score": 300 }],
        "teamWinScore": 1000,
    })).unwrap());
    let v = round_trips(slim);
    assert_eq!(v["scoreEvents"][0]["teamId"], 1);
    assert_eq!(v["scoreEvents"][0]["score"], 300);
    assert_eq!(v["teamWinScore"], 1000);
    assert!(v.get("score_events").is_none());
    let slim_empty = LiveSelfStream::from_full(
        serde_json::from_value::<ReplayStream>(serde_json::json!({ "trajectories": [] })).unwrap(),
    );
    let v = round_trips(slim_empty);
    assert!(v.get("scoreEvents").is_none());
    assert!(v.get("teamWinScore").is_none());

    // The arena join serializes with camelCase keys and hides its own
    // empty optionals (playerId 0 / no avatar / not-self stay absent).
    let with_arena = ReplayStream {
        arena_players: vec![ArenaPlayer {
            entity_id: 7_561_151,
            team_id: 1,
            player_id: 601,
            ship_params_id: 4_076_255_216,
            max_health: 12_600,
            name: "langyo".into(),
            is_bot: false,
            avatar_id: Some(7_561_114),
            is_self: true,
            prebattle: 0,
        }],
        self_team: Some(1),
        consumable_uses: Vec::new(),
        shield_damage_events: Vec::new(),
        shield_state_events: Vec::new(),
        shield_markers: Vec::new(),
        gun_overheats: Vec::new(),
        ..serde_json::from_value::<ReplayStream>(serde_json::json!({
            "trajectories": []
        }))
        .unwrap()
    };
    let v = round_trips(with_arena);
    let obj = v.as_object().unwrap();
    assert_eq!(obj["selfTeam"], 1);
    let p = &obj["arenaPlayers"][0];
    assert_eq!(p["entityId"], 7_561_151);
    assert_eq!(p["teamId"], 1);
    assert_eq!(p["playerId"], 601);
    assert_eq!(p["shipParamsId"], 4_076_255_216u64);
    assert_eq!(p["maxHealth"], 12_600);
    assert_eq!(p["name"], "langyo");
    assert_eq!(p["avatarId"], 7_561_114);
    assert_eq!(p["isSelf"], true);
    assert!(!p.as_object().unwrap().contains_key("isBot"));

    // A populated stream keeps the renamed optional keys.
    let rich = ReplayStream {
        battle_results: Some(r#"{"personal":{"wins":1}}"#.into()),
        version: Some("0.14.5".into()),
        map_name: Some("40_Okinawa".into()),
        diagnostics: DiagnosticCounts {
            server_ticks: 5,
            ..Default::default()
        },
        ..serde_json::from_value::<ReplayStream>(serde_json::json!({
            "trajectories": []
        }))
        .unwrap()
    };
    let v = round_trips(rich);
    for key in [
        "trajectories",
        "battleResults",
        "version",
        "mapName",
        "diagnostics",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
}

/// `EntityKind` hides its unrecovered optional fields entirely (the TS
/// side types them as optional), and defaults creation_time to -1.
#[test]
fn entity_kind_skips_unrecovered_fields() {
    let bare = EntityKind {
        entity_type: 2,
        vehicle_id: 10513,
        initial_x: 1.0,
        initial_y: 2.0,
        initial_z: 3.0,
        creation_time: 10.0,
        ship_id: None,
        max_health: None,
        radius: None,
        control_point_index: None,
        initial_team: None,
        team_id: None,
    };
    let v = round_trips(bare);
    for key in [
        "entityType",
        "vehicleId",
        "initialX",
        "initialY",
        "initialZ",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    for absent in ["shipId", "radius", "controlPointIndex", "initialTeam"] {
        assert!(
            !v.as_object().unwrap().contains_key(absent),
            "{absent} leaked"
        );
    }

    let zone = EntityKind {
        entity_type: 14,
        radius: Some(45.0),
        control_point_index: Some(1),
        initial_team: Some(-1),
        ship_id: Some(4282948544),
        max_health: None,
        ..serde_json::from_value::<EntityKind>(serde_json::json!({
            "entityType": 14,
            "vehicleId": 10513,
            "initialX": 0.0,
            "initialY": 0.0,
            "initialZ": 0.0
        }))
        .unwrap()
    };
    let v = round_trips(zone);
    assert_eq!(v["radius"], 45.0);
    assert_eq!(v["controlPointIndex"], 1);
    assert_eq!(v["initialTeam"], -1);
    assert_eq!(v["shipId"], 4_282_948_544_i64);
    // creation_time defaulted to -1 (pre-replay start), not 0.
    assert_eq!(v["creationTime"], -1.0);
}

// ── stream DTOs not fully pinned by the replay_stream test above ────────

/// The trajectory DTO itself: the three vec streams + `deathTime`
/// appear ONLY when non-empty/Some (skip_serializing_if), while `kind`
/// (a plain Option) rides as null. PositionSample / HpSample key sets
/// pinned nested (client.ts: EntityTrajectory).
#[test]
fn entity_trajectory_emits_optional_streams_only_when_present() {
    let minimal = EntityTrajectory {
        entity_id: 51,
        kind: None,
        samples: Vec::new(),
        death_time: None,
        hp_samples: Vec::new(),
        cap_samples: Vec::new(),
        cap_progress: Vec::new(),
        cruise_samples: Vec::new(),
    };
    let v = round_trips(minimal);
    assert_exact_keys(&v, &["entityId", "kind", "samples"]);
    assert!(v["kind"].is_null());

    let full = EntityTrajectory {
        entity_id: 52,
        kind: Some(EntityKind {
            entity_type: 4,
            vehicle_id: 7770,
            initial_x: 4.0,
            initial_y: 5.0,
            initial_z: 6.0,
            creation_time: 7.0,
            ship_id: None,
            max_health: None,
            radius: None,
            control_point_index: None,
            initial_team: None,
            team_id: None,
        }),
        samples: vec![PositionSample {
            time: 8.5,
            entity_id: 52,
            vehicle_id: 10513,
            x: 100.5,
            y: 0.5,
            z: -200.5,
            yaw: 2.5,
        }],
        death_time: Some(610.5),
        hp_samples: vec![HpSample {
            time: 9.5,
            value: 61_238,
        }],
        cap_samples: vec![HpSample {
            time: 10.5,
            value: 2,
        }],
        cap_progress: vec![HpSample {
            time: 11.5,
            value: 1,
        }],
        cruise_samples: Vec::new(),
    };
    let v = round_trips(full);
    assert_exact_keys(
        &v,
        &[
            "entityId",
            "kind",
            "samples",
            "deathTime",
            "hpSamples",
            "capSamples",
            "capProgress",
        ],
    );
    assert_eq!(v["deathTime"], 610.5);
    assert_exact_keys(
        &v["samples"][0],
        &["time", "entityId", "vehicleId", "x", "y", "z", "yaw"],
    );
    assert_exact_keys(&v["hpSamples"][0], &["time", "value"]);
}

/// Terminal ballistics (client.ts: ExplosionEvent / ShellLaunchEvent).
#[test]
fn explosion_and_shell_launch_events_rename_ids_and_targets() {
    let v = round_trips(ExplosionEvent {
        time: 61.5,
        x: 1.5,
        y: 2.5,
        z: 3.5,
        params_id: 425_001,
    });
    assert_exact_keys(&v, &["time", "x", "y", "z", "paramsId"]);

    let v = round_trips(ShellLaunchEvent {
        time: 62.5,
        owner_id: 63,
        params_id: 425_002,
        salvo_id: 64,
        shot_id: 65,
        x: 4.5,
        y: 5.5,
        z: 6.5,
        target_x: 7.5,
        target_y: 8.5,
        target_z: 9.5,
        server_time_left: 10.5,
        speed: 780.5,
        gun_barrel_id: 66,
    });
    assert_exact_keys(
        &v,
        &[
            "time",
            "ownerId",
            "paramsId",
            "salvoId",
            "shotId",
            "x",
            "y",
            "z",
            "targetX",
            "targetY",
            "targetZ",
            "serverTimeLeft",
            "speed",
            "gunBarrelId",
        ],
    );
}

/// Torpedo launches + homing updates (client.ts: TorpedoLaunch /
/// TorpedoSteer).
#[test]
fn torpedo_events_rename_direction_and_target_fields() {
    let v = round_trips(TorpedoLaunch {
        time: 71.5,
        owner_id: 72,
        params_id: 425_003,
        salvo_id: 73,
        shot_id: 74,
        x: 1.25,
        y: 2.25,
        z: 3.25,
        dir_x: 4.25,
        dir_y: 5.25,
        dir_z: 6.25,
        armed: true,
    });
    assert_exact_keys(
        &v,
        &[
            "time", "ownerId", "paramsId", "salvoId", "shotId", "x", "y", "z", "dirX", "dirY",
            "dirZ", "armed",
        ],
    );

    let v = round_trips(TorpedoSteer {
        time: 81.5,
        owner_id: 82,
        shot_id: 83,
        x: 1.75,
        y: 2.75,
        z: 3.75,
        target_yaw: 4.75,
    });
    assert_exact_keys(
        &v,
        &["time", "ownerId", "shotId", "x", "y", "z", "targetYaw"],
    );
}

/// Depth charges (E29) mirror the torpedo launch field set: same camelCase
/// keys, the ReplayStream list parses a populated payload, and a payload
/// WITHOUT the field deserializes to an empty Vec via the serde default
/// (older shells never carried the key).
#[test]
fn depth_charge_launches_round_trip_and_default_when_absent() {
    let v = round_trips(DepthChargeLaunch {
        time: 38.5,
        owner_id: 72,
        params_id: 4_158_636_752,
        salvo_id: 73,
        shot_id: 74,
        x: 1.25,
        y: 2.25,
        z: 3.25,
        dir_x: 4.25,
        dir_y: 5.25,
        dir_z: 6.25,
        armed: true,
    });
    assert_exact_keys(
        &v,
        &[
            "time", "ownerId", "paramsId", "salvoId", "shotId", "x", "y", "z", "dirX", "dirY",
            "dirZ", "armed",
        ],
    );

    // The stream list parses and re-serializes camelCase when populated.
    let rich: ReplayStream = serde_json::from_value(serde_json::json!({
        "trajectories": [],
        "depthCharges": [{
            "time": 38.5,
            "ownerId": 72,
            "paramsId": 4_158_636_752u64,
            "salvoId": 73,
            "shotId": 74,
            "x": 1.25,
            "y": 2.25,
            "z": 3.25,
            "dirX": 4.25,
            "dirY": 5.25,
            "dirZ": 6.25,
            "armed": true,
        }],
    }))
    .expect("camelCase depthCharges payload parses");
    assert_eq!(rich.depth_charges.len(), 1);
    assert_eq!(rich.depth_charges[0].owner_id, 72);
    assert_eq!(rich.depth_charges[0].shot_id, 74);
    assert!(rich.depth_charges[0].armed);
    let v = round_trips(rich);
    assert_eq!(v["depthCharges"][0]["ownerId"], 72);
    assert_eq!(v["depthCharges"][0]["dirZ"], 6.25);

    // A payload without the field yields an empty Vec (serde default), and
    // the empty list stays omitted on the wire (skip_serializing_if).
    let legacy: ReplayStream = serde_json::from_value(serde_json::json!({
        "trajectories": []
    }))
    .expect("payload without depthCharges parses");
    assert!(legacy.depth_charges.is_empty());
    let v = round_trips(legacy);
    assert!(
        !v.as_object().unwrap().contains_key("depthCharges"),
        "empty depth charges stay omitted: {v}"
    );
}

/// Plane bombs (E29) mirror the depth-charge launch shape at pack
/// granularity: camelCase keys, a populated ReplayStream list parses with
/// its nested impacts, and a payload WITHOUT the field deserializes to an
/// empty Vec via the serde default (older shells never carried the key).
#[test]
fn plane_bomb_launches_round_trip_and_default_when_absent() {
    let v = round_trips(PlaneBombLaunch {
        time: 120.5,
        bomb_params_id: 4_158_636_752,
        squadron_id: 631_854,
        x: 10.25,
        y: 25.5,
        z: -1024.75,
        fall_time: 6.5,
        time_left: 3.25,
        impacts: vec![PlaneBombImpact {
            shot_id: 74,
            x: 12.5,
            y: 0.0,
            z: -1020.25,
            plane_index: 2,
        }],
    });
    assert_exact_keys(
        &v,
        &[
            "time",
            "bombParamsId",
            "squadronId",
            "x",
            "y",
            "z",
            "fallTime",
            "timeLeft",
            "impacts",
        ],
    );
    assert_exact_keys(&v["impacts"][0], &["shotId", "x", "y", "z", "planeIndex"]);

    // The stream list parses and re-serializes camelCase when populated.
    let rich: ReplayStream = serde_json::from_value(serde_json::json!({
        "trajectories": [],
        "planeBombs": [{
            "time": 120.5,
            "bombParamsId": 4_158_636_752u64,
            "squadronId": 631_854,
            "x": 10.25,
            "y": 25.5,
            "z": -1024.75,
            "fallTime": 6.5,
            "timeLeft": 3.25,
            "impacts": [{
                "shotId": 74,
                "x": 12.5,
                "y": 0.0,
                "z": -1020.25,
                "planeIndex": 2,
            }],
        }],
    }))
    .expect("camelCase planeBombs payload parses");
    assert_eq!(rich.plane_bombs.len(), 1);
    assert_eq!(rich.plane_bombs[0].squadron_id, 631_854);
    assert_eq!(rich.plane_bombs[0].bomb_params_id, 4_158_636_752);
    assert_eq!(rich.plane_bombs[0].impacts.len(), 1);
    assert_eq!(rich.plane_bombs[0].impacts[0].shot_id, 74);
    assert_eq!(rich.plane_bombs[0].impacts[0].plane_index, 2);
    let v = round_trips(rich);
    assert_eq!(v["planeBombs"][0]["squadronId"], 631_854);
    assert_eq!(v["planeBombs"][0]["fallTime"], 6.5);
    assert_eq!(v["planeBombs"][0]["impacts"][0]["shotId"], 74);

    // A payload without the field yields an empty Vec (serde default), and
    // the empty list stays omitted on the wire (skip_serializing_if).
    let legacy: ReplayStream = serde_json::from_value(serde_json::json!({
        "trajectories": []
    }))
    .expect("payload without planeBombs parses");
    assert!(legacy.plane_bombs.is_empty());
    let v = round_trips(legacy);
    assert!(
        !v.as_object().unwrap().contains_key("planeBombs"),
        "empty plane bombs stay omitted: {v}"
    );
}

/// Minimap squadron markers + fighter-patrol wards (client.ts:
/// MinimapSquadron* / WardEvent / WardRemoveEvent).
#[test]
fn minimap_squadron_and_ward_events_rename_composite_ids() {
    let v = round_trips(MinimapSquadronAdd {
        time: 91.5,
        plane_id: 92,
        owner_id: 93,
        team_id: 1,
        params_id: 425_004,
        x: 1.5,
        z: 2.5,
    });
    assert_exact_keys(
        &v,
        &["time", "planeId", "ownerId", "teamId", "paramsId", "x", "z"],
    );

    let v = round_trips(MinimapSquadronMove {
        time: 94.5,
        plane_id: 95,
        x: 3.5,
        z: 4.5,
    });
    assert_exact_keys(&v, &["time", "planeId", "x", "z"]);

    let v = round_trips(MinimapSquadronRemove {
        time: 96.5,
        plane_id: 97,
    });
    assert_exact_keys(&v, &["time", "planeId"]);

    let v = round_trips(WardEvent {
        time: 98.5,
        squadron_id: 99,
        owner_id: 100,
        team_id: 0,
        x: 5.5,
        y: 6.5,
        z: 7.5,
        radius: 250.5,
        ward_type: 2,
    });
    assert_exact_keys(
        &v,
        &[
            "time",
            "squadronId",
            "ownerId",
            "teamId",
            "x",
            "y",
            "z",
            "radius",
            "wardType",
        ],
    );

    let v = round_trips(WardRemoveEvent {
        time: 101.5,
        plane_id: 102,
    });
    assert_exact_keys(&v, &["time", "planeId"]);
}

/// Projectile kills + server-authoritative damage ticks (client.ts:
/// ShotKillEvent / DamageStatSample).
#[test]
fn shot_kill_and_damage_stat_events_rename_ids_and_totals() {
    let v = round_trips(ShotKillEvent {
        time: 111.5,
        owner_id: 112,
        hit_type: 3,
        shot_id: 113,
        x: 1.5,
        y: 2.5,
        z: 3.5,
    });
    assert_exact_keys(&v, &["time", "ownerId", "hitType", "shotId", "x", "y", "z"]);

    let v = round_trips(DamageStatSample {
        time: 121.5,
        weapon: 17,
        category: 0,
        count: 114,
        total: 115_000.5,
    });
    assert_exact_keys(&v, &["time", "weapon", "category", "count", "total"]);
}

/// Recorder lock / camera / netstat timelines (client.ts:
/// WeaponLockEvent / CameraSample / NetStatsSample).
#[test]
fn weapon_lock_camera_and_net_stats_samples_rename_multi_word_fields() {
    let v = round_trips(WeaponLockEvent {
        time: 131.5,
        weapon_type: 132,
        lock_type: 2,
        target_id: 133,
    });
    assert_exact_keys(&v, &["time", "weaponType", "lockType", "targetId"]);

    let v = round_trips(CameraSample {
        time: 141.5,
        rot_x: 0.25,
        rot_y: 0.5,
        rot_z: 0.75,
        rot_w: 1.0,
        x: 8.5,
        y: 9.5,
        z: 10.5,
        fov: 1.25,
    });
    assert_exact_keys(
        &v,
        &["time", "rotX", "rotY", "rotZ", "rotW", "x", "y", "z", "fov"],
    );

    let v = round_trips(NetStatsSample {
        time: 151.5,
        fps: 60,
        ping: 116,
        is_lagging: true,
    });
    assert_exact_keys(&v, &["time", "fps", "ping", "isLagging"]);
}

/// Aircraft squadron spawns + per-plane waypoints (client.ts:
/// SquadronCreate / SquadronPlane).
#[test]
fn squadron_events_rename_plane_id_and_formation_index() {
    let v = round_trips(SquadronCreate {
        time: 161.5,
        plane_id: 162,
        params_id: 425_005,
        total_num_planes: 10,
        num_planes: 6,
        x: 1.5,
        y: 300.5,
        z: 2.5,
    });
    assert_exact_keys(
        &v,
        &[
            "time",
            "planeId",
            "paramsId",
            "totalNumPlanes",
            "numPlanes",
            "x",
            "y",
            "z",
        ],
    );

    let v = round_trips(SquadronPlane {
        time: 171.5,
        plane_id: 172,
        index: 3,
        x: 3.5,
        y: 301.5,
        z: 4.5,
        yaw: 5.5,
        pitch: -12,
    });
    assert_exact_keys(
        &v,
        &["time", "planeId", "index", "x", "y", "z", "yaw", "pitch"],
    );
}

// ── E27: the receive_squadronPlanesHealth u64 unpack (ported verbatim from
// scripts/experiments/sq_planes_health_unpack.rs — packed-crack's
// dependency-free solver; fixtures are real capture values. The public API
// here is the two-arg plane_health_band(packed, index), so the original
// single-digit calls in unknown_digit_is_none ride single-digit packed
// values instead — same semantics, same fixtures.) ──────────────────────────

/// 8590780220 t=30.78 — 10 healthy planes (paramsId 4076830416, hp 1.0):
/// ten octal ones, the wire's repeating-0x249 signature.
#[test]
fn ten_full_planes() {
    assert_eq!(
        unpack_squadron_planes_health(0x0000_0000_0924_9249),
        vec![Some(PlaneHealthBand::Full); 10]
    );
}

/// 8590780220 melt: each death drops the top digit, damage re-appears on
/// the new top plane (t=109.10 → 114.38, planeDeath[5] at 114.38).
#[test]
fn damage_walks_then_death_drops_top() {
    assert_eq!(
        unpack_squadron_planes_health(0x0000_0000_0001_1249), // t=109.10
        vec![
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Damaged)
        ]
    );
    assert_eq!(
        unpack_squadron_planes_health(0x0000_0000_0002_1249), // t=112.79
        vec![
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Critical)
        ]
    );
    assert_eq!(
        unpack_squadron_planes_health(0x0000_0000_0000_1249), // t=114.38
        vec![Some(PlaneHealthBand::Full); 5]
    );
}

/// 8590780230 t=104.49 — the mystery post-planeDeath sample: 12 planes
/// with plane 11 at HP 0.7456 (float 0.9788 × 12 − 11): a plain damaged
/// band, no post-death anomaly (the 104.09 planeDeath was another
/// squadron entirely).
#[test]
fn twelve_planes_one_damaged() {
    assert_eq!(
        unpack_squadron_planes_health(0x4_4924_9249),
        [
            vec![Some(PlaneHealthBand::Full); 11],
            vec![Some(PlaneHealthBand::Damaged)]
        ]
        .concat()
    );
}

/// 4410932258630 t=980.35 — three planes damaged at once (slots 0/2/4),
/// slot 5 critical: multiple simultaneous non-full bands.
#[test]
fn multiple_damaged_planes() {
    assert_eq!(
        unpack_squadron_planes_health(0x2_228a),
        vec![
            Some(PlaneHealthBand::Damaged),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Damaged),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Damaged),
            Some(PlaneHealthBand::Critical)
        ]
    );
}

/// Single-plane patrol fighter 214749210410 t=104.09: a healthy lone
/// plane is [Full] — digit 1 is the FULL band, not "1 HP left".
#[test]
fn single_plane_full() {
    assert_eq!(
        unpack_squadron_planes_health(0x1),
        vec![Some(PlaneHealthBand::Full)]
    );
}

/// 2-plane catapult fighter 42950518588 t=42.37 (hp 1.0): the lead's
/// "single-plane" squadron is actually a pair.
#[test]
fn two_plane_catapult_fighter() {
    assert_eq!(
        unpack_squadron_planes_health(0x9),
        vec![Some(PlaneHealthBand::Full), Some(PlaneHealthBand::Full)]
    );
}

/// Partial-hangar launch 1108102407996 (6 of 10 flying): mid-melt state
/// t=372.96 = [critical, damaged, damaged] (hp 0.1868 × 6 = 1.12 =
/// 0.2 + 0.46 + 0.46, band-consistent).
#[test]
fn partial_launch_melt() {
    assert_eq!(
        unpack_squadron_planes_health(0x94),
        vec![
            Some(PlaneHealthBand::Critical),
            Some(PlaneHealthBand::Damaged),
            Some(PlaneHealthBand::Damaged)
        ]
    );
}

/// Heal tug-of-war 2207614035772 t=683.92 vs 684.23: the same plane
/// flips Damaged↔Full across the 3/4 threshold while its heal consumable
/// fights continuous AA (float 0.7808 vs 0.7689 × 10).
#[test]
fn heal_flips_band_back() {
    assert_eq!(
        unpack_squadron_planes_health(0x44_9249), // t=683.92
        vec![
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Full),
            Some(PlaneHealthBand::Damaged)
        ]
    );
    assert_eq!(
        unpack_squadron_planes_health(0x24_9249), // t=684.23
        vec![Some(PlaneHealthBand::Full); 8]
    );
}

/// Unknown digits surface as None instead of a guessed band: digit 3 and
/// digit 7 never occur on real captures, an index at/beyond the flying
/// count is absent data, and the empty packed value has no plane 0.
#[test]
fn unknown_digit_is_none() {
    assert_eq!(plane_health_band(0x3, 0), None); // digit 3
    assert_eq!(plane_health_band(0x7, 0), None); // digit 7
    assert_eq!(plane_health_band(0x1, 1), None); // index beyond the count
    assert_eq!(plane_health_band(0x1, 0), Some(PlaneHealthBand::Full));
    assert_eq!(plane_health_band(0, 0), None); // empty squadron
    assert_eq!(
        unpack_squadron_planes_health(0x3),
        vec![Option::<PlaneHealthBand>::None]
    );
}

/// Empty squadron (0 = no flying planes, e.g. post-deactivation).
#[test]
fn empty_squadron() {
    assert!(unpack_squadron_planes_health(0).is_empty());
    assert!(squadron_planes_health_digits(0).is_empty());
}

/// Round-trip over every corpus-shaped fixture.
#[test]
fn pack_round_trip() {
    let fixtures = [
        0x0u64,
        0x1,
        0x9,
        0x249,
        0x1249,
        0x11249,
        0x21249,
        0x4249,
        0x9249,
        0x249_249,
        0x0924_9249,
        0x0004_4924_9249,
        0x0004_4924_9289,
        0x94,
        0x2_228a,
        0x0002_4924_9249, // 12 full planes
    ];
    for &f in &fixtures {
        let bands: Vec<PlaneHealthBand> = unpack_squadron_planes_health(f)
            .into_iter()
            .map(|b| b.expect("corpus fixture uses only known digits"))
            .collect();
        assert_eq!(pack_squadron_planes_health(&bands), f, "fixture {f:x}");
    }
    // 21 planes (63 bits) still pack; that is the capacity ceiling.
    let max_bands = vec![PlaneHealthBand::Full; MAX_SQUADRON_PLANES];
    assert_eq!(pack_squadron_planes_health(&max_bands).count_ones(), 21);
}

/// The band enum rides the IPC wire camelCase (the module's serde contract).
#[test]
fn plane_health_band_renames_variants() {
    assert_eq!(
        round_trips(PlaneHealthBand::Full),
        serde_json::json!("full")
    );
    assert_eq!(
        round_trips(PlaneHealthBand::Damaged),
        serde_json::json!("damaged")
    );
    assert_eq!(
        round_trips(PlaneHealthBand::Critical),
        serde_json::json!("critical")
    );
}

/// E27d branch tables — WG side: every empirically fingerprinted id (E27b,
/// five 14.5 CV captures) maps, everything else passes through raw.
#[test]
fn squadron_consumable_type_wg_maps_fingerprinted_ids() {
    assert_eq!(
        squadron_consumable_type_wg(20),
        SquadronConsumableType::HealForsage
    );
    assert_eq!(
        squadron_consumable_type_wg(21),
        SquadronConsumableType::PlaneTacticalFighters
    );
    assert_eq!(
        squadron_consumable_type_wg(22),
        SquadronConsumableType::FireExtinguishing
    );
    assert_eq!(
        squadron_consumable_type_wg(42),
        SquadronConsumableType::PlaneSmokeGenerator
    );
    // Unknown passthrough keeps the raw byte verbatim (lossless honesty):
    // 23 is a Lesta-only id, 20's neighbours were never observed on WG.
    assert_eq!(
        squadron_consumable_type_wg(23),
        SquadronConsumableType::Unknown(23)
    );
    assert_eq!(
        squadron_consumable_type_wg(0),
        SquadronConsumableType::Unknown(0)
    );
    assert_eq!(
        squadron_consumable_type_wg(57),
        SquadronConsumableType::Unknown(57)
    );
    assert_eq!(
        squadron_consumable_type_wg(255),
        SquadronConsumableType::Unknown(255)
    );
}

/// E27d branch tables — Lesta side: the battle.xml CONSUMABLE_TYPES enum
/// (E27c; authoritative for the branch, replay-unvalidated). 22 → fighters
/// is the PROVISIONAL CALL_FIGHTERS pairing; 23 is the WG-forbidden byte
/// that proves the fork (RegenerateHealth here, Unknown above).
#[test]
fn squadron_consumable_type_lesta_maps_battle_xml_enum() {
    assert_eq!(
        squadron_consumable_type_lesta(21),
        SquadronConsumableType::HealForsage
    );
    assert_eq!(
        squadron_consumable_type_lesta(22),
        SquadronConsumableType::PlaneTacticalFighters
    );
    assert_eq!(
        squadron_consumable_type_lesta(23),
        SquadronConsumableType::RegenerateHealth
    );
    assert_eq!(
        squadron_consumable_type_lesta(42),
        SquadronConsumableType::PlaneSmokeGenerator
    );
    // Unknown passthrough: 20 is the WG-only forsage id, absent from the
    // Lesta enum; anything unlisted stays raw.
    assert_eq!(
        squadron_consumable_type_lesta(20),
        SquadronConsumableType::Unknown(20)
    );
    assert_eq!(
        squadron_consumable_type_lesta(1),
        SquadronConsumableType::Unknown(1)
    );
    assert_eq!(
        squadron_consumable_type_lesta(99),
        SquadronConsumableType::Unknown(99)
    );
}

/// The semantic enum rides the IPC wire camelCase: named variants as
/// strings, the unknown variant as a {`"unknown"`: raw} object — the shape
/// the webui union type (replay.ts SquadronConsumableType) mirrors.
#[test]
fn squadron_consumable_type_renames_variants() {
    assert_eq!(
        round_trips(SquadronConsumableType::HealForsage),
        serde_json::json!("healForsage")
    );
    assert_eq!(
        round_trips(SquadronConsumableType::PlaneTacticalFighters),
        serde_json::json!("planeTacticalFighters")
    );
    assert_eq!(
        round_trips(SquadronConsumableType::FireExtinguishing),
        serde_json::json!("fireExtinguishing")
    );
    assert_eq!(
        round_trips(SquadronConsumableType::PlaneSmokeGenerator),
        serde_json::json!("planeSmokeGenerator")
    );
    assert_eq!(
        round_trips(SquadronConsumableType::RegenerateHealth),
        serde_json::json!("regenerateHealth")
    );
    assert_eq!(
        round_trips(SquadronConsumableType::Unknown(57)),
        serde_json::json!({"unknown": 57})
    );
}

/// The consumable event keeps the raw byte AND gains the normalized
/// semantic field (E27d): exact key set pinned so the TS mirror cannot
/// drift, and a pre-E27d payload (no `semantic`) deserializes to
/// `Unknown(0)` instead of failing.
#[test]
fn squadron_consumable_event_carries_raw_and_semantic() {
    let v = round_trips(SquadronConsumableEvent {
        time: 70.0,
        plane_id: 631874 | (4 << 32),
        consumable_type: 21,
        semantic: squadron_consumable_type_wg(21),
        kind: SquadronConsumableKind::Used,
    });
    assert_exact_keys(
        &v,
        &["time", "planeId", "consumableType", "semantic", "kind"],
    );
    assert_eq!(v["consumableType"], 21);
    assert_eq!(v["semantic"], "planeTacticalFighters");

    // Pre-E27d payload: `semantic` defaults to Unknown(0), never errors.
    let legacy: SquadronConsumableEvent = serde_json::from_value(serde_json::json!({
        "time": 88.5,
        "planeId": 99,
        "consumableType": 42,
        "kind": "stopWorking"
    }))
    .expect("legacy payload parses");
    assert_eq!(legacy.semantic, SquadronConsumableType::Unknown(0));
}

/// Battle chat + achievements (client.ts: ChatEvent / AchievementEvent).
#[test]
fn chat_and_achievement_events_rename_player_and_achievement_ids() {
    let v = round_trips(ChatEvent {
        time: 181.5,
        player_id: 117,
        namespace: "battle_team".into(),
        message: "chat-sentinel".into(),
    });
    assert_exact_keys(&v, &["time", "playerId", "namespace", "message"]);

    let v = round_trips(AchievementEvent {
        time: 191.5,
        player_id: 118,
        achievement_id: 425_006,
    });
    assert_exact_keys(&v, &["time", "playerId", "achievementId"]);
}

/// The diagnostics block rides `ReplayStream` only when non-default;
/// every counter is multi-word (client.ts: DiagnosticCounts).
#[test]
fn diagnostic_counts_renames_every_counter() {
    let v = round_trips(DiagnosticCounts {
        server_ticks: 201,
        server_timestamps: 202,
        init_flags: 203,
        init_markers: 204,
        base_player_creates: 205,
        create_stubs: 206,
        entity_controls: 207,
        entity_enters: 208,
        camera_modes: 209,
        camera_freelooks: 210,
        sub_controllers: 211,
        cruise_states: 212,
        shot_trackings: 213,
        gun_markers: 214,
        builds_decoded: 215,
        builds_skipped: 216,
    });
    assert_exact_keys(
        &v,
        &[
            "serverTicks",
            "serverTimestamps",
            "initFlags",
            "initMarkers",
            "basePlayerCreates",
            "createStubs",
            "entityControls",
            "entityEnters",
            "cameraModes",
            "cameraFreelooks",
            "subControllers",
            "cruiseStates",
            "shotTrackings",
            "gunMarkers",
            "buildsDecoded",
            "buildsSkipped",
        ],
    );
}

// ── ship encyclopedia (client.ts: ShipInfo) ─────────────────────────────

/// `ShipInfo::type_` carries the file's ONLY explicit field rename —
/// the TS side reads `type` (a reserved word it can't spell otherwise).
#[test]
fn ship_info_renames_the_type_field() {
    let ship = ShipInfo {
        ship_id: 4282948544,
        name: "Montana".into(),
        tier: 10,
        type_: "Battleship".into(),
        nation: "usa".into(),
        is_premium: false,
        is_special: false,
        description: "One of the most powerful battleships".into(),
        game_version: "0.11.4".into(),
        default_profile: serde_json::json!({ "hull": { "health": 96300 } }),
        images: ShipImages {
            small: "s.png".into(),
            medium: "m.png".into(),
            large: "l.png".into(),
            contour: "c.png".into(),
        },
    };
    let v = round_trips(ship);
    for key in [
        "shipId",
        "type",
        "isPremium",
        "isSpecial",
        "gameVersion",
        "defaultProfile",
        "images",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    assert_eq!(v["type"], "Battleship");
    assert!(!v.as_object().unwrap().contains_key("type_"));
}

// ── snapshots (client.ts: StatsSnapshot) ────────────────────────────────

#[test]
fn stats_snapshot_renames_game_version_and_avg_damage() {
    let v = round_trips(StatsSnapshot {
        timestamp: 1_700_000_000,
        game_version: "0.11.4".into(),
        battles: 1234,
        wins: 617,
        winrate: 50.0,
        avg_damage: 61_238.5,
        pr: Some(1500),
    });
    for key in [
        "timestamp",
        "gameVersion",
        "battles",
        "wins",
        "winrate",
        "avgDamage",
        "pr",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    assert_eq!(v["gameVersion"], "0.11.4");
}

// ── encyclopedia + per-ship stats + trends (client.ts: GameVersionInfo /
//    ShipImages / PlayerShipStats / ShipModeStats / ShipServerStats /
//    ShipCareerTotals / ShipModeCareerRow / ShipStatsHistoryPoint /
//    Trend* / PatchNote) ──────────────────────────────────────────────────

#[test]
fn game_version_info_renames_game_version_and_ships_total() {
    let v = round_trips(GameVersionInfo {
        game_version: "0.14.5".into(),
        ships_total: 615,
        timestamp: 1_777_777_779,
    });
    assert_exact_keys(&v, &["gameVersion", "shipsTotal", "timestamp"]);
}

/// The four WG CDN size keys — single words today, pinned so a fifth
/// size can't appear without the TS mirror learning it (client.ts:
/// ShipImages).
#[test]
fn ship_images_keeps_the_four_size_keys() {
    let v = round_trips(ShipImages {
        small: "img-small.png".into(),
        medium: "img-medium.png".into(),
        large: "img-large.png".into(),
        contour: "img-contour.png".into(),
    });
    assert_exact_keys(&v, &["small", "medium", "large", "contour"]);
}

/// Per-ship table row + its mode breakdown. The breakdown's five mode
/// keys are always present (defaults don't skip): an unplayed mode
/// rides as null, not as a missing key (client.ts: PlayerShipStats /
/// ShipModeStats / ShipModeBreakdown).
#[test]
fn player_ship_stats_renames_damage_survival_and_mode_fields() {
    let stats = PlayerShipStats {
        ship_id: 4_180_755_280_i64,
        name: "Gearing".into(),
        battles: 221,
        wins: 122,
        damage_caused: 9_876_543,
        frags: 231,
        survived_battles: 124,
        winrate: 55.25,
        avg_damage: 44_777.5,
        last_battle_time: 1_777_777_780,
        pr: Some(2_450),
        avg_xp: Some(1_515.5),
        modes: Some(ShipModeBreakdown {
            solo: Some(ShipModeStats {
                battles: 222,
                wins: 123,
                damage_caused: 9_876_544,
                frags: 232,
                survived_battles: 125,
                winrate: 55.5,
                avg_damage: 44_778.5,
            }),
            div2: None,
            div3: None,
            coop: None,
            ranked: None,
        }),
    };
    let v = round_trips(stats);
    assert_exact_keys(
        &v,
        &[
            "shipId",
            "name",
            "battles",
            "wins",
            "damageCaused",
            "frags",
            "survivedBattles",
            "winrate",
            "avgDamage",
            "lastBattleTime",
            "pr",
            "avgXp",
            "modes",
        ],
    );
    assert_exact_keys(&v["modes"], &["solo", "div2", "div3", "coop", "ranked"]);
    assert!(v["modes"]["div2"].is_null());
    assert_exact_keys(
        &v["modes"]["solo"],
        &[
            "battles",
            "wins",
            "damageCaused",
            "frags",
            "survivedBattles",
            "winrate",
            "avgDamage",
        ],
    );
}

/// The ship-history file format (ship-history/<realm>_<accountId>.json
/// points — client.ts: ShipCareerTotals / ShipStatsHistoryPoint).
#[test]
fn ship_career_totals_and_history_point_rename_totals() {
    let v = round_trips(ShipCareerTotals {
        ship_id: 4_279_574_672_i64,
        battles: 241,
        wins: 124,
        damage_caused: 8_765_432,
        frags: 242,
        survived_battles: 125,
        last_battle_time: 1_777_777_781,
    });
    assert_exact_keys(
        &v,
        &[
            "shipId",
            "battles",
            "wins",
            "damageCaused",
            "frags",
            "survivedBattles",
            "lastBattleTime",
        ],
    );

    let v = round_trips(ShipStatsHistoryPoint {
        timestamp: 1_777_777_782,
        ships: Vec::new(),
    });
    assert_exact_keys(&v, &["timestamp", "ships"]);
}

/// The lean mode read's answer (`lookup_player_ship_mode_stats` — the
/// post-battle kudos baseline; api/modules/stats.ts: ShipModeCareerRow).
/// The webui looks its one ship up by `shipId` and reads `damageCaused` /
/// `frags`, so a snake_case wire would answer every battle with "no row".
#[test]
fn ship_mode_career_row_renames_ship_id_and_damage_caused() {
    let v = round_trips(ShipModeCareerRow {
        ship_id: 4_279_574_672_i64,
        battles: 241,
        damage_caused: 8_765_432,
        frags: 242,
        wins: 128,
    });
    assert_exact_keys(&v, &["shipId", "battles", "damageCaused", "frags", "wins"]);
    assert_eq!(v["shipId"], 4_279_574_672_i64);
    assert_eq!(v["damageCaused"], 8_765_432);
    assert_eq!(v["wins"], 128);
    // The snake_case spelling is not this wire: under it the two renamed
    // fields are missing altogether, not merely misnamed.
    let snake = serde_json::json!({ "ship_id": 1, "battles": 2, "damage_caused": 3, "frags": 4, "wins": 5 });
    serde_json::from_value::<ShipModeCareerRow>(snake)
        .expect_err("snake_case keys leave the camelCase fields unfilled");
}

#[test]
fn trend_bucket_renames_winrate_extremes_and_snapshot_count() {
    let v = round_trips(TrendBucket {
        version: "0.14.5".into(),
        start_time: 1_777_777_783,
        end_time: 1_777_777_784,
        snapshot_count: 251,
        battle_delta: 252,
        winrate_avg: 52.25,
        winrate_min: 48.5,
        winrate_max: 55.75,
        avg_damage: 88_888.5,
        pr_avg: Some(2_551),
    });
    assert_exact_keys(
        &v,
        &[
            "version",
            "startTime",
            "endTime",
            "snapshotCount",
            "battleDelta",
            "winrateAvg",
            "winrateMin",
            "winrateMax",
            "avgDamage",
            "prAvg",
        ],
    );
}

/// Career trend + its hand-maintained patch annotations (client.ts:
/// TrendResult / PatchNote).
#[test]
fn trend_result_and_patch_note_rename_ids_and_dates() {
    let v = round_trips(TrendResult {
        account_id: 525_252_525,
        realm: "na".into(),
        buckets: Vec::new(),
        patches: vec![PatchNote {
            version: "0.14.5".into(),
            date: "2026-09-26".into(),
            ship_ids: vec![4_279_574_672_i64],
            summary: "patch-sentinel".into(),
            changes: vec!["change-sentinel".into()],
        }],
    });
    assert_exact_keys(&v, &["accountId", "realm", "buckets", "patches"]);
    assert_exact_keys(
        &v["patches"][0],
        &["version", "date", "shipIds", "summary", "changes"],
    );
}

#[test]
fn community_trend_renames_ship_id() {
    let v = round_trips(CommunityTrend {
        available: true,
        ship_id: 4_279_574_672_i64,
        buckets: Vec::new(),
    });
    assert_exact_keys(&v, &["available", "shipId", "buckets"]);
}

/// The "server average" report (client.ts: ShipServerStats).
#[test]
fn ship_server_stats_renames_generated_at_and_from_cache() {
    let v = round_trips(ShipServerStats {
        ship_id: 4_279_574_672_i64,
        avg_damage: 95_252.5,
        avg_frags: 1.25,
        winrate: 50.75,
        generated_at: 1_777_777_785,
        from_cache: true,
    });
    assert_exact_keys(
        &v,
        &[
            "shipId",
            "avgDamage",
            "avgFrags",
            "winrate",
            "generatedAt",
            "fromCache",
        ],
    );
}

// ── WG player & clan stats (client.ts: DogTag / PlayerStats /
//    PlayerSuggestion / PlayerComposition / ClanSuggestion /
//    ClanMemberStats / ClanMember / ClanInfo) ──────────────────────────────

#[test]
fn dog_tag_renames_texture_symbol_and_color_ids() {
    let v = round_trips(DogTag {
        texture_id: 425_101,
        symbol_id: 425_102,
        border_color: 1_111_111_111,
        background_color: 2_222_222_222,
        background_id: 425_103,
    });
    assert_exact_keys(
        &v,
        &[
            "textureId",
            "symbolId",
            "borderColor",
            "backgroundColor",
            "backgroundId",
        ],
    );
}

/// Wire-critical payload: exact key set of the player card's data —
/// 37 keys, every multi-word one renamed (client.ts: PlayerStats).
#[test]
fn player_stats_renames_every_deep_stat_field() {
    let stats = PlayerStats {
        account_id: 53_155_353,
        name: "player-sentinel".into(),
        realm: "eu".into(),
        battles: Some(12_345),
        winrate: Some(51.25),
        hidden: false,
        clan_tag: Some("[SENT]".into()),
        clan_id: Some(500_005_001),
        avg_damage: Some(81_234.5),
        avg_xp: Some(1_234.5),
        kd_ratio: Some(2.25),
        survival_rate: Some(33.75),
        hit_rate: Some(28.5),
        pr: Some(2_450),
        ships_played: Some(87),
        leveling_tier: Some(42),
        leveling_points: Some(987_654),
        karma: Some(7),
        dog_tag: Some(DogTag {
            texture_id: 1,
            symbol_id: 2,
            border_color: 3,
            background_color: 4,
            background_id: 5,
        }),
        solo_wr: Some(48.5),
        div2_wr: Some(52.25),
        div3_wr: Some(56.75),
        solo_battles: Some(9_001),
        div2_battles: Some(9_002),
        div3_battles: Some(9_003),
        solo_kd_ratio: Some(1.5),
        ranked_battles: Some(1_234),
        ranked_winrate: Some(54.5),
        ranked_avg_damage: Some(77_777.0),
        ranked_pr: Some(1_890),
        ranked_kd_ratio: Some(1.75),
        global_battles: Some(13_579),
        global_winrate: Some(51.5),
        global_avg_damage: Some(80_922.0),
        global_pr: Some(2_390),
        global_kd_ratio: Some(2.0),
        last_battle_time: Some(1_760_100_000),
    };
    let v = round_trips(stats);
    assert_exact_keys(
        &v,
        &[
            "accountId",
            "name",
            "realm",
            "battles",
            "winrate",
            "hidden",
            "clanTag",
            "clanId",
            "avgDamage",
            "avgXp",
            "kdRatio",
            "survivalRate",
            "hitRate",
            "pr",
            "shipsPlayed",
            "levelingTier",
            "levelingPoints",
            "karma",
            "dogTag",
            "soloWr",
            "div2Wr",
            "div3Wr",
            "soloBattles",
            "div2Battles",
            "div3Battles",
            "soloKdRatio",
            "rankedBattles",
            "rankedWinrate",
            "rankedAvgDamage",
            "rankedPr",
            "rankedKdRatio",
            "globalBattles",
            "globalWinrate",
            "globalAvgDamage",
            "globalPr",
            "globalKdRatio",
            "lastBattleTime",
        ],
    );
    assert_eq!(v["clanTag"], "[SENT]");
    assert_eq!(v["karma"], 7);
    assert_eq!(v["div2Wr"], 52.25);
    assert_eq!(v["rankedPr"], 1_890);
    assert_eq!(v["rankedKdRatio"], 1.75);
    assert_eq!(v["soloKdRatio"], 1.5);
    assert_eq!(v["globalKdRatio"], 2.0);
    assert_eq!(v["globalBattles"], 13_579);
    assert_eq!(v["lastBattleTime"], 1_760_100_000);
}

/// Lookup sidebar autocomplete + the Tab-overlay seal verdicts
/// (client.ts: PlayerSuggestion / PlayerComposition).
#[test]
fn player_suggestion_and_composition_rename_account_id() {
    let v = round_trips(PlayerSuggestion {
        account_id: 53_155_354,
        nickname: "suggest-sentinel".into(),
    });
    assert_exact_keys(&v, &["accountId", "nickname"]);

    let v = round_trips(PlayerComposition {
        air: true,
        sub: false,
        air_veteran: true,
        sub_veteran: false,
    });
    assert_exact_keys(&v, &["air", "sub", "airVeteran", "subVeteran"]);
}

#[test]
fn clan_suggestion_renames_clan_id_and_members_count() {
    let v = round_trips(ClanSuggestion {
        clan_id: 500_005_002,
        tag: "[CLAN]".into(),
        name: "clan-sentinel".into(),
        members_count: Some(30),
    });
    assert_exact_keys(&v, &["clanId", "tag", "name", "membersCount"]);
}

#[test]
fn clan_member_stats_renames_every_deep_stat_field() {
    let v = round_trips(ClanMemberStats {
        battles: Some(23_456),
        wins: Some(11_234),
        winrate: Some(47.75),
        avg_damage: Some(61_238.5),
        pr: Some(1_501),
        avg_xp: Some(1_100.5),
        kd_ratio: Some(1.25),
        survival_rate: Some(40.25),
        hidden: false,
    });
    assert_exact_keys(
        &v,
        &[
            "battles",
            "wins",
            "winrate",
            "avgDamage",
            "pr",
            "avgXp",
            "kdRatio",
            "survivalRate",
            "hidden",
        ],
    );
}

/// A roster row; the nested stats block rides hidden-profile members as
/// all-null keys, never missing keys (client.ts: ClanMember).
#[test]
fn clan_member_renames_account_id_joined_at_and_stats() {
    let member = ClanMember {
        account_id: 53_155_355,
        name: "member-sentinel".into(),
        role: "executive_officer".into(),
        joined_at: Some(1_777_777_786),
        stats: ClanMemberStats::default(),
    };
    let v = round_trips(member);
    assert_exact_keys(&v, &["accountId", "name", "role", "joinedAt", "stats"]);
    assert_exact_keys(
        &v["stats"],
        &[
            "battles",
            "wins",
            "winrate",
            "avgDamage",
            "pr",
            "avgXp",
            "kdRatio",
            "survivalRate",
            "hidden",
        ],
    );
}

#[test]
fn clan_info_renames_totals_and_hidden_count() {
    let clan = ClanInfo {
        clan_id: 500_005_003,
        tag: "[INFO]".into(),
        name: "info-sentinel".into(),
        realm: "asia".into(),
        description: Some("clan-description-sentinel".into()),
        members_count: 2,
        created_at: Some(1_600_000_000),
        members: vec![ClanMember {
            account_id: 53_155_356,
            name: "member-two".into(),
            role: "private".into(),
            joined_at: None,
            stats: ClanMemberStats {
                battles: Some(1_000),
                wins: Some(500),
                winrate: Some(50.0),
                avg_damage: Some(50_000.5),
                pr: Some(1_350),
                avg_xp: Some(1_200.5),
                kd_ratio: Some(1.5),
                survival_rate: Some(45.5),
                hidden: false,
            },
        }],
        total_battles: 1_000,
        total_wins: 500,
        winrate: 50.0,
        avg_damage: 50_000.5,
        avg_pr: Some(1_350),
        hidden_count: 1,
    };
    let v = round_trips(clan);
    assert_exact_keys(
        &v,
        &[
            "clanId",
            "tag",
            "name",
            "realm",
            "description",
            "membersCount",
            "createdAt",
            "members",
            "totalBattles",
            "totalWins",
            "winrate",
            "avgDamage",
            "avgPr",
            "hiddenCount",
        ],
    );
}

// ── mod hub (client.ts: ModKind / InstalledMod) ───────

/// `ModKind` mirrors the TS union "voice" | "skin" | ... — single-word
/// variants under camelCase collapse to lowercase.
#[test]
fn mod_kind_serializes_to_the_ts_union_members() {
    assert_eq!(round_trips(ModKind::Voice), "voice");
    assert_eq!(round_trips(ModKind::Skin), "skin");
    assert_eq!(round_trips(ModKind::Script), "script");
    assert_eq!(round_trips(ModKind::Textures), "textures");
    assert_eq!(round_trips(ModKind::Gui), "gui");
    assert_eq!(round_trips(ModKind::Patch), "patch");
}

#[test]
fn installed_mod_skips_texture_analysis_when_absent() {
    let plain = InstalledMod {
        kind: ModKind::Skin,
        name: "Yamato camo".into(),
        detail: Some("PJSB001".into()),
        texture_analysis: None,
        rel_path: "PnFMods/PJSB001".into(),
        paths: vec!["PnFMods/PJSB001".into()],
        disabled: false,
        version: None,
        identity: None,
        warnings: Vec::new(),
        contested: false,
        contested_files: Vec::new(),
        junk_files: Vec::new(),
        junk_count: 0,
    };
    let v = round_trips(plain.clone());
    assert!(!v.as_object().unwrap().contains_key("textureAnalysis"));
    // Empty warnings stay off the wire (older payloads have no such
    // field and still deserialize).
    assert!(!v.as_object().unwrap().contains_key("warnings"));
    // A not-contested unit stays off the wire the same way.
    assert!(!v.as_object().unwrap().contains_key("contested"));
    // Junk footprint stays off the wire while empty and rides the camelCase
    // names when the unit carries some.
    assert!(!v.as_object().unwrap().contains_key("junkFiles"));
    assert!(!v.as_object().unwrap().contains_key("junkCount"));
    let legacy = serde_json::json!({
        "kind": "skin",
        "name": "old",
        "detail": null,
        "relPath": "x",
        "paths": [],
        "disabled": false,
        "version": null
    });
    let back: InstalledMod = serde_json::from_value(legacy).unwrap();
    assert!(back.warnings.is_empty());
    let mut warned = plain.clone();
    warned.warnings.push("conflict".into());
    assert_eq!(round_trips(warned)["warnings"][0], "conflict");
    let mut junky = plain.clone();
    junky.junk_files = vec!["gui/screenshots/a.png".into()];
    junky.junk_count = 7;
    let v = round_trips(junky);
    assert_eq!(v["junkFiles"][0], "gui/screenshots/a.png");
    assert_eq!(v["junkCount"], 7);
    assert_eq!(v["relPath"], "PnFMods/PJSB001");
    assert_eq!(v["kind"], "skin");

    let textured = InstalledMod {
        texture_analysis: Some(TextureAnalysis {
            file_count: 12,
            file_kinds: vec![TextureFileKind {
                ext: "dds".into(),
                count: 9,
            }],
            categories: vec!["camouflage".into()],
            nations: Vec::new(),
            species: Vec::new(),
            ships: Vec::new(),
            space_names: Vec::new(),
            truncated: false,
        }),
        ..plain
    };
    let v = round_trips(textured);
    assert!(v.as_object().unwrap().contains_key("textureAnalysis"));
    assert_eq!(v["textureAnalysis"]["fileKinds"][0]["ext"], "dds");
}

/// Full breakdown key set — the nested assert above only spot-checks
/// `fileKinds[0].ext` (client.ts: TextureAnalysis / TextureFileKind).
#[test]
fn texture_analysis_renames_every_breakdown_key() {
    let v = round_trips(TextureAnalysis {
        file_count: 261,
        file_kinds: vec![TextureFileKind {
            ext: "mfm".into(),
            count: 262,
        }],
        categories: vec!["spaces".into()],
        nations: vec!["japan".into()],
        species: vec!["battleship".into()],
        ships: vec!["JSB039 Yamato 1945".into()],
        space_names: vec!["20_SO_second_test".into()],
        truncated: true,
    });
    assert_exact_keys(
        &v,
        &[
            "fileCount",
            "fileKinds",
            "categories",
            "nations",
            "species",
            "ships",
            "spaceNames",
            "truncated",
        ],
    );
    assert_exact_keys(&v["fileKinds"][0], &["ext", "count"]);
}

/// Result of an enable/disable toggle (client.ts: UnitToggleReport).
#[test]
fn unit_toggle_report_renames_rel_path_and_renamed_files() {
    let v = round_trips(UnitToggleReport {
        rel_path: "PnFMods/PJSB018".into(),
        disabled: true,
        renamed_files: 271,
    });
    assert_exact_keys(&v, &["relPath", "disabled", "renamedFiles"]);
}

/// Result of cleaning one unit's preview/screenshot junk (client.ts:
/// JunkCleanReport).
#[test]
fn junk_clean_report_renames_rel_path_and_removed_files() {
    let v = round_trips(JunkCleanReport {
        rel_path: "content".into(),
        removed_files: 3,
    });
    assert_exact_keys(&v, &["relPath", "removedFiles"]);
}

/// Install plan preview + its copy list (client.ts: PackagePlanEntry /
/// PackagePlan). `textureAnalysis` is skipped when absent, present when
/// set — same rule as InstalledMod's.
#[test]
fn package_plan_and_entries_rename_relative_paths() {
    let entry = PackagePlanEntry {
        from_rel: "PnFMods/PJSB018".into(),
        to_rel: "res_mods/0.14.5/PnFMods/PJSB018".into(),
    };
    let v = round_trips(entry.clone());
    assert_exact_keys(&v, &["fromRel", "toRel"]);

    let plan = PackagePlan {
        kind: ModKind::Voice,
        name: "voice-sentinel".into(),
        detail: Some("banks/sentinel".into()),
        entries: vec![entry],
        warnings: vec!["overwrite".into()],
        texture_analysis: None,
    };
    let v = round_trips(plan.clone());
    assert_exact_keys(&v, &["kind", "name", "detail", "entries", "warnings"]);

    let textured = PackagePlan {
        texture_analysis: Some(TextureAnalysis {
            file_count: 281,
            file_kinds: Vec::new(),
            categories: Vec::new(),
            nations: Vec::new(),
            species: Vec::new(),
            ships: Vec::new(),
            space_names: Vec::new(),
            truncated: false,
        }),
        ..plan
    };
    let v = round_trips(textured);
    assert_exact_keys(
        &v,
        &[
            "kind",
            "name",
            "detail",
            "entries",
            "warnings",
            "textureAnalysis",
        ],
    );
}

/// Post-install report (client.ts: InstallReport).
#[test]
fn install_report_renames_bin_version_and_wrote_files() {
    let v = round_trips(InstallReport {
        name: "install-sentinel".into(),
        bin_version: "0.14.5".into(),
        wrote_files: 291,
        warnings: Vec::new(),
        conflicts: Vec::new(),
        mirrored_bins: Vec::new(),
        skipped: None,
        skipped_kind: None,
        pruned_files: 0,
    });
    assert_exact_keys(&v, &["name", "binVersion", "wroteFiles", "warnings"]);
    // A junk-free install keeps its older wire shape (no prunedFiles key).
    assert!(!v.as_object().unwrap().contains_key("prunedFiles"));
    // A report from a pre-conflicts build (no such field) still
    // deserializes — the field defaults to empty.
    let legacy = serde_json::json!({
        "name": "old",
        "binVersion": "1",
        "wroteFiles": 1,
        "warnings": []
    });
    let back: InstallReport = serde_json::from_value(legacy).unwrap();
    assert_eq!(back.name, "old");
    assert!(back.conflicts.is_empty());
    assert!(back.mirrored_bins.is_empty());
    assert!(back.skipped.is_none(), "legacy reports stay unskipped");
    assert!(
        back.skipped_kind.is_none(),
        "legacy reports carry no skip kind"
    );
    // Non-empty conflicts serialize under the camelCase name.
    let v = round_trips(InstallReport {
        name: "x".into(),
        bin_version: "1".into(),
        wrote_files: 1,
        warnings: Vec::new(),
        conflicts: vec!["overwrites 2 file(s)".into()],
        mirrored_bins: Vec::new(),
        skipped: None,
        skipped_kind: None,
        pruned_files: 0,
    });
    assert_eq!(v["conflicts"][0], "overwrites 2 file(s)");
    // Non-empty mirrored bins serialize under the camelCase name.
    let v = round_trips(InstallReport {
        name: "x".into(),
        bin_version: "1".into(),
        wrote_files: 1,
        warnings: Vec::new(),
        conflicts: Vec::new(),
        mirrored_bins: vec!["13357625".into()],
        skipped: None,
        skipped_kind: None,
        pruned_files: 0,
    });
    assert_eq!(v["mirroredBins"][0], "13357625");
    // A fan-out skip serializes as "skipped" plus the gate discriminant
    // (the webui picks its sentence from skippedKind); both stay off the
    // wire when absent.
    let v = round_trips(InstallReport {
        name: "x".into(),
        bin_version: String::new(),
        wrote_files: 0,
        warnings: Vec::new(),
        conflicts: Vec::new(),
        mirrored_bins: Vec::new(),
        skipped: Some("game version mismatch".into()),
        skipped_kind: Some(InstallSkipKind::Version),
        pruned_files: 0,
    });
    assert_eq!(v["skipped"], "game version mismatch");
    assert_eq!(v["skippedKind"], "version");
    // Junk the copy skipped rides the report under the camelCase name.
    let v = round_trips(InstallReport {
        name: "x".into(),
        bin_version: "1".into(),
        wrote_files: 3,
        warnings: Vec::new(),
        conflicts: Vec::new(),
        mirrored_bins: Vec::new(),
        skipped: None,
        skipped_kind: None,
        pruned_files: 2,
    });
    assert_eq!(v["prunedFiles"], 2);
}

/// Migration wizard plan (client.ts: MigrationPlan / PlanFile). `identity`
/// is absent while the backend leaves it unresolved (the webui does the
/// catalog matching).
#[test]
fn migration_plan_renames_versions_and_buckets() {
    let file = PlanFile {
        path: "gui/penetration.png".into(),
        size: 4_096,
        identity: None,
    };
    let v = round_trips(file);
    assert_exact_keys(&v, &["path", "size"]);

    let plan = MigrationPlan {
        from_version: "1".into(),
        to_version: "2".into(),
        duplicate: vec![PlanFile {
            path: "PnFModsLoader.py".into(),
            size: 0,
            identity: None,
        }],
        superseded: vec![],
        decide: vec![PlanFile {
            path: "gui/a.png".into(),
            size: 12,
            identity: Some("Penetration Calculator".into()),
        }],
    };
    let v = round_trips(plan);
    assert_exact_keys(
        &v,
        &[
            "fromVersion",
            "toVersion",
            "duplicate",
            "superseded",
            "decide",
        ],
    );
    assert_exact_keys(&v["decide"][0], &["path", "size", "identity"]);
}

/// ModAPI loader-marker health (client.ts: PnfLoaderStatus).
#[test]
fn pnf_loader_status_renames_its_flags() {
    let v = round_trips(PnfLoaderStatus {
        pnf_mods_present: true,
        marker_present: false,
    });
    assert_exact_keys(&v, &["pnfModsPresent", "markerPresent"]);
    assert_eq!(v["pnfModsPresent"], true);
    assert_eq!(v["markerPresent"], false);
}

/// Migration wizard report (client.ts: MigrateReport) — camelCase wire
/// keys with the additive `ignoredFiles` and `probeReinstalled` (absent
/// payloads default to 0 / false).
#[test]
fn migrate_report_renames_and_defaults_ignored_files() {
    let report = MigrateReport {
        from_version: "1".into(),
        to_version: "2".into(),
        moved_files: 3,
        skipped_files: 4,
        ignored_files: 5,
        probe_reinstalled: true,
    };
    let v = round_trips(report);
    assert_exact_keys(
        &v,
        &[
            "fromVersion",
            "toVersion",
            "movedFiles",
            "skippedFiles",
            "ignoredFiles",
            "probeReinstalled",
        ],
    );
    assert_eq!(v["ignoredFiles"], 5);
    assert_eq!(v["probeReinstalled"], true);

    let old = serde_json::from_str::<MigrateReport>(
        r#"{"fromVersion":"1","toVersion":"2","movedFiles":3,"skippedFiles":4}"#,
    )
    .unwrap();
    assert_eq!(old.ignored_files, 0);
    assert!(!old.probe_reinstalled);
}

/// The catalog's hash field must stay `sha256` — camelCase must not
/// touch the digits (client.ts: CatalogPackage).
#[test]
fn catalog_package_keeps_the_sha256_key() {
    let v = round_trips(CatalogPackage {
        url: "https://github.com/releases/pkg.zip".into(),
        sha256: "deadbeef".repeat(16),
        size: 3_011,
        name: "pkg-sentinel.zip".into(),
    });
    assert_exact_keys(&v, &["url", "sha256", "size", "name"]);
}

/// The hand-written index entries say `desc`; the wire and the TS
/// mirror say `description` — the alias bridges exactly one way
/// (client.ts: CatalogEntryI18n).
#[test]
fn catalog_entry_i18n_accepts_the_desc_alias() {
    let v = round_trips(CatalogEntryI18n {
        name: "name-sentinel".into(),
        description: "desc-sentinel".into(),
    });
    assert_exact_keys(&v, &["name", "description"]);

    let from_index: CatalogEntryI18n =
        serde_json::from_value(serde_json::json!({ "desc": "alias-sentinel" }))
            .expect("desc alias parses");
    assert_eq!(from_index.description, "alias-sentinel");
    // Both fields default: an empty locale block parses to empty strings.
    assert!(serde_json::from_value::<CatalogEntryI18n>(serde_json::json!({})).is_ok());
}

/// Wire-critical payload: exact key set of one `mod-index.json` entry
/// (client.ts: CatalogEntry).
#[test]
fn catalog_entry_renames_localized_names_and_pins_the_key_set() {
    let entry = CatalogEntry {
        id: "sentinel-mod".into(),
        category: "minimap".into(),
        discussion: Some(3_021),
        version: "15.7.0".into(),
        game: ">=15.7 <15.8".into(),
        bundled: false,
        delisted: false,
        presets: Vec::new(),
        tags: Vec::new(),
        title: "title-sentinel".into(),
        name_zh: "name-zh-sentinel".into(),
        name_en: "name-en-sentinel".into(),
        description: "description-sentinel".into(),
        authors: vec![CatalogAuthor {
            name: "author-sentinel".into(),
            url: "https://example.example/author".into(),
        }],
        packages: vec![CatalogPackage {
            url: "https://github.com/releases/pkg2.zip".into(),
            sha256: "ab".repeat(32),
            size: 3_022,
            name: "pkg2-sentinel.zip".into(),
        }],
        i18n: [(
            "zh-CN".to_string(),
            CatalogEntryI18n {
                name: "zh-name".into(),
                description: "zh-desc".into(),
            },
        )]
        .into_iter()
        .collect(),
        aliases: vec!["TeamHP".into()],
        servers: vec!["cn".into()],
        preview: Some("https://user-images.githubusercontent.com/x/1.jpg".into()),
        preview_video: None,
        supersedes: None,
    };
    let v = round_trips(entry);
    assert_exact_keys(
        &v,
        &[
            "id",
            "category",
            "discussion",
            "version",
            "game",
            "bundled",
            "delisted",
            "presets",
            "tags",
            "title",
            "nameZh",
            "nameEn",
            "description",
            "authors",
            "aliases",
            "servers",
            "preview",
            "packages",
            "i18n",
        ],
    );
    assert_eq!(v["i18n"]["zh-CN"]["name"], "zh-name");
    assert_eq!(v["aliases"][0], "TeamHP");
    assert_eq!(v["servers"][0], "cn");
}

/// Wire-critical payload of a folded style family: per-scheme media on
/// the presets and the legacy-id map — all optional, so `None` drops out
/// (see the plain-entry key pin above) and `Some` serializes camelCase.
#[test]
fn catalog_entry_serializes_folded_family_media_and_supersedes() {
    let v = round_trips(CatalogEntry {
        id: "battle.panel".into(),
        category: "battle".into(),
        discussion: None,
        version: "15.7.0".into(),
        game: "*".into(),
        bundled: false,
        delisted: false,
        presets: vec![CatalogPreset {
            id: "ttaro".into(),
            name_zh: "TTaro 版".into(),
            name_en: "TTaro".into(),
            packages: Vec::new(),
            preview: Some("https://github.com/user-attachments/assets/t.png".into()),
            desc_zh: Some("与剪影图标不兼容。".into()),
            desc_en: Some("Incompatible with silhouettes.".into()),
        }],
        tags: Vec::new(),
        title: "Team Panels".into(),
        name_zh: "侧边面板".into(),
        name_en: "Team Panels".into(),
        description: String::new(),
        authors: Vec::new(),
        packages: Vec::new(),
        i18n: std::collections::HashMap::new(),
        aliases: Vec::new(),
        servers: Vec::new(),
        preview: None,
        preview_video: Some(
            "https://github.com/langyo/wowsp/releases/download/preview/p.mp4".into(),
        ),
        supersedes: Some(
            [("battle.panel.ttaro".to_string(), "ttaro".to_string())]
                .into_iter()
                .collect(),
        ),
    });
    let preset = &v["presets"][0];
    assert_eq!(
        preset["preview"],
        "https://github.com/user-attachments/assets/t.png"
    );
    assert_eq!(preset["descZh"], "与剪影图标不兼容。");
    assert_eq!(preset["descEn"], "Incompatible with silhouettes.");
    assert_eq!(v["supersedes"]["battle.panel.ttaro"], "ttaro");
    // The standard preview clip rides the entry as camelCase `previewVideo`;
    // absent on plain entries it drops out entirely (see the key pin above).
    assert_eq!(
        v["previewVideo"],
        "https://github.com/langyo/wowsp/releases/download/preview/p.mp4"
    );
}

#[test]
fn catalog_index_renames_source_version_game_version_and_fetched_at() {
    let v = round_trips(CatalogIndex {
        source_version: "v.15.7.0 #10 (2026.08.30)".into(),
        game_version: "15.7.0".into(),
        fetched_at: "2026-09-26T00:00:00Z".into(),
        source_sha256: "ab".repeat(32),
        mods: Vec::new(),
    });
    assert_exact_keys(
        &v,
        &[
            "sourceVersion",
            "gameVersion",
            "fetchedAt",
            "sourceSha256",
            "mods",
        ],
    );
}

/// The uninstall/migration ledger record (mods/installed.json;
/// client.ts: ModInstallRecord).
#[test]
fn mod_install_record_renames_bin_version_installed_at_and_restore_dir() {
    let v = round_trips(ModInstallRecord {
        id: "record-sentinel".into(),
        name: "record-name".into(),
        version: "15.7.0".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: Some(3_031),
        preset: Some("sasagcy".into()),
        bin_version: "0.15.7".into(),
        installed_at: "2026-09-26T12:00:00Z".into(),
        files: vec!["res_mods/0.15.7/gui/unbound/main.xml".into()],
        restore_dir: Some("backups/record-sentinel".into()),
        game_root: "D:/Games/WoWs".into(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    });
    assert_exact_keys(
        &v,
        &[
            "id",
            "name",
            "version",
            "category",
            "source",
            "discussion",
            "preset",
            "binVersion",
            "installedAt",
            "files",
            "restoreDir",
            "gameRoot",
        ],
    );
}

// ── resource pack (client.ts: ResStatus / ResUpdate / DownloadProgress) ──────

#[test]
fn res_status_renames_tree_sha256_and_size_bytes() {
    let v = round_trips(ResStatus {
        present: true,
        tree_sha256: Some("abc123def456".into()),
        version: Some("2026-01-01T00:00:00Z".into()),
        legacy_stamp: false,
        size_bytes: 123_456_789,
        downloading: false,
        bundled: false,
    });
    for key in [
        "present",
        "treeSha256",
        "version",
        "legacyStamp",
        "sizeBytes",
        "downloading",
        "bundled",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    assert_eq!(v["treeSha256"], "abc123def456");
}

/// `ResUpdate` is the manifest-LOOKUP-ERROR DTO: an unreachable manifest
/// serializes as explicit nulls (`latestTreeSha256`/`deltaSteps`), which
/// the TS side types `?: ... | null` — null must stay on the wire.
#[test]
fn res_update_keeps_nulls_for_a_failed_lookup() {
    let failed = ResUpdate {
        latest_tree_sha256: None,
        latest_version: None,
        update_available: false,
        delta_steps: None,
    };
    let v = round_trips(failed);
    // The keys must be PRESENT and null — a dropped field would also
    // index as Null, so pin the key set explicitly.
    for key in [
        "latestTreeSha256",
        "latestVersion",
        "updateAvailable",
        "deltaSteps",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    assert!(v["latestTreeSha256"].is_null());
    assert!(v["latestVersion"].is_null());
    assert!(v["deltaSteps"].is_null());

    let ok = ResUpdate {
        latest_tree_sha256: Some("abc123".into()),
        latest_version: Some("2026-01-01T00:00:00Z".into()),
        update_available: true,
        delta_steps: Some(vec![ResDeltaStep {
            from: "abc123".into(),
            to: "def456".into(),
            url: "https://github.com/.../wowsp-res-delta.tar.gz".into(),
            size: 1024,
        }]),
    };
    let v = round_trips(ok);
    assert_eq!(v["latestTreeSha256"], "abc123");
    assert_eq!(v["deltaSteps"][0]["from"], "abc123");
    assert_eq!(v["deltaSteps"][0]["to"], "def456");
}

#[test]
fn res_progress_renames_the_segment_pair() {
    let v = round_trips(DownloadProgress {
        id: "res-pack".into(),
        kind: "res-pack".into(),
        phase: "error".into(),
        received: 512,
        total: 0,
        speed_bps: 1234.5,
        detail: Some(serde_json::json!({ "segment": 2, "segments": 4 })),
        error: Some("download failed".into()),
    });
    for key in [
        "id", "kind", "phase", "received", "total", "speedBps", "detail", "error",
    ] {
        assert!(v.as_object().unwrap().contains_key(key), "missing {key}");
    }
    assert_eq!(
        v["speedBps"], 1234.5,
        "snake_case field must rename to speedBps"
    );
    assert_eq!(v["detail"]["segments"], 4);
    assert_eq!(v["error"], "download failed");
}

/// Wire-critical payload: exact key set (the test above only lists
/// contains_key entries — additive drift must fail here).
#[test]
fn res_status_pins_the_exact_wire_key_set() {
    let v = round_trips(ResStatus {
        present: true,
        tree_sha256: Some("feedface".into()),
        version: Some("2026-09-26T00:00:00Z".into()),
        legacy_stamp: true,
        size_bytes: 3_041,
        downloading: false,
        bundled: true,
    });
    assert_exact_keys(
        &v,
        &[
            "present",
            "treeSha256",
            "version",
            "legacyStamp",
            "sizeBytes",
            "downloading",
            "bundled",
        ],
    );
}

/// One clearable cache directory row (client.ts: AuxCacheStatus).
#[test]
fn aux_cache_status_renames_size_bytes() {
    let v = round_trips(AuxCacheStatus {
        scope: "encyclopedia".into(),
        size_bytes: 3_051,
    });
    assert_exact_keys(&v, &["scope", "sizeBytes"]);
}

// ── playtime (client.ts: PlaytimeSource / PlaytimeDay / PlaytimeLaunch /
//    PlaytimeOverview) ─────────────────────────────────────────────────────

/// `PlaytimeSource` mirrors the TS union "local" | "steam" — lowercase, not
/// camelCase (a multi-word variant would drift).
#[test]
fn playtime_source_serializes_to_the_ts_union_members() {
    assert_eq!(round_trips(PlaytimeSource::Local), "local");
    assert_eq!(round_trips(PlaytimeSource::Steam), "steam");
}

#[test]
fn playtime_day_and_launch_rename_their_fields() {
    let v = round_trips(PlaytimeDay {
        date: "2026-10-05".into(),
        seconds: 594,
    });
    assert_exact_keys(&v, &["date", "seconds"]);

    let v = round_trips(PlaytimeLaunch {
        start: 1_791_234_000,
        duration_seconds: 594,
        running: true,
    });
    assert_exact_keys(&v, &["start", "durationSeconds", "running"]);
    assert_eq!(v["durationSeconds"], 594);
}

/// Wire-critical payload: the overview is THE playtime command's response —
/// pin the exact key set so an additive field fails until the TS mirror
/// learns it (client.ts: PlaytimeOverview).
#[test]
fn playtime_overview_pins_the_exact_wire_key_set() {
    let v = round_trips(PlaytimeOverview {
        source: PlaytimeSource::Steam,
        imported_total_seconds: 1_023_840,
        imported_at: Some(1_791_000_000),
        local_total_seconds: 594,
        total_seconds: 1_024_434,
        launch_count: 7,
        days_played: 5,
        first_tracked_day: Some("2026-10-01".into()),
        longest_streak_days: 3,
        longest_streak_start: Some("2026-10-01".into()),
        longest_streak_end: Some("2026-10-03".into()),
        longest_session_seconds: 300,
        longest_session_date: Some("2026-10-02".into()),
        longest_day_seconds: 420,
        longest_day_date: Some("2026-10-03".into()),
        last_launch: Some(PlaytimeLaunch {
            start: 1_791_234_000,
            duration_seconds: 594,
            running: false,
        }),
        daily: vec![PlaytimeDay {
            date: "2026-10-01".into(),
            seconds: 180,
        }],
    });
    assert_exact_keys(
        &v,
        &[
            "source",
            "importedTotalSeconds",
            "importedAt",
            "localTotalSeconds",
            "totalSeconds",
            "launchCount",
            "daysPlayed",
            "firstTrackedDay",
            "longestStreakDays",
            "longestStreakStart",
            "longestStreakEnd",
            "longestSessionSeconds",
            "longestSessionDate",
            "longestDaySeconds",
            "longestDayDate",
            "lastLaunch",
            "daily",
        ],
    );
    assert_eq!(v["source"], "steam");
    assert_eq!(v["lastLaunch"]["durationSeconds"], 594);
    assert_eq!(v["daily"][0]["date"], "2026-10-01");

    // A fresh local install answers all-zero fields with nulls, not
    // missing keys — the TS side types them optional-but-present.
    let fresh = round_trips(PlaytimeOverview {
        source: PlaytimeSource::Local,
        imported_total_seconds: 0,
        imported_at: None,
        local_total_seconds: 0,
        total_seconds: 0,
        launch_count: 0,
        days_played: 0,
        first_tracked_day: None,
        longest_streak_days: 0,
        longest_streak_start: None,
        longest_streak_end: None,
        longest_session_seconds: 0,
        longest_session_date: None,
        longest_day_seconds: 0,
        longest_day_date: None,
        last_launch: None,
        daily: Vec::new(),
    });
    assert!(fresh["lastLaunch"].is_null());
    assert!(fresh["importedAt"].is_null());
}

/// The replay-derived battle ledger's row: one entry per .wowsreplay. Pin
/// the exact key set so an additive field fails until the TS mirror learns
/// it (client.ts: PlaytimeBattle).
#[test]
fn playtime_battle_pins_the_exact_wire_key_set() {
    let v = round_trips(PlaytimeBattle {
        install_path: r"C:\Games\WoWS".into(),
        kind: Some(GameInstallKind::Steam),
        realm: Some("eu".into()),
        date_time: Some("20261001_024940".into()),
        match_group: Some("pvp".into()),
        scenario: Some("domination_3point".into()),
        event_type: Some("PCVE027".into()),
        bot_count: 6,
        scripted_unit_count: 4,
        enemy_count: 3,
        own_ship_id: Some(4_182_828_960),
        player_name: Some("langyo".into()),
        player_count: 7,
    });
    assert_exact_keys(
        &v,
        &[
            "installPath",
            "kind",
            "realm",
            "dateTime",
            "matchGroup",
            "scenario",
            "eventType",
            "botCount",
            "scriptedUnitCount",
            "enemyCount",
            "ownShipId",
            "playerName",
            "playerCount",
        ],
    );
    assert_eq!(v["kind"], "steam");
    assert_eq!(v["ownShipId"], 4_182_828_960_i64);

    // An unowned, header-less row (Lesta container): nulls and zeros, not
    // missing keys — such rows still count as battles.
    let bare = round_trips(PlaytimeBattle {
        install_path: r"D:\Replays".into(),
        kind: None,
        realm: None,
        date_time: None,
        match_group: None,
        scenario: None,
        event_type: None,
        bot_count: 0,
        scripted_unit_count: 0,
        enemy_count: 0,
        own_ship_id: None,
        player_name: None,
        player_count: 0,
    });
    assert!(bare["kind"].is_null());
    assert!(bare["dateTime"].is_null());
    assert_eq!(bare["playerCount"], 0);
    assert_eq!(bare["enemyCount"], 0);

    // The battle cache predates enemyCount: a row written before the field
    // existed keeps parsing (heals to 0) instead of dropping the history.
    let legacy: PlaytimeBattle = serde_json::from_value(serde_json::json!({
        "installPath": r"C:\Games\WoWS",
        "kind": null, "realm": null, "dateTime": null,
        "matchGroup": null, "scenario": null, "eventType": null,
        "botCount": 0, "scriptedUnitCount": 0, "ownShipId": null,
        "playerName": null, "playerCount": 0,
    }))
    .unwrap();
    assert_eq!(legacy.enemy_count, 0, "enemyCount is serde-defaulted");

    // The WW2 operation row (2026-10-26 report): the own team only, so the
    // enemy-side count is what tells the frontend classifier it is 行动.
    let ww2 = round_trips(PlaytimeBattle {
        install_path: r"C:\Games\WoWS".into(),
        kind: None,
        realm: None,
        date_time: Some("20261026_201239".into()),
        match_group: Some("pve".into()),
        scenario: Some("WW2_OPERATION_1_1011LVL".into()),
        event_type: Some("".into()),
        bot_count: 0,
        scripted_unit_count: 0,
        enemy_count: 0,
        own_ship_id: Some(4_182_828_960),
        player_name: Some("langyo".into()),
        player_count: 7,
    });
    assert_eq!(ww2["enemyCount"], 0);
    assert_eq!(ww2["playerCount"], 7);
}

/// The `playtime_battles` reply envelope: the battle list under one key.
#[test]
fn playtime_battles_pins_the_exact_wire_key_set() {
    let v = round_trips(PlaytimeBattles {
        battles: vec![PlaytimeBattle {
            install_path: r"C:\Games\WoWS".into(),
            kind: Some(GameInstallKind::Lesta),
            realm: None,
            date_time: Some("20260930_080000".into()),
            match_group: None,
            scenario: None,
            event_type: None,
            bot_count: 0,
            scripted_unit_count: 0,
            enemy_count: 0,
            own_ship_id: None,
            player_name: None,
            player_count: 0,
        }],
    });
    assert_exact_keys(&v, &["battles"]);
    assert_eq!(v["battles"][0]["kind"], "lesta");
    assert_eq!(v["battles"][0]["dateTime"], "20260930_080000");
}

// ── local battle log (webui api/modules/localBattles.ts) ──────────────────

/// One decoded replay battle row: pin the exact key set so an additive field
/// fails until the TS mirror learns it (localBattles.ts: LocalBattle).
#[test]
fn local_battle_pins_the_exact_wire_key_set() {
    let v = round_trips(LocalBattle {
        timestamp: 1_793_000_000,
        date_time: "20261026_191309".into(),
        match_group: Some("pvp".into()),
        scenario: Some("domination_3point".into()),
        event_type: Some("PCVE027".into()),
        bot_count: 2,
        scripted_unit_count: 1,
        single_team_roster: false,
        ship_id: Some(4_182_828_960),
        team: Some(1),
        won: Some(true),
        damage: 101_234,
        frags: 3,
        survived: true,
        exp: Some(1_500),
    });
    assert_exact_keys(
        &v,
        &[
            "timestamp",
            "dateTime",
            "matchGroup",
            "scenario",
            "eventType",
            "botCount",
            "scriptedUnitCount",
            "singleTeamRoster",
            "shipId",
            "team",
            "won",
            "damage",
            "frags",
            "survived",
            "exp",
        ],
    );
    assert_eq!(v["timestamp"], 1_793_000_000_i64);
    assert_eq!(v["dateTime"], "20261026_191309");
    assert_eq!(v["shipId"], 4_182_828_960_i64);
    assert_eq!(v["won"], true);
    assert_eq!(v["botCount"], 2);
    assert_eq!(v["scriptedUnitCount"], 1);
    assert_eq!(v["singleTeamRoster"], false);

    // A sparse legacy row keeps its keys (nulls, not omissions): the TS side
    // types every field present.
    let bare = round_trips(LocalBattle {
        timestamp: 1_790_000_000,
        date_time: "20261001".into(),
        match_group: Some("ranked".into()),
        scenario: None,
        event_type: None,
        bot_count: 0,
        scripted_unit_count: 0,
        single_team_roster: false,
        ship_id: None,
        team: None,
        won: None,
        damage: 0,
        frags: 0,
        survived: false,
        exp: None,
    });
    assert!(bare["won"].is_null());
    assert!(bare["shipId"].is_null());
    assert_eq!(bare["damage"], 0);
}

/// The `read_local_battle_log` reply envelope: the battle list plus the scan
/// counters that drive the refresh pill's progress.
#[test]
fn local_battle_log_pins_the_exact_wire_key_set() {
    let v = round_trips(LocalBattleLog {
        battles: vec![LocalBattle {
            timestamp: 1_793_000_000,
            date_time: "20261026_191309".into(),
            match_group: Some("pvp".into()),
            scenario: None,
            event_type: None,
            bot_count: 0,
            scripted_unit_count: 0,
            single_team_roster: false,
            ship_id: Some(4_182_828_960),
            team: Some(0),
            won: Some(false),
            damage: 42_000,
            frags: 1,
            survived: false,
            exp: Some(900),
        }],
        scanned: 132,
        decoded: 1,
        cache_hits: 5,
        pending: 0,
    });
    assert_exact_keys(
        &v,
        &["battles", "scanned", "decoded", "cacheHits", "pending"],
    );
    assert_eq!(v["cacheHits"], 5);
    assert_eq!(v["battles"][0]["timestamp"], 1_793_000_000_i64);
}

// ── replay-share contribution (webui api/modules/contribution.ts) ─────────

/// The §2 facts claim serializes FLAT (the flatten of `ReplayFactsCore`
/// must not nest a "core" object) with every camelCase key pinned.
#[test]
fn contribution_replay_facts_flatten_pins_the_wire_shape() {
    let v = round_trips(ReplayFacts {
        sha256: "a".repeat(64),
        file_name: "20261014_090000_x.wowsreplay".into(),
        size_bytes: 8123456,
        core: ReplayFactsCore {
            map: "15_NE_north".into(),
            mode: "standard".into(),
            scenario: None,
            realm: "asia".into(),
            own_ship_id: 4_183_301_234u64,
            ship_class: Some("Battleship".into()),
            tier: Some(10),
            player_count: 12,
            bot_count: 0,
            client_version: "14.5.0".into(),
            battle_time: "2026-10-14T09:00:00Z".into(),
            team_avg_win_rates: vec![52, 48],
        },
    });
    assert_exact_keys(
        &v,
        &[
            "sha256",
            "fileName",
            "sizeBytes",
            "map",
            "mode",
            "scenario",
            "realm",
            "ownShipId",
            "shipClass",
            "tier",
            "playerCount",
            "botCount",
            "clientVersion",
            "battleTime",
            "teamAvgWinRates",
        ],
    );
    assert_eq!(v["ownShipId"], 4_183_301_234u64);
    assert_eq!(v["battleTime"], "2026-10-14T09:00:00Z");
    assert_eq!(v["teamAvgWinRates"], serde_json::json!([52, 48]));
}

/// The wanted document parses its own (sparse) wire shape — absent rule
/// dimensions heal to empty ("any") — and round-trips camelCase.
#[test]
fn contribution_wanted_doc_roundtrips_with_sparse_rules() {
    let raw = serde_json::json!({
        "rulesetVersion": 3,
        "updatedAt": "2026-10-14T00:00:00Z",
        "clientVersionMin": "0.6.1",
        "watermark": { "stagedBytes": 123, "limitBytes": 8_589_934_592u64, "accepting": true },
        "rules": [ { "id": "solomon-std-asia", "collected": 123, "maxCount": 200,
            "maps": ["008_SOLOMONS"], "modes": ["standard"], "realms": ["asia"],
            "shipClasses": ["Battleship"], "tiers": [10],
            "playerCountMin": 12, "playerCountMax": 12, "botMax": 0,
            "teamWinRateMin": 48,
            "clientVersionMin": "14.0" } ]
    });
    let doc: WantedDoc = serde_json::from_value(raw).unwrap();
    assert_eq!(doc.rules.len(), 1);
    let rule = &doc.rules[0];
    assert!(rule.scenarios.is_empty(), "absent dimension = any");
    assert!(rule.ship_ids.is_empty());
    assert!(rule.note.is_none());
    assert_eq!(rule.max_count, Some(200));
    assert_eq!(rule.team_win_rate_min, Some(48));
    // The whole-doc app floor rides along — and heals to None when the
    // ruleset omits it (the sparse-parse half of the same wire shape).
    assert_eq!(doc.client_version_min.as_deref(), Some("0.6.1"));
    let v = round_trips(doc);
    assert_eq!(v["clientVersionMin"], "0.6.1");
    let sparse: WantedDoc = serde_json::from_value(serde_json::json!({
        "rulesetVersion": 1,
        "watermark": { "stagedBytes": 0, "limitBytes": 0, "accepting": false }
    }))
    .unwrap();
    assert_eq!(sparse.client_version_min, None);
    assert_eq!(v["rules"][0]["playerCountMin"], 12);
    assert_eq!(v["rules"][0]["teamWinRateMin"], 48);
    assert_eq!(v["watermark"]["limitBytes"], 8_589_934_592u64);
}

/// Verdict/outcome enums use the contract's exact snake_case/lowercase
/// spellings — the drift-prone one is `own_staged`.
#[test]
fn contribution_verdict_spellings_pin_the_contract() {
    assert_eq!(
        serde_json::to_value(ContributionVerdict::OwnStaged).unwrap(),
        "own_staged"
    );
    assert_eq!(
        serde_json::to_value(ContributionVerdict::Duplicate).unwrap(),
        "duplicate"
    );
    assert_eq!(
        serde_json::to_value(QueueOutcome::Accepted).unwrap(),
        "accepted"
    );
    assert_eq!(
        serde_json::to_value(QueueOutcome::Failed).unwrap(),
        "failed"
    );
    let parsed: ContributionVerdict = serde_json::from_value("accept".into()).unwrap();
    assert_eq!(parsed, ContributionVerdict::Accept);
}

/// The queue snapshot + state + plan rows pin their exact key sets (the
/// wizard's polling and event payloads share one shape).
#[test]
fn contribution_queue_and_state_pin_their_key_sets() {
    let queue = round_trips(QueueSnapshot {
        running: true,
        stage: "pack".into(),
        total_items: 3,
        done_items: 1,
        total_bytes: 900,
        current_bytes: 300,
        message: Some("building".into()),
        results: vec![QueueResult {
            sha256: "b".repeat(64),
            file_name: "x.wowsreplay".into(),
            outcome: QueueOutcome::Accepted,
        }],
    });
    assert_exact_keys(
        &queue,
        &[
            "running",
            "stage",
            "totalItems",
            "doneItems",
            "totalBytes",
            "currentBytes",
            "message",
            "results",
        ],
    );
    assert_eq!(queue["totalItems"], 3);
    assert_eq!(queue["results"][0]["fileName"], "x.wowsreplay");
    // The default snapshot heals optional fields to null/[] instead of
    // dropping them (the webui types them non-optional).
    let bare = round_trips(QueueSnapshot::default());
    assert!(bare["message"].is_null());
    assert_eq!(bare["results"], serde_json::json!([]));
    assert_eq!(bare["stage"], "idle");

    let state = round_trips(ContributionState {
        identity: Some(ContributionIdentity {
            realm: "asia".into(),
            name: "Player".into(),
        }),
        uploaders: vec![ContributionIdentity {
            realm: "asia".into(),
            name: "Player".into(),
        }],
        consent_version: Some(1),
        anon_id: Some("00000000-0000-4000-8000-000000000000".into()),
        has_upload_token: true,
        credit_count: 3,
        staged_count: 2,
        staged_bytes: 900,
        last_sync_at: Some("2026-10-14T09:00:00Z".into()),
    });
    assert_exact_keys(
        &state,
        &[
            "identity",
            "uploaders",
            "consentVersion",
            "anonId",
            "hasUploadToken",
            "creditCount",
            "stagedCount",
            "stagedBytes",
            "lastSyncAt",
        ],
    );
    assert_eq!(state["hasUploadToken"], true);
    assert_eq!(state["identity"]["realm"], "asia");
    assert_eq!(state["uploaders"][0]["name"], "Player");

    let item = round_trips(PlanItem {
        path: r"C:\replays\x.wowsreplay".into(),
        sha256: "c".repeat(64),
        size_bytes: 4096,
        facts: ReplayFacts {
            sha256: "c".repeat(64),
            file_name: "x.wowsreplay".into(),
            size_bytes: 4096,
            core: ReplayFactsCore::default(),
        },
        verdict: ContributionVerdict::Accept,
        rule_id: Some("solomon-std-asia".into()),
        file_name: "x.wowsreplay".into(),
        player_name: Some("Player".into()),
    });
    assert_exact_keys(
        &item,
        &[
            "path",
            "sha256",
            "sizeBytes",
            "facts",
            "verdict",
            "ruleId",
            "fileName",
            "playerName",
        ],
    );
    assert_eq!(item["playerName"], "Player");
    let candidate = round_trips(PlanCandidate {
        path: r"C:\replays\x.wowsreplay".into(),
        ship_class: Some("Battleship".into()),
        tier: Some(10),
    });
    assert_exact_keys(&candidate, &["path", "shipClass", "tier"]);
}

/// The mine document heals a 404/fresh-contributor empty body through
/// `#[serde(default)]`.
#[test]
fn contribution_mine_doc_heals_the_fresh_contributor_shape() {
    let fresh: MineDoc = serde_json::from_str("{}").unwrap();
    assert!(fresh.staged.is_empty());
    assert_eq!(fresh.credit_count, 0);
    let v = round_trips(MineDoc {
        staged: vec![StagedEntry {
            sha256: "d".repeat(64),
            file_name: "y.korablireplay".into(),
            size_bytes: 2048,
        }],
        archive_bytes: 2048,
        credit_count: 1,
    });
    assert_exact_keys(&v, &["staged", "archiveBytes", "creditCount"]);
    assert_eq!(v["staged"][0]["sizeBytes"], 2048);
}

/// The build DTO speaks camelCase and hides empty optional sections (the
/// webui reads absent keys as "no data"); a populated build keeps every
/// section so the hover tooltip can render the whole loadout.
#[test]
fn player_build_serializes_camel_case_and_hides_empty_sections() {
    let empty = round_trips(PlayerBuild::default());
    assert_exact_keys(
        &empty,
        &["entityId", "shipParamsId", "crewParamsId", "isInAdaptation"],
    );

    let rich = round_trips(PlayerBuild {
        entity_id: 677_453,
        ship_params_id: 4_065_212_112,
        name: Some("langyo".to_owned()),
        units: vec![3_409_718_992, 3_421_482_704],
        modernization: vec![4_262_645_680, 4_221_751_216],
        exteriors: vec![4_200_198_064],
        abilities: vec![4_284_653_488],
        ensigns: vec![],
        ecoboosts: vec![4_281_331_632],
        crew_params_id: 4_293_043_920,
        is_in_adaptation: false,
        learned_skills: vec![
            vec![],
            vec![],
            vec![],
            vec![12, 18, 20, 25, 34],
            vec![],
            vec![],
        ],
    });
    assert_exact_keys(
        &rich,
        &[
            "entityId",
            "shipParamsId",
            "name",
            "units",
            "modernization",
            "exteriors",
            "abilities",
            "ecoboosts",
            "crewParamsId",
            "isInAdaptation",
            "learnedSkills",
        ],
    );
    assert_eq!(rich["entityId"], 677_453);
    assert_eq!(rich["name"], "langyo");
    assert_eq!(rich["shipParamsId"], 4_065_212_112u64);
    assert_eq!(rich["abilities"][0], 4_284_653_488u64);
    assert_eq!(rich["learnedSkills"][3][4], 34);
    // The empty ensign section stays absent, like every other empty Vec.
    assert!(!rich.as_object().unwrap().contains_key("ensigns"));
}

// ── gateway push (gateway-push.md §3/§9; webui api client mirrors) ──────

/// The battle frame is THE wire-critical gateway payload: the phone maps
/// it into its roster store without translation, so its exact key set
/// (including the reserved-word renames `type` and `self`) is pinned
/// hard.
#[test]
fn gateway_battle_frame_pins_the_contract_shape() {
    let frame = GatewayBattleFrame {
        frame_type: "battle".into(),
        realm: "asia".into(),
        route: "r:asia:123456".into(),
        self_player: GatewayBattleSelf {
            name: "langyo".into(),
            account_id: Some(123),
        },
        battle: GatewayBattleHead {
            date_time: Some("2026-10-29 22:00:00".into()),
            match_group: Some("pvp".into()),
            map_name: Some("14_ATL_NavalBase".into()),
            scenario: None,
            event_type: None,
            bot_count: 0,
            scripted_unit_count: 0,
            vehicles: vec![GatewayBattleVehicle {
                id: 123,
                name: "langyo".into(),
                relation: 0,
                ship_id: 4_189_570_000,
                ship_name: Some("Yamato".into()),
            }],
        },
    };
    let v = round_trips(frame);
    assert_exact_keys(&v, &["type", "realm", "route", "self", "battle"]);
    assert_eq!(v["type"], "battle");
    let battle = &v["battle"];
    for key in [
        "dateTime",
        "matchGroup",
        "mapName",
        "botCount",
        "scriptedUnitCount",
        "vehicles",
    ] {
        assert!(
            battle.as_object().unwrap().contains_key(key),
            "missing {key}"
        );
    }
    // Absent optional head fields stay ABSENT (not null) and the vehicle
    // speaks camelCase with the raw id space preserved.
    assert!(!battle.as_object().unwrap().contains_key("scenario"));
    let vehicle = &battle["vehicles"][0];
    assert_exact_keys(vehicle, &["id", "name", "relation", "shipId", "shipName"]);
    assert_eq!(vehicle["shipId"], 4_189_570_000_i64);
    // The reserved-word field really lands under "self".
    assert_eq!(v["self"]["accountId"], 123);
    assert_eq!(v["self"]["name"], "langyo");
}

/// An unknown account id stays ABSENT on the wire (the phone's
/// same-account confirmation reads `self.accountId` when present).
#[test]
fn gateway_battle_frame_omits_unknown_account() {
    let frame = GatewayBattleFrame {
        frame_type: "battle".into(),
        realm: "eu".into(),
        route: "r:eu:42".into(),
        self_player: GatewayBattleSelf {
            name: String::new(),
            account_id: None,
        },
        battle: GatewayBattleHead::default(),
    };
    let v = round_trips(frame);
    assert!(!v["self"].as_object().unwrap().contains_key("accountId"));
    assert_eq!(v["battle"]["vehicles"].as_array().unwrap().len(), 0);
}

/// The health document parses LENIENTLY: a Turnstile-off deployment
/// omits the sitekey entirely (never null), and a body missing whole
/// blocks still parses (the client-side validator, not serde, separates
/// a foreign 200 from a real gateway document).
#[test]
fn gateway_health_doc_parses_leniently() {
    let doc: GatewayHealthDoc = serde_json::from_str(
        r#"{"gateway":"v1","minClientVersion":"0.6.8",
            "auth":{"turnstile":{"required":false},"password":{"required":false}},
            "notice":null}"#,
    )
    .unwrap();
    let v = round_trips(doc.clone());
    assert_eq!(doc.gateway, "v1");
    assert!(doc.auth.turnstile.sitekey.is_none());
    assert!(!doc.auth.password.required);
    assert!(v["notice"].is_null(), "an explicit null round-trips");

    let turnstile_on: GatewayHealthDoc = serde_json::from_str(
        r#"{"gateway":"v1",
            "auth":{"turnstile":{"required":true,"sitekey":"0x4AAAA"},"password":{"required":true}}}"#,
    )
    .unwrap();
    assert_eq!(
        turnstile_on.auth.turnstile.sitekey.as_deref(),
        Some("0x4AAAA")
    );
    assert!(turnstile_on.auth.password.required);
    assert!(turnstile_on.min_client_version.is_none());

    // A foreign body (captive portal) still parses via defaults — the
    // empty `gateway` field is what marks it "not a gateway document".
    let foreign: GatewayHealthDoc = serde_json::from_str("{\"html\":\"login\"}").unwrap();
    assert_eq!(foreign.gateway, "");
}

/// The client config persists camelCase and defaults to the official
/// route entry with the service OFF.
#[test]
fn gateway_client_config_defaults_official_root() {
    let v = round_trips(GatewayClientConfig::default());
    assert_exact_keys(&v, &["root", "enabled"]);
    assert_eq!(v["root"], "https://wowsp.langyo.xyz/gateway/");
    assert_eq!(v["enabled"], false);
}

/// State/ticket/wizard DTOs: camelCase keys, optional fields absent when
/// unset.
#[test]
fn gateway_event_and_step_dtos_speak_camel_case() {
    let state = round_trips(GatewayStateEvent {
        role: "pub".into(),
        route: Some("r:asia:1".into()),
        phase: "online".into(),
        detail: None,
        subscribers: Some(2),
    });
    // The host-only phone count rides the pub state (camelCase key)…
    assert_exact_keys(&state, &["role", "route", "phase", "subscribers"]);
    assert_eq!(state["role"], "pub");
    assert_eq!(state["subscribers"], 2);
    // …and stays ABSENT when unset (older peers / the sub role).
    let bare = round_trips(GatewayStateEvent {
        role: "sub".into(),
        route: None,
        phase: "online".into(),
        detail: None,
        subscribers: None,
    });
    assert_exact_keys(&bare, &["role", "phase"]);

    // The tray's mount-time snapshot keeps its shape end to end.
    let status = round_trips(GatewayPublishStatus {
        enabled: true,
        active: true,
        route: Some("r:asia:1".into()),
        phase: "online".into(),
        subscribers: 1,
    });
    assert_exact_keys(
        &status,
        &["enabled", "active", "route", "phase", "subscribers"],
    );
    assert_eq!(status["subscribers"], 1);

    let ticket = round_trips(GatewaySessionTicket {
        ticket: "a".repeat(32),
        ttl: 120,
    });
    assert_exact_keys(&ticket, &["ticket", "ttl"]);

    let env = round_trips(SelfhostEnv {
        node_path: Some("node".into()),
        node_version: Some("v22.0.0".into()),
        npx_path: None,
        rustc: None,
        wasm_target: None,
        worker_build: None,
        wrangler_authed: true,
        account: Some("My Account".into()),
    });
    assert_eq!(env["nodePath"], "node");
    assert_eq!(env["wranglerAuthed"], true);
    assert!(!env.as_object().unwrap().contains_key("npxPath"));

    let ev = round_trips(GatewaySelfhostEvent {
        step: "deploy".into(),
        stream: "stdout".into(),
        line: Some("Uploaded.".into()),
        result: None,
    });
    assert_exact_keys(&ev, &["step", "stream", "line"]);

    let res = round_trips(SelfhostStepResult {
        step: "kv-ensure".into(),
        kv_id: Some("e29b263ab50e42e9a1de5653fda70c31".into()),
        url: None,
        health: None,
        account: None,
    });
    assert_exact_keys(&res, &["step", "kvId"]);
}

/// The live win-probability frame's WIRE contract: the webui reads these
/// exact camelCase names (`features/replay/useLiveWinprob.ts` mirrors them),
/// and a rename here would silently null every field on the far side of the
/// IPC boundary instead of failing to compile.
#[test]
fn winprob_frame_serializes_camel_case() {
    let frame = WinprobFrame {
        battle: "01.01.2026 12:00:00".into(),
        t: 300.0,
        us: WinprobSideState {
            alive: 6,
            roster: 7,
            hp: 40_000.0,
            hp_max: 70_000.0,
            caps: 2,
        },
        them: WinprobSideState {
            alive: 5,
            roster: 7,
            hp: 30_000.0,
            hp_max: 70_000.0,
            caps: 1,
        },
        unjoined: 0,
    };
    let value = serde_json::to_value(&frame).expect("serializes");
    // Top level.
    for key in ["battle", "t", "us", "them", "unjoined"] {
        assert!(
            value.get(key).is_some(),
            "missing top-level key {key}: {value}"
        );
    }
    // The per-side block — `hp_max` MUST arrive as `hpMax`, which is what the
    // TypeScript `WinprobSide` declares.
    let us = value.get("us").expect("us block");
    for key in ["alive", "roster", "hp", "hpMax", "caps"] {
        assert!(us.get(key).is_some(), "missing side key {key}: {us}");
    }
    assert!(
        us.get("hp_max").is_none(),
        "snake_case leaked onto the wire: {us}"
    );
}
