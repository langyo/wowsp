#!/usr/bin/env python
"""Generate the per-version Avatar/Vehicle client-method id table used by the
replay packet decoder (`packages/app/tauri/src/commands/method_tables.rs`).

Why: the wire method id in EntityMethod (0x08) packets is the method's index in
the entity's client-method table sorted by wire size (BigWorld "exposed index";
stable sort so equal-size methods keep XML order). The tables drift with every
game version, so the decoder must pick the table matching the replay's client
version instead of hardcoding ids.

Source of truth: MarshalPartyByJack's `replay_unpack` entity definitions (the
`.def` XML files shipped per game version), as vendored inside the local
minimap_renderer reference checkout:

    <reference>/src/replay_unpack/clients/wows/versions/<ver>/scripts/entity_defs/

Usage:

    python scripts/gen_method_tables.py <path-to-minimap_renderer>/src \
        > packages/app/tauri/src/commands/method_tables.rs

    # Cross-check the 15.8.0 row and the embedded full table against the
    # entity defs extracted from the local game install (E10; offline —
    # extract once with the vendored CLI, see scripts/experiments/):
    #   cargo build -p game-assets --release
    #   ./target/release/game-assets.exe -g <game_dir> extract \
    #       -o scripts/experiments/out/defs "/scripts/entity_defs/**" \
    #       "/scripts/entities*"
    python scripts/gen_method_tables.py <reference>/src \
        --defs scripts/experiments/out/defs/scripts \
        > packages/app/tauri/src/commands/method_tables.rs

The output is committed; CI never runs this script. `--defs` only validates —
the emitted file is byte-identical with or without it (the pinned ids always
win; disagreements are reported to stderr, never written).
"""

import os
import re
import sys


AVATAR_METHODS = [
    "receiveArtilleryShots",
    "receiveTorpedoes",
    # E29: the HE/AP bomb pack family (receivePlaneProjectilePack) — the
    # airstrike area-bombing stream behind CV strikes AND the operation
    # "call bombers" consumables (incl. the PvE submarine bomber skill,
    # the most common reporter-visible case). Def-derived layout, NOT yet
    # wire-verified: same suppression treatment as the depth charges below.
    "receivePlaneProjectilePack",
    # E29: the depth-charge pack family (the torpedo pack shape without its
    # two nullable homing dicts — depth charges neither maneuver nor
    # acoustic-home). The element layout is def-derived but NOT yet
    # wire-verified, so the def-derived id is suppressed and the pin rides
    # the per-version EMPIRICAL_OVERRIDES rows (see DEF_ID_SUPPRESSED).
    "receiveDepthChargesPacks",
    "receiveExplosions",
    "receiveTorpedoDirection",
    "receive_addSquadron",
    "receive_updateSquadron",
    "receive_addMinimapSquadron",
    "receive_updateMinimapSquadron",
    "receive_removeMinimapSquadron",
    "receive_wardAdded",
    "receive_wardRemoved",
    "receiveShotKills",
    # 15.10.0's shield-damage broadcast (Bermuda Triangle event era): args
    # "i32 victimId, i32 hitOwnerId, u32 shieldDamage, u8 hitYaw". Newer than
    # every reference def, so the id is pinned per version like damageStat.
    "receiveShieldDamageInfo",
    "receiveDamageStat",
    # E27 squadron-state avatar methods (the plane-follow card's HP /
    # per-plane HP / damage / boost / consumable / death streams). The
    # reference defs ship them through 15.7; the 15.8+ rows pin the ids via
    # EMPIRICAL_OVERRIDES (def-derived with exposed_index.py, anchors
    # matched) — every field is Option so an unpinned version resolves
    # `None` and decodes nothing instead of plausible garbage.
    "receive_squadronHealth",
    "receive_squadronPlanesHealth",
    "receive_squadronDamage",
    "receive_changeThrottleMode",
    "squadronConsumableUsed",
    "squadronConsumableStopWorking",
    "receive_planeDeath",
    "receive_squadronNotify",
    "receive_deactivateSquadron",
    "onChatMessage",
    "onAchievementEarned",
    "onArenaStateReceived",
]

# Fields emitted as `Option<i32>`: the reference entity defs don't expose every
# method the replay stream carries, so a missing def resolves to `None` (the
# decoder then leaves that stream empty) instead of a bogus id.
OPTIONAL_FIELDS = {
    "avatar_receive_damage_stat",
    "avatar_receive_shield_damage_info",
    "avatar_receive_plane_projectile_packs",
    "avatar_receive_depth_charges_packs",
    "avatar_receive_squadron_health",
    "avatar_receive_squadron_planes_health",
    "avatar_receive_squadron_damage",
    "avatar_receive_change_throttle_mode",
    "avatar_squadron_consumable_used",
    "avatar_squadron_consumable_stop_working",
    "avatar_receive_plane_death",
    "avatar_receive_squadron_notify",
    "avatar_receive_deactivate_squadron",
}

# Fields whose def-derived id is NOT trusted yet: newer reference defs started
# shipping `receiveDamageStat` (they used to be absent — hence the Option), but
# the per-version ids have not been validated against real captures. Keep the
# def-derived value suppressed (`None`) so regeneration stays stable and the
# stream stays empty until each version is pinned empirically; the 15.8.0
# empirical override below still carries its capture-verified id.
DEF_ID_SUPPRESSED = {
    "avatar_receive_damage_stat",
    # E29: def-derived (132 in the 15.8.0 table) but the PLANE_PROJECTILE
    # bomb-pack layout has no wire verification yet — keep the stream inert
    # (None) outside the explicitly pinned rows so regeneration cannot
    # silently arm an unverified decoder on an older row.
    "avatar_receive_plane_projectile_packs",
    # E29: def-derived (135 in the 15.8.0 table) but the DEPTH_CHARGE
    # element layout has no wire verification yet — keep the stream inert
    # (None) outside the explicitly pinned rows so regeneration cannot
    # silently arm an unverified decoder on an older row.
    "avatar_receive_depth_charges_packs",
}

