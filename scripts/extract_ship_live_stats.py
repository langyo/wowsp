#!/usr/bin/env python3
"""Bake `packages/webui/src/data/ship_live_stats.json` — the per-ship combat
card the live-battle panel (`/live`) puts in every roster row and in its hover
flyout.

Why a baked asset: the panel renders a whole battle roster (2 × 12 ships) and
updates it every 3 s, so every value has to be available synchronously. The
ship-detail modal's road (`api.getShipGameparams` per ship) means 24 IPC round
trips per roster; this asset is a single static import instead, and it stays
correct when the game is not installed (the phone build, or a desktop without
GameParams).

Sources, in order of authority per field:

* `res/data/ships_basics.json` — the bundled WG encyclopedia `default_profile`
  copy (same numbers `ships.spec.*` shows in 舰艇查询): main/secondary/torpedo
  ranges, hull HP, top speed and detectability. Preferred whenever the ship is
  present, so the strip never disagrees with the detail modal.
* `res/data/gameparams/<shipId>.json` — the offline GameParams slices:
  * AA aura bands (the encyclopedia's `anti_aircraft` block carries only an
    opaque rating — see `components/ships/antiAir.ts`),
  * the ASW airstrike block (`A_AirSupport`),
  * `ShipAbilities` (the consumable slots — what `data/ship_consumables.json`
    only carries partially, for skill gating),
  * `maxEquippedFlags` (signal-flag capacity),
  * `ShipUpgradeInfo` (the ship's researchable module kinds),
  * the widest main-gun caliber (`barrelDiameter`, the `cal` field — the
    battle HUD reads cruisers CA vs CL from it),
  * and a fallback for the fields the encyclopedia is missing (newer ships).
* a full GameParams dump (`--ammo-source`, the orchestrator cache by
  default) — torpedo PROJECTILES only: a mount references its ammo by name
  (`ammoList`) and the range lives on that entity (`maxDist`), which never
  enters the per-ship slices. Feeds the torpedo-range fallback for the
  event/collab ships the encyclopedia has no entry for; skipped (with a
  note) when the dump is absent.

Everything here is ship-data (GameParams / WG encyclopedia) — no per-player
information exists in either source, which is why the panel can only ever show
a ship's *capability*, never a player's actual loadout.

REALM: one bake per client (`--realm wg|lesta`). The two clients share most
ship ids while their numbers have diverged, so a replay of one client must
quote THAT client's card: `ship_live_stats.json` (WG, the historical lane)
and `ship_live_stats_lesta.json` (Lesta, read off the Lesta client's own
GameParams dump). The Lesta lane never merges the bundled WG encyclopedia —
its numbers belong to the other client.

Usage:
    python scripts/extract_ship_live_stats.py
    python scripts/extract_ship_live_stats.py --gameparams /path/to/gameparams
    python scripts/extract_ship_live_stats.py --realm lesta
    python scripts/extract_ship_live_stats.py --realm lesta --dump GameParams_lesta.json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Iterable

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from check_weapons import resolve_parts  # noqa: E402

DEFAULT_BASICS = REPO_ROOT / "packages/webui/src/res/data/ships_basics.json"
DEFAULT_NAMES = REPO_ROOT / "packages/webui/src/data/ship_names.json"
DEFAULT_GAMEPARAMS = REPO_ROOT / "packages/webui/src/res/data/gameparams"
DEFAULT_OUT = REPO_ROOT / "packages/webui/src/data/ship_live_stats.json"
CACHE_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData/Local"))) / "WoWSP-extract"
DEFAULT_AMMO_SOURCE = CACHE_DIR / "GameParams.json"

# Per-realm bake lanes. The two clients share most ship ids while their
# numbers have diverged (Lesta rebalanced independently: PRSB710 is 108300
# HP on WG and 91800 on Lesta, PRSC990 55800 vs 45000), so a replay of one
# client must quote THAT client's card. The WG lane keeps the historical
# input/output paths (its card merges the bundled WG encyclopedia with the
# WG client's own GameParams); the Lesta lane reads the Lesta client's dump
# exclusively and merges NO encyclopedia numbers at all — the bundled
# ships_basics.json is a WG bake, so pulling `hp`/`det` out of it for a
# shared id is exactly the wrong-realm read this split removes.
LESTA_AMMO_SOURCE = CACHE_DIR / "GameParams_lesta.json"
LESTA_OUT = REPO_ROOT / "packages/webui/src/data/ship_live_stats_lesta.json"


def load_dump_root(dump: Path) -> dict[str, Any]:
    """Parse a decoded GameParams dump to its entity root (one read per
    process — the parsed tree feeds both the ammo walk and the slicer)."""
    sys.path.insert(0, str(REPO_ROOT / "scripts" / "extract"))
    from build_techtree import _params_root  # noqa: E402

    raw = json.loads(dump.read_text(encoding="utf-8"))
    return _params_root(raw) or raw


def dump_slices(root: dict[str, Any]) -> dict[int, dict]:
    """ship id → v3 slice for a parsed GameParams root.

    Reuses extract_gameparams.collect_ship_slices, so the subtree a realm's
    card reads is byte-for-byte the payload every other pack path (the hot
    bundle, the appdata cache, the APK pack) serves — one shape, one
    entity-pick rule, no second implementation to drift.
    """
    sys.path.insert(0, str(REPO_ROOT / "scripts" / "extract"))
    from extract_gameparams import collect_ship_slices  # noqa: E402

    return collect_ship_slices(root)


# Projectile `maxDist` is stored in thirtieths of a meter (see
# load_ammo_ranges); the baked `torp` field the panel shows is km.
PROJECTILE_DIST_UNIT = 30.0

# ---------------------------------------------------------------------------
# GameParams extraction
# ---------------------------------------------------------------------------

# Aura-bearing blocks. `antiAir.ts` deliberately reads only the three stock
# A_* blocks; the pack shows a good number of ships whose only AA lives in a
# B_/AB_ hull block (Shimakaze: B_AirDefense, B_Hull, no A_* at all), so the
# bake reads every hull variant and keeps the widest per band — the "top
# configuration" reading the rest of the card uses too.
AA_BLOCK_RE = re.compile(r"^(?:A|B|C|AB|A1|A2|B1|AB1|AB2)_(?:AirDefense|ATBA|Artillery)$")
AA_BANDS = ("near", "medium", "far")
# Main-battery fallback blocks (only used for ships the encyclopedia misses).
ARTILLERY_BLOCK_RE = re.compile(r"^(?:A|B|C|AB|A1|A2|B1|AB1|AB2)_Artillery$")


def artillery_blocks(gp: dict[str, Any]) -> list[dict[str, Any]]:
    """Every main-battery block of a ship, widest-fit reading.

    The *_Artillery hull keys alone under-cover: ships whose artillery
    modules carry gun-model names (`AB1_152_47`, `ArtilleryDefault`) match
    nothing, and those blocks are exactly where their barrelDiameter lives
    (the whole US cruiser line bakes no cal without them). ShipUpgradeInfo's
    own _Artillery upgrades name those blocks in `components.artillery`, so
    the ship's module graph is the authoritative second source; the hull-key
    pattern stays in the union for ships whose upgrade table is missing."""
    names = {
        k for k, v in gp.items() if ARTILLERY_BLOCK_RE.match(k) and isinstance(v, dict)
    }
    sui = gp.get("ShipUpgradeInfo")
    if isinstance(sui, dict):
        for upg in sui.values():
            if not isinstance(upg, dict) or upg.get("ucType") != "_Artillery":
                continue
            comps = upg.get("components")
            refs = comps.get("artillery") if isinstance(comps, dict) else None
            if not isinstance(refs, list):
                continue
            for name in refs:
                if isinstance(name, str) and isinstance(gp.get(name), dict):
                    names.add(name)
    return [gp[n] for n in sorted(names)]

# `ShipUpgradeInfo.ucType` → the short code baked into the asset. Anything not
# listed is dropped (a kind the frontend has no label for).
UPGRADE_KINDS = {
    "_Hull": "hull",
    "_Artillery": "artillery",
    "_Torpedoes": "torpedoes",
    "_Engine": "engine",
    "_Suo": "fireControl",
    "_Sonar": "sonar",
    "_Fighter": "fighter",
    "_DiveBomber": "diveBomber",
    "_TorpedoBomber": "torpedoBomber",
    "_SkipBomber": "skipBomber",
    "_FlightControl": "flightControl",
}

# Ability-key noise: `PCY009_CrashCrewPremium` and friends collapse onto the
# family the frontend has a label for.
# Prefixes seen in the pack: `PCY009_CrashCrewPremium`, `PXY025_SonarSearch`.
ABILITY_PREFIX_RE = re.compile(r"^P[A-Z]{2}\d+_")
ABILITY_SUFFIXES = (
    "_TimeBased",
    "Premium",
    "Super",
    "_PVP",
    "_H2019",
    "_H2020",
    "_FA2022",
)
# Auto-triggered twins of the manual consumables.
ABILITY_ALIASES = {
    "CrashCrewAuto": "CrashCrew",
    "FighterAuto": "Fighter",
}


def ability_family(name: str) -> str | None:
    """`PCY009_CrashCrewPremium` → `CrashCrew`; None when unparseable."""
    if not isinstance(name, str) or not name:
        return None
    base = ABILITY_PREFIX_RE.sub("", name)
    changed = True
    while changed:
        changed = False
        for suffix in ABILITY_SUFFIXES:
            if base.endswith(suffix) and len(base) > len(suffix):
                base = base[: -len(suffix)]
                changed = True
                break
    return ABILITY_ALIASES.get(base, base)


def num(v: Any) -> float | None:
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    return None


def round1(v: float | None) -> float | None:
    return None if v is None else round(v, 1)


def is_aura(v: Any) -> bool:
    return (
        isinstance(v, dict)
        and v.get("type") in AA_BANDS
        and ("areaDamage" in v or "bubbleDamage" in v)
    )


def collect_aa(gp: dict[str, Any]) -> dict[str, dict[str, float]] | None:
    """Per-band AA range (m, widest aura) and continuous DPS (summed auras).

    Mirrors `components/ships/antiAir.ts::collectAaBands` band for band, only
    over every hull block instead of the stock trio; bands with no damage at
    all (submarines, ~98 ships carry no auras) yield None.
    """
    ranges: dict[str, float] = {}
    dps: dict[str, float] = {}
    for key, block in gp.items():
        if not AA_BLOCK_RE.match(key) or not isinstance(block, dict):
            continue
        for v in block.values():
            if not is_aura(v):
                continue
            band = v["type"]
            dmg = num(v.get("areaDamage")) or 0.0
            dps[band] = dps.get(band, 0.0) + dmg
            dist = num(v.get("maxDistance"))
            if dist is not None and dist > ranges.get(band, 0.0):
                ranges[band] = dist
    out: dict[str, dict[str, float]] = {}
    for band in AA_BANDS:
        if band not in ranges and not dps.get(band):
            continue
        out[band] = {
            "r": round(ranges.get(band, 0.0) / 1000.0, 1),
            "dps": round(dps.get(band, 0.0)),
        }
    return out or None


def collect_asw(gp: dict[str, Any]) -> dict[str, float] | None:
    """ASW airstrike: range (km), charges, reload (s).

    The two clients shape the block differently: WG puts the airstrike
    keys on the A_AirSupport dict itself, while Lesta nests them one level
    down (A_AirSupport = {"DamageAirSupportArmament": {maxDist, …}} —
    verified on both dumps; without the descent the Lesta lane bakes NO
    asw row at all). Every nested dict value is a candidate read; the
    first one carrying a positive maxDist wins.
    """
    asw = gp.get("A_AirSupport")
    if not isinstance(asw, dict):
        return None
    candidates: list[dict[str, Any]] = [asw]
    candidates.extend(
        v for v in asw.values() if isinstance(v, dict)
    )
    for block in candidates:
        dist = num(block.get("maxDist"))
        if dist is None or dist <= 0:
            continue
        out: dict[str, float] = {"r": round(dist / 1000.0, 1)}
        charges = num(block.get("chargesNum"))
        if charges is not None:
            out["n"] = int(charges)
        reload_s = num(block.get("reloadTime"))
        if reload_s is not None:
            out["t"] = round(reload_s, 1)
        return out
    return None


def collect_loadout(gp: dict[str, Any]) -> list[str]:
    """Consumable families in slot order, deduped (`SkillAbilities` order)."""
    slots = gp.get("ShipAbilities")
    if not isinstance(slots, dict):
        return []
    seen: list[str] = []
    for key in sorted(k for k in slots if k.startswith("AbilitySlot")):
        slot = slots.get(key)
        if not isinstance(slot, dict):
            continue
        for entry in slot.get("abils") or []:
            name = entry[0] if isinstance(entry, (list, tuple)) and entry else entry
            fam = ability_family(name)
            if fam and fam not in seen:
                seen.append(fam)
    return seen


def collect_upgrades(gp: dict[str, Any]) -> list[str]:
    """Researchable module kinds — kinds carrying more than the stock option."""
    info = gp.get("ShipUpgradeInfo")
    if not isinstance(info, dict):
        return []
    options: dict[str, set[str]] = defaultdict(set)
    for name, ent in info.items():
        if not isinstance(ent, dict):
            continue
        code = UPGRADE_KINDS.get(ent.get("ucType") or "")
        if code:
            options[code].add(str(name))
    order = list(UPGRADE_KINDS.values())
    return [code for code in order if len(options.get(code, ())) > 1]


def load_ammo_ranges(path: Path) -> dict[str, float]:
    """Torpedo projectile name → max range (meters) off a full GameParams dump file."""
    return ammo_ranges_from_root(load_dump_root(path))


def ammo_ranges_from_root(root: dict[str, Any]) -> dict[str, float]:
    """Torpedo projectile name → max range (meters) off a parsed GameParams root.

    Only entities typed `species: Torpedo` matter — the mounts' `ammoList`
    names point at those. Projectile `maxDist` is NOT meters: the game
    stores it in thirtieths of a meter (every encyclopedia-covered ship's
    ratio measures exactly 30.0 — e.g. Torped_M1947_mod1 maxDist 500 =
    15.0 km), so the unit conversion happens here. Heavy (the dump is the
    full ~350 MB unpack), so callers skip it entirely when no ship needs
    the fallback — and the enc cross-check (`checked_torp`) is the guard
    that this ratio stays right across game builds. Takes the ALREADY
    parsed root so the Lesta lane can share its single dump read between
    this walk and the slicer.
    """
    out: dict[str, float] = {}
    for name, ent in root.items():
        if not isinstance(ent, dict):
            continue
        if (ent.get("typeinfo") or {}).get("species") != "Torpedo":
            continue
        dist = num(ent.get("maxDist"))
        if dist is not None and dist > 0:
            out[str(name)] = dist * PROJECTILE_DIST_UNIT
    return out


def collect_torp_range(
    gp: dict[str, Any], ammo_ranges: dict[str, float]
) -> float | None:
    """Torpedo range in km off the resolved torpedo mounts, widest across
    both hull configurations. A mount references its projectile by name
    (`ammoList`); the range lives on the ammo entity, never in the slice.
    Returns None without an ammo table (no dump) or when the ship carries
    no torpedoes."""
    if not ammo_ranges:
        return None
    best = 0.0
    for config in ("stock", "top"):
        parts = resolve_parts(gp, config)
        for block in parts["torpedoes"]:
            for key, slot in block.items():
                # Mount slots only — blocks may carry non-mount payload (the
                # event hulls park ammo under keys like `Gun_1` while having
                # no torpedo mounts at all), and range must never outrun
                # mounts.
                if not key.startswith("HP_") or not isinstance(slot, dict):
                    continue
                for ammo in slot.get("ammoList") or []:
                    dist = ammo_ranges.get(ammo)
                    if dist is not None and dist > best:
                        best = dist
    if best <= 0:
        return None
    # The ammo table already carries meters (load_ammo_ranges converted).
    return round(best / 1000.0, 1)


def variant_hull_blocks(gp: dict[str, Any]) -> list[dict[str, Any]] | None:
    """The hull component blocks a per-variant stat read must use, or None

    None = a normal ship (ONE base `_Hull` upgrade): the legacy widest-fit
    `A|B|C|AB_Hull` key walk stands. A ship shipping SEVERAL base `_Hull`
    upgrades whose `prev` is empty has no research chain at all — those are
    PARALLEL loadout variants of one hull (collaboration/event ships: the
    Bermuda Triangle 远征者 PXSC999_Siegfried_1510 ships five, 7-16.5 km
    concealment apart) — and a per-field max across their hulls would bake
    one ship out of five that never coexist. Such ships read the FIRST
    variant in ShipUpgradeInfo order (the stock/canonical one) and its OWN
    chain: the base hull component plus the components named by the
    `_TIER2`/`_TIER3` upgrades hanging off it via `prev` — the same
    top-configuration convention as every other field, scoped to one
    variant. The per-player replay surfaces (entityShipVariant.ts) resolve
    the ACTUAL mounted variant off the decoded build units instead.
    """
    info = gp.get("ShipUpgradeInfo")
    if not isinstance(info, dict):
        return None
    roots = [
        name
        for name, ent in info.items()
        if isinstance(ent, dict)
        and ent.get("ucType") == "_Hull"
        and not ent.get("prev")
    ]
    if len(roots) <= 1:
        return None
    # The first variant's prev-chain: base upgrade, then every _TIER2/
    # _TIER3 upgrade hanging off it (a plain prev→children walk).
    children: dict[str, list[str]] = {}
    for name, ent in info.items():
        if not isinstance(ent, dict) or ent.get("ucType") != "_Hull":
            continue
        prev = ent.get("prev")
        if isinstance(prev, str) and prev:
            children.setdefault(prev, []).append(name)
    chain = [roots[0]]
    idx = 0
    while idx < len(chain):
        chain.extend(children.get(chain[idx], ()))
        idx += 1
    blocks: list[dict[str, Any]] = []
    for name in chain:
        ent = info.get(name)
        comps = ent.get("components") if isinstance(ent, dict) else None
        refs = comps.get("hull") if isinstance(comps, dict) else None
        if not isinstance(refs, list):
            continue
        for ref in refs:
            block = gp.get(ref) if isinstance(ref, str) else None
            if isinstance(block, dict):
                blocks.append(block)
    return blocks


def collect_gameparams_fallback(
    gp: dict[str, Any], ammo_ranges: dict[str, float]
) -> dict[str, Any]:
    """Fields the encyclopedia is missing, read straight off GameParams.

    Only the stock/top hull blocks are considered, and every value is the
    widest across hulls — the same "top configuration" convention as the
    encyclopedia numbers.
    """
    out: dict[str, Any] = {}
    main = 0.0
    caliber = 0.0
    for block in artillery_blocks(gp):
        dist = num(block.get("maxDist"))
        if dist is not None and dist > main:
            main = dist
        # Widest main-gun mount across every hull block — the same
        # top-configuration convention as every other field here (the
        # classic upgunnable hulls — Mogami's 155→203 — read by their TOP
        # fit, which is what the community classification expects).
        for slot in block.values():
            if not isinstance(slot, dict) or not isinstance(slot.get("barrelDiameter"), (int, float)):
                continue
            d = float(slot["barrelDiameter"])
            if d > caliber:
                caliber = d
    if main > 0:
        out["main"] = round(main / 1000.0, 1)
    if caliber > 0:
        # barrelDiameter is meters → integer millimeters.
        out["cal"] = round(caliber * 1000.0)

    torp = collect_torp_range(gp, ammo_ranges)
    if torp is not None:
        out["torp"] = torp

    sec = 0.0
    for key, block in gp.items():
        if not re.match(r"^(?:A|B|C|AB|A1|A2|B1|AB1|AB2)_ATBA$", key):
            continue
        if isinstance(block, dict):
            dist = num(block.get("maxDist"))
            if dist is not None and dist > sec:
                sec = dist
    if sec > 0:
        out["sec"] = round(sec / 1000.0, 1)

    hp = speed = det = det_air = 0.0
    variant_hulls = variant_hull_blocks(gp)
    if variant_hulls is not None:
        # Parallel event variants: every value reads the FIRST variant's own
        # chain — a per-field max across all variants would franken-merge
        # hulls that never coexist (the PXSC999 event ships shipped one
        # shipId with five hulls: det from B, hp from A, spd from C).
        hull_blocks: list[dict[str, Any]] = list(variant_hulls)
    else:
        hull_blocks = [
            block
            for key, block in gp.items()
            if re.match(r"^(?:A|B|C|AB)_Hull$", key) and isinstance(block, dict)
        ]
    for block in hull_blocks:
        for field, slot in (("health", "hp"), ("maxSpeed", "spd")):
            v = num(block.get(field))
            if v is not None:
                if slot == "hp":
                    hp = max(hp, v)
                else:
                    speed = max(speed, v)
        v = num(block.get("visibilityFactor"))
        if v is not None:
            det = max(det, v)
        v = num(block.get("visibilityFactorByPlane"))
        if v is not None:
            det_air = max(det_air, v)
    if hp > 0:
        out["hp"] = round(hp)
    if speed > 0:
        out["spd"] = round(speed, 1)
    if det > 0:
        out["det"] = round(det, 1)
    if det_air > 0:
        out["detAir"] = round(det_air, 1)
    return out


# ---------------------------------------------------------------------------
# Merge
# ---------------------------------------------------------------------------


def field_of(profile: dict[str, Any], *path: str) -> float | None:
    cur: Any = profile
    for key in path:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(key)
    return num(cur)


def from_encyclopedia(entry: dict[str, Any]) -> dict[str, Any]:
    """The fields the panel shows that the encyclopedia can answer."""
    profile = entry.get("default_profile")
    if not isinstance(profile, dict):
        return {}
    out: dict[str, Any] = {}
    for key, path in (
        ("main", ("artillery", "distance")),
        ("sec", ("atbas", "distance")),
        ("torp", ("torpedoes", "distance")),
        ("hp", ("hull", "health")),
        ("spd", ("mobility", "max_speed")),
        ("det", ("concealment", "detect_distance_by_ship")),
        ("detAir", ("concealment", "detect_distance_by_plane")),
    ):
        val = field_of(profile, *path)
        if val is None or val <= 0:
            continue
        out[key] = round(val) if key == "hp" else round(val, 1)
    return out


def main(argv: Iterable[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--realm", choices=("wg", "lesta"), default="wg",
                    help="which client's card to bake: wg reads the sliced "
                         "offline pack + the WG encyclopedia (historical "
                         "lane); lesta reads the Lesta GameParams dump and "
                         "merges no WG-sourced number")
    ap.add_argument("--basics", type=Path, default=DEFAULT_BASICS)
    ap.add_argument("--names", type=Path, default=DEFAULT_NAMES)
    ap.add_argument("--gameparams", type=Path, default=None,
                    help="sliced offline pack dir (wg lane only; ignored by "
                         "the lesta lane, which reads a full dump)")
    ap.add_argument("--dump", type=Path, default=None,
                    help="full GameParams.json for the lesta lane (default: "
                         "the orchestrator cache's Lesta dump)")
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--ammo-source", type=Path, default=None,
                    help="full GameParams.json for the torpedo-ammo ranges "
                         "the per-ship slices cannot carry; skipped when absent")
    args = ap.parse_args(list(argv))

    # Per-realm defaults: one flag names the client, every path below follows.
    lesta = args.realm == "lesta"
    if args.out is None:
        args.out = LESTA_OUT if lesta else DEFAULT_OUT
    if args.ammo_source is None:
        args.ammo_source = LESTA_AMMO_SOURCE if lesta else DEFAULT_AMMO_SOURCE
    if lesta:
        args.dump = args.dump or LESTA_AMMO_SOURCE
        if not args.dump.is_file():
            print(f"error: Lesta GameParams dump not found: {args.dump}", file=sys.stderr)
            print(
                "hint: it is the orchestrator cache dump written by "
                "scripts/extract/run.py (or pass --dump)",
                file=sys.stderr,
            )
            return 2
    else:
        args.gameparams = args.gameparams or DEFAULT_GAMEPARAMS

    if args.gameparams is not None and not args.gameparams.is_dir():
        print(f"error: gameparams dir not found: {args.gameparams}", file=sys.stderr)
        print(
            "hint: it is generated by scripts/extract_gameparams.py and gitignored;"
            " point --gameparams at a checkout that has it.",
            file=sys.stderr,
        )
        return 2

    # The WG encyclopedia is the WG lane's PRIMARY source and the lesta
    # lane's FORBIDDEN one — the lane never reads it, so it is not even
    # loaded there (a Lesta-only machine needs no WG bake on disk).
    basics_ships: dict[str, Any] = {}
    if not lesta:
        basics_ships = (json.loads(args.basics.read_text(encoding="utf-8")) or {}).get("ships") or {}
    names = json.loads(args.names.read_text(encoding="utf-8"))

    out: dict[str, dict[str, Any]] = {}
    stats: Counter[str] = Counter()
    mismatch: dict[str, list[str]] = defaultdict(list)
    fallback_used: list[str] = []
    missing_basics: list[str] = []
    families: Counter[str] = Counter()
    upgrade_kinds: Counter[str] = Counter()

    # The Lesta lane parses its dump exactly ONCE: the same root feeds both
    # the torpedo-ammo walk below and ship_slices() — loading the file
    # twice would hold two full parsed copies of a 225 MB JSON in one
    # process.
    dump_root: dict[str, Any] | None = None
    if lesta:
        dump_root = load_dump_root(args.dump)
    if args.ammo_source.exists():
        ammo_ranges = (
            ammo_ranges_from_root(dump_root)
            if dump_root is not None and args.ammo_source == args.dump
            else load_ammo_ranges(args.ammo_source)
        )
        stats["ammo_entities"] = len(ammo_ranges)
    else:
        ammo_ranges = {}
        print(
            f"note: no full GameParams dump at {args.ammo_source} — the "
            "torpedo-range fallback is skipped (pass --ammo-source)",
            file=sys.stderr,
        )

    # NOTE for future readers: the Lesta client's GameParams genuinely does
    # NOT ship `maxEquippedFlags` on ship entities (0/1165 ships in the
    # 15.10 dump — only alternateFlags / navalFlag / flagsScale decorations
    # exist), so the Lesta card carries no `flags` row. That is the
    # client's data model, not a bake miss; revisit only if a future dump
    # grows the field.

    def ship_slices() -> Iterable[tuple[str, dict[str, Any]]]:
        """ship id → GameParams subtree, per lane.

        WG walks the sliced offline pack (the files the mobile/appdata
        paths serve). Lesta has no on-disk slice pack — its commit-bundled
        one carries only the Lesta-EXCLUSIVE ids — so the lane slices the
        client dump itself, through the same collect_ship_slices the hot
        bundle uses: one shape, one entity-pick rule.
        """
        if lesta:
            for sid, gp in dump_slices(dump_root or {}).items():
                yield str(sid), gp
            return
        for path in sorted(args.gameparams.glob("*.json")):
            if not path.stem.isdigit():
                continue
            try:
                gp = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as err:
                print(f"warn: skipping {path.name}: {err}", file=sys.stderr)
                continue
            yield path.stem, gp

    for ship_id, gp in ship_slices():
        if (gp.get("typeinfo") or {}).get("type") != "Ship":
            stats["skipped_non_ship"] += 1
            continue

        record: dict[str, Any] = {}
        # The Lesta lane never reads the WG encyclopedia: ships_basics.json
        # is a WG bake, so pulling hp/det out of it for a shared id is the
        # wrong-realm read this lane exists to remove. Every number then
        # comes from the Lesta client's own GameParams.
        enc = {} if lesta else from_encyclopedia(basics_ships.get(ship_id) or {})
        fb = collect_gameparams_fallback(gp, ammo_ranges)
        for key, val in enc.items():
            record[key] = val
            stats[f"enc_{key}"] += 1
            if key in fb:
                stats[f"checked_{key}"] += 1
                got, want = fb[key], val
                if abs(got - want) > (0.11 if key != "hp" else max(1.0, want * 0.001)):
                    mismatch[key].append(f"{ship_id}: enc={want} gp={got}")
        for key, val in fb.items():
            if key not in record:
                record[key] = val
                stats[f"fb_{key}"] += 1
        if not enc and fb:
            fallback_used.append(ship_id)
        if not enc and not fb:
            missing_basics.append(ship_id)

        aa = collect_aa(gp)
        if aa:
            record["aa"] = aa
            stats["aa"] += 1
        asw = collect_asw(gp)
        if asw:
            record["asw"] = asw
            stats["asw"] += 1
        load = collect_loadout(gp)
        if load:
            record["load"] = load
            stats["load"] += 1
            for fam in load:
                families[fam] += 1
        upg = collect_upgrades(gp)
        if upg:
            record["upg"] = upg
            stats["upg"] += 1
            for code in upg:
                upgrade_kinds[code] += 1
        flags = num(gp.get("maxEquippedFlags"))
        if flags:
            record["flags"] = int(flags)
            stats["flags"] += 1

        if record:
            out[ship_id] = record

    ordered = {sid: out[sid] for sid in sorted(out, key=lambda s: int(s))}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(ordered, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        + "\n",
        encoding="utf-8",
    )

    named = sum(1 for sid in ordered if sid in names)
    out_path = args.out.absolute()
    try:
        shown = out_path.relative_to(REPO_ROOT)
    except ValueError:
        shown = out_path
    print(f"wrote {shown} — {len(ordered)} ships "
          f"({named} with a localized name), {args.out.stat().st_size / 1024:.0f} KiB")
    for key in sorted(stats):
        print(f"  {key}: {stats[key]}")
    print(f"  ships with NO numeric source: {len(missing_basics)} "
          f"({', '.join(missing_basics[:8])}{' …' if len(missing_basics) > 8 else ''})")
    if fallback_used:
        print(f"  ships served by the GameParams fallback: {len(fallback_used)} "
              f"({', '.join(fallback_used[:8])}{' …' if len(fallback_used) > 8 else ''})")
    for key in sorted(mismatch):
        rows = mismatch[key]
        print(f"  MISMATCH {key}: {len(rows)} ships disagree with the encyclopedia")
        for row in rows[:5]:
            print(f"    {row}")
    print("  consumable families:")
    for fam, count in families.most_common():
        print(f"    {fam}: {count}")
    print("  upgrade kinds:")
    for code, count in upgrade_kinds.most_common():
        print(f"    {code}: {count}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
