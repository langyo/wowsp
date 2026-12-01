#!/usr/bin/env python3
"""Bake `packages/webui/src/data/repair_coefficients.json` — the per-hull
Repair-Party recoverable COEFFICIENT behind the grey HP-bar segment.

The grey segment (repairPool.ts) is the HP an active Repair Party can still
restore. Its budget is `coefficient × maxHp`, and the coefficient is a HULL
property: it belongs in a baked GameParams table, never in the replay stream.

DERIVATION (GameParams, the 15.10 client):

1. Ships are the entities with `typeinfo.type == "Ship"`; the table key is
   the entity's numeric `id` — the SAME id the replay roster carries as
   `shipParamsId` and the webui encyclopedia joins on.
2. A ship's consumables live in `ShipAbilities.AbilitySlot0..N`; each slot's
   `abils` list holds `[abilityEntityName, variantName]` alternatives the
   player picks ONE from (a loadout never stacks two Repair Party charges),
   plus an `AbilitySpecial` slot (event / commander talents).
3. The ability entity (`PCY002_RegenCrew`, `PCY010_RegenCrewPremium`,
   `PCY024_RegenCrewSuper`, `PCY059_RegenCrewPremium_TimeBased`, the
   `PXY*`/event forks…) is a variant dict: `variantName` when present, else
   its `Default` variant. Repair Party is the variant whose
   `consumableType == "regenCrew"`.
4. That variant's modifiers are `logic.regenerationHPSpeed` — the HEAL RATE
   as a FRACTION OF MAX HP PER SECOND — and `workTime` — the seconds one
   charge runs. One charge therefore restores

       fraction = clamp(regenerationHPSpeed × workTime, 0, 1)

   of max HP, which is the coefficient the grey-bar state machine caps its
   pool with. The ship's coefficient is the MAX over every mountable
   regenCrew entry (stock values; a slot's alternatives all count, because
   the replay does not tell us which loadout the player took).
5. `ignoreRegenLimit` never appears true in 15.10 (it would remove the cap
   rather than lift it), so it needs no special case.

A derived 0 is DROPPED rather than baked: `PXSC016_Monster_Cruiser`'s
event-mode regen has a 0.0 speed, i.e. it restores nothing, and a 0
coefficient would pin every grey segment of that hull to nothing forever.
An absent key means "unknown hull" and the consumer falls back to the
documented flat 0.5 (`REPAIR_PARTY_RECOVERABLE_FRAC`).

WHY THE REPLAY STREAM IS NOT THE SOURCE (round-5 probe, a real 15.10 replay
with 36 vehicle builds): the Vehicle create-state property
`regenCrewHpLimit` — the pre-15.10-style absolute cap the earlier slice
carried as `ReplayStream.repairHpCaps` — reads `0.0` for EVERY hull in the
create state, and the live index-33 property updates carry CURRENT HP (a
44600 → 41179 damage trajectory), not a repair cap. That stream was
permanently empty dead data and was removed; this table replaces it.

REALM: one bake per client (`--realm wg|lesta`). The two clients share most
hull ids while their Repair-Party tuning has diverged, so a recorded replay
quotes the table of the client that recorded it: `repair_coefficients.json`
(WG, the historical lane) and `repair_coefficients_lesta.json` (Lesta).
One field-shape difference is normalized in the reader (see `regen_speed`).

Usage:
    python scripts/extract_repair_coefficients.py            # the cache dump
    python scripts/extract_repair_coefficients.py path/to/GameParams.json
    python scripts/extract_repair_coefficients.py --out /tmp/table.json
    python scripts/extract_repair_coefficients.py --realm lesta

The default input is the extraction cache
(`%LOCALAPPDATA%/WoWSP-extract/GameParams.json` on Windows, produced by
`just extract`). The output is committed; re-run this script whenever the
game client version bumps.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections import Counter
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent

CACHE_DIR = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".local/share")) / "WoWSP-extract"
DEFAULT_FULL = CACHE_DIR / "GameParams.json"
DEFAULT_OUT = REPO_ROOT / "packages/webui/src/data/repair_coefficients.json"

# Per-realm bake lanes (see --realm). The two clients share most hull ids
# while their Repair-Party tuning has diverged (62 of 487 shared hulls read a
# different coefficient on the 15.10 dumps — e.g. 4287542992 is 0.14 on WG
# and 0.07 on Lesta), so the grey HP-bar segment of a recorded replay must
# quote the table of the client that recorded it. The WG lane keeps the
# historical input/output paths; the Lesta lane reads the Lesta dump and
# writes the sibling asset the webui answers Lesta lookups from.
LESTA_FULL = CACHE_DIR / "GameParams_lesta.json"
LESTA_OUT = REPO_ROOT / "packages/webui/src/data/repair_coefficients_lesta.json"

# The GameParams consumableType of the Repair Party ability (the same family
# the replay's raw `onConsumableUsed` id 8 maps onto).
REPAIR_PARTY_CONSUMABLE_TYPE = "regenCrew"


def resolve_variant(entity: Any, variant: Any) -> dict[str, Any] | None:
    """The ability entity's variant dict: the named one, else its `Default`.

    Slot entries always name a variant (`["PCY002_RegenCrew", "Default"]`);
    the `Default` fallback covers hand-written / legacy slices whose entry is
    a bare string. Returns None when neither exists.
    """
    if not isinstance(entity, dict):
        return None
    if isinstance(variant, str) and isinstance(entity.get(variant), dict):
        return entity[variant]
    if isinstance(entity.get("Default"), dict):
        return entity["Default"]
    return None


def slot_entries(ship: dict[str, Any]) -> list[tuple[Any, Any]]:
    """Every `(abilityName, variantName)` a ship can mount, slot order."""
    abilities = ship.get("ShipAbilities")
    if not isinstance(abilities, dict):
        return []
    out: list[tuple[Any, Any]] = []
    for key in sorted(k for k in abilities if k.startswith("AbilitySlot")):
        slot = abilities.get(key)
        if not isinstance(slot, dict):
            continue
        for entry in slot.get("abils") or []:
            if isinstance(entry, (list, tuple)):
                name = entry[0] if len(entry) > 0 else None
                variant = entry[1] if len(entry) > 1 else None
            else:
                name, variant = entry, None
            out.append((name, variant))
    return out


def regen_speed(spec: dict[str, Any]) -> float | None:
    """The variant's heal rate as a fraction of max HP per second.

    The two clients carry the field differently: WG nests it under
    `logic.regenerationHPSpeed`, while Lesta keeps it FLAT on the variant
    dict (`spec.regenerationHPSpeed`, with the unit-heal rate beside it as
    `regenerationHPSpeedUnits`) — verified on both 15.10 dumps. The logic
    entry wins when present, the flat field answers otherwise, so one
    reader serves both realms (and a future client that returns to the
    nested shape).
    """
    logic = spec.get("logic")
    speed = logic.get("regenerationHPSpeed") if isinstance(logic, dict) else None
    if isinstance(speed, (int, float)) and not isinstance(speed, bool):
        return float(speed)
    flat = spec.get("regenerationHPSpeed")
    if isinstance(flat, (int, float)) and not isinstance(flat, bool):
        return float(flat)
    return None


def ship_coefficient(full: dict[str, Any], ship: dict[str, Any]) -> float | None:
    """The hull's Repair-Party recoverable fraction, or None when it cannot
    mount one (or the only one it mounts restores nothing — see the header)."""
    best: float | None = None
    for name, variant in slot_entries(ship):
        if not isinstance(name, str):
            continue
        entity = full.get(name)
        if not isinstance(entity, dict):
            continue
        if (entity.get("typeinfo") or {}).get("type") != "Ability":
            continue
        spec = resolve_variant(entity, variant)
        if not isinstance(spec, dict):
            continue
        if spec.get("consumableType") != REPAIR_PARTY_CONSUMABLE_TYPE:
            continue
        speed = regen_speed(spec)
        work_time = spec.get("workTime")
        if speed is None:
            continue
        if not isinstance(work_time, (int, float)) or isinstance(work_time, bool):
            continue
        fraction = float(speed) * float(work_time)
        best = fraction if best is None else max(best, fraction)
    if best is None:
        return None
    return round(max(0.0, min(1.0, best)), 6)


def bake(full: dict[str, Any]) -> dict[str, float]:
    """The whole table: `{"<numeric ship id>": fraction}`, id-sorted."""
    out: dict[str, float] = {}
    for entity in full.values():
        if not isinstance(entity, dict):
            continue
        if (entity.get("typeinfo") or {}).get("type") != "Ship":
            continue
        ship_id = entity.get("id")
        if not isinstance(ship_id, int) or isinstance(ship_id, bool):
            continue
        coefficient = ship_coefficient(full, entity)
        # A 0.0 derivation is "no usable cap" (see the header), not a cap.
        if coefficient is None or coefficient <= 0.0:
            continue
        out[str(ship_id)] = coefficient
    return {sid: out[sid] for sid in sorted(out, key=lambda s: int(s))}


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(
        description="Bake the per-hull Repair-Party recoverable coefficient.",
    )
    ap.add_argument(
        "--realm",
        choices=("wg", "lesta"),
        default="wg",
        help="which client's table to bake (switches the default dump and "
             "output; an explicit positional gameparams / --out overrides)",
    )
    ap.add_argument(
        "gameparams",
        nargs="?",
        type=Path,
        default=None,
        help="full GameParams.json (default: the realm's extraction cache dump)",
    )
    ap.add_argument("--out", type=Path, default=None, help="output path")
    args = ap.parse_args(argv)

    lesta = args.realm == "lesta"
    if args.gameparams is None:
        args.gameparams = LESTA_FULL if lesta else DEFAULT_FULL
    if args.out is None:
        args.out = LESTA_OUT if lesta else DEFAULT_OUT

    if not args.gameparams.is_file():
        print(
            f"error: GameParams not found: {args.gameparams} (run `just extract`)",
            file=sys.stderr,
        )
        return 2
    print(f"loading GameParams: {args.gameparams} …")
    full = json.loads(args.gameparams.read_text(encoding="utf-8"))

    table = bake(full)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(table, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n",
        encoding="utf-8",
        newline="\n",
    )

    values = sorted(table.values())
    try:
        shown = args.out.relative_to(REPO_ROOT)
    except ValueError:
        shown = args.out  # an out-of-tree --out (tests, scratch runs)
    print(
        f"wrote {shown} — {len(table)} hulls, "
        f"{args.out.stat().st_size / 1024:.1f} KiB"
    )
    print(f"  fraction range: {values[0]:g} .. {values[-1]:g}")
    for value, count in Counter(values).most_common(8):
        print(f"  {value:g}: {count} hulls")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