# Rows for versions the reference entity definitions don't ship yet, derived
# empirically from captured replays (decode a real 15.8 .wowsreplay, identify
# each method by wire shape). Each override merges over the nearest older
# generated row; the id drift it captures is documented per version below.
#
# E10 cross-check (2026-09-20): the full 15.8.0 exposed table was recomputed
# from the authoritative entity defs of game build 13187581 (the exact build
# the captured replay records with) via `scripts/experiments/exposed_index.py`
# — the algorithm replays `game-assets`'s `parse_scripts` (interface
# inheritance, first-occurrence dedup, stable sort by wire size with
# VariableLengthHeaderSize added after 0xffff saturation). It reproduces the
# anchors 11/13 exact, plus damageStat=163 with its verified 137-call count
# landing on the same id. The two disagreements are STALE PINS, not rule
# errors, and the pins deliberately win (decode behaviour must not change
# silently):
#   - explosions: def-derived 131 (the whole battle-effect cluster shifted +3
#     from 15.7: artillery 123→126, torps 124→127, shotKills 127→130,
#     updateSquadron 142→145 — every one of those verified on the wire and
#     matching the defs; explosions is the same +3: 128→131). The shipped 128
#     is the unshifted 15.7 carryover; ids 128–131 are all silent in the
#     verification replay (no missiles fired, no explosion stream), so the
#     pin was never falsified there.
#   - receiveDepthChargesPacks (E29): the defs DO expose the method (id 135
#     in the 15.8.0 build-13187581 table), but the pack's element layout is
#     def-derived only — no 15.8+ ASW capture has verified it on the wire —
#     so the def-derived value is suppressed (None) like damageStat and the
#     id rides the per-version empirical overrides below.
#   - wardRemoved: def-derived 51 (and 15.7's verified row also says 51). The
#     shipped 50 is a misattribution: id 50 is `receive_removeSquadron` — in
#     the verification replay ids 49 (removeMinimapSquadron) and 50 fire as
#     perfectly paired events (same 237 PLANE_IDs at identical timestamps),
#     while wardAdded (id 112, also def-derived and matching its pin) never
#     fires and no wardAdded-shaped payload exists anywhere — no ward can be
#     removed that was never added. Both methods are single-PLANE_ID calls,
#     which is how the shapes were confused.
# Resolving either pin is a deliberate decode-behaviour change for a future
# PR; until then the table below stays authoritative for decoding.
EMPIRICAL_OVERRIDES: dict[tuple[int, int, int], dict[str, int]] = {
    # 15.8.0: three avatar methods inserted below the battle-effect cluster
    # shift it +3 (artillery 123→126, torpedoes 124→127, shotKills 127→130,
    # updateSquadron 142→145); squadron add/minimap ids keep their 15.7
    # values; receiveDamageStat sits at 163 (verified: 137 calls on the
    # recorder's avatar in a full-battle capture — newer reference defs also
    # expose the method, but those ids are still suppressed pending
    # per-version validation, see DEF_ID_SUPPRESSED).
    (15, 8, 0): {
        "avatar_receive_artillery_shots": 126,
        "avatar_receive_torpedoes": 127,
        # E29 (2026-12-11): receivePlaneProjectilePack at 132 — def-derived
        # straight off the same build-13187581 Avatar table (the snapshot
        # embedded as AVATAR_TABLE_15_8_0), NOT yet wire-verified: the
        # local corpus carries no 15.8+ CV / operation "call bombers"
        # battle, so the decoder shape-gates every pack and degrades to an
        # empty stream on a misparse until a real capture confirms the
        # layout end-to-end.
        "avatar_receive_plane_projectile_packs": 132,
        # E29 (2026-12-11): receiveDepthChargesPacks at 135 — def-derived
        # straight off the authoritative build-13187581 Avatar table (the
        # snapshot embedded as AVATAR_TABLE_15_8_0), NOT yet wire-verified:
        # the local corpus carries no 15.8+ ASW battle, so the decoder
        # shape-gates every charge and degrades to an empty stream on a
        # misparse until a real capture confirms the layout end-to-end.
        "avatar_receive_depth_charges_packs": 135,
        "avatar_receive_shot_kills": 130,
        "avatar_receive_update_squadron": 145,
        # E10 def-derived corrections, adopted 2026-09-21 (user-approved
        # decode behaviour change): explosions rides the same +3 battle-
        # effect cluster shift as artillery/torps/shotKills (128 is the
        # unshifted 15.7 carryover); id 50 is receive_removeSquadron (fires
        # paired with removeMinimapSquadron@49 on identical PLANE_IDs while
        # wardAdded never fires), wardRemoved sits at 51.
        "avatar_receive_explosions": 131,
        "avatar_receive_ward_removed": 51,
        "avatar_receive_damage_stat": 163,
        "avatar_on_chat_message": 151,
        "avatar_on_achievement_earned": 58,
        "avatar_on_arena_state_received": 153,
        # E27 squadron-state ids (2026-11-08): def-derived via
        # scripts/experiments/exposed_index.py from the 15.9.0 entity defs
        # (defs/defs159, build 13357625 — verified def-for-def identical to
        # the 15.8.0 pins for every previously shipped field, so this row
        # serves both versions and 15.9 replays ride it via the era floor),
        # updateSquadron/artillery/damageStat anchors matched. Wire-validated
        # on the E27 capture wave (health fraction 1.0→decaying, boost
        # toggles, Used→StopWorking consumable windows, per-death arrays).
        "avatar_receive_squadron_health": 84,
        "avatar_receive_squadron_planes_health": 94,
        "avatar_receive_squadron_damage": 87,
        "avatar_receive_change_throttle_mode": 62,
        "avatar_squadron_consumable_used": 149,
        "avatar_squadron_consumable_stop_working": 68,
        "avatar_receive_plane_death": 147,
        "avatar_receive_squadron_notify": 61,
        "avatar_receive_deactivate_squadron": 59,
    },
    # 15.10.0 (build 13533378, the Bermuda Triangle event client): def-derived
    # from the authoritative entity defs extracted from the local install
    # (2026-11-05, `scripts/experiments/exposed_index.py` — the E10 rule set,
    # interface inheritance + stable wire-size sort) and wire-validated on the
    # same-day event capture. One new avatar client method,
    # `receiveShieldDamageInfo` (args `i32 victimId, i32 hitOwnerId,
    # u32 shieldDamage, u8 hitYaw` — the shield-damage broadcast of the
    # 15.10 shield mechanic), inserts below the battle-effect cluster and
    # shifts every exposed id ≥ 87 up by one (artillery 126→127, torpedoes
    # 127→128, shotKills 130→131, explosions 131→132, updateSquadron 145→146,
    # damageStat 163→164, chat 151→152, arena 153→154, minimapVision 155→156);
    # ids below the insertion point keep their 15.8/15.9 values (verified
    # def-for-def against build 13357625: 15.9.0's table is identical to the
    # 15.8.0 pins, so 15.9 replays correctly ride the 15.8 row via the era
    # floor and get no row of their own). Wire counts on the event capture
    # match the def-derived ids: artillery=127 (956 calls), torpedoes=128 (48),
    # shotKills=131 (777), explosions=132 (20), damageStat=164 (58),
    # chat=152 (1), arenaState=154 (1), shieldDamageInfo=87 (200 calls, 13-byte
    # args whose victim/attacker/damage fields join the shield HP stream).
    (15, 10, 0): {
        "avatar_receive_artillery_shots": 127,
        "avatar_receive_torpedoes": 128,
        # E29 (2026-12-11): the 15.10 shield insert at 87 shifts the
        # def-derived 132 up one — same treatment as the 15.8 pin above
        # (def-derived, no wire verification yet, decoder shape-gated).
        "avatar_receive_plane_projectile_packs": 133,
        # E29 (2026-12-11): the 15.10 shield insert at 87 shifts the
        # def-derived 135 up one — same treatment as the 15.8 pin above
        # (def-derived, no wire verification yet, decoder shape-gated).
        "avatar_receive_depth_charges_packs": 136,
        "avatar_receive_shot_kills": 131,
        "avatar_receive_explosions": 132,
        "avatar_receive_torpedo_direction": 114,
        "avatar_receive_add_squadron": 117,
        "avatar_receive_update_squadron": 146,
        "avatar_receive_add_minimap_squadron": 102,
        "avatar_receive_update_minimap_squadron": 94,
        "avatar_receive_remove_minimap_squadron": 49,
        "avatar_receive_ward_added": 113,
        "avatar_receive_ward_removed": 51,
        "avatar_receive_damage_stat": 164,
        "avatar_on_chat_message": 152,
        "avatar_on_achievement_earned": 58,
        "avatar_on_arena_state_received": 154,
        "avatar_receive_shield_damage_info": 87,
        # E27 squadron-state ids (2026-11-08): recomputed from the
        # authoritative entity defs of game build 13533378 (defs1510
        # extraction, scripts/experiments/exposed_index.py); anchors
        # updateSquadron=146 / artillery=127 / damageStat=164 / chat=152
        # reproduce the shipped row exactly. The 15.10 shield insert at 87
        # shifts every exposed id >= 87 up one (planesHealth 94→95, damage
        # 87→88, consumableUsed 149→150, planeDeath 147→148); ids below 87
        # keep their 15.8/15.9 values (health=84, throttle=62,
        # stopWorking=68, notify=61, deactivate=59).
        "avatar_receive_squadron_health": 84,
        "avatar_receive_squadron_planes_health": 95,
        "avatar_receive_squadron_damage": 88,
        "avatar_receive_change_throttle_mode": 62,
        "avatar_squadron_consumable_used": 150,
        "avatar_squadron_consumable_stop_working": 68,
        "avatar_receive_plane_death": 148,
        "avatar_receive_squadron_notify": 61,
        "avatar_receive_deactivate_squadron": 59,
    },
}

