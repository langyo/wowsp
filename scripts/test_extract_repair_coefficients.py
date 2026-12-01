"""Regression tests for extract_repair_coefficients.py's realm lanes.

The Repair-Party coefficient table is baked once per CLIENT
(`--realm wg|lesta`): the two clients tune the consumable apart, so a
recorded replay quotes the table of the client that recorded it. These
tests pin the one field-shape difference the lane normalizes — WG nests
`regenerationHPSpeed` under the variant's `logic` dict, Lesta keeps it
FLAT on the variant (both 15.10 dumps verified) — and the rule that the
WG lane's output is untouched by that reader.

Run standalone (not part of the visual/e2e suites):

    python -m pytest scripts/test_extract_repair_coefficients.py -q
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract_repair_coefficients import bake, regen_speed, ship_coefficient  # noqa: E402

SHIP_ID = 4287542992  # a shared hull the realms tune apart (0.14 vs 0.07)


def _ability(name: str, *, nested: bool, speed: float, work_time: float) -> dict:
    """One regenCrew Ability in either client's field shape."""
    spec = {
        "consumableType": "regenCrew",
        "workTime": work_time,
    }
    if nested:
        spec["logic"] = {"regenerationHPSpeed": speed}
    else:
        spec["regenerationHPSpeed"] = speed
    return {"typeinfo": {"type": "Ability"}, name: spec, "Default": spec}


def _dump(nested: bool, speed: float) -> dict:
    ship = {
        "id": SHIP_ID,
        "index": "PGSB989",
        "typeinfo": {"type": "Ship", "species": "Battleship", "nation": "germany"},
        "ShipAbilities": {
            "AbilitySlot1": {"abils": [["PCY010_RegenCrewPremium", "Default"]], "slot": 1},
        },
    }
    return {
        str(SHIP_ID): ship,
        "PCY010_RegenCrewPremium": _ability(
            "PCY010_RegenCrewPremium", nested=nested, speed=speed, work_time=28.0
        ),
    }


def test_regen_speed_reads_both_field_shapes():
    wg_shape = {"logic": {"regenerationHPSpeed": 0.005}, "workTime": 28.0}
    lesta_shape = {"regenerationHPSpeed": 0.005, "workTime": 28.0}
    assert regen_speed(wg_shape) == 0.005
    assert regen_speed(lesta_shape) == 0.005
    # The nested entry wins when both are present (one field, one truth).
    both = {"logic": {"regenerationHPSpeed": 0.006}, "regenerationHPSpeed": 0.005}
    assert regen_speed(both) == 0.006
    assert regen_speed({"workTime": 28.0}) is None


def test_lesta_flat_speed_bakes_the_same_fraction():
    """The coefficient must not depend on where the speed field lives: the
    same numbers bake the same fraction in both clients' shapes."""
    nested = bake(_dump(nested=True, speed=0.0025))
    flat = bake(_dump(nested=False, speed=0.0025))
    assert nested == flat == {str(SHIP_ID): 0.07}  # 0.0025 x 28 s


def test_ship_coefficient_takes_the_mountable_maximum():
    dump = _dump(nested=False, speed=0.0025)
    dump["PCY002_RegenCrew"] = _ability(
        "PCY002_RegenCrew", nested=False, speed=0.005, work_time=28.0
    )
    dump[str(SHIP_ID)]["ShipAbilities"]["AbilitySlot0"] = {
        "abils": [["PCY002_RegenCrew", "Default"]],
        "slot": 0,
    }
    assert ship_coefficient(dump, dump[str(SHIP_ID)]) == 0.14  # 0.005 x 28 s


def test_zero_and_missing_derivations_stay_out_of_the_table():
    dump = _dump(nested=False, speed=0.0)
    assert bake(dump) == {}
    del dump["PCY010_RegenCrewPremium"]["Default"]["regenerationHPSpeed"]
    assert bake(dump) == {}