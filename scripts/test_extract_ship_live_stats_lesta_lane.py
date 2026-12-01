"""Regression tests for extract_ship_live_stats.py's realm lanes.

The card is baked once per CLIENT (`--realm wg|lesta`): the two clients
share most ship ids while their numbers have diverged, so a replay of one
client must quote that client's card. These tests pin the lane rule that
the whole fix rests on — the Lesta lane reads the Lesta dump and merges NO
number out of the bundled WG encyclopedia (ships_basics.json), whose
hp/det belong to the other client — plus the dump slicer it feeds from.

Run standalone (they are not part of the visual/e2e suites):

    python -m pytest scripts/test_extract_ship_live_stats_lesta_lane.py -q
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract_ship_live_stats import dump_slices, load_dump_root, main  # noqa: E402

SHIP_ID = 3550426576
WG_HP = 108300
LESTA_HP = 91800


def _gameparams_dump() -> dict:
    """One armed Ship entity, in the shape collect_ship_slices picks from:
    an `A_Artillery` block wins the entity pick, the ShipUpgradeInfo chain
    names the hull components the fallback reader stats."""
    ship = {
        "id": SHIP_ID,
        "index": "PRSB710",
        "typeinfo": {"type": "Ship", "species": "Battleship", "nation": "ussr"},
        "level": 10,
        "A_Artillery": {"maxDist": 24700.0, "HP_1": {"barrelDiameter": 0.406}},
        # The Lesta shape: the airstrike keys live NESTED one level down
        # (WG puts them on the block itself) — the lane must still bake asw.
        "A_AirSupport": {
            "DamageAirSupportArmament": {
                "maxDist": 8000.0,
                "chargesNum": 2,
                "reloadTime": 60.0,
            },
        },
        "A_Hull": {
            "health": LESTA_HP,
            "maxSpeed": 29.5,
            "visibilityFactor": 16.2,
            "visibilityFactorByPlane": 13.7,
        },
        "ShipUpgradeInfo": {
            "PRUH710_HULL": {
                "ucType": "_Hull",
                "prev": "",
                "components": {"hull": ["A_Hull"]},
            },
        },
        "ShipAbilities": {
            "AbilitySlot1": {"abils": [["PCY009_CrashCrew", {}]]},
        },
    }
    return {"%s" % SHIP_ID: ship}


@pytest.fixture()
def dump_file(tmp_path: Path) -> Path:
    path = tmp_path / "GameParams_lesta.json"
    path.write_text(json.dumps(_gameparams_dump()), encoding="utf-8")
    return path


def test_dump_slices_picks_the_armed_ship_entity(dump_file: Path):
    slices = dump_slices(load_dump_root(dump_file))
    assert list(slices) == [SHIP_ID]
    assert slices[SHIP_ID]["index"] == "PRSB710"
    assert slices[SHIP_ID]["A_Hull"]["health"] == LESTA_HP


def test_lesta_lane_ignores_the_wg_encyclopedia(dump_file: Path, tmp_path: Path):
    """The core rule: a WG encyclopedia row for the same id must NOT leak
    into the Lesta card. Before the split this is exactly how a Lesta
    replay showed WG HP."""
    basics = tmp_path / "ships_basics.json"
    basics.write_text(
        json.dumps(
            {
                "gameVersion": "15.10.0",
                "ships": {
                    str(SHIP_ID): {
                        "ship_id": SHIP_ID,
                        "name": "WG-side hull",
                        "default_profile": {
                            "hull": {"health": WG_HP},
                            "mobility": {"max_speed": 30.0},
                            "concealment": {
                                "detect_distance_by_ship": 16.5,
                                "detect_distance_by_plane": 16.5,
                            },
                        },
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    out = tmp_path / "ship_live_stats_lesta.json"
    # The real names DB shape ({shipId: {names: {...}}}); the lane reads it
    # only for the "localized name" count, never for a number.
    names = tmp_path / "ship_names.json"
    names.write_text(
        json.dumps({str(SHIP_ID): {"index": "PRSB710", "names": {"ru-RU": "Б710"}}}),
        encoding="utf-8",
    )
    missing_ammo = tmp_path / "no-such-dump.json"
    rc = main(
        [
            "--realm", "lesta",
            "--dump", str(dump_file),
            "--basics", str(basics),
            "--names", str(names),
            "--out", str(out),
            "--ammo-source", str(missing_ammo),
        ]
    )
    assert rc == 0
    baked = json.loads(out.read_text(encoding="utf-8"))
    record = baked[str(SHIP_ID)]
    assert record["hp"] == LESTA_HP
    assert record["det"] == 16.2
    assert record["spd"] == 29.5
    assert record["main"] == 24.7
    assert record["cal"] == 406
    assert record["load"] == ["CrashCrew"]
    # The nested Lesta airstrike block resolves (r 8 km, 2 charges, 60 s).
    assert record["asw"] == {"r": 8.0, "n": 2, "t": 60.0}


def test_wg_lane_still_prefers_the_encyclopedia(tmp_path: Path):
    """The WG lane keeps its historical authority order: a sliced offline
    pack plus the WG encyclopedia, with GameParams as the fallback."""
    slices = tmp_path / "gameparams"
    slices.mkdir()
    (slices / f"{SHIP_ID}.json").write_text(
        json.dumps(_gameparams_dump()[str(SHIP_ID)]), encoding="utf-8"
    )
    basics = tmp_path / "ships_basics.json"
    basics.write_text(
        json.dumps(
            {
                "gameVersion": "15.10.0",
                "ships": {
                    str(SHIP_ID): {
                        "ship_id": SHIP_ID,
                        "default_profile": {"hull": {"health": WG_HP}},
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    out = tmp_path / "ship_live_stats.json"
    names = tmp_path / "ship_names.json"
    names.write_text(
        json.dumps({str(SHIP_ID): {"index": "PRSB710", "names": {"ru-RU": "Б710"}}}),
        encoding="utf-8",
    )
    rc = main(
        [
            "--realm", "wg",
            "--gameparams", str(slices),
            "--basics", str(basics),
            "--names", str(names),
            "--out", str(out),
            "--ammo-source", str(tmp_path / "no-such-dump.json"),
        ]
    )
    assert rc == 0
    record = json.loads(out.read_text(encoding="utf-8"))[str(SHIP_ID)]
    assert record["hp"] == WG_HP
    # The encyclopedia carries no speed here, so the GameParams reading
    # still fills the gap.
    assert record["spd"] == 29.5