EMPIRICAL_NOTES = {
    (
        15,
        10,
        0,
    ): """    // 15.10.0 has no reference entity definitions yet — this row is derived
    // from the authoritative entity defs of game build 13533378 extracted from
    // the local install (see EMPIRICAL_OVERRIDES): receiveShieldDamageInfo (the
    // 15.10 shield mechanic's damage broadcast, args `i32 victimId, i32
    // hitOwnerId, u32 shieldDamage, u8 hitYaw`) inserts at 87 and shifts every
    // exposed id ≥ 87 up by one; ids below 87 keep their 15.8/15.9 values.
    // 15.9.0's def-derived table is identical to the 15.8.0 pins (verified
    // against build 13357625), so no 15.9 row exists — those replays ride the
    // 15.8 row via the era floor. The vehicle-side shield/overheat method ids
    // are NOT avatar table material: they pin in `layout_tables`
    // (VEHICLE_GUN_STATE_LAYOUT) next to the E11 exact-minor ids.
    // The E27 squadron-state ids (health=84, planesHealth=95, damage=88,
    // throttle=62, consumableUsed=150, stopWorking=68, planeDeath=148,
    // notify=61, deactivate=59) are recomputed from the authoritative
    // entity defs of game build 13533378 (defs1510 extraction,
    // scripts/experiments/exposed_index.py); anchors updateSquadron=146 /
    // artillery=127 / damageStat=164 / chat=152 reproduce the shipped row
    // exactly, and the shield insert at 87 explains every id that moved.
    // The E29 depth-charge pin rides the same insert:
    // receiveDepthChargesPacks 135→136 (def-derived, wire-unverified,
    // decoder shape-gated — see the 15.8 row). The E29 plane-projectile
    // pin rides it too: receivePlaneProjectilePack 132→133 (same
    // def-derived / wire-unverified / shape-gated treatment).""",
    (
        15,
        8,
        0,
    ): """    // 15.8.0 has no reference entity definitions yet — this row is derived
    // empirically from captured 15.8 replays (see `EMPIRICAL_OVERRIDES` in
    // scripts/gen_method_tables.py): three avatar methods inserted below the
    // battle-effect cluster shift it +3 (artillery 123→126, torpedoes
    // 124→127, shotKills 127→130, updateSquadron 142→145), while the
    // squadron add/minimap ids keep their 15.7 values; receiveDamageStat
    // sits at 163. E10 (2026-09-20): recomputed from the authoritative entity
    // defs of game build 13187581 — 13/13 anchors reproduce exactly after
    // adopting the two def-derived corrections (2026-09-21, user-approved
    // decode behaviour change): explosions=131 (the same +3 cluster shift as
    // artillery/torps/shotKills; 128 was the unshifted 15.7 carryover and
    // names updateMissileWaypoints) and wardRemoved=51 (id 50 is
    // receive_removeSquadron — it fires paired with
    // removeMinimapSquadron@49 on identical PLANE_IDs while wardAdded never
    // fires; the def-derived full table lives in the tests module with the
    // evidence).
    // onChatMessage sits at 151 (args decode as plaintext
    // chat: `i32 playerId, STRING namespace, STRING message, STRING unk` —
    // "battle_team" namespaces and real CJK/Latin text observed);
    // onAchievementEarned stays at 58 with args `i32 playerId, u32
    // achievementId` whose ids match the playersPublicInfo achievement
    // list in the same capture. onArenaStateReceived sits at 153 (args
    // `i64 arenaId, i8 teamBuildTypeId, BLOB×3` — the players blob pickles
    // the full 24-player roster; shape-verified against the descriptor).
    // The E27 squadron-state ids (health=84, planesHealth=94, damage=87,
    // throttle=62, consumableUsed=149, stopWorking=68, planeDeath=147,
    // notify=61, deactivate=59) are def-derived via
    // scripts/experiments/exposed_index.py from the 15.9.0 entity defs
    // (defs/defs159, build 13357625 — verified def-for-def identical to the
    // 15.8.0 pins for every previously shipped field),
    // updateSquadron/artillery/damageStat anchors matched; this row serves
    // 15.8 and 15.9 alike (15.9 replays ride it via the era floor).
    // The E29 depth-charge pin (receiveDepthChargesPacks=135) reads
    // straight off the same build-13187581 Avatar table; its pack layout
    // is def-derived only (no 15.8+ ASW capture yet), so the decoder
    // shape-gates every charge and degrades to an empty stream on a
    // misparse.
    // The E29 plane-projectile pin (receivePlaneProjectilePack=132) reads
    // off the same Avatar table; its bomb-pack layout is def-derived only
    // (no 15.8+ CV / operation capture yet), so the decoder shape-gates
    // every pack and degrades to an empty stream on a misparse.""",
}


# The complete 15.8.0 Avatar exposed-method table (E10): id -> method name for
# every client method, recomputed from the authoritative entity defs of game
# build 13187581 (the exact build the captured 15.8.0 replay records with) via
# `scripts/experiments/exposed_index.py` — the same algorithm the vendored
# game-assets `parse_scripts` implements. Wire-validated on the full-battle
# capture: 100% of the 64 distinct method ids observed on avatar entities
# (66,186 calls) resolve to a name in this table. Emitted into the tests
# module of the generated file (research artifact for upcoming decoders:
# updateMinimapVisionInfo=155, clientInsideSmoke=33, squadronConsumableUsed=149,
# ownSmokeCreated=32, vehicleLeaveSmoke=10, notifyAboutSmokePenalty=11, ...).
# `--defs` re-verifies this list against a fresh extraction and hard-fails on
# any diff (the defs are the source of truth, this literal is a snapshot).
AVATAR_TABLE_15_8_0: list[tuple[int, str]] = [
    (0, "commitStats"),
        (1, "onBattleEnd"),
        (2, "onBattleInterrupted"),
        (3, "onEndTerrainCollision"),
        (4, "onWorldStateReceived"),
        (5, "createDynamicDivision"),
        (6, "leaveDynamicDivision"),
        (7, "clearSubmarineHydrophone"),
        (8, "hideIntuitionIndicator"),
        (9, "hideHydrophoneIndicator"),
        (10, "vehicleLeaveSmoke"),
        (11, "notifyAboutSmokePenalty"),
        (12, "ownSmokeStartsFade"),
        (13, "capturedAsAGoal"),
        (14, "setIntuitionAngle"),
        (15, "setSubSkillAlert"),
        (16, "updateDetectionBySurfaceHydrophone"),
        (17, "diplomacyRejection"),
        (18, "onEvaluationAccepted"),
        (19, "updateMissileThreatStatus"),
        (20, "onLeaveDivision"),
        (21, "onConsumableModeChanged"),
        (22, "targetLoss"),
        (23, "receive_victoryPoints"),
        (24, "receiveShootDC"),
        (25, "onEndShipCollision"),
        (26, "artilleryAlert"),
        (27, "changePreBattleGrants"),
        (28, "onActionFailed"),
        (29, "startAppearing"),
        (30, "startDissapearing"),
        (31, "surfaceHydrophoneRemoveTarget"),
        (32, "ownSmokeCreated"),
        (33, "clientInsideSmoke"),
        (34, "updateBuoyancyRudderCruise"),
        (35, "onOwnerChanged"),
        (36, "onInviteRevoked"),
        (37, "onInviteRejected"),
        (38, "onInviteAccepted"),
        (39, "revokeInvite"),
        (40, "ownSmokeTimeLifeChanges"),
        (41, "onOilLeakStateChanged"),
        (42, "receiveTorpedoArmed"),
        (43, "receiveTorpedoSwitch"),
        (44, "receiveTorpedoSwitchAcoustic"),
        (45, "receiveTorpedoChasingSwitch"),
        (46, "torpedoParamsUpdate"),
        (47, "onSuccessiveTeamShots"),
        (48, "killMinefield"),
        (49, "receive_removeMinimapSquadron"),
        (50, "receive_removeSquadron"),
        (51, "receive_wardRemoved"),
        (52, "receive_startManeuvering"),
        (53, "receive_stopManeuvering"),
        (54, "receive_squadronOutOfFuel"),
        (55, "receive_dropJato"),
        (56, "onCheckGamePing"),
        (57, "onCheckCellPing"),
        (58, "onAchievementEarned"),
        (59, "receive_deactivateSquadron"),
        (60, "receive_squadronOutOfBounds"),
        (61, "receive_squadronNotify"),
        (62, "receive_changeThrottleMode"),
        (63, "receive_changeTurnMode"),
        (64, "receive_changeTurnDirection"),
        (65, "squadronConsumablePaused"),
        (66, "ownSquadronConsumableInterrupted"),
        (67, "squadronConsumableInterrupted"),
        (68, "squadronConsumableStopWorking"),
        (69, "receive_squadronInsideEnemyAura"),
        (70, "receive_squadronAuraThreatCount"),
        (71, "receive_squadronUnderFighterAttack"),
        (72, "receive_squadronUnderAimedFire"),
        (73, "receive_squadronChangeTeamAtMinimap"),
        (74, "receive_squadronChangeTeamAtWorld"),
        (75, "receive_fireExtinguishingStateChanged"),
        (76, "onShutdownTime"),
        (77, "deactivateAirSupport"),
        (78, "receive_changeState"),
        (79, "receive_squadronVisibilityChanged"),
        (80, "squadronConsumableSelected"),
        (81, "squadronConsumableEnabled"),
        (82, "receiveAcousticTargetID"),
        (83, "receiveVehicleDeath"),
        (84, "receive_squadronHealth"),
        (85, "receive_missileStateChanged"),
        (86, "receiveOilLeakPosition"),
        (87, "receive_squadronDamage"),
        (88, "beginOwnerlessTracers"),
        (89, "endOwnerlessTracers"),
        (90, "updateOwnerlessAuraState"),
        (91, "onMinimapAttention"),
        (92, "receiveMissileDamage"),
        (93, "receive_updateMinimapSquadron"),
        (94, "receive_squadronPlanesHealth"),
        (95, "onTerrainCollision"),
        (96, "updateOwnerlessTracersPosition"),
        (97, "receiveTorpedoSynchronization"),
        (98, "onShipCollision"),
        (99, "onDrawMinefieldPrediction"),
        (100, "receiveMissileKill"),
        (101, "receive_addMinimapSquadron"),
        (102, "drawDebugCross"),
        (103, "receive_teleportSquadron"),
        (104, "drawSphere"),
        (105, "receiveTorpedoManeuverEnd"),
        (106, "activateAirSupport"),
        (107, "drawDebugCircle"),
        (108, "receive_waterLaunchpadGenerated"),
        (109, "drawDebugLine"),
        (110, "drawCylinder"),
        (111, "drawCapsule"),
        (112, "receive_wardAdded"),
        (113, "receiveTorpedoDirection"),
        (114, "drawBoundingBox"),
        (115, "receiveMissile"),
        (116, "receive_addSquadron"),
        (117, "receiveSignedCommand"),
        (118, "receivePublicIntStat"),
        (119, "receivePublicFloatStat"),
        (120, "debugExec"),
        (121, "drawDebugLines"),
        (122, "onConnected"),
        (123, "receiveShellInfo"),
        (124, "onGameRoomStateChanged"),
        (125, "onNewPlayerSpawnedInBattle"),
        (126, "receiveArtilleryShots"),
        (127, "receiveTorpedoes"),
        (128, "updateMissileWaypoints"),
        (129, "resetMissileWaypoints"),
        (130, "receiveShotKills"),
        (131, "receiveExplosions"),
        (132, "receivePlaneProjectilePack"),
        (133, "receivePlaneSkipBombPacks"),
        (134, "receivePlaneRocketPacks"),
        (135, "receiveDepthChargesPacks"),
        (136, "receiveLaserBeams"),
        (137, "receiveSectorWaveShots"),
        (138, "receivePingerShots"),
        (139, "receivePingerShotKills"),
        (140, "addMinefield"),
        (141, "receiveMines"),
        (142, "receiveMineKills"),
        (143, "receiveProjectileTrace"),
        (144, "receiveDamageReport"),
        (145, "receive_updateSquadron"),
        (146, "receive_resetWaypoints"),
        (147, "receive_planeDeath"),
        (148, "receive_refresh"),
        (149, "squadronConsumableUsed"),
        (150, "receive_CommonCMD"),
        (151, "onChatMessage"),
        (152, "onDisconnectedFromServer"),
        (153, "onArenaStateReceived"),
        (154, "receiveChatHistory"),
        (155, "updateMinimapVisionInfo"),
        (156, "onBattleAchievementsRestored"),
        (157, "receiveAvatarInfo"),
        (158, "onEnterPreBattle"),
        (159, "receivePlayerData"),
        (160, "updatePreBattlesInfo"),
        (161, "onBuildingSpawned"),
        (162, "onBuildingsDataChanged"),
        (163, "receiveDamageStat"),
        (164, "inviteToPreBattle"),
        (165, "onInviteSent"),
        (166, "rejectInvite"),
        (167, "updateCoolDown"),
        (168, "updateSurfaceHydrophone"),
        (169, "updateSurfaceHydrophoneBroadcast"),
        (170, "increaseConsumablesCount"),
        (171, "increaseSquadronsConsumablesCount"),
        (172, "onPlaySound"),
        (173, "receiveScreenMessage"),
        (174, "receiveLowerLogMessage"),
        (175, "updateGameParams"),
        (176, "receiveOwnerlessBubbles"),
        (177, "onFeedback"),
        (178, "dev_receiveNavigationDebugData"),
        (179, "receivePingerLaunchPosition"),
]

# The complete 15.8.0 Vehicle exposed-method table, same provenance as
# AVATAR_TABLE_15_8_0. Wire-validated on the same capture: 100% of the 30
# distinct method ids observed on Vehicle (type-2) entities (11,178 calls)
# resolve here.
VEHICLE_TABLE_15_8_0: list[tuple[int, str]] = [
    (0, "makeShipCracksActive"),
    (1, "stopVarys"),
    (2, "forceReloadTorpedoes"),
    (3, "resetResettableWaveEnemyHits"),
    (4, "onNewWaveHornWave"),
    (5, "onCrashCrewEnable"),
    (6, "onCrashCrewDisable"),
    (7, "onCollisionWarningStateChanged"),
    (8, "syncTorpedoState"),
    (9, "useAntiMissile"),
    (10, "resetPinger"),
    (11, "onConsumableInterrupted"),
    (12, "onConsumablePaused"),
    (13, "stopFullScreenEffect"),
    (14, "onWeaponStateSwitched"),
    (15, "onConsumableSelected"),
    (16, "onConsumableEnabled"),
    (17, "onAirDefenseAimedFireStateChanged"),
    (18, "changeFireImmunity"),
    (19, "forceSink"),
    (20, "bodySinkPartLurched"),
    (21, "shootATBAGuns"),
    (22, "syncSurfacingTime"),
    (23, "receiveMirrorDamage"),
    (24, "onManualAirFireSet"),
    (25, "setNewSpeed"),
    (26, "useMissile"),
    (27, "shootOnClient"),
    (28, "chargeGuns"),
    (29, "stopShootingGuns"),
    (30, "shootWaveGun"),
    (31, "onPingDeactivated"),
    (32, "resetEnemyHit"),
    (33, "receiveHitLocationStateChange"),
    (34, "setAmmoForWeapon"),
    (35, "shootDepthCharge"),
    (36, "syncRageMode"),
    (37, "receivePingerShot"),
    (38, "onRespawned"),
    (39, "prepareChargeLaser"),
    (40, "updateWaveEnemyHit"),
    (41, "syncWaveGun"),
    (42, "teleport"),
    (43, "receiveUpdateAcousticHitFromEnemy"),
    (44, "drawSplash"),
    (45, "syncTorpedoTube"),
    (46, "drawDebugCross"),
    (47, "drawSphere"),
    (48, "shootTorpedo"),
    (49, "onPingerWaveEnemyHit"),
    (50, "drawDebugCircle"),
    (51, "receiveWaveFromEnemy"),
    (52, "drawDebugLine"),
    (53, "drawCylinder"),
    (54, "drawCapsule"),
    (55, "drawBoundingBox"),
    (56, "kill"),
    (57, "receiveBubbles"),
    (58, "debugExec"),
    (59, "drawDebugLines"),
    (60, "receiveSomeSplashInfo"),
    (61, "dev_receiveHitLocationDamage"),
    (62, "setTimesToBurn"),
    (63, "onPlayEffect"),
    (64, "onPlaySound"),
    (65, "addSubmarineHydrophoneTargets"),
    (66, "syncGun"),
    (67, "syncShipCracks"),
    (68, "setUniqueSkills"),
    (69, "setConsumables"),
    (70, "setSqsConsumables"),
    (71, "uniqueTriggerActivated"),
    (72, "onConsumableUsed"),
    (73, "setAirDefenseState"),
    (74, "receiveGunSyncRotations"),
    (75, "updateInvisibleWavedPoint"),
    (76, "receiveEnemyHitWaveDump"),
    (77, "setWildFireState"),
    (78, "reloadWeapon"),
    (79, "startFullScreenEffect"),
    (80, "receiveHitLocationsInitialState"),
    (81, "receiveDamagesOnShip"),
    (82, "syncShipPhysics"),
    (83, "setReloadingStateForWeapon"),
]


def to_snake(name: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def version_key(dir_name: str):
    return tuple(int(x) for x in dir_name.split("_"))


def validate_against_defs(defs_dir: str, rows: list) -> None:
    """E10: recompute the 15.8.0 exposed tables from the game-install defs.

    Two checks, both informational for the emitted output (the pinned ids
    always win): (1) the embedded full-table snapshots must match the fresh
    computation exactly — a diff hard-fails, the defs are the source of truth;
    (2) the pinned 15.8.0 ids are compared against the def-derived values —
    the two known-stale pins (explosions, wardRemoved; see the comment above
    EMPIRICAL_OVERRIDES for the evidence) report as DIFF and keep the pin.
    """
    from pathlib import Path

    sys.path.insert(
        0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "experiments")
    )
    from exposed_index import exposed_index  # noqa: E402

    fresh = {
        "Avatar": exposed_index(Path(defs_dir), "Avatar"),
        "Vehicle": exposed_index(Path(defs_dir), "Vehicle"),
    }
    for name, snapshot in (
        ("Avatar", AVATAR_TABLE_15_8_0),
        ("Vehicle", VEHICLE_TABLE_15_8_0),
    ):
        got = sorted((idx, n) for n, idx in fresh[name].items())
        if got != snapshot:
            sys.exit(
                f"--defs: {name} table differs from the embedded 15.8.0 "
                "snapshot — the extraction and the snapshot disagree; "
                "recompute the snapshot before regenerating."
            )
    row = next((r for r in rows if r["version"] == (15, 8, 0)), None)
    if row is None:
        sys.exit("--defs: no 15.8.0 row to validate")
    print("--defs: full tables recompute cleanly from the defs", file=sys.stderr)
    anchors = list(AVATAR_METHODS)
    if "receiveDamageStat" not in anchors:
        anchors.append("receiveDamageStat")
    for m in anchors:
        pin = row.get(f"avatar_{to_snake(m)}")
        got = fresh["Avatar"].get(m)
        tag = "OK  " if pin == got else "DIFF"
        print(f"--defs: {tag} {m}: pin={pin} defs={got}", file=sys.stderr)


def main() -> None:
    args = sys.argv[1:]
    defs_dir = None
    if "--defs" in args:
        i = args.index("--defs")
        if i + 1 >= len(args):
            sys.exit("--defs requires a directory argument")
        defs_dir = args[i + 1]
        del args[i : i + 2]
    if len(args) != 1:
        sys.exit(__doc__)
    # Pure-LF output so `>` redirection on Windows doesn't inject CRLF that
    # `cargo fmt` would then strip (keeping regeneration fmt-stable).
    sys.stdout.reconfigure(newline="\n")
    src_root = args[0]
    sys.path.insert(0, src_root)
    from replay_unpack.clients.wows.helper import get_definitions  # noqa: E402

    versions_dir = os.path.join(
        src_root, "replay_unpack", "clients", "wows", "versions"
    )
    versions = sorted(
        (d for d in os.listdir(versions_dir) if d[0].isdigit()), key=version_key
    )

    rows = []
    for v in versions:
        try:
            defs = get_definitions(v)
        except Exception as exc:  # noqa: BLE001 - report and skip broken defs
            print(f"WARNING: {v}: {exc}", file=sys.stderr)
            continue
        entry = {"version": version_key(v)}
        for entity, methods in (("Avatar", AVATAR_METHODS),):
            try:
                exposed = defs.get_entity_def_by_name(entity).client().get_exposed_index_map()
            except KeyError:
                continue
            names = {m.get_name(): idx for idx, m in enumerate(exposed)}
            for m in methods:
                field = f"{entity.lower()}_{to_snake(m)}"
                if field in DEF_ID_SUPPRESSED:
                    continue
                if m in names:
                    entry[field] = names[m]
        rows.append(entry)

    # Empirical rows for versions newer than the reference defs: merge each
    # override over the nearest older generated row, then append ascending.
    # An override whose version the defs now ship is dropped — the generated
    # row is authoritative and must not be shadowed by a stale capture.
    for ver, overrides in EMPIRICAL_OVERRIDES.items():
        if any(row["version"] == ver for row in rows):
            continue
        base = None
        for row in rows:
            if row["version"] < ver:
                base = row
        merged = dict(base) if base else {}
        merged["version"] = ver
        merged.update(overrides)
        rows.append(merged)
    rows.sort(key=lambda r: r["version"])

    if defs_dir is not None:
        validate_against_defs(defs_dir, rows)

    fields = [f"avatar_{to_snake(m)}" for m in AVATAR_METHODS]

    # Per-field doc comments emitted into the struct. Keep the semantics of
    # Option fields ("unpinned id → empty stream") visible at the use site.
    FIELD_DOCS = {
        "avatar_receive_plane_projectile_packs": [
            "    /// Airstrike bomb-pack launches (receivePlaneProjectilePack,",
            "    /// E29): HE/AP bombs from a squadron — the area-bombing family",
            "    /// behind CV strikes and the operation call-bombers consumables",
            "    /// (incl. the PvE submarine bomber skill). A u8 pack count, each",
            "    /// pack a 29-byte header (u32 bombParamsID, i32 squadronID,",
            "    /// VECTOR3 squadronToTarget, f32 fallTime, f32 timeLeft, u8",
            "    /// count) then per bomb a fixed 15-byte element (u16 shotID,",
            "    /// VECTOR3 impactPoint, u8 planeIndex). The layout is def-derived",
            "    /// and NOT yet wire-verified: `None` on versions without a",
            "    /// pinned id, and the decoder degrades to an empty stream on any",
            "    /// implausible payload instead of surfacing garbage.",
        ],
        "avatar_receive_depth_charges_packs": [
            "    /// Depth-charge pack launches (receiveDepthChargesPacks, E29): the",
            "    /// torpedo pack family shape without its two nullable homing dicts —",
            "    /// a 17-byte pack header (u32 paramsID, i32 ownerID, i32 salvoID,",
            "    /// u32 skinID, u8 count) then per charge a fixed 27-byte element",
            "    /// (VECTOR3 pos, VECTOR3 dir, u16 shotID, u8 armed). The layout is",
            "    /// def-derived and NOT yet wire-verified: `None` on versions without",
            "    /// a pinned id, and the decoder degrades to an empty stream on any",
            "    /// implausible payload instead of surfacing garbage.",
        ],
        "avatar_receive_damage_stat": [
            "    /// Server-authoritative cumulative damage stats (receiveDamageStat).",
            "    /// `None` for versions whose exposed id hasn't been pinned yet — the",
            "    /// decoder then leaves the stream empty and the frontend falls back to",
            "    /// its HP-delta heuristic.",
        ],
        "avatar_on_chat_message": [
            "    /// Battle chat broadcast (onChatMessage): `i32 playerId, STRING",
            "    /// namespace, STRING message, STRING unk`.",
        ],
        "avatar_on_achievement_earned": [
            "    /// In-battle achievement award (onAchievementEarned): `i32 playerId,",
            "    /// u32 achievementId` — ids join to GameParams Achievement entries.",
        ],
        "avatar_on_arena_state_received": [
            "    /// The arena's initial state broadcast (onArenaStateReceived): `i64",
            "    /// arenaId, i8 teamBuildTypeId, BLOB preBattlesInfo, BLOB playersData,",
            "    /// BLOB botsData` — the authoritative per-player entity/team mapping",
            "    /// the roster join is built from.",
        ],
        "avatar_receive_squadron_health": [
            "    /// Squadron total HP fraction (receive_squadronHealth): `u64 PLANE_ID,",
            "    /// f32 hp` where hp is the 0..1 fraction of full squadron HP (1.0 at",
            "    /// launch, decaying as planes take damage). `None` on versions whose",
            "    /// exposed id isn't pinned — the stream then stays empty.",
        ],
        "avatar_receive_squadron_planes_health": [
            "    /// Per-plane HP packing (receive_squadronPlanesHealth): `u64 PLANE_ID,",
            "    /// u64 packed` — a solved 3-bits-per-flying-plane health-band",
            "    /// bitfield (unpack helpers in tauri_shared; evidence in",
            "    /// scripts/experiments/sq_planes_health.md); the decoder keeps",
            "    /// the RAW u64 so the wire stays lossless.",
        ],
        "avatar_receive_squadron_damage": [
            "    /// Squadron damage tick (receive_squadronDamage): `u64 PLANE_ID,",
            "    /// f32 damage, u8 hitType`.",
        ],
        "avatar_receive_change_throttle_mode": [
            "    /// Engine-mode toggle (receive_changeThrottleMode): `u64 PLANE_ID,",
            "    /// i8 mode` — 0 cruise, 1 engine boost (the plane-follow card's",
            "    /// BOOST signal; only {0,1} observed on the wire).",
        ],
        "avatar_squadron_consumable_used": [
            "    /// Squadron consumable activation (squadronConsumableUsed): `u64",
            "    /// PLANE_ID, u8 consumableType` (observed 20/21/22; the def says",
            "    /// CONSUMABLE_USAGE_PARAMS but 14.5 wires ONE byte).",
        ],
        "avatar_squadron_consumable_stop_working": [
            "    /// Squadron consumable effect-window end",
            "    /// (squadronConsumableStopWorking): same shape as Used; Used →",
            "    /// StopWorking brackets the active window.",
        ],
        "avatar_receive_plane_death": [
            "    /// Plane-loss report (receive_planeDeath): `u64 PLANE_ID, ARRAY<u8>",
            "    /// deadIndexes (u8 count prefix), u8 reason, i64 attackerId`.",
        ],
        "avatar_receive_squadron_notify": [
            "    /// Squadron notify enum (receive_squadronNotify): `u64 PLANE_ID,",
            "    /// i8 notify` (observed 1/2/4/5, semantics unanalysed).",
        ],
        "avatar_receive_deactivate_squadron": [
            "    /// Squadron deactivation (receive_deactivateSquadron): `u64 PLANE_ID,",
            "    /// u8 reason` (observed 0..5 — recall/destroyed/fuel transitions).",
        ],
    }

    out = sys.stdout
    w = out.write
    w("//! AUTO-GENERATED by `scripts/gen_method_tables.py` — do not edit by hand.\n")
    w("//!\n")
    w("//! Per-game-version ids of the Avatar/Vehicle client methods the replay\n")
    w("//! decoder consumes. The wire id in EntityMethod (0x08) packets is the\n")
    w("//! method's index in the entity's client-method table sorted by wire size\n")
    w("//! (BigWorld exposed index; stable sort — equal sizes keep XML order). The\n")
    w("//! mapping drifts every game version; see the generator's docstring for the\n")
    w("//! source of truth (replay_unpack entity definitions).\n\n")
    w("/// The method ids one game version's entity definitions resolve to.\n")
    w("#[derive(Debug, Clone, Copy)]\n")
    w("pub struct MethodIds {\n")
    for f in fields:
        for line in FIELD_DOCS.get(f, []):
            w(line + "\n")
        ty = "Option<i32>" if f in OPTIONAL_FIELDS else "i32"
        w(f"    pub {f}: {ty},\n")
    w("}\n\n")
    w("/// (major, minor, patch) → ids, ascending. Produced from every version the\n")
    w("/// reference entity definitions ship.\n")
    w("pub static METHOD_TABLES: &[((u16, u16, u16), MethodIds)] = &[\n")
    for e in rows:
        ver = e["version"]
        note = EMPIRICAL_NOTES.get(ver)
        if note:
            w(note + "\n")
        # Emission shape matches `cargo fmt` canonical formatting exactly
        # (tuple + struct literal wrapped across lines) so regeneration is
        # fmt-stable.
        w(f"    (\n        ({ver[0]}, {ver[1]}, {ver[2]}),\n        MethodIds {{\n")
        for f in fields:
            if f in OPTIONAL_FIELDS:
                w(f"            {f}: {f'Some({e[f]})' if f in e else 'None'},\n")
            else:
                w(f"            {f}: {e.get(f, -1)},\n")
        w("        },\n    ),\n")
    w("];\n")
    tail = """
/// Resolve the method-id table for a `clientVersionFromExe` descriptor value
/// (comma-separated `major,minor,patch[,build]`). Exact version first, else the
/// newest table not newer than the replay, else the oldest table (legacy
/// replays predate the shipped definitions) / newest table (replays from a
/// client newer than every shipped table — ids mostly append, so the newest
/// table is the best guess). `None` (no version string) assumes the newest.
pub fn method_ids_for_version(client_version: Option<&str>) -> &'static MethodIds {
    let key = client_version.and_then(parse_version_key);
    let idx = match key {
        Some(k) => {
            let mut chosen = 0usize;
            for (i, (v, _)) in METHOD_TABLES.iter().enumerate() {
                if *v <= k {
                    chosen = i;
                }
            }
            chosen
        },
        None => METHOD_TABLES.len() - 1,
    };
    &METHOD_TABLES[idx].1
}

/// `\"15,0,0,11791718\"` → `(15, 0, 0)`; malformed input yields `None`.
fn parse_version_key(v: &str) -> Option<(u16, u16, u16)> {
    let mut parts = v.split(',');
    let (Some(a), Some(b), Some(c)) = (parts.next(), parts.next(), parts.next()) else {
        return None;
    };
    Some((
        a.trim().parse().ok()?,
        b.trim().parse().ok()?,
        c.trim().parse().ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Report a corpus-gated test as skipped (or fail when the corpus is
    /// required). Mirrors `packets::tests::corpus_skip`: the 15.8.0 coverage
    /// test below needs a real capture, so without `WOWSP_TEST_REPLAY` it must
    /// SAY it skipped instead of passing silently.
    fn corpus_skip(test_name: &str) {
        eprintln!("skipped: set WOWSP_TEST_REPLAY (corpus-bound test: {test_name})");
        if std::env::var_os("WOWSP_TEST_REQUIRE_CORPUS").is_some() {
            panic!(
                "WOWSP_TEST_REQUIRE_CORPUS is set but WOWSP_TEST_REPLAY is unset: \\
                 cannot run corpus-bound test {test_name}"
            );
        }
    }

    /// Version selection: exact, older-than-all, newer-than-all, malformed.
    #[test]
    fn selects_table_by_version() {
        // Newer than every shipped table falls back to the newest one.
        let newest = method_ids_for_version(Some("99,0,0,1"));
        let last = METHOD_TABLES[METHOD_TABLES.len() - 1].1;
        assert_eq!(
            newest.avatar_receive_explosions,
            last.avatar_receive_explosions
        );
        // Older than every shipped table falls back to the oldest one.
        let oldest = method_ids_for_version(Some("0,9,9,1"));
        let first = &METHOD_TABLES[0].1;
        assert_eq!(
            oldest.avatar_receive_artillery_shots,
            first.avatar_receive_artillery_shots
        );
        assert!(method_ids_for_version(None).avatar_receive_artillery_shots > 0);
        assert!(method_ids_for_version(Some("garbage")).avatar_receive_artillery_shots > 0);
    }

    /// Every table carries the ids the decoder needs (no -1 placeholders in the
    /// shipped versions — a -1 would silently disable that event stream).
    #[test]
    fn all_tables_fully_populated() {
        for (v, t) in METHOD_TABLES {
            for id in [
                t.avatar_receive_artillery_shots,
                t.avatar_receive_torpedoes,
                t.avatar_receive_explosions,
                t.avatar_receive_add_minimap_squadron,
                t.avatar_receive_update_minimap_squadron,
                t.avatar_receive_remove_minimap_squadron,
                t.avatar_receive_ward_added,
                t.avatar_receive_ward_removed,
                t.avatar_receive_shot_kills,
                t.avatar_receive_torpedo_direction,
                t.avatar_receive_add_squadron,
                t.avatar_receive_update_squadron,
            ] {
                assert!(id > 0, "unpopulated id in table {v:?}");
            }
            // The E27 squadron-state (and E29 depth-charge /
            // plane-projectile) fields are Option: a def that predates a
            // method legitimately resolves None, so only the rows that PIN
            // them (the 15.8/15.9 and 15.10 empirical overrides) must carry
            // a live id — never a plain `> 0` over every row.
            if matches!(v, (15, 8, 0) | (15, 10, 0)) {
                for id in [
                    t.avatar_receive_squadron_health,
                    t.avatar_receive_squadron_planes_health,
                    t.avatar_receive_squadron_damage,
                    t.avatar_receive_change_throttle_mode,
                    t.avatar_squadron_consumable_used,
                    t.avatar_squadron_consumable_stop_working,
                    t.avatar_receive_plane_death,
                    t.avatar_receive_squadron_notify,
                    t.avatar_receive_deactivate_squadron,
                    t.avatar_receive_plane_projectile_packs,
                    t.avatar_receive_depth_charges_packs,
                ] {
                    assert!(id.unwrap_or(0) > 0, "unpinned id in table {v:?}");
                }
            }
        }
    }

@@EXPOSED_TABLES@@

    /// The exposed tables are canonical: ids strictly ascending from 0 with
    /// no gaps, names unique.
    #[test]
    fn exposed_tables_15_8_have_canonical_shape() {
        for table in [AVATAR_METHODS_15_8_0, VEHICLE_METHODS_15_8_0] {
            assert!(!table.is_empty());
            assert_eq!(table[0].0, 0, "ids start at 0");
            for (i, (id, _)) in table.iter().enumerate() {
                assert_eq!(*id, i as i32, "ids are dense and ascending");
            }
            let mut names: Vec<&str> = table.iter().map(|(_, n)| *n).collect();
            names.sort_unstable();
            let dense = names.windows(2).all(|w| w[0] != w[1]);
            assert!(dense, "duplicate method names");
        }
    }

    /// The full 15.8.0 Avatar table agrees with the pinned 15.8.0 row on
    /// every id since the 2026-09-21 adoption of the two def-derived
    /// corrections (explosions=131, wardRemoved=51 — see the row's comment
    /// for the wire evidence); this test pins that agreement in code so a
    /// regeneration that reintroduces a stale pin fails loudly.
    #[test]
    fn exposed_table_15_8_matches_pinned_row() {
        let row = method_ids_for_version(Some("15,8,0,13187581"));
        // The 11 verified pins resolve to the row's exact ids.
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_artillery_shots),
            Some("receiveArtilleryShots")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_torpedoes),
            Some("receiveTorpedoes")
        );
        // E29: the plane-projectile pin reads off the same def-derived
        // table (132 — wire verification pending a 15.8+ CV capture).
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_plane_projectile_packs.unwrap()),
            Some("receivePlaneProjectilePack")
        );
        // E29: the depth-charge pin reads off the same def-derived table
        // (135 — wire verification pending a 15.8+ ASW capture).
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_depth_charges_packs.unwrap()),
            Some("receiveDepthChargesPacks")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_torpedo_direction),
            Some("receiveTorpedoDirection")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_add_squadron),
            Some("receive_addSquadron")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_update_squadron),
            Some("receive_updateSquadron")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_add_minimap_squadron),
            Some("receive_addMinimapSquadron")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_update_minimap_squadron),
            Some("receive_updateMinimapSquadron")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_remove_minimap_squadron),
            Some("receive_removeMinimapSquadron")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_ward_added),
            Some("receive_wardAdded")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_shot_kills),
            Some("receiveShotKills")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_damage_stat.unwrap()),
            Some("receiveDamageStat")
        );
        // The two former stale pins were adopted from the def-derived table
        // (2026-09-21, user-approved): explosions rides the +3 battle-effect
        // cluster shift at 131 (128 is updateMissileWaypoints), and
        // wardRemoved moved to 51 (50 is receive_removeSquadron, paired 1:1
        // with removeMinimapSquadron@49 on identical PLANE_IDs).
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_explosions),
            Some("receiveExplosions")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_ward_removed),
            Some("receive_wardRemoved")
        );
        // The nine E27 squadron-state pins resolve to their method names in
        // the same def-derived full table (2026-11-08): each id matches the
        // wire-validated stream shape on the E27 capture wave.
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_squadron_health.unwrap()),
            Some("receive_squadronHealth")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_squadron_planes_health.unwrap()),
            Some("receive_squadronPlanesHealth")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_squadron_damage.unwrap()),
            Some("receive_squadronDamage")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_change_throttle_mode.unwrap()),
            Some("receive_changeThrottleMode")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_squadron_consumable_used.unwrap()),
            Some("squadronConsumableUsed")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_squadron_consumable_stop_working.unwrap()),
            Some("squadronConsumableStopWorking")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_plane_death.unwrap()),
            Some("receive_planeDeath")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_squadron_notify.unwrap()),
            Some("receive_squadronNotify")
        );
        assert_eq!(
            avatar_method_name_15_8_0(row.avatar_receive_deactivate_squadron.unwrap()),
            Some("receive_deactivateSquadron")
        );
    }

    /// E10 against the real replay (skips without `WOWSP_TEST_REPLAY`): every
    /// method id observed on Avatar (type 1) and Vehicle (type 2) entities
    /// must resolve to a name in the 15.8.0 exposed tables. On the reference
    /// capture both cover 100% of distinct ids (64 avatar, 30 vehicle).
    #[test]
    fn exposed_tables_cover_real_replay() {
        let Some(path) = std::env::var("WOWSP_TEST_REPLAY").ok() else {
            corpus_skip("exposed_tables_cover_real_replay");
            return;
        };
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
        let block_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let mut cur = 8;
        let mut client_version: Option<String> = None;
        for i in 0..block_count {
            let bl = u32::from_le_bytes(bytes[cur..cur + 4].try_into().unwrap()) as usize;
            cur += 4;
            if i == 0 {
                if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&bytes[cur..cur + bl])
                {
                    client_version = json
                        .get("clientVersionFromExe")
                        .and_then(|x| x.as_str())
                        .map(str::to_string);
                }
            }
            cur += bl;
        }
        let decoded = crate::packets::decode_replay(
            &bytes[cur..],
            &std::collections::HashSet::new(),
            client_version.as_deref(),
            false,
        )
        .expect("decode must succeed");
        // (entity_type -> method id -> calls) on the wire.
        let mut per_id: std::collections::BTreeMap<(i16, i32), u32> =
            std::collections::BTreeMap::new();
        for (_, eid, mid, _) in &decoded.method_histogram {
            let Some(et) = decoded.kinds.get(eid).map(|k| k.entity_type) else {
                continue;
            };
            *per_id.entry((et, *mid)).or_default() += 1;
        }
        let mut stats: std::collections::BTreeMap<i16, (usize, usize, usize, usize)> =
            std::collections::BTreeMap::new();
        for ((et, mid), n) in &per_id {
            let hit = match et {
                1 => avatar_method_name_15_8_0(*mid).is_some(),
                2 => vehicle_method_name_15_8_0(*mid).is_some(),
                _ => continue,
            };
            let e = stats.entry(*et).or_default();
            e.0 += 1;
            e.2 += *n as usize;
            if hit {
                e.1 += 1;
                e.3 += *n as usize;
            }
        }
        let is_15_8 = client_version.as_deref().and_then(parse_version_key) == Some((15, 8, 0));
        for (et, (distinct, resolved, calls, cov)) in stats {
            eprintln!(
                "[e10] type {et}: {resolved}/{distinct} distinct ids ({:.0}%), \\
{cov}/{calls} calls ({:.0}%)",
                100.0 * resolved as f64 / distinct as f64,
                100.0 * cov as f64 / calls as f64,
            );
            if is_15_8 {
                assert!(
                    resolved * 20 >= distinct * 19,
                    "type {et}: only {resolved}/{distinct} ids resolve in the 15.8.0 tables"
                );
            }
        }
        let unresolved: Vec<String> = per_id
            .keys()
            .filter(|(et, mid)| match et {
                1 => avatar_method_name_15_8_0(*mid).is_none(),
                2 => vehicle_method_name_15_8_0(*mid).is_none(),
                _ => false,
            })
            .map(|(et, mid)| format!("type {et} id {mid}"))
            .collect();
        if !unresolved.is_empty() {
            eprintln!("[e10] unresolved: {}", unresolved.join(", "));
        }
    }
}
"""

    def rust_exposed_static(name: str, table: list, doc: str) -> str:
        entries = "".join(f'        ({idx}, "{n}"),\n' for idx, n in table)
        lines = "".join(f"    /// {line}\n" for line in doc.splitlines())
        return f"{lines}    static {name}: &[(i32, &str)] = &[\n{entries}    ];\n"

    exposed_tables = (
        rust_exposed_static(
            "AVATAR_METHODS_15_8_0",
            AVATAR_TABLE_15_8_0,
            "The complete 15.8.0 Avatar exposed-method table (E10): id -> name\n"
            "for all 180 client methods, recomputed from the entity defs of\n"
            "game build 13187581 (the exact build 15.8.0 replays record with)\n"
            "and wire-validated on a full-battle capture (100% of the 64\n"
            "distinct ids / 66,186 calls observed on avatar entities resolve).\n"
            "Research artifact for upcoming decoders — the packet decoder\n"
            "keeps reading the pinned row above.",
        )
        + "\n"
        + rust_exposed_static(
            "VEHICLE_METHODS_15_8_0",
            VEHICLE_TABLE_15_8_0,
            "The complete 15.8.0 Vehicle exposed-method table, same provenance\n"
            "as AVATAR_METHODS_15_8_0 (84 methods; 100% of the 30 distinct ids\n"
            "/ 11,178 calls observed on Vehicle entities resolve).",
        )
        + "\n"
        + "    /// Binary-search a 15.8.0 exposed table by method id.\n"
        + "    fn exposed_lookup(table: &'static [(i32, &'static str)], id: i32) -> Option<&'static str> {\n"
        + "        table\n"
        + "            .binary_search_by(|(i, _)| i.cmp(&id))\n"
        + "            .ok()\n"
        + "            .map(|idx| table[idx].1)\n"
        + "    }\n"
        + "\n"
        + "    /// Look a 15.8.0 Avatar wire method id up in the exposed table.\n"
        + "    fn avatar_method_name_15_8_0(id: i32) -> Option<&'static str> {\n"
        + "        exposed_lookup(AVATAR_METHODS_15_8_0, id)\n"
        + "    }\n"
        + "\n"
        + "    /// Look a 15.8.0 Vehicle wire method id up in the exposed table.\n"
        + "    fn vehicle_method_name_15_8_0(id: i32) -> Option<&'static str> {\n"
        + "        exposed_lookup(VEHICLE_METHODS_15_8_0, id)\n"
        + "    }"
    )
    tail = tail.replace("@@EXPOSED_TABLES@@", exposed_tables)
    w(tail)


if __name__ == "__main__":
    main()
