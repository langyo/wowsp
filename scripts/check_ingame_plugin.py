#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Offline sandbox-conformance harness for the in-game probe's Main.py.

THE problem this exists for: the Lesta (Мир кораблей) ModsAPI sandbox
resolves builtins through a whitelist that omits the class and reflection
machinery wholesale. `except Exception:` and `class Probe(object)` each
killed the mod AT IMPORT on a live 2026-10-08 session, and every fix
round-trip cost the user a game restart. This harness makes that class of
bug detectable OFFLINE: it executes the shipped plugin under a
DELIBERATELY CRIPPLED builtins set — the only survivors are the names the
plugin's proven-on-Lesta paths may rely on (`open`, `len`, `__import__`;
plus `__build_class__`, a py3-only artifact of class statements that
py2.7 compiles with no builtin at all — and note the game's py2.7 ALSO
resolves `True`/`False` as builtin globals, which this py3 harness cannot
withhold; the client-side census reports them) — with the injected mods
stubbed.
ModsShell/dh/BigWorld module imports are deliberately LEFT MISSING: the
engine-diagnostic blocks that use them may legally degrade, and builtins
used ONLY there are outside this harness's contract. It drives a full
battle (records in, bridge files out) and asserts the artifacts the
companion app consumes:

  - roster_raw.json: every roster record present, in BOTH probe encodings
    (the double-encoded string shape and the guessed-projection shape —
    the app's Lesta roster synthesizer parses both),
  - telemetry.json: per-name alive flags + the self identity + the
    client sort-key map (EMPTY in the ship-less passes — the withheld
    shape — and the full planted client table in the ship passes, see
    SHIP_KEYS), plus the roster's OWN record sequence (rosterOrder — the
    Lesta equal-key tie base) and the records' localized ship names
    (shipNames — the CN name-order segment; EMPTY when the records carry
    no such field), and roster_raw.json mirrors the sequence as `order`
    for the Rust synthesizer's order preservation, plus the walk's side
    membership (sides — the records-dead class's only team split; EMPTY
    lists when the walk stands down),
  - builds.json: the per-battle build bridge — one frame per battle with
    every roster record's raw SHIP_CONFIG blob (shipConfigDump; hex on the
    WG family, the base64 body Lesta's SafeClass repr hands over) and the
    captain-skill picks (crewModifiersCompactParams/crewParams
    learnedSkills), the local player's team, and the quit-clear — planted
    records cover the py2-str hex codec, the %-table fallback, both crew
    field names and all three read levels, plus the oversized-dump skip,
  - price_catalog.json: the one-shot server-synced economy bridge — the
    four planted dataHub collections (itemPrice / shipCrossResearchInfo /
    shipTechRestrictions / shipEconomicAttributes) must land as exact
    entity rows with the decoded component field lists plus the generic
    fallback; the deferred login-sync shape must land the same file on a
    later scheduler tick, and the withheld Lesta shape must leave it
    ABSENT with no swallowed-exception text in the log or soft latch,
  - heartbeat.json written with the roster count,
  - the scheduler survives tick-over-tick (no swallowed exception text).

The GAME-TRUE sort-key path (sort_key_probe: the 'ship' collection walk
plus the avatar ship-slot pairing) is what the ship passes exist for —
until 2026-10-10 every pass planted no ship entities and could only
assert the empty-map degradation, while the Lesta sandbox's behavior
toward the 'ship' collection stays unverified in a real battle (the
design doc's open item). The passes now pin, OFFLINE:
  - the WG shape (ship components carrying sortKey, avatar `.ship` slot
    references whose `.ref.id` matches a ship entry id): the exact key
    table lands in telemetry AND the row fold sorts its alive block by
    the keys alone, stable — equal keys keep the roster's own order
    (live 2026-10-10: the client rendered two same-key rows in record
    order against the key + name concatenation's ':'-first tie);
    avatar-entity names carry clan tags (the real client's shape), so
    the bare-name keying of the map is asserted too;
  - the LESTA shape (UiComponents raising): the key table still lands —
    the path duck-types the components and must never need constants;
  - a partial-coverage shape (one avatar's reference resolves to no ship
    entry): the key map stays partial AND that side's row fold keeps
    the walk order (game-true and walk-order rows never interleave),
    while the fully covered side still sorts;
  - the 15.9 encoder quirk: the key table survives the hand-rolled
    serializer when the client's own encoder rejects the payload.

Anything the plugin does beyond that set must sit behind a bare `except:`
so it degrades instead of dying — the harness proves the core paths never
need it.

Run:  python scripts/check_ingame_plugin.py [path/to/Main.py]
Exit: 0 = pass; 1 = a fatal gap (printed with the exact missing name).

Keep this dependency-free (stdlib only) so CI and humans can run it
anywhere; it is the "constraints list" harness the plugin design doc
(docs/en/designs/ingame-stats-plugin.md) promises.
"""
from __future__ import annotations

import base64
import json
import os
import sys
import tempfile
import time
import traceback

DEFAULT_PLUGIN = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    os.pardir, "packages", "ingame-plugin", "src", "Main.py",
)

# Builtins the crippled run keeps: `open` (file bridge — proven on Lesta),
# `len` (protocol primitive, no pure-syntax substitute), `__import__`
# (the module does `import time`; proven on Lesta), and `__build_class__`
# — a PY3-ONLY harness artifact: CPython 3 compiles every `class` statement
# to LOAD_BUILD_CLASS, while the game's py2.7 compiles it to the BUILD_CLASS
# opcode that consults no builtin at all (live evidence: the class statement
# itself executed on Lesta — it died inside its `object` base lookup).
SAFE_BUILTINS = ("open", "len", "__import__", "__build_class__")

ROSTER_SIZE = 12
ENEMY_COUNT = 6
BOT_NAME = ":TesterBot:"


class FakeRecord(object):
    """One battle.getPlayersInfo() record: subscripts work, dict protocol
    does NOT (the live SafeClass contract)."""

    def __init__(self, **fields):
        self._f = fields

    def __getitem__(self, key):
        return self._f[key]


# ── builds.json planting (the per-battle build bridge) ──────────────────
# The live record shapes the bridge reads: the raw SHIP_CONFIG blob under
# 'shipConfigDump' (bytes on the WG family, a base64 body in Lesta's
# SafeClass repr) and a crew-params object whose learnedSkills are the
# captain's picks (Lesta: 'crewModifiersCompactParams'; WG-family records
# answer 'crewParams' as a two-slot list). Every access level the probe
# falls back through gets a dedicated shape below, so the harness proves
# the three-level read instead of trusting it.
BUILD_DUMP_HEAD = b"\x01\x00\x00\x00"


def build_dump_blob(name):
    """A deterministic, name-derived SHIP_CONFIG stand-in: the real blob's
    leading u32s (version=1, ship_params_id, element_count, unit_count)
    plus the name, so a hex mismatch names its own culprit."""
    return (BUILD_DUMP_HEAD + b"\x2a\x00\x00\x00\x0e\x00\x00\x00"
            + name.encode("ascii") + b"\x06\x00\x00\x00")


class FakeCrew(object):
    """A crew-params object: subscripts resolve (the SafeClass first
    level); item_access=False models a wrapper that only forwards
    attributes — the probe's second read level."""

    def __init__(self, params_id, is_in_adaptation=False,
                 learned_skills=None, item_access=True):
        self.paramsId = params_id
        self.isInAdaptation = is_in_adaptation
        self.learnedSkills = learned_skills if learned_skills is not None else []
        self._item_access = item_access

    def __getitem__(self, key):
        if not self._item_access:
            raise KeyError(key)
        return {"paramsId": self.paramsId,
                "isInAdaptation": self.isInAdaptation,
                "learnedSkills": self.learnedSkills}[key]


class FakeCrewDictOnly(object):
    """The third read level: subscript and attribute access both fail, so
    only obj.__dict__[key] can reach the value."""

    def __init__(self, params_id, is_in_adaptation=False, learned_skills=None):
        self.__dict__["paramsId"] = params_id
        self.__dict__["isInAdaptation"] = is_in_adaptation
        self.__dict__["learnedSkills"] = (
            learned_skills if learned_skills is not None else [])

    def __getitem__(self, key):
        raise KeyError(key)

    def __getattribute__(self, name):
        if name == "learnedSkills":
            raise AttributeError(name)
        return object.__getattribute__(self, name)


class FakeCrewList(object):
    """The ModsAPI's container wrapper shape: iterable but NOT a py3 list
    (its class name is not 'list'), so the probe's bounded duck iteration
    is what reaches WG's two-slot crewParams crew object inside it."""

    def __init__(self, items):
        self._items = items

    def __iter__(self):
        return iter(self._items)


class FakePy2Dump(object):
    """The py2-str hex codec path: '.encode("hex")' is the probe's primary
    hex route (a bound method, no builtins). The harness's own bytes
    exercise the %-table fallback; this wrapper pins the codec branch."""

    def __init__(self, raw):
        self._raw = raw

    def encode(self, codec):
        if codec != "hex":
            raise LookupError(codec)
        return self._raw.hex()


# Planted crew plans: name -> (params_id, is_in_adaptation,
# learned_skills, access_level). access_level: "item" = subscript,
# "attr" = attribute only, "list" = WG's two-slot crewParams list,
# "dict" = obj.__dict__ only.
BUILD_CREW_PLAN = {
    "langyo": (310000000, False, [[1, 2, 3], [4, 5]], "item"),
    "Ally01": (310000001, True, [[6]], "attr"),
    "Ally02": (310000002, False, [[7], []], "list"),
    "Ally03": (310000003, False, [[9, 10]], "dict"),
    "Foe00": (320000000, False, [[11]], "item"),
}


def plant_build_fields(fields, name, builds):
    """One record's build fields per pass mode (builds=None plants
    nothing — the historical passes pin the no-field degrade)."""
    raw = build_dump_blob(name)
    if builds == "b64" and name == "langyo":
        fields["shipConfigDump"] = base64.b64encode(raw).decode("ascii")
    elif builds == "b64" and name == "Ally01":
        fields["shipConfigDump"] = base64.b64encode(raw)
    elif builds == "oversize" and name == "Ally01":
        fields["shipConfigDump"] = BUILD_DUMP_HEAD + b"\x00" * 4100
    elif name == "Foe00":
        fields["shipConfigDump"] = FakePy2Dump(raw)
    else:
        fields["shipConfigDump"] = raw
    plan = BUILD_CREW_PLAN.get(name)
    if plan is None:
        return
    params_id, flag, skills, level = plan
    if level == "list":
        fields["crewParams"] = FakeCrewList(
            [None, FakeCrew(params_id, flag, skills)])
    elif level == "dict":
        fields["crewModifiersCompactParams"] = FakeCrewDictOnly(
            params_id, flag, skills)
    else:
        fields["crewModifiersCompactParams"] = FakeCrew(
            params_id, flag, skills, item_access=(level == "item"))


class StubUtils(object):
    def __init__(self, encode_records, fail_plain=False):
        self.lines = []
        # True = the sandbox encoder accepts SafeClass records (produces
        # the DOUBLE-ENCODED string shape on disk); False = it rejects
        # them (the guessed-projection shape).
        self.encode_records = encode_records
        # True = the 15.9-style quirk: the encoder RAISES on plain dict
        # payloads it accepted in earlier builds (live WG 2026-10-09 —
        # telemetry.json froze at its quit-clear while the other bridge
        # files shaped differently). The load-bearing writers must fall
        # back to the hand-rolled serializer and keep every file flowing.
        self.fail_plain = fail_plain
        self.log_info_calls = 0

    def logInfo(self, message):
        self.log_info_calls += 1
        self.lines.append(str(message))

    def jsonEncode(self, value):
        if self.fail_plain and isinstance(value, dict):
            raise TypeError("15.9-style plain-dict rejection")
        if isinstance(value, FakeRecord):
            if not self.encode_records:
                raise TypeError("encoder rejects SafeClass")
            return json.dumps(value._f, ensure_ascii=False)
        return json.dumps(value, default=self._encode_default,
                          ensure_ascii=False)

    @staticmethod
    def _encode_default(obj):
        if isinstance(obj, FakeRecord):
            return obj._f
        raise TypeError("not encodable: %r" % (obj,))

    def jsonDecode(self, text):
        return json.loads(text)


class StubBattle(object):
    def __init__(self):
        self.players = {}
        # The game API's own self view (name carries the clan tag, like
        # the live client's) — the entity-walk-independent self source.
        self._self = FakeRecord(name="[RUQL]langyo")
        # The raw dh collection door the decompiled battleGate carries
        # internally. The live 15.9 SafeClass does NOT forward it (the
        # order_probe records 'missing'); the harness still plants it so
        # the probe's raw-collection branch stays covered for clients
        # (and future builds) where the wrapper does expose it.
        self.avatar_collection = None
        # Degraded-roster modes (the 2026-10-18/19 Steam-13357625 +
        # CN360-13357822 field class): None = the healthy shape;
        # "empty" = getPlayersInfo answers {} all battle (records dead);
        # "churn" = one player's accountDBID flips every call, so the
        # roster list differs each tick and NEVER stabilizes.
        self.degraded = None
        self._churn_flip = 0

    def getPlayersInfo(self):
        if self.degraded == "empty":
            return {}
        if self.degraded == "churn":
            players = dict(self.players)
            base = players[101]._f
            self._churn_flip += 1
            fields = dict(base)
            fields["accountDBID"] = base["accountDBID"] + (self._churn_flip % 2)
            players[101] = FakeRecord(**fields)
            return players
        return dict(self.players)

    def getSelfPlayerInfo(self):
        return self._self

    def getCollection(self, component_id):
        if component_id == "cc.avatar":
            return self.avatar_collection
        return []


class StubBattleNoRaw(StubBattle):
    """The live 15.9 `battle` SafeClass shape: the internal getCollection
    helper is NOT forwarded. The probe must record 'missing', skip the
    paths and still write order_probe.json."""

    @property
    def getCollection(self):
        raise AttributeError("getCollection")


class StubEvents(object):
    def __init__(self):
        self.handlers = {}
        for name in ("onPlayersListUpdated", "onSFMEvent", "onBattleQuit",
                     "onBattleStart", "onKeyEvent"):
            setattr(self, name, self._recorder(name))

    def _recorder(self, name):
        def record(*args):
            # Keep the registered CALLBACK (first positional argument).
            self.handlers[name] = args[0] if args else None
        return record


class StubCallbacks(object):
    def __init__(self):
        self.pending = None

    def callback(self, interval, fn):
        self.pending = fn
        return 1

    def cancel(self, handle):
        pass


class StubUi(object):
    """The optional `ui` module. Lesta's ModsAPI does NOT inject it (live
    census 2026-10-08) — the default passes leave it out entirely, which is
    exactly the environment that used to crash the mod at load."""

    def __init__(self, fail_put=False):
        self.calls = 0
        # fail_put: every data-component write RAISES (a client whose ui
        # module rejects the component) — the put's 'failed' verdict leg.
        self.fail_put = fail_put
        self.last_data = None

    def createUiElement(self):
        self.calls += 1
        return object()

    def addDataComponentWithId(self, entity, key, data):
        self.calls += 1
        if self.fail_put:
            raise RuntimeError("ui refused the data component")
        self.last_data = data

    def updateUiElementData(self, entity, data):
        self.calls += 1
        if self.fail_put:
            raise RuntimeError("ui refused the data component")
        self.last_data = data

    def deleteUiElement(self, entity):
        self.calls += 1


class StubDataHub(object):
    """The injected dataHub: collections served BY NAME, like the real
    ModAPI hub ('avatar' and 'ship' are both on its SYNCED whitelist;
    anything else comes back empty — unknown kinds were previously fed
    the avatars, which the real hub never does).

    The price-catalog modes (Main.py's price_catalog.json bridge):
      None       — the four economy collections are never served (the
                   Lesta withheld shape; the historical passes keep this);
      "planted"  — the planted collections answer at load;
      "deferred" — each price collection answers empty on its first two
                   calls, then planted (the login-sync window the retry
                   exists for);
      "raising"  — getEntityCollections raises for every price name (a
                   sandbox refusal, not an empty collection)."""

    def __init__(self, avatars=None, ships=None, price_mode=None):
        self.collections = {"avatar": avatars or [], "ship": ships or []}
        self.price_mode = price_mode
        self.price_calls = {}
        # Per-collection walk counters (the mid-battle budget pass reads
        # the ship-collection count to pin the sort-key retry bound).
        self.walks = {}

    def getEntityCollections(self, kind):
        if kind not in PRICE_COLLECTIONS:
            self.walks[kind] = self.walks.get(kind, 0) + 1
        if kind in PRICE_COLLECTIONS and self.price_mode is not None:
            calls = self.price_calls.get(kind, 0) + 1
            self.price_calls[kind] = calls
            if self.price_mode == "raising":
                raise AttributeError("price collection withheld")
            if self.price_mode == "deferred" and calls <= 2:
                return []
            return price_collections().get(kind, [])
        return self.collections.get(kind, [])


class FakeComponent(object):
    def __init__(self, **fields):
        self.__dict__.update(fields)


class FakeAvatarEntity(object):
    """One dataHub avatar entity: component subscripts + `in` membership
    (the entity walk's contract) AND the raw `.components` mapping (the
    sort-key probe's contract — it duck-types components without
    UiComponents). `ship_slot` models the avatar component's `.ship`
    reference; None = an avatar that pairs with no ship entry."""

    def __init__(self, component_class, name, relation, alive=True,
                 hp=24400.0, hp_max=24400.0, ship_slot=None, entity_id=0,
                 target_flags=None):
        # `.id` models the avatar ENTITY id — the id space the client's
        # sortedAlive collection items carry and the sticky walk map
        # latches (deliberately DIFFERENT from the roster record's
        # avatar_id mapping key: the two must never be confused).
        self.id = entity_id
        avatar = FakeComponent(name=name, ship=ship_slot)
        health = FakeComponent(value=hp, max=hp_max, isAlive=alive)
        relation_comp = FakeComponent(value=relation)
        self._map = {
            component_class.avatar: avatar,
            component_class.health: health,
            component_class.relation: relation_comp,
        }
        self.components = {"avatar": avatar, "health": health,
                           "relation": relation_comp}
        if target_flags is not None:
            # The aim walk's component: `.flags` only, no `.reasons` — the
            # duck-typed fallback distinguishes it from CanHit (which
            # carries both) exactly this way.
            target_comp = FakeComponent(flags=target_flags)
            self._map[getattr(component_class, "target", "cc.target")] = target_comp
            self.components["target"] = target_comp

    def __getitem__(self, key):
        return self._map[key]

    def __contains__(self, key):
        return key in self._map


class FakeEntityRef(object):
    """An entity reference: `.id` names the entity (a ship collection
    entry's own `id`, reached through the slot chain below)."""

    def __init__(self, entity_id):
        self.id = entity_id


class FakeShipSlot(object):
    """The avatar component's `.ship` slot: a wrapper whose `.ref.id`
    names the ship collection entry — the exact pairing chain
    sort_key_probe reads (`comp.ship.ref.id`)."""

    def __init__(self, entity_id):
        self.ref = FakeEntityRef(entity_id)


class FakeShipEntity(object):
    """One dataHub SHIP entity: `id` plus a components mapping whose
    Ship component carries the client's own Tab sortKey (ShipSystem.add's
    class+tier+nation+shortName string). `sort_key=None` models an entity
    whose components carry no key at all — the probe must skip it
    silently (a per-entity degrade, never a death)."""

    def __init__(self, entity_id, sort_key):
        self.id = entity_id
        if sort_key is None:
            self.components = {"position": FakeComponent(value=(1.0, 2.0, 3.0))}
        else:
            self.components = {"ship": FakeComponent(sortKey=sort_key)}


# ── price_catalog.json planting (the server-synced economy bridge) ──────
# The live bridge dumps four datahub collections served by name; every
# entry is an entity whose components mapping carries one dhcomponents
# class. Main.py matches the DECODED classes by name (ItemPrice /
# ShipCrossResearchInfo / ShipTechRestrictions / ShipEconomicAttributes)
# and reads their decoded __slots__; the instances below are planted as
# plain attribute objects (the offline __dict__ contract), with nested
# price-struct objects inside the fields. ShipEconomicAttributes has an
# EMPTY decoded __slots__ (its values sync dynamically), so its component
# carries arbitrary generic fields and only the fallback reader can reach
# them; one extra unknown component pins the class-name/generic path too.
PRICE_COLLECTIONS = ("shipCrossResearchInfo", "itemPrice",
                     "shipTechRestrictions", "shipEconomicAttributes")
PRICE_CATALOG_FILE = "price_catalog.json"
# Mirrors Main.py's retry bound (the withheld shape must stand down after
# exactly this many attempts, then stay silent).
PRICE_CATALOG_MAX_TRIES = 10


class ItemPrice(FakeComponent):
    """A planted dhcomponents.ItemPrice (decoded __slots__ fields)."""


class ShipCrossResearchInfo(FakeComponent):
    """A planted dhcomponents.ShipCrossResearchInfo (decoded __slots__)."""


class ShipTechRestrictions(FakeComponent):
    """A planted dhcomponents.ShipTechRestrictions (decoded __slots__)."""


class ShipEconomicAttributes(FakeComponent):
    """A planted dhcomponents.ShipEconomicAttributes: the decoded class has
    an empty __slots__ (it syncs dynamically), so only the generic fallback
    can read its fields."""


class FakePriceEntity(object):
    """One dataHub price-collection entity: its id (the join key the app
    reads) plus the components mapping the dump duck-types."""

    def __init__(self, entity_id, components):
        self.id = entity_id
        self.components = components


def price_collections():
    """The four planted economy collections (obviously-fake values)."""
    return {
        "shipCrossResearchInfo": [
            FakePriceEntity(9101, {"ShipCrossResearchInfo":
                ShipCrossResearchInfo(
                    shipsCrossResearchCostXP=18000,
                    shipPathList=["PJSD912", "PJSD913"],
                    researchPriceShipExp=12000,
                    researchPriceFreeExp=300,
                    prevShipResearchedExp=5000,
                    dependenciesResearchPriceInfo={
                        "PRUH604_D7_HULL_TOP_2": FakeComponent(
                            basePrice=4000, finalPrice=3800,
                            currency="credits")},
                    researchPriceInfo=FakeComponent(
                        basePrice=12000, finalPrice=9600,
                        currency="credits"),
                    researchDeficitPriceInfo={"basePrice": 0},
                    isFreeExpAvailable=True,
                    isPrevShipResearched=True,
                    isResearchPriceVisible=True,
                    isFreeExpCost=False,
                    isResearchDeficit=False,
                    dependenciesResearchPriceVisible=True,
                    isResearchPreviousShipLockVisible=False,
                    isResearchAvailable=True,
                    totalCostXP=60000,
                    basePrice=12000)}),
            FakePriceEntity(9102, {"ShipCrossResearchInfo":
                ShipCrossResearchInfo(
                    shipsCrossResearchCostXP=0,
                    researchPriceShipExp=0,
                    isResearchPriceVisible=False,
                    isResearchAvailable=False)}),
        ],
        "itemPrice": [
            FakePriceEntity(9201, {"ItemPrice": ItemPrice(
                id=9201, currencyID="credits", currency="credits",
                basePrice=21000, finalPrice=18900, discountPercent=10,
                discountId=0, type="module", till=0, isPrivate=False)}),
            FakePriceEntity(9202, {
                "ItemPrice": ItemPrice(
                    id=9202, currencyID="gold", currency="gold",
                    basePrice=3200, finalPrice=3200, discountPercent=0,
                    discountId=0, type="ship", till=0, isPrivate=True),
                # An unrecognized component class: its class NAME becomes
                # the key and the generic __dict__ fallback carries it.
                "priceDeficit": FakeComponent(
                    deficits={"gold": 5}),
            }),
        ],
        "shipTechRestrictions": [
            FakePriceEntity(9301, {"ShipTechRestrictions":
                ShipTechRestrictions(
                    id=9301,
                    restrictions=["PRUH604_D7_HULL_TOP_2",
                                  "PRUH604_D7_ARTILLERY_TOP_1"])}),
        ],
        "shipEconomicAttributes": [
            FakePriceEntity(9401, {"ShipEconomicAttributes":
                ShipEconomicAttributes(
                    creditsFactor=125, costCredits=42000,
                    arbitraryNote="generic fallback")}),
        ],
    }


def expected_price_rows():
    """The exact collections payload the planted entities must produce:
    entity ids as TEXT, the decoded field lists verbatim, nested price
    structs as maps, booleans preserved, and the ShipEconomicAttributes /
    unknown-class fields reached through the generic fallback."""
    return {
        "shipCrossResearchInfo": [
            {"id": "9101", "components": {"ShipCrossResearchInfo": {
                "shipsCrossResearchCostXP": 18000,
                "shipPathList": ["PJSD912", "PJSD913"],
                "researchPriceShipExp": 12000,
                "researchPriceFreeExp": 300,
                "prevShipResearchedExp": 5000,
                "dependenciesResearchPriceInfo": {
                    "PRUH604_D7_HULL_TOP_2": {
                        "basePrice": 4000, "finalPrice": 3800,
                        "currency": "credits"}},
                "researchPriceInfo": {
                    "basePrice": 12000, "finalPrice": 9600,
                    "currency": "credits"},
                "researchDeficitPriceInfo": {"basePrice": 0},
                "isFreeExpAvailable": True,
                "isPrevShipResearched": True,
                "isResearchPriceVisible": True,
                "isFreeExpCost": False,
                "isResearchDeficit": False,
                "dependenciesResearchPriceVisible": True,
                "isResearchPreviousShipLockVisible": False,
                "isResearchAvailable": True,
                "totalCostXP": 60000,
                "basePrice": 12000}}},
            {"id": "9102", "components": {"ShipCrossResearchInfo": {
                "shipsCrossResearchCostXP": 0,
                "researchPriceShipExp": 0,
                "isResearchPriceVisible": False,
                "isResearchAvailable": False}}},
        ],
        "itemPrice": [
            {"id": "9201", "components": {"ItemPrice": {
                "id": 9201, "currencyID": "credits",
                "currency": "credits", "basePrice": 21000,
                "finalPrice": 18900, "discountPercent": 10,
                "discountId": 0, "type": "module", "till": 0,
                "isPrivate": False}}},
            {"id": "9202", "components": {
                "ItemPrice": {
                    "id": 9202, "currencyID": "gold", "currency": "gold",
                    "basePrice": 3200, "finalPrice": 3200,
                    "discountPercent": 0, "discountId": 0,
                    "type": "ship", "till": 0, "isPrivate": True},
                "FakeComponent": {"deficits": {"gold": 5}}}},
        ],
        "shipTechRestrictions": [
            {"id": "9301", "components": {"ShipTechRestrictions": {
                "id": 9301,
                "restrictions": ["PRUH604_D7_HULL_TOP_2",
                                 "PRUH604_D7_ARTILLERY_TOP_1"]}}},
        ],
        "shipEconomicAttributes": [
            {"id": "9401", "components": {"ShipEconomicAttributes": {
                "creditsFactor": 125, "costCredits": 42000,
                "arbitraryNote": "generic fallback"}}},
        ],
    }


class FakeRawAvatarCollection(object):
    """The RAW dh avatar collection battle.getCollection(CC.avatar)
    returns on builds where the SafeClass forwards it: iterable, with the
    client's splitting/sorting children reachable by path. The planted
    'team.ally.sortedAlive' child is the exact rendered order the probe
    must capture verbatim (never the walk order)."""

    def __init__(self, entities, paths):
        self._entities = entities
        self._paths = paths

    def __iter__(self):
        return iter(self._entities)

    def getChildByPath(self, path):
        if path not in self._paths:
            raise KeyError(path)
        return self._paths[path]


class RaisingConstants(object):
    """The LESTA-shape constants module: the UiComponents attribute
    access itself raises (live 2026-10-08, 'CC dir failed=?') — the
    default StubConstants models the WG-family shape where it resolves."""

    class PlayerRelation(object):
        SELF = 0
        ALLY = 1
        ENEMY = 2

    @property
    def UiComponents(self):
        raise AttributeError("UiComponents unavailable on this client")


class StubConstants(object):
    class PlayerRelation(object):
        SELF = 0
        ALLY = 1
        ENEMY = 2

    class UiComponents(object):
        avatar = "cc.avatar"
        health = "cc.health"
        relation = "cc.relation"
        target = "cc.target"


class StubConstantsNoTargetCC(object):
    """The WG-family shape with the `target` attribute withheld: UiComponents
    resolves but carries no target class, so the aim walk must fall back to
    duck-typing the raw components mapping (a client-side withholding, not
    the Lesta whole-attribute raise)."""

    PlayerRelation = StubConstants.PlayerRelation

    class UiComponents(object):
        avatar = "cc.avatar"
        health = "cc.health"
        relation = "cc.relation"


# The records' localized ship names (the CN HUD's name-order segment —
# the field the client's roster data carries when it carries it at all).
# Planted as zh strings so every pass proves the utf-8 round trip through
# BOTH encoders; the ship-name-less pass plants no field at all and pins
# the degrade shape (an EMPTY map, never an absent keying crash).
SHIP_LOCALIZED = {
    "langyo": "河内",        # Kawachi
    "Ally01": "博加特里",    # Bogatyr
    "Ally02": "长安",        # Chengan
    "Ally03": "河内",        # Kawachi (the tie pair sails the same ship)
    "Ally04": "柏勒罗丰",    # Bellerophon
    "Ally05": "勃艮第",      # Bourgogne
    "Foe00": "白龙",         # Hakuryu
    "Foe01": "中途岛",       # Midway
    "Foe02": "诺维克",       # Novik
    "Foe03": "岛风",         # Shimakaze
    "Foe04": "普鲁士",       # Preussen
    "Foe05": "斐济",         # Fiji
    BOT_NAME: "勇敢",        # Derzki (the bot)
}

# The records mapping's own iteration sequence — insertion order under the
# harness's py3.7+ dicts, standing in for the py2 dict order the real
# client's records iterate in (deterministic per key set). This is the
# rosterOrder telemetry the companion consumes as the Lesta equal-key tie
# base, and the `order` array roster_raw.json carries for the Rust
# synthesizer's order preservation.
def build_roster_order():
    order = []
    for i in range(ROSTER_SIZE - ENEMY_COUNT):
        order.append("langyo" if i == 0 else "Ally%02d" % i)
    for i in range(ENEMY_COUNT):
        order.append("Foe%02d" % i)
    order.append(BOT_NAME)
    return order


def build_roster(self_name="langyo", with_ship_names=True, drift_records=False,
                 builds=None):
    """The records mapping. 'builds' = a builds.json pass mode: the records
    then carry the live build fields (shipConfigDump + crew params) planted
    by plant_build_fields; None keeps the historical field-less shape."""
    players = {}
    # The division (组队) pairs: two allies and two foes share one prebattle
    # id each — the grouping the telemetry's divisions bridge must carry
    # verbatim. Everyone else plants no field at all (the solo / shape-less
    # degrade the bridge must skip silently).
    DIVISION_PAIRS = {"Ally01": 2000010001, "Ally04": 2000010001,
                      "Foe01": 2000020002, "Foe03": 2000020002}
    for i in range(ROSTER_SIZE - ENEMY_COUNT):
        name = self_name if i == 0 else "Ally%02d" % i
        fields = {"name": name, "accountDBID": 310000000 + i,
                  "realm": "ru", "shipParamsId": 418000000 + i,
                  "isBot": False, "teamId": 1, "isAlive": True}
        if name in DIVISION_PAIRS:
            fields["prebattleID"] = DIVISION_PAIRS[name]
        if with_ship_names:
            fields["shipName"] = SHIP_LOCALIZED[name]
        if builds:
            plant_build_fields(fields, name, builds)
        if drift_records and name == "Ally02":
            # The drifted shape (the 2026-10-11 CN360 failure class): the
            # record carries no `isBot` at all. The probe must treat it as
            # human — the ':' name marker still filters scripted rows.
            del fields["isBot"]
        if drift_records and name == "Ally04":
            # A record without a `name` has no row to key — the probe must
            # skip THIS record, never the whole roster (the old single-try
            # loop returned [] and the battle never stabilized).
            del fields["name"]
        players[100 + i] = FakeRecord(**fields)
    for i in range(ENEMY_COUNT):
        name = "Foe%02d" % i
        fields = {"name": name, "accountDBID": 320000000 + i,
                  "realm": "ru", "shipParamsId": 428000000 + i,
                  "isBot": False, "teamId": 2, "isAlive": True}
        if name in DIVISION_PAIRS:
            fields["prebattleID"] = DIVISION_PAIRS[name]
        if with_ship_names:
            fields["shipName"] = SHIP_LOCALIZED[name]
        if builds:
            # Enemies carry the same vehicle ALL_CLIENTS props — the bridge
            # must include them (the /live tooltip is for BOTH sides).
            plant_build_fields(fields, name, builds)
        players[200 + i] = FakeRecord(**fields)
    players[300] = FakeRecord(name=BOT_NAME, accountDBID=0, realm="",
                              shipParamsId=438000000, isBot=True, teamId=2,
                              isAlive=True,
                              **({"shipName": SHIP_LOCALIZED[BOT_NAME]}
                                 if with_ship_names else {}))
    return players


# The planted client sort keys — ShipSystem.add's own concatenation
# (class rank + str(100 - tier) + nation rank + shortName; nation ranks
# follow the client's NATION.SORT_ORDER: japan 0, usa 1, russia 2,
# germany 3, uk 4, france 5, pan_asia 7). Deliberately chosen so the
# game-true sort (the keys alone, a STABLE sort per the live 2026-10-10
# Lesta capture) is OBSERVABLE: it differs from the entity-walk order on
# both sides, so the assertions below prove the row fold really sorted
# rather than kept insertion order. The co-op bot carries one too — on
# the real client bots are ordinary ship entities.
SHIP_KEYS = {
    "langyo": "1970Kawachi",        # battleship T3 japan — SAME ship/key as
                                    # Ally03: the equal-key TIE pair (live
                                    # 2026-10-10: the client keeps the
                                    # roster's own order on equal keys, NOT
                                    # the key + name concatenation)
    "Ally01": "2972Bogatyr",        # cruiser T3 russia
    "Ally02": "3967Chengan",        # destroyer T4 pan_asia
    "Ally03": "1970Kawachi",        # battleship T3 japan (the tie pair)
    "Ally04": "1974Bellerophon",    # battleship T3 uk
    "Ally05": "1905Bourgogne",      # battleship T10 france
    "Foe00": "0900Hakuryu",         # carrier T10 japan
    "Foe01": "0901Midway",          # carrier T10 usa
    "Foe02": "2962Novik",           # cruiser T4 russia
    "Foe03": "3900Shimakaze",       # destroyer T10 japan
    "Foe04": "1903Preussen",        # battleship T10 germany
    "Foe05": "2964Fiji",            # cruiser T4 uk
    BOT_NAME: "3982Derzki",         # destroyer T2 russia (the bot)
}
# What merge_order's alive-block sort must produce on each side: a
# STABLE sort by the key alone over the walk order — distinct keys land
# by key ascending, and the equal-key pair keeps the walk order (langyo
# walks first). The retired key + name rule would flip the pair
# ("1970KawachiAlly03" < "1970Kawachilangyo"), so this literal pins the
# live-observed tie behavior.
SHIP_KEY_ORDERS = {
    "ally": ["Ally05", "langyo", "Ally03", "Ally04", "Ally01", "Ally02"],
    "enemy": ["Foe00", "Foe01", "Foe04", "Foe02", "Foe05", "Foe03", BOT_NAME],
}
# Ship entity ids derive from the roster record keys below; the two named
# outliers model the shapes the probe must tolerate. No roster record
# uses either id.
SHIP_ENTITY_BASE = 500
UNPAIRED_SHIP_ID = 5555  # partial pass: langyo's slot resolves to nothing
NOISE_SHIP_ID = 4999     # full pass: a ship entity with no sortKey comp


def crippled_builtins():
    import builtins as host
    table = {}
    for name in SAFE_BUILTINS:
        table[name] = getattr(host, name)
    return table


def expected_build_players(builds):
    """name -> the builds.json row the planted records must produce (the
    bot carries no build fields and must be skipped silently; the
    oversize pass's Ally01 is skipped with a soft log instead)."""
    base = build_roster(with_ship_names=True)
    out = {}
    for _key, rec in base.items():
        name = rec["name"]
        if name == BOT_NAME:
            continue
        if builds == "oversize" and name == "Ally01":
            continue
        raw = build_dump_blob(name)
        enc, body = "hex", raw.hex()
        if builds == "b64" and name in ("langyo", "Ally01"):
            enc, body = "b64", base64.b64encode(raw).decode("ascii")
        crew = None
        plan = BUILD_CREW_PLAN.get(name)
        if plan is not None:
            params_id, flag, skills, _level = plan
            crew = {"learned_skills": skills, "params_id": params_id,
                    "is_in_adaptation": 1 if flag else 0}
        out[name] = {"team": rec["teamId"],
                     "ship_params_id": rec["shipParamsId"],
                     "dump_enc": enc, "dump": body, "crew": crew}
    return out


def check_price_catalog(prices, label, probe, utils, failures,
                        expected_phase=None):
    """Assert the price_catalog.json contract for one pass.

    planted  — the file must exist after the load-phase dump with the
               EXACT planted rows (entity ids/fields, nested struct maps,
               booleans, the fallback-read classes), the counts map, the
               load phase marker, exactly ONE aggregate log line, and the
               one-shot state (done after a single attempt, never
               re-written by the later ticks).
    deferred — same payload, but it may only land on a later attempt
               (the login-sync retry): done after exactly three
               attempts. The port-lattice pass (port-tick preamble)
               writes on the 2nd port attempt (phase 'port'); the
               battle-late pass writes on the late-battle lattice
               (phase 'battle', via expected_phase).
    raising  — the Lesta sandbox shape: every collection refused while
               UiComponents also raises. The file must stay ABSENT, the
               probe must stand down after the retry cap, and NOTHING may
               reach the probe log or the soft-error latch (no swallowed
               exception text).
    """
    lines = [line for line in utils.lines if "price catalog" in line]
    if prices in ("planted", "deferred"):
        try:
            with open(PRICE_CATALOG_FILE, encoding="utf-8") as fh:
                catalog = json.load(fh)
        except Exception as e:
            failures.append("[%s] price_catalog.json unreadable: %r"
                            % (label, e))
            return
        if catalog.get("v") != 1:
            failures.append("[%s] price catalog v=%r (expected 1)"
                            % (label, catalog.get("v")))
        if type(catalog.get("t")) is not int:
            failures.append("[%s] price catalog t is %s (must be int)"
                            % (label,
                               type(catalog.get("t")).__name__))
        if expected_phase is None:
            expected_phase = "load" if prices == "planted" else "port"
        if catalog.get("phase") != expected_phase:
            failures.append("[%s] price catalog phase=%r (expected %r)"
                            % (label, catalog.get("phase"),
                               expected_phase))
        expected = expected_price_rows()
        got_collections = catalog.get("collections") or {}
        if set(got_collections) != set(PRICE_COLLECTIONS):
            failures.append("[%s] price catalog collections=%r (expected %r)"
                            % (label, sorted(got_collections),
                               sorted(PRICE_COLLECTIONS)))
        for name in PRICE_COLLECTIONS:
            if got_collections.get(name) != expected[name]:
                failures.append(
                    "[%s] price catalog %s rows mismatch: %r"
                    % (label, name, got_collections.get(name)))
        expected_counts = {}
        for name in PRICE_COLLECTIONS:
            expected_counts[name] = len(expected[name])
        if catalog.get("counts") != expected_counts:
            failures.append("[%s] price catalog counts=%r (expected %r)"
                            % (label, catalog.get("counts"),
                               expected_counts))
        if "truncated" in catalog:
            failures.append("[%s] price catalog claims a truncated dump: %r"
                            % (label, catalog.get("truncated")))
        if len(lines) != 1:
            failures.append(
                "[%s] price catalog wrote %d log lines (must be exactly 1): %r"
                % (label, len(lines), lines[:3]))
        else:
            line = lines[0]
            if not line.startswith("WOWSP_PROBE price catalog written "):
                failures.append("[%s] price catalog log line=%r"
                                % (label, line))
            for name in PRICE_COLLECTIONS:
                if name + "=" not in line:
                    failures.append(
                        "[%s] price catalog log misses %s: %r"
                        % (label, name, line))
        if probe is None:
            return
        if not probe.price_catalog_done:
            failures.append("[%s] price catalog never marked done" % label)
        expected_tries = 1 if prices == "planted" else 5
        if probe.price_catalog_tries != expected_tries:
            failures.append(
                "[%s] price catalog tries=%r (expected %d — the bridge must "
                "stop retrying once done)"
                % (label, probe.price_catalog_tries, expected_tries))
        return
    if prices == "raising":
        if os.path.exists(PRICE_CATALOG_FILE):
            failures.append(
                "[%s] price_catalog.json exists although every collection "
                "was withheld" % label)
        if lines:
            failures.append(
                "[%s] the withheld price hub logged: %r" % (label, lines[:3]))
        if probe is None:
            return
        if not probe.price_catalog_done:
            failures.append(
                "[%s] the withheld price path never stood down" % label)
        if probe.price_catalog_tries != PRICE_CATALOG_MAX_TRIES:
            failures.append(
                "[%s] withheld price tries=%r (expected the retry cap %d)"
                % (label, probe.price_catalog_tries,
                   PRICE_CATALOG_MAX_TRIES))
        if probe.last_error:
            failures.append(
                "[%s] withheld price path recorded a soft error: %r"
                % (label, probe.last_error))


def run_once(plugin_src, workdir, encode_records, with_manifest, with_ui,
             raising_constants, fail_plain, ships, with_ship_names,
             drift_records, failures, raw_collection=True, aim_duck=False,
             degraded=None, builds=None, allow_soft=(), prices=None,
             extra_ticks=0, with_scene_event=True,
             scene_event_delayed=False, port_ticks=0,
             price_expected_phase=None, journal_marks=False, mid_battle=None, ui_fail_put=False):
    label = ("encode=%s manifest=%s ui=%s cc=%s plain=%s ships=%s shipNames=%s drift=%s raw=%s aimduck=%s degraded=%s builds=%s prices=%s scene=%s"
             % ("records" if encode_records else "projection",
                "yes" if with_manifest else "missing",
                "yes" if with_ui else "absent",
                "raising" if raising_constants else "ok",
                "reject" if fail_plain else "ok",
                ships,
                "yes" if with_ship_names else "withheld",
                "yes" if drift_records else "no",
                "yes" if raw_collection else "missing",
                "yes" if aim_duck else "no",
                degraded or "no",
                builds or "none",
                prices or "none",
                "delayed" if scene_event_delayed else
                ("event" if with_scene_event else "fallback")))
    utils = StubUtils(encode_records, fail_plain)
    battle = StubBattle() if raw_collection else StubBattleNoRaw()
    events = StubEvents()
    callbacks = StubCallbacks()
    cc = StubConstants.UiComponents
    # The entity collections, built per the pass's ship mode:
    #   "none"    — no ship entities at all (the withheld shape; every
    #               avatar pairs with nothing);
    #   "full"    — every avatar (bot included) pairs with a ship entity
    #               carrying its planted sortKey, plus one keyless noise
    #               entity nobody references;
    #   "partial" — langyo's slot resolves to a nonexistent ship id, so
    #               the key map comes back one short of the roster.
    roster = build_roster(with_ship_names=with_ship_names,
                          drift_records=drift_records, builds=builds)
    dh_avatars = []
    dh_ships = []
    avatar_by_name = {}
    # Iteration follows build_roster's insertion order (the py3.7+ dict
    # guarantee) — the walk-order expectations below are coupled to it.
    for slot, rec in roster.items():
        try:
            name = rec["name"]
        except KeyError:
            # The drift pass's nameless record has no avatar to key —
            # exactly the shape the entity walk meets on the real client.
            continue
        # Avatar-entity names carry a clan tag on the real client while
        # roster/telemetry keys stay BARE (bare_name strips it) — plant
        # the tagged shape so every keying assertion covers the strip
        # (bots' names carry no tag).
        entity_name = name if name.startswith(":") else "[RUQL]" + name
        relation = (StubConstants.PlayerRelation.SELF if name == "langyo"
                    else (StubConstants.PlayerRelation.ALLY
                          if rec["teamId"] == 1
                          else StubConstants.PlayerRelation.ENEMY))
        ship_id = SHIP_ENTITY_BASE + slot if ships != "none" else None
        if ships == "partial" and name == "langyo":
            ship_id = UNPAIRED_SHIP_ID
        # Avatar entity ids live in their OWN space (7000+) — deliberately
        # disjoint from the roster record keys (100/200/300) and their
        # avatar_id fields, pinning the "walk id is authoritative" rule.
        entity_id = 7000 + slot
        # The aim pass's planted target flags: Foe03 holds the MAIN-battery
        # bits (1<<1|1<<2 = AP|HE) while Foe01 carries a NON-main lockable
        # bit (1<<6) — the walk's main-battery preference must pick Foe03
        # even though Foe01 walks first. Both match the frozen client mask
        # (target.flags & LOCKABLE_WEAPONS, build 13357625 views).
        target_flags = None
        if name == "Foe03":
            target_flags = (1 << 1) | (1 << 2)
        elif name == "Foe01":
            target_flags = 1 << 6
        dh_avatars.append(
            FakeAvatarEntity(cc, name=entity_name, relation=relation,
                             alive=True, entity_id=entity_id,
                             target_flags=target_flags,
                             ship_slot=(FakeShipSlot(ship_id)
                                        if ship_id is not None else None)))
        avatar_by_name[name] = dh_avatars[-1]
        if ship_id is not None and ship_id != UNPAIRED_SHIP_ID:
            dh_ships.append(FakeShipEntity(ship_id, SHIP_KEYS[name]))
    if ships == "full":
        dh_ships.append(FakeShipEntity(NOISE_SHIP_ID, None))
    # The client's own splitting/sorting child: the SHIP_KEY_ORDERS ally
    # sequence, deliberately different from the walk order, so the probe's
    # order_probe.json must reproduce IT (not the fold) name for name.
    planted_order = [n for n in SHIP_KEY_ORDERS["ally"] if n in avatar_by_name]
    planted_entities = [avatar_by_name[n] for n in planted_order]
    battle.avatar_collection = FakeRawAvatarCollection(
        dh_avatars,
        {"team.ally.sortedAlive": planted_entities})
    hub = StubDataHub(dh_avatars, dh_ships, price_mode=prices)
    env = {
        "__builtins__": crippled_builtins(),
        "__name__": "__sandbox__",
        "utils": utils,
        "battle": battle,
        "events": events,
        "callbacks": callbacks,
        "dataHub": hub,
        "constants": (RaisingConstants() if raising_constants
                      else (StubConstantsNoTargetCC() if aim_duck
                            else StubConstants())),
    }
    # `ui` only in the explicit ui-present pass: Lesta's ModsAPI injects no
    # `ui` module (census 2026-10-08), and the harness must be at least as
    # strict as the client it protects — the old runs injected a StubUi
    # everywhere and therefore missed the eager `ui` reference that killed
    # the mod at load on the real client.
    ui = None
    if with_ui:
        ui = StubUi(fail_put=ui_fail_put)
        env["ui"] = ui
    # Mirror the on-disk layout (bin/<build>/res_mods/PnFMods/<Mod>/) so
    # the plugin's relative `../../wowsp.toml` open resolves exactly like
    # on a real install; the manifest itself is optional per pass (see the
    # TOOL_CONFIG expectation below).
    mod_dir = os.path.join(workdir, "bin", "8867689", "res_mods",
                           "PnFMods", "WoWSPProbe")
    os.makedirs(mod_dir)
    if with_manifest:
        # The degraded passes pin the FIELD default fade (3): the walk-
        # sourced session must survive records-empty ticks at exactly the
        # shipped value (a teardown there is the round-1 review's bug).
        # The healthy passes keep 7 to prove the config is READ (see the
        # TOOL_CONFIG expectation below).
        fade = 3 if degraded else 7
        with open(os.path.join(workdir, "bin", "8867689", "res_mods", "wowsp.toml"), "w") as fh:
            fh.write('[tools."battle.ingame.stats"]\npanel_fade_ticks = %d\njournal_limit = 123\nbarcode = 0\n' % fade)
    cwd = os.getcwd()
    os.chdir(mod_dir)
    try:
        try:
            code = compile(plugin_src, "Main.py", "exec")
            exec(code, env)
        except NameError as e:
            failures.append("[%s] IMPORT DIED on a missing builtin: %s" % (label, e))
            return
        except Exception as e:
            failures.append("[%s] IMPORT DIED: %s" % (label, traceback.format_exc(limit=3)))
            return
        # With the manifest planted, the import-time load_tool_config must
        # have READ it: the call runs below the helper block it depends on
        # (a round-2 ordering bug hid here as "just the defaults"), and a
        # bare except could hide a NameError the same way. With the
        # manifest ABSENT the open() failure must land on the DEFAULT
        # fallback — evaluating the handler TYPE there is the whole point:
        # a reintroduced `except Exception:` raises NameError on Lesta's
        # whitelist and this pass catches it (the round-1 crash class).
        expected_cfg = ({"panel_fade_ticks": 3 if degraded else 7,
                         "journal_limit": 123, "barcode": 0}
                        if with_manifest else
                        {"panel_fade_ticks": 3, "journal_limit": 300,
                         "barcode": 0})
        if env.get("TOOL_CONFIG") != expected_cfg:
            failures.append("[%s] TOOL_CONFIG=%r, expected %r"
                            % (label, env.get("TOOL_CONFIG"), expected_cfg))
            return

        # Optional port preamble (the 2026-11-19 price-catalog lattice):
        # drive ticks BEFORE the battle starts — in_battle still False,
        # records still empty — exactly the idle port the probe's
        # port-tick attempts are scheduled for.
        for _ in range(port_ticks):
            fn = callbacks.pending
            callbacks.pending = None
            if fn is None:
                failures.append("[%s] scheduler stopped re-arming (port)"
                                % label)
                return
            fn()
        # Battle start: records become available, then drive the tick loop
        # (each tick re-schedules itself; call the latest pending callback).
        battle.players = build_roster(with_ship_names=with_ship_names,
                                      drift_records=drift_records,
                                      builds=builds)
        if degraded:
            battle.degraded = degraded
        start = events.handlers.get("onBattleStart")
        if start is None:
            failures.append("[%s] onBattleStart was never registered" % label)
            return
        start()
        # The battle HUD's scene-up SFM burst (live 2026-11-02 Asia
        # python.log: request.showBattle then action.showBattle at the
        # HUD mount). The probe holds EVERY engine-collection walk plus
        # the panel data component behind its scene latch until one of
        # these fires — the loading→battle scene swap was the 2026-11-02
        # Asia live-crash window (native unhandled exception, training
        # rooms immune because their roster stabilizes only after the
        # mount). The passes simulate the client by firing the event
        # here; the one hold-fallback pass (with_scene_event=False)
        # proves the tick-budget fallback lifts the hold instead.
        sfm = events.handlers.get("onSFMEvent")
        if sfm is None:
            failures.append("[%s] onSFMEvent was never registered" % label)
            return
        if with_scene_event and not scene_event_delayed:
            sfm("action.showBattle", None)
        # Drive the FIRST tick alone and pin the heartbeat's phase: one
        # tick cannot have stabilized a roster yet (stability needs three
        # sightings), so only the game's own battleStart latch can make
        # the phase read 'battle' here. That latch is the CN360 drift
        # class's lifeline — a build whose getPlayersInfo never stabilizes
        # still reports battle, and the companion's telemetry-absent WARN
        # can fire off it.
        first_tick = callbacks.pending
        callbacks.pending = None
        if first_tick is None:
            failures.append("[%s] scheduler stopped re-arming" % label)
            return
        first_tick()
        try:
            with open("heartbeat.json", encoding="utf-8") as fh:
                hb_first = json.load(fh)
            if hb_first.get("phase") != "battle":
                failures.append(
                    "[%s] heartbeat phase=%r one tick after battleStart "
                    "(expected battle via the battleStart latch)"
                    % (label, hb_first.get("phase")))
        except Exception as e:
            failures.append("[%s] heartbeat.json unreadable after the first "
                            "tick: %r" % (label, e))
        # The degraded passes need the probe's ROSTER_GRACE_TICKS to lapse
        # (5 ticks) plus enough post-synthesis ticks to prove DURABILITY:
        # the field-default panel_fade_ticks (3, planted in the manifest
        # above) would tear a fragile session down at tick 8 — twelve ticks
        # leaves that failure mode firmly inside the assertion window. The
        # healthy passes stabilize within three.
        for _ in range(12 if degraded else 4):
            fn = callbacks.pending
            callbacks.pending = None
            if fn is None:
                failures.append("[%s] scheduler stopped re-arming" % label)
                return
            fn()
        # The withheld price pass needs the whole retry budget to lapse:
        # drive the scheduler further so the cap is spent and the bridge
        # stands down (the pass pins the exact attempt count). Every other
        # pass leaves this at zero.
        for _ in range(extra_ticks):
            fn = callbacks.pending
            callbacks.pending = None
            if fn is None:
                failures.append("[%s] scheduler stopped re-arming" % label)
                return
            fn()
        # The scene-hold fallback pass needs the probe's own fallback
        # budget to lapse (SCENE_FALLBACK_TICKS battle ticks) before the
        # walks arm without the SFM event — read the budget out of the
        # executed plugin (the constant is the contract, not a harness
        # guess) and drive the scheduler past it plus a couple of
        # post-arm ticks so the assertions below see full telemetry.
        if not with_scene_event:
            budget = env.get("SCENE_FALLBACK_TICKS")
            if not isinstance(budget, int) or budget <= 0:
                failures.append(
                    "[%s] SCENE_FALLBACK_TICKS=%r missing from the plugin"
                    % (label, budget))
                return
            # Pin the HOLD itself: without the SFM event the walks must
            # have stood down so far — no telemetry frame yet (the file
            # is only the quit-clear at this point), the walk-sourced
            # signals untouched, the soft latch empty.
            hold_probe = env.get("probe")
            if hold_probe is not None:
                if hold_probe.scene_ready:
                    failures.append(
                        "[%s] scene latch armed without the SFM event "
                        "before the fallback budget" % label)
                if hold_probe.last_error:
                    failures.append(
                        "[%s] the scene hold recorded a soft error: %r"
                        % (label, hold_probe.last_error))
            for drive_tick in range(budget):
                fn = callbacks.pending
                callbacks.pending = None
                if fn is None:
                    # hold_probe can be None when the plugin export
                    # vanished — the diagnostic must not crash the
                    # harness on the very path that reports a stall.
                    failures.append(
                        "[%s] scheduler stopped re-arming (scene-hold drive "
                        "tick %d, scene_ready=%r, hold ticks=%r)"
                        % (label, drive_tick,
                           hold_probe.scene_ready if hold_probe else None,
                           hold_probe.scene_wait_ticks if hold_probe else None))
                    return
                fn()
            if hold_probe is not None and not hold_probe.scene_ready:
                failures.append(
                    "[%s] the fallback never lifted the scene hold after "
                    "%d ticks" % (label, budget))
        # The LIVE-battle order pass (scene_event_delayed): the roster
        # stabilizes DURING the loading scene — the 2026-11-02 Asia
        # crash's exact precondition (stable 17:41:54, HUD mount
        # 17:42:02.6) — and the scene-up event only fires afterwards.
        # Pin the whole arc: the hold kept telemetry down while the
        # session sat open pre-scene, the SFM event lifted it, and the
        # very next tick delivers the full telemetry frame again.
        if scene_event_delayed:
            held = env.get("probe")
            if held is None:
                failures.append("[%s] probe missing for the delayed pass" % label)
                return
            if held.scene_ready or held.session == '' or held.roster == []:
                failures.append(
                    "[%s] delayed pass precondition broken: scene_ready=%r "
                    "session set=%r roster=%d (expected a held, open "
                    "session with a stabilized roster)"
                    % (label, held.scene_ready, bool(held.session),
                       len(held.roster)))
                return
            if os.path.exists("telemetry.json"):
                failures.append(
                    "[%s] telemetry.json appeared during the scene hold "
                    "(the walk must stand down until the scene event)"
                    % label)
            sfm("action.showBattle", None)
            for _ in range(2):
                fn = callbacks.pending
                callbacks.pending = None
                if fn is None:
                    failures.append("[%s] scheduler stopped re-arming" % label)
                    return
                fn()
            if not held.scene_ready:
                failures.append(
                    "[%s] the scene event did not lift the hold" % label)
            if not os.path.exists("telemetry.json"):
                failures.append(
                    "[%s] telemetry.json never landed after the scene "
                    "event lifted the hold" % label)

        # ── artifact assertions ──────────────────────────────────────────
        # The expected rows mirror the probe's drift contract: a record
        # without `isBot` still rows (the ':' marker filters scripted
        # names), a record without `name` has no row at all. Derived from
        # the AVATAR-BUILDING roster (identical content to battle.players
        # on the healthy passes) so the degraded-empty pass — whose
        # battle.players answers {} — still expects the entity walk's
        # names.
        expected_names = set()
        for rec in roster.values():
            try:
                if rec["isBot"]:
                    continue
            except KeyError:
                pass
            try:
                name = rec["name"]
            except KeyError:
                continue
            if not name or name.startswith(":"):
                continue
            expected_names.add(name)

        try:
            with open("roster_raw.json", encoding="utf-8") as fh:
                raw = json.load(fh)
            players = raw.get("players", {})
        except Exception as e:
            failures.append("[%s] roster_raw.json unreadable: %r" % (label, e))
            return
        seen = set()
        for key, value in players.items():
            record = json.loads(value) if isinstance(value, str) else value
            name = record.get("name")
            if name and not name.startswith(":"):
                seen.add(name)
        if degraded != "empty":
            # The degraded-empty pass legitimately carries no records —
            # roster_raw.json holds the empty projection there and the
            # telemetry (below) is the assertion that matters.
            missing = expected_names - seen
            if missing:
                failures.append("[%s] roster_raw.json misses players: %s"
                                % (label, sorted(missing)))

        try:
            with open("telemetry.json", encoding="utf-8") as fh:
                tele = json.load(fh)
        except Exception as e:
            failures.append("[%s] telemetry.json unreadable: %r" % (label, e))
            return
        tele_players = tele.get("players", {})
        # EVERY Tab row carries an alive verdict since the 2026-12-23
        # bot-filled-battle fix: the bot record's row rides `players` too
        # (a death the companion never learns leaves a sunk bot holding
        # an alive Tab row all battle). The degraded-empty pass has no
        # records (the walk-sourced session shows them to the alive map
        # too) — the bot row is expected on every records-driven pass AND
        # the walk-only one.
        expected_alive = set(expected_names)
        expected_alive.add(BOT_NAME)
        if set(tele_players) != expected_alive:
            failures.append("[%s] telemetry.json players mismatch: %r vs %r expected"
                            % (label, sorted(tele_players),
                               sorted(expected_alive)))
        if not all(v is True for v in tele_players.values()):
            failures.append("[%s] telemetry.json reports a live roster as not-alive" % label)
        self_block = tele.get("self") or {}
        if self_block.get("name") != "langyo":
            failures.append("[%s] telemetry self.name wrong: %r" % (label, self_block.get("name")))

        # Identity block: the app routes each roster row to its cluster
        # off this; a dropped/zeroed entry silently misroutes lookups.
        # The degraded-empty pass synthesizes its roster off the entity
        # walk (no account ids at all) — the identity bridge must be an
        # EMPTY map there, and the companion's own realm routing takes
        # over; the churn pass latched the records' rows, so the full
        # identity survives.
        identity = tele.get("identity")
        if not isinstance(identity, dict):
            failures.append("[%s] telemetry identity is not a mapping: %r"
                            % (label, identity))
            identity = {}
        if degraded == "empty":
            if identity != {}:
                failures.append("[%s] walk-sourced identity must stay empty: %r"
                                % (label, identity))
        else:
            if identity.get("langyo", {}).get("account_id") != 310000000:
                failures.append("[%s] telemetry identity missing/misrouted: %r"
                                % (label, identity.get("langyo")))
            if not identity.get("langyo", {}).get("realm"):
                failures.append("[%s] telemetry identity carries no realm" % label)
        if type(tele.get("t")) is not int:
            failures.append("[%s] telemetry t is %s (must be int)"
                            % (label, type(tele.get("t")).__name__))
        # The game-true sort-key map. The ship-less passes pin the
        # WITHHELD shape (a sandbox that serves no ship entities — Lesta
        # until a live battle proves otherwise): the probe must degrade
        # to an EMPTY mapping, but the FIELD itself must be present (its
        # absence is exactly what keys the app's offline-inference
        # fallback). The ship passes pin the game-true path: the exact
        # planted table lands (the fail_plain variant proves the
        # hand-rolled serializer carries it too), short exactly the
        # unpaired avatar on the partial pass.
        expected_keys = {} if ships == "none" else dict(SHIP_KEYS)
        if ships == "partial":
            del expected_keys["langyo"]
        if drift_records and ships != "none":
            # The nameless drifted record has no avatar, so no sort key.
            del expected_keys["Ally04"]
        if tele.get("sortKeys") != expected_keys:
            failures.append("[%s] telemetry sortKeys mismatch (ships=%s): %r"
                            % (label, ships, tele.get("sortKeys")))

        # The roster's OWN record sequence (rosterOrder): the companion
        # consumes it as the Lesta equal-key tie base — it must carry the
        # records' iteration order verbatim (bots included; they hold
        # table rows too) through BOTH encoders, and as a LIST so no
        # parser can reorder it. The drift pass's nameless record drops
        # out (there is no name to sequence); the degraded-empty pass has
        # no records at all, so the sequence stays EMPTY (the companion
        # reads empty as "absent" and keeps its offline inference).
        expected_sequence = ([n for n in build_roster_order()
                              if n != "Ally04"] if drift_records
                             else build_roster_order())
        if degraded == "empty":
            expected_sequence = []
        if tele.get("rosterOrder") != expected_sequence:
            failures.append("[%s] telemetry rosterOrder mismatch: %r"
                            % (label, tele.get("rosterOrder")))
        # The records' localized ship names (shipNames): the CN HUD's
        # name-order segment, bridged verbatim (zh round trip included)
        # when the records carry the field; a records shape WITHOUT it
        # must degrade to an EMPTY map — the key stays present, the
        # companion treats empty as "absent". The degraded-empty pass has
        # no records, so its map is empty for the same reason.
        expected_localized = dict(SHIP_LOCALIZED) if with_ship_names else {}
        if drift_records and with_ship_names:
            del expected_localized["Ally04"]
        if degraded == "empty":
            expected_localized = {}
        if tele.get("shipNames") != expected_localized:
            failures.append("[%s] telemetry shipNames mismatch: %r"
                            % (label, tele.get("shipNames")))
        # The division (组队) bridge: per-name prebattle ids off the same
        # records. The planted pairs (Ally01+Ally04, Foe01+Foe03) share one
        # id each and MUST land verbatim; everyone else (solo or field-less
        # records, the bot included) stays out of the map. The drift pass's
        # nameless record drops out (no name to key); the degraded-empty
        # pass has no records, so the map degrades to EMPTY — the key stays
        # present, never absent (an absent key means "this probe build
        # predates the bridge").
        expected_divisions = {}
        if degraded != "empty":
            for rec in roster.values():
                try:
                    div_name = rec["name"]
                except KeyError:
                    continue
                if not div_name:
                    continue
                try:
                    pid = rec["prebattleID"]
                except KeyError:
                    continue
                if pid:
                    expected_divisions[div_name] = pid
        if tele.get("divisions") != expected_divisions:
            failures.append("[%s] telemetry divisions=%r, expected %r"
                            % (label, tele.get("divisions"), expected_divisions))
        # The game's own AI verdicts (bots): every `isBot` row plus the
        # scripted-name styles — the one judgment that catches event
        # PvEvP bots sailing under NORMAL nicknames, which no name-style
        # rule can match. The bot record (:TesterBot:, isBot=True) must
        # bridge on every records-driven pass through BOTH encoders; the
        # walk-only degraded-empty pass has no records at all, so the
        # list degrades to EMPTY — present, never absent (an absent field
        # means "this probe build predates the bridge").
        expected_bots = [] if degraded == "empty" else [BOT_NAME]
        if tele.get("bots") != expected_bots:
            failures.append("[%s] telemetry bots=%r, expected %r"
                            % (label, tele.get("bots"), expected_bots))
        # The walk's side membership (sides): the strip fold's own lists,
        # bridged verbatim — the records-dead build class's only team
        # split, and the input the companion's probe-arena synthesizer
        # falls back to when roster_raw carries no records (its frame
        # fallback seats the battle's rows off these lists). Same fold the
        # panel-order block below pins: full key coverage sorts the alive
        # block by the keys (stable), a gap keeps that side's WALK order;
        # the raising-cc (Lesta) passes stand the walk down — the field
        # must still be present with EMPTY lists (absent means "this
        # probe build predates the bridge", never "no sides").
        if raising_constants:
            expected_sides = {"ally": [], "enemy": []}
        else:
            if ships == "none":
                expected_sides = {
                    "ally": ["langyo"] + ["Ally%02d" % i for i in range(1, 6)],
                    "enemy": ["Foe%02d" % i for i in range(6)] + [BOT_NAME],
                }
            else:
                expected_sides = {
                    "ally": (["langyo"] + ["Ally%02d" % i for i in range(1, 6)]
                             if ships == "partial" else SHIP_KEY_ORDERS["ally"]),
                    "enemy": SHIP_KEY_ORDERS["enemy"],
                }
            if drift_records:
                expected_sides["ally"] = [n for n in expected_sides["ally"]
                                          if n != "Ally04"]
        if tele.get("sides") != expected_sides:
            failures.append("[%s] telemetry sides=%r, expected %r"
                            % (label, tele.get("sides"), expected_sides))
        # The aim verdict (the target-flags walk): Foe03's main-battery bits
        # beat Foe01's earlier-walked non-main lockable bit. The raising-cc
        # (Lesta) passes stand the whole walk down — the field must still
        # be present with the EMPTY verdict, never absent. The aim_duck
        # pass proves the components-mapping fallback (no
        # UiComponents.target) lands the same pick.
        expected_aim = ({"name": "", "flags": 0} if raising_constants
                        else {"name": "Foe03", "flags": 6})
        if tele.get("aim") != expected_aim:
            failures.append("[%s] telemetry aim=%r, expected %r"
                            % (label, tele.get("aim"), expected_aim))
        # roster_raw.json carries the same sequence as its `order` array —
        # the Rust synthesizer preserves it instead of sorting (name, id).
        if raw.get("order") != expected_sequence:
            failures.append("[%s] roster_raw order mismatch: %r"
                            % (label, raw.get("order")))

        # Bots must SURVIVE into roster_raw.json: the app's synthesizer
        # keeps ':Name:' rows because they hold co-op table rows and team
        # sizes, exactly like the WG arena file's bot entries. (The
        # degraded-empty pass carries no records at all — nothing to
        # survive there; its telemetry is the assertion that matters.)
        if degraded != "empty" and not any(
                str(v).find(BOT_NAME) >= 0 for v in players.values()):
            failures.append("[%s] roster_raw.json dropped the %s bot record"
                            % (label, BOT_NAME))

        with open("heartbeat.json", encoding="utf-8") as fh:
            hb = json.load(fh)
        if hb.get("players") != len(expected_names):
            failures.append("[%s] heartbeat players=%r (expected %d)"
                            % (label, hb.get("players"), len(expected_names)))
        if hb.get("phase") != "battle":
            # The battle phase must hold from the game's own battleStart
            # event even when the roster never stabilizes (the CN360 drift
            # class) — pin it on the stabilized path here.
            failures.append("[%s] heartbeat phase=%r (expected battle)"
                            % (label, hb.get("phase")))
        # The degraded-roster marker: '' on the stabilized path, the
        # synthesis source on the degraded ones; the records counter is
        # the companion's evidence channel for which side died.
        expected_fb = {"empty": "walk", "churn": "records"}.get(degraded, "")
        if hb.get("fb", "") != expected_fb:
            failures.append("[%s] heartbeat fb=%r (expected %r)"
                            % (label, hb.get("fb"), expected_fb))
        if degraded == "empty" and hb.get("rec") != 0:
            failures.append("[%s] heartbeat rec=%r (expected 0 on dead records)"
                            % (label, hb.get("rec")))

        # The panel path: with `ui` injected (WG-family clients) the strip
        # must actually be driven; without it (Lesta) the paths must be a
        # silent no-op — the zero-`is not defined` contract above already
        # proves the latter.
        if with_ui and (ui is None or ui.calls == 0):
            failures.append("[%s] ui was injected but the panel never wrote to it" % label)
        # The strip panel's once-per-battle diagnostic (the 2026-12-23
        # battle rendered no strips at all and nothing said so): the first
        # non-empty panel write logs EXACTLY ONE line carrying the put's
        # own verdict — `ok` with a working `ui` module, `failed` when
        # the client's ui raises, `no-ui` on the Lesta shape (the put is a
        # no-op and nothing may claim a write).
        panel_lines = [ln for ln in utils.lines
                       if "panel strips put=" in ln]
        if with_ui and not ui_fail_put:
            expected_line = ("panel strips put=ok ally=%d enemy=%d barcode=False"
                             % (5 if drift_records else 6, ENEMY_COUNT + 1))
        elif with_ui:
            expected_line = "panel strips put=failed "
        else:
            expected_line = "panel strips put=no-ui "
        if raising_constants and not with_ui:
            # The Lesta shape: the entity walk stands down, the fold has
            # no rows, the panel is never written — no line at all.
            if panel_lines:
                failures.append("[%s] a panel write was logged with the walk down: %r"
                                % (label, panel_lines))
        elif (len(panel_lines) != 1 or
                expected_line not in panel_lines[0]):
            failures.append("[%s] panel write diagnostic lines (expected one with %r): %r"
                            % (label, expected_line, panel_lines))

        # `?` conversion fallbacks would mean a core conversion failed.
        joined = "\n".join(utils.lines)
        # The hard contract: NOT ONE `is not defined` may appear in the
        # probe log. Any such line is a NameError from a builtin the
        # crippled set withheld — i.e. a path still depending on a name
        # the Lesta whitelist has not been proven to carry. Diagnostics
        # may degrade for OTHER reasons (missing ModsShell modules in this
        # harness, record-shape differences) — those stay legal.
        named_err = [l for l in utils.lines if "is not defined" in l]
        if named_err:
            failures.append("[%s] NameError degradations in the probe log: %s"
                            % (label, " || ".join(named_err[:10])))
        # The census line reports which survivor builtins the host had.
        census = [l for l in utils.lines if "sandbox builtins=" in l]
        if not census:
            failures.append("[%s] the sandbox census never ran" % label)
        elif "legacy_missing=['len']" in census[0]:
            failures.append("[%s] census reports the harness withheld len: %s"
                            % (label, census[0]))
        # Beyond the log: the probe's own soft-error latch must be EMPTY.
        # Some guards record the failure only here (no log line), so a
        # bare-name reference inside a guarded block would otherwise slip
        # through — the latch closes that blind spot. In a healthy run
        # every path succeeds and nothing lands here.
        probe = env.get("probe")
        if probe is not None and probe.last_error:
            waived = False
            for pattern in allow_soft:
                if pattern in probe.last_error:
                    waived = True
                    break
            if not waived:
                failures.append("[%s] probe recorded a soft error: %r"
                                % (label, probe.last_error))
        # The in-game panel's row order (merge_order's fold of the walk).
        # With FULL key coverage the alive block sorts by the keys alone,
        # stable — the live-observed client rule (equal keys keep the
        # roster's own order);
        # with a gap (the partial pass: langyo unpaired) that side keeps
        # the WALK order (game-true and walk-order rows never interleave)
        # while the still-covered side sorts. The raising-cc (Lesta)
        # passes stand the entity WALK down — it is the walk that
        # resolves UiComponents (the fold only folds what the walk
        # produced, and sort_key_probe needs no constants at all) — so
        # those passes assert the key table above and skip this block.
        if ships != "none" and not raising_constants and probe is not None:
            expected_order = {
                "ally": (["langyo"] + ["Ally%02d" % i for i in range(1, 6)]
                         if ships == "partial" else SHIP_KEY_ORDERS["ally"]),
                "enemy": SHIP_KEY_ORDERS["enemy"],
            }
            if drift_records:
                # The nameless drifted record walks no avatar — its row is
                # simply absent from the fold's ally side.
                expected_order["ally"] = [n for n in expected_order["ally"]
                                          if n != "Ally04"]
            for side in ("ally", "enemy"):
                if probe.order.get(side) != expected_order[side]:
                    failures.append(
                        "[%s] panel %s order wrong (ships=%s): %r"
                        % (label, side, ships, probe.order.get(side)))
        # The client-order probe: the fake raw avatar collection exposes
        # the planted 'team.ally.sortedAlive' child in SHIP_KEY_ORDERS
        # order (NOT the walk order); order_probe.json must capture that
        # exact sequence and report the raw door as present. The
        # raising-cc (Lesta) passes stand _cc() down, so the probe never
        # runs there.
        if not raising_constants and probe is not None:
            try:
                with open("order_probe.json", encoding="utf-8") as fh:
                    order_probe = json.load(fh)
                rows = order_probe.get("paths", {}).get("avatar/team.ally.sortedAlive")
                got = ([r.get("name") for r in rows]
                       if isinstance(rows, list) else rows)
                apis = order_probe.get("apis", {})
                if raw_collection:
                    if got != planted_order:
                        failures.append(
                            "[%s] order_probe sortedAlive=%r, expected %r"
                            % (label, got, planted_order))
                    if apis.get("getCollection") != "present":
                        failures.append(
                            "[%s] order_probe did not report getCollection present"
                            % label)
                else:
                    if apis.get("getCollection") != "missing":
                        failures.append(
                            "[%s] no-raw order_probe getCollection=%r, expected missing"
                            % (label, apis.get("getCollection")))
                    if order_probe.get("paths"):
                        failures.append(
                            "[%s] no-raw order_probe captured paths: %r"
                            % (label, order_probe.get("paths")))
            except Exception as e:
                failures.append("[%s] order_probe.json unreadable: %r"
                                % (label, e))
        # The strip payload's row fields: every row carries the
        # WALK-sourced avatar entity id (bots included — the harness bot's
        # record has no avatar_id at all), a canonical idx (its rank in
        # the rosterOrder bridge) and its 8-slot barcode word. The byId
        # maps key on the walk ids — planting disjoint id spaces pins
        # "walk id is authoritative" against the roster records' mapping
        # keys.
        if probe is not None:
            roster_order, _ = probe.roster_order(probe.latest_raw)
            ranks = {n: i for i, n in enumerate(roster_order)}
            for side in ("ally", "enemy"):
                rows = probe.panel_rows(side)
                if not rows:
                    continue
                for row in rows:
                    name = row["name"]
                    # The harness's walk ids are 7000 + the record slot;
                    # resolve via the sticky map the probe itself built.
                    got_id = row.get("avatar_id", 0)
                    if got_id and got_id < 7000:
                        failures.append(
                            "[%s] %s avatar_id %r is a roster key, not a walk id"
                            % (label, name, got_id))
                    idx = row.get("idx", -2)
                    want_rank = ranks.get(name, -1)
                    if idx != want_rank:
                        failures.append(
                            "[%s] %s idx=%r, expected rosterOrder rank %r"
                            % (label, name, idx, want_rank))
                    bits = row.get("bits")
                    if want_rank < 0:
                        # A rankless row carries a parity-INVALID 8-slot
                        # word (never an empty array — the DSL indexes
                        # bits[0..5] unguarded): the decoder's parity
                        # check must reject it. No harness pass walks a
                        # rankless avatar today; the shape is pinned by
                        # the direct barcode_bits(-1) probe below.
                        if bits != [True, False, False, False, False,
                                    False, False, False]:
                            failures.append(
                                "[%s] %s rankless row carries bits %r"
                                % (label, name, bits))
                        continue
                    if not isinstance(bits, list) or len(bits) != 8:
                        failures.append("[%s] %s bits=%r, expected 8 slots"
                                        % (label, name, bits))
                        continue
                    if bits[0] is not True or bits[1] is not False:
                        failures.append("[%s] %s bits sync prefix=%r"
                                        % (label, name, bits[:2]))
                    word = (16 if bits[2] is True else 0) \
                        | (8 if bits[3] is True else 0) \
                        | (4 if bits[4] is True else 0) \
                        | (2 if bits[5] is True else 0) \
                        | (1 if bits[6] is True else 0)
                    if word != idx:
                        failures.append(
                            "[%s] %s bits decode to %r, idx says %r"
                            % (label, name, word, idx))
                    ones = sum(1 for b in bits[2:7] if b is True)
                    if bits[7] is not (ones % 2 == 0):
                        failures.append("[%s] %s bits parity wrong: %r"
                                        % (label, name, bits))
            # The mode flag the payload forwards comes from the probe's
            # OWN module config (the exec env's TOOL_CONFIG): the default
            # keeps the strips off (the overlay watcher upserts barcode=1
            # when its mode starts). The rankless-row invalid word is
            # pinned by the literal in the row loop above (no harness
            # pass walks a rankless avatar).
            env_cfg = env.get("TOOL_CONFIG") or {}
            if env_cfg.get("barcode") != 0:
                failures.append("[%s] default mode flag flipped: %r"
                                % (label, env_cfg))
        # ── builds.json: the per-battle build bridge ────────────────────
        # Contract: ONE frame per roster session (never one per 1s tick);
        # every record's SHIP_CONFIG blob encoded hex — or the base64 body
        # Lesta's SafeClass repr hands over — plus the crew picks, the
        # local player's team, and the oversized dump skipped with a soft
        # log. The quit-clear is asserted in the quit block below.
        if builds:
            build_probe = env.get("probe")
            try:
                with open("builds.json", encoding="utf-8") as fh:
                    builds_frame = json.load(fh)
            except Exception as e:
                failures.append("[%s] builds.json unreadable: %r" % (label, e))
                builds_frame = None
            if builds_frame is not None:
                if builds_frame.get("v") != 1:
                    failures.append("[%s] builds v=%r (expected 1)"
                                    % (label, builds_frame.get("v")))
                if type(builds_frame.get("t")) is not int:
                    failures.append("[%s] builds t is %s (must be int)"
                                    % (label, type(builds_frame.get("t")).__name__))
                if build_probe is not None and builds_frame.get("battle") != build_probe.session:
                    failures.append("[%s] builds battle=%r (expected the session %r)"
                                    % (label, builds_frame.get("battle"),
                                       build_probe.session))
                if builds_frame.get("self_team") != 1:
                    failures.append("[%s] builds self_team=%r (expected 1)"
                                    % (label, builds_frame.get("self_team")))
                expected_builds = expected_build_players(builds)
                got_players = builds_frame.get("players") or {}
                if set(got_players) != set(expected_builds):
                    failures.append("[%s] builds players %r != expected %r"
                                    % (label, sorted(got_players),
                                       sorted(expected_builds)))
                for name, want in expected_builds.items():
                    got = got_players.get(name)
                    if not isinstance(got, dict):
                        continue
                    for key in ("team", "ship_params_id", "dump_enc", "dump"):
                        if got.get(key) != want[key]:
                            failures.append(
                                "[%s] builds %s.%s=%r, expected %r"
                                % (label, name, key, got.get(key), want[key]))
                    if want["crew"] is None:
                        if "crew" in got:
                            failures.append(
                                "[%s] builds %s fabricated a crew block: %r"
                                % (label, name, got["crew"]))
                    elif got.get("crew") != want["crew"]:
                        failures.append("[%s] builds %s.crew=%r, expected %r"
                                        % (label, name, got.get("crew"),
                                           want["crew"]))
                writes = [line for line in utils.lines
                          if "builds written players=" in line]
                if len(writes) != 1:
                    failures.append(
                        "[%s] builds written %d times (must be exactly 1): %r"
                        % (label, len(writes), writes[:3]))
                elif "players=%d" % len(expected_builds) not in writes[0]:
                    failures.append("[%s] builds log players mismatch: %r"
                                    % (label, writes[0]))
                if builds == "oversize":
                    too_big = [line for line in utils.lines
                               if "builds dump too large" in line]
                    if not too_big:
                        failures.append(
                            "[%s] the oversized dump was not skipped with a log"
                            % label)
        # The session-opening log line: the stabilized path announces
        # 'roster stable players=', the degraded ones announce their
        # synthesis source instead — a degraded pass must NEVER show the
        # stable line (its records never stabilized) and a healthy pass
        # must never show the fallback line.
        if degraded:
            if "roster fallback session source=" not in joined:
                failures.append("[%s] the fallback session never opened; probe log:\n%s"
                                % (label, joined[-2000:]))
            if "roster stable players=" in joined:
                failures.append("[%s] a degraded battle claims a stabilized roster" % label)
        elif "roster stable players=" not in joined:
            failures.append("[%s] the roster never stabilized; probe log:\n%s"
                            % (label, joined[-2000:]))
        # The journal-marks pass (the 2026-11-19 residual follow-up):
        # fire two real marks, back-date the mark-flush clock so the
        # second mark must flush the ring mid-battle, and assert the
        # file carries the event lines (the crash-window bound's write
        # path + the quit flush's content).
        if journal_marks and probe is not None:
            list_handler = events.handlers.get("onPlayersListUpdated")
            if list_handler is None:
                failures.append("[%s] onPlayersListUpdated never registered"
                                % label)
            else:
                list_handler()
            probe.journal_flush_at = 0.0
            sfm("input.tabModeIn", None)
            try:
                with open("roster_journal.jsonl", encoding="utf-8") as fh:
                    mark_lines = [ln for ln in fh.read().split("\n") if ln]
            except Exception as e:
                failures.append("[%s] journal unreadable after marks: %r"
                                % (label, e))
            else:
                if len(mark_lines) < 2:
                    failures.append("[%s] journal holds %d mark lines "
                                    "(expected >= 2)" % (label, len(mark_lines)))
                for ln in mark_lines:
                    if '"ev"' not in ln:
                        failures.append("[%s] journal line without ev: %r"
                                        % (label, ln[:80]))
            # Suppression: rapid marks INSIDE the window must not flush
            # (a regression to per-mark flushing would call the ring
            # write on every mark — count through a wrapper).
            orig_flush = probe.journal_flush
            flush_calls = []

            def _counting_flush():
                flush_calls.append(1)
                orig_flush()

            probe.journal_flush = _counting_flush
            try:
                if list_handler is not None:
                    list_handler()
                    list_handler()
                sfm("input.tabModeOut", None)
            finally:
                probe.journal_flush = orig_flush
            if flush_calls:
                failures.append("[%s] journal flushed %d times inside the "
                                "mark window (bound regression)"
                                % (label, len(flush_calls)))
        # The mid-battle scenario hook (the 2026-12-23 bot-filled-battle
        # passes): a callable that mutates the live stubs AFTER every
        # standard assertion above, drives its own ticks and appends its
        # own findings — the quit-clear below still runs on its result.
        if mid_battle is not None and probe is not None:
            mid_battle({"failures": failures, "label": label,
                        "battle": battle, "dh_avatars": dh_avatars,
                        "dh_ships": dh_ships, "avatar_by_name": avatar_by_name,
                        "callbacks": callbacks, "utils": utils,
                        "probe": probe, "ui": ui, "hub": hub,
                        "events": events, "env": env})
        # Battle quit: the quit-clear telemetry must blank EVERY keyed
        # field (players, sortKeys AND the ordering raw material —
        # rosterOrder/shipNames — plus the division bridge), so a leftover
        # file from a closed client can never keep pinning a consumer's tie
        # base, name segment or 组队 tags.
        if probe is not None:
            builds_session = probe.session
            probe.quit()
            try:
                with open("telemetry.json", encoding="utf-8") as fh:
                    cleared = json.load(fh)
            except Exception as e:
                failures.append("[%s] quit telemetry.json unreadable: %r" % (label, e))
            else:
                if cleared.get("players") != {} or cleared.get("sortKeys") != {}:
                    failures.append("[%s] quit telemetry did not clear the keyed maps: %r"
                                    % (label, cleared))
                if cleared.get("rosterOrder") != [] or cleared.get("shipNames") != {}:
                    failures.append("[%s] quit telemetry did not clear the order bridge: %r"
                                    % (label, cleared))
                if cleared.get("divisions") != {}:
                    failures.append("[%s] quit telemetry did not clear the division bridge: %r"
                                    % (label, cleared.get("divisions")))
            if builds:
                # The build bridge's quit-clear: players blanked, the
                # finished battle's id preserved, v/t intact.
                try:
                    with open("builds.json", encoding="utf-8") as fh:
                        cleared_builds = json.load(fh)
                except Exception as e:
                    failures.append("[%s] quit builds.json unreadable: %r"
                                    % (label, e))
                else:
                    if cleared_builds.get("players") != {}:
                        failures.append("[%s] quit builds did not clear players: %r"
                                        % (label, cleared_builds.get("players")))
                    if cleared_builds.get("v") != 1:
                        failures.append("[%s] quit builds v=%r"
                                        % (label, cleared_builds.get("v")))
                    if type(cleared_builds.get("t")) is not int:
                        failures.append("[%s] quit builds t is %s (must be int)"
                                        % (label,
                                           type(cleared_builds.get("t")).__name__))
                    if cleared_builds.get("battle") != builds_session:
                        failures.append(
                            "[%s] quit builds battle=%r, expected the finished "
                            "session %r" % (label, cleared_builds.get("battle"),
                                            builds_session))
        # ── price_catalog.json: the server-synced economy bridge ────────
        check_price_catalog(prices, label, probe, utils, failures,
                            expected_phase=price_expected_phase)
    finally:
        os.chdir(cwd)


def _drive(ctx, ticks=1):
    """Drive `ticks` scheduler callbacks mid-battle (each tick re-arms
    itself); False when the scheduler stopped."""
    callbacks = ctx["callbacks"]
    for _ in range(ticks):
        fn = callbacks.pending
        callbacks.pending = None
        if fn is None:
            ctx["failures"].append("[%s] scheduler stopped re-arming (mid-battle)"
                                   % ctx["label"])
            return False
        fn()
    return True


def _read_telemetry(ctx):
    try:
        with open("telemetry.json", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception as e:
        ctx["failures"].append("[%s] telemetry.json unreadable mid-battle: %r"
                               % (ctx["label"], e))
        return {}


def mid_battle_bot_sinks(ctx):
    """(a) Bots in the alive map. The 2026-12-23 bot-filled random
    battle: six sunk enemy bots held alive Tab rows all battle because
    telemetry `players` never carried bots. The steps isolate every
    source of a bot's verdict, mirroring the human precedence: the RECORD
    (authoritative), the LATCH (a record flicker back to alive must not
    revive), the record-over-walk override with its write-back into the
    strip panel's row, the walk fallback behind its raw_isalive_seen gate
    (no latch while record verdicts exist), and the per-name hold on a
    tick with no record (the local death screen) — which must remember a
    walk-dead FALSE, not merely an alive default. Run on the full-ships
    ui pass, so it also pins that a COVERED key map costs no walk and
    that the diagnostic fires once per battle."""
    failures, label = ctx["failures"], ctx["label"]
    battle, dh_avatars = ctx["battle"], ctx["dh_avatars"]
    avatar_by_name, utils = ctx["avatar_by_name"], ctx["utils"]
    probe, ui, hub = ctx["probe"], ctx["ui"], ctx["hub"]
    cc = StubConstants.UiComponents
    # 0. The bot bridge's one flag rule (shared by bot_names and
    #    bot_roster_rows): isBot, else the three scripted-name styles.
    rule = ctx["env"].get("record_is_bot")
    cases = (("IDS_TextBot", {}, True), ("#Scenario", {}, True),
             (":ColonBot", {}, True), ("PlainHuman", {}, False),
             ("FlaggedRow", {"isBot": True}, True),
             ("FlaggedFoe", {"isBot": False}, False))
    if not callable(rule):
        failures.append("[%s] record_is_bot is missing from the probe module" % label)
    else:
        for nm, fields, want in cases:
            if rule(FakeRecord(name=nm, **fields), nm) is not want:
                failures.append("[%s] record_is_bot(%r) is not %r"
                                % (label, nm, want))
    # 1. The RECORD says dead while the walk still reads the avatar
    #    alive: the record is authoritative, the verdict must flip.
    fields = dict(battle.players[300]._f)
    fields["isAlive"] = False
    battle.players[300] = FakeRecord(**fields)
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    players = tele.get("players") or {}
    if players.get(BOT_NAME) is not False:
        failures.append("[%s] a sunk bot's RECORD verdict never reached "
                        "telemetry players: %r" % (label, players))
    if (players.get("langyo") is not True or
            players.get("Foe00") is not True or
            len(players) != ROSTER_SIZE + 1):
        failures.append("[%s] the bot row disturbed the human verdicts: %r"
                        % (label, players))
    if BOT_NAME not in probe.dead_latch:
        failures.append("[%s] a sunk bot never latched" % label)
    # 2. The record flickers back to alive for a tick — the latch holds.
    fields["isAlive"] = True
    battle.players[300] = FakeRecord(**fields)
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(BOT_NAME) is not False:
        failures.append("[%s] a sunk bot revived on a record flicker: %r"
                        % (label, tele.get("players")))
    # 3. A never-sunk bot whose WALK reads dead while its RECORD says
    #    alive: the record supersedes the walk (telemetry True) and the
    #    override is written back into the strip panel's row. Its
    #    shipParamsId twins the keyed bot's, so the key map stays
    #    covered (step 5).
    battle.players[302] = FakeRecord(
        name=":Walker:", accountDBID=0, realm="",
        shipParamsId=438000000, isBot=True, teamId=2, isAlive=True)
    walker = FakeAvatarEntity(cc, name=":Walker:",
                              relation=StubConstants.PlayerRelation.ENEMY,
                              alive=False, entity_id=7302, ship_slot=None)
    dh_avatars.append(walker)
    avatar_by_name[":Walker:"] = walker
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":Walker:") is not True:
        failures.append("[%s] the record did not supersede a dead walk "
                        "read: %r" % (label, tele.get("players")))
    panel = ui.last_data if ui is not None else None
    rows = (panel or {}).get("enemy") or []
    row = [r for r in rows if r.get("name") == ":Walker:"]
    if not row or row[0].get("alive") is not True:
        failures.append("[%s] the strip panel row did not take the "
                        "record's verdict: %r" % (label, rows))
    # 4. The WALK fallback behind its gate: a drifted ':' record with
    #    neither isBot nor isAlive is flagged by NAME STYLE alone and
    #    has no record verdict, so players follows the walk — and while
    #    record verdicts exist (raw_isalive_seen) one dead read must
    #    NOT latch it.
    battle.players[303] = FakeRecord(
        name=":Drifter:", accountDBID=0, realm="",
        shipParamsId=438000000, teamId=2)
    drifter = FakeAvatarEntity(cc, name=":Drifter:",
                              relation=StubConstants.PlayerRelation.ENEMY,
                              alive=False, entity_id=7303, ship_slot=None)
    dh_avatars.append(drifter)
    avatar_by_name[":Drifter:"] = drifter
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if ((tele.get("players") or {}).get(":Drifter:") is not False or
            ":Drifter:" in probe.dead_latch):
        failures.append("[%s] the walk fallback misread or latched: %r latch=%r"
                        % (label, tele.get("players"), probe.dead_latch))
    # 4b. The local death screen blanks getPlayersInfo for a tick or two:
    #     every bot row must stay with its LAST verdict — the latch for
    #     the sunk one, the REMEMBERED walk-dead False for the unlatched
    #     drifter (a hold that merely answers alive would flip it), True
    #     for the alive ones.
    saved_players = battle.players
    battle.players = {}
    try:
        if not _drive(ctx):
            return
    finally:
        battle.players = saved_players
    tele = _read_telemetry(ctx)
    blank_players = tele.get("players") or {}
    expected = {BOT_NAME: False, ":Walker:": True, ":Drifter:": False,
                "langyo": True}
    for name, want in expected.items():
        if blank_players.get(name) is not want:
            failures.append("[%s] a blank records tick flipped %s to %r "
                            "(wanted %r): %r"
                            % (label, name, blank_players.get(name), want,
                               blank_players))
    if len(blank_players) != ROSTER_SIZE + 3:
        failures.append("[%s] a blank records tick dropped bot rows: %r"
                        % (label, blank_players))
    # 4c. The walk reads the drifter alive again: the verdict follows
    #     (nothing latched it).
    drifter._map[cc.health].isAlive = True
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":Drifter:") is not True:
        failures.append("[%s] an unlatched walk read did not recover: %r"
                        % (label, tele.get("players")))
    # 4d. A PARTIAL mapping: one bot's record (and, as a sunk ship tears
    #     its entity down, its avatar) is missing for a tick while the
    #     other records stay — the latched name list must not shrink, or
    #     the sunk bot drops out of the alive map exactly like on a blank
    #     tick.
    saved_players = battle.players
    battle.players = dict(
        (k, v) for k, v in saved_players.items() if k != 300)
    dh_avatars.remove(avatar_by_name[BOT_NAME])
    try:
        if not _drive(ctx):
            return
    finally:
        battle.players = saved_players
        dh_avatars.append(avatar_by_name[BOT_NAME])
    tele = _read_telemetry(ctx)
    partial_players = tele.get("players") or {}
    if (partial_players.get(BOT_NAME) is not False or
            len(partial_players) != ROSTER_SIZE + 3):
        failures.append("[%s] a partial records tick dropped a sunk bot: %r"
                        % (label, partial_players))
    # 4e. A RECORD-ONLY bot (no avatar — a late record, or a scripted
    #     unit the walk never shows) must survive a partial mapping too:
    #     the additive latch keeps its name, the hold keeps its verdict.
    #     (The additive latch itself: a replace-on-reprobe list would
    #     drop it for the tick.)
    battle.players[306] = FakeRecord(
        name=":PaperBot:", accountDBID=0, realm="",
        shipParamsId=438000000, isBot=True, teamId=2, isAlive=True)
    if not _drive(ctx, 2):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":PaperBot:") is not True:
        failures.append("[%s] a record-only bot never joined the alive map: %r"
                        % (label, tele.get("players")))
    saved_players = battle.players
    battle.players = dict(
        (k, v) for k, v in saved_players.items() if k != 306)
    try:
        if not _drive(ctx):
            return
    finally:
        battle.players = saved_players
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":PaperBot:") is not True:
        failures.append("[%s] a record-only bot dropped out on a partial "
                        "mapping: %r" % (label, tele.get("players")))
    # ...and a record-only bot's DEAD record still decides (the hold's
    #     default is alive): no avatar, record isAlive=False -> sunk and
    #     latched — the production path (the real battle's bot records
    #     carry isAlive).
    battle.players[306] = FakeRecord(
        name=":PaperBot:", accountDBID=0, realm="",
        shipParamsId=438000000, isBot=True, teamId=2, isAlive=False)
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if ((tele.get("players") or {}).get(":PaperBot:") is not False or
            ":PaperBot:" not in probe.dead_latch):
        failures.append("[%s] a record-only bot's dead RECORD was lost to "
                        "the hold: %r latch=%r"
                        % (label, tele.get("players"), probe.dead_latch))
    # 4f. Hold vs walk: an UNLATCHED held-False (a verdict-less record,
    #     avatar read dead) keeps the hold when its record goes missing,
    #     even though the avatar now reads alive — a replaced latch would
    #     send it back to the walk read.
    drifter._map[cc.health].isAlive = False
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":Drifter:") is not False:
        failures.append("[%s] the drifter's dead read was lost: %r"
                        % (label, tele.get("players")))
    saved_players = battle.players
    battle.players = dict(
        (k, v) for k, v in saved_players.items() if k != 303)
    drifter._map[cc.health].isAlive = True
    try:
        if not _drive(ctx):
            return
    finally:
        battle.players = saved_players
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":Drifter:") is not False:
        failures.append("[%s] an unlatched held-False was re-read from the "
                        "walk instead of held: %r" % (label, tele.get("players")))
    # 4g. ...and through its avatar's TEARDOWN: a verdict-less record
    #     with the avatar gone holds too (nothing can be read).
    drifter._map[cc.health].isAlive = False
    if not _drive(ctx):
        return
    dh_avatars.remove(drifter)
    try:
        if not _drive(ctx, 3):
            return
    finally:
        dh_avatars.append(drifter)
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":Drifter:") is not False:
        failures.append("[%s] a verdict-less-record bot read alive after its "
                        "avatar's teardown: %r" % (label, tele.get("players")))
    # The avatar's return changes the walk signature: one (unproductive)
    # probe on the next tick, then the map is steady again for step 5.
    if not _drive(ctx):
        return
    # 5. A COVERED key map costs no walk: three steady ticks, zero
    #    ship-collection walks (the 2026-11-19 performance contract).
    before = hub.walks.get("ship", 0)
    if not _drive(ctx, 3):
        return
    if hub.walks.get("ship", 0) != before:
        failures.append("[%s] a covered key map kept walking (%d ship walks)"
                        % (label, hub.walks.get("ship", 0) - before))
    # 6. The diagnostic is once per BATTLE: the steps above changed the
    #    panel body several times (a sink, joins), yet ONE line.
    panel_lines = [ln for ln in utils.lines if "panel strips put=" in ln]
    if len(panel_lines) != 1:
        failures.append("[%s] the panel diagnostic is not once per battle: %r"
                        % (label, panel_lines))
    # 7. The other two scripted-name styles, integrated: IDS_ / '#'
    #    records WITHOUT isBot are kept by the stats roster (players()
    #    reads a missing flag as human) and flagged by NAME STYLE in the
    #    bot latch. Last step — the roster change opens a new session two
    #    ticks later, which is fine here. With their records present both
    #    rows read the record verdict; with ONLY their records blanked
    #    and their avatars walking dead, the roster path's walk read
    #    (unlatched) must stand — the bot loop's per-name hold may not
    #    overwrite it (the `nm in players` guard).
    scripted = (("IDS_TextBot", 7306, 438000005), ("#Scenario", 7307, 438000006))
    for bot_name, eid, params in scripted:
        battle.players[400 + eid - 7306] = FakeRecord(
            name=bot_name, accountDBID=0, realm="", shipParamsId=params,
            teamId=2, isAlive=True)
        ent = FakeAvatarEntity(cc, name=bot_name,
                               relation=StubConstants.PlayerRelation.ENEMY,
                               alive=True, entity_id=eid, ship_slot=None)
        dh_avatars.append(ent)
        avatar_by_name[bot_name] = ent
    if not _drive(ctx, 5):
        return
    tele = _read_telemetry(ctx)
    players = tele.get("players") or {}
    for bot_name, _eid, _params in scripted:
        if players.get(bot_name) is not True:
            failures.append("[%s] a scripted-name bot row is missing/wrong: %r"
                            % (label, players))
    saved_players = battle.players
    battle.players = dict(
        (k, v) for k, v in saved_players.items()
        if v["name"] not in [s[0] for s in scripted])
    for bot_name, _eid, _params in scripted:
        avatar_by_name[bot_name]._map[cc.health].isAlive = False
    try:
        if not _drive(ctx):
            return
    finally:
        battle.players = saved_players
    tele = _read_telemetry(ctx)
    players = tele.get("players") or {}
    for bot_name, _eid, _params in scripted:
        if players.get(bot_name) is not False:
            failures.append("[%s] the roster path's walk read was overwritten "
                            "for %s: %r" % (label, bot_name, players))
    # 8. A walk-only ':' bot in a RECORDS-DRIVEN session: record verdicts
    #    exist (raw_isalive_seen), so its dead walk read is NOT latched —
    #    once the client tears the avatar down only the hold can keep the
    #    remembered False; the walk fallback alone would read it alive.
    loner = FakeAvatarEntity(cc, name=":Loner:",
                             relation=StubConstants.PlayerRelation.ENEMY,
                             alive=True, entity_id=7309, ship_slot=None)
    dh_avatars.append(loner)
    avatar_by_name[":Loner:"] = loner
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":Loner:") is not True:
        failures.append("[%s] a walk-only bot never joined the alive map: %r"
                        % (label, tele.get("players")))
    loner._map[cc.health].isAlive = False
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if ((tele.get("players") or {}).get(":Loner:") is not False or
            ":Loner:" in probe.dead_latch):
        failures.append("[%s] a walk-only bot's dead read misread or latched "
                        "in a records-driven session: %r latch=%r"
                        % (label, tele.get("players"), probe.dead_latch))
    dh_avatars.remove(loner)
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("players") or {}).get(":Loner:") is not False:
        failures.append("[%s] a sunk walk-only bot read alive after its "
                        "avatar's teardown (records-driven): %r"
                        % (label, tele.get("players")))
    # 9. The fail-safe ordering: a failure INSIDE the bot loop must not
    #    publish a humans-only `players` (the companion trusts a present
    #    map as authoritative) — the frame carries no map and names the
    #    stage, and the very next tick is whole again.
    original_rows = probe.bot_roster_rows

    def _raising_rows(records):
        raise RuntimeError("forced bot-loop failure")

    probe.bot_roster_rows = _raising_rows
    try:
        if not _drive(ctx):
            return
    finally:
        probe.bot_roster_rows = original_rows
    tele = _read_telemetry(ctx)
    if "players" in tele:
        failures.append("[%s] a failed bot-loop tick published a players map: %r"
                        % (label, tele))
    if "telemetry failed@alive-bots" not in (probe.last_error or ""):
        failures.append("[%s] the failed bot-loop tick did not name its stage: %r"
                        % (label, probe.last_error))
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    players = tele.get("players") or {}
    # (Step 7 re-opened the session: the record-driven latches re-fire
    # from the records on the next tick while the walk-only holds live
    # in bot_alive — so the exact ROW SET is asserted here, not the
    # verdict values, which the earlier steps already pinned.)
    expected_rows = human_rows(ctx) + ["IDS_TextBot", "#Scenario", BOT_NAME,
                                   ":Walker:", ":Drifter:", ":PaperBot:",
                                   ":Loner:"]
    if (sorted(players) != sorted(expected_rows) or
            not all(v is not None for v in players.values())):
        failures.append("[%s] the alive map did not recover whole after the "
                        "failed tick: %r" % (label, players))


def mid_battle_sort_keys(ctx):
    """(b)(c)(d) The sort-key map's durability, run on the PARTIAL pass
    (langyo's avatar pairs with no ship entity).
    (c) coverage-driven retry: the missing ship entity appears late —
        the very next tick must re-probe WITHOUT any signature change
        and key langyo (the old cache latched the partial map);
    (b) merge: a keyed avatar that leaves the walk (sunk ships tear
        their entities down) keeps its key through the re-probe;
    (d) ship-twin derivation: a keyless record whose shipParamsId
        matches a keyed record borrows that key — for an avatar that
        pairs with nothing, and (e) for a RECORD-ONLY name no walk ever
        sees (the roster half of the coverage rule); step (e) also pins
        the budget re-arm: it runs with the retry budget exhausted, so
        only the signature change of step (d) lets it probe again;
    (f) the bound: a name nothing can key keeps the map uncovered and
        the retry must stop after exactly SORT_KEY_MAX_TRIES probes
        with no signature change (never inventing a key), until a
        signature change re-arms exactly one more probe."""
    failures, label = ctx["failures"], ctx["label"]
    battle, dh_avatars, dh_ships = ctx["battle"], ctx["dh_avatars"], ctx["dh_ships"]
    avatar_by_name, probe, hub = ctx["avatar_by_name"], ctx["probe"], ctx["hub"]
    cc = StubConstants.UiComponents
    # The retry bound is the plugin's own constant (the contract, not
    # a harness guess).
    max_tries = ctx["env"].get("SORT_KEY_MAX_TRIES")
    if not isinstance(max_tries, int) or max_tries <= 0:
        failures.append("[%s] SORT_KEY_MAX_TRIES=%r missing from the plugin"
                        % (label, max_tries))
        return
    dh_ships.append(FakeShipEntity(UNPAIRED_SHIP_ID, SHIP_KEYS["langyo"]))
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    keys = tele.get("sortKeys") or {}
    if keys.get("langyo") != SHIP_KEYS["langyo"]:
        failures.append("[%s] a late ship entity did not re-probe its key: %r"
                        % (label, keys))
    # (b) Ally05's avatar AND ship entity leave the walk.
    dh_avatars.remove(avatar_by_name["Ally05"])
    for ent in list(dh_ships):
        if ent.id == SHIP_ENTITY_BASE + 105:
            dh_ships.remove(ent)
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    keys = tele.get("sortKeys") or {}
    if keys.get("Ally05") != SHIP_KEYS["Ally05"]:
        failures.append("[%s] a re-probe dropped a departed avatar's key: %r"
                        % (label, keys))
    # Exhaust the budget: the avatar step (d) adds changes the walk's
    # name signature, and THAT must re-arm the budget for step (e).
    probe.sort_key_tries = max_tries
    # (d) a ship twin with no pairable entity: Ally01's ship, unpaired.
    battle.players[301] = FakeRecord(
        name=":TwinBot:", accountDBID=0, realm="",
        shipParamsId=418000001, isBot=True, teamId=1, isAlive=True)
    twin = FakeAvatarEntity(cc, name=":TwinBot:",
                            relation=StubConstants.PlayerRelation.ALLY,
                            alive=True, entity_id=7301, ship_slot=None)
    dh_avatars.append(twin)
    avatar_by_name[":TwinBot:"] = twin
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    keys = tele.get("sortKeys") or {}
    if keys.get(":TwinBot:") != SHIP_KEYS["Ally01"]:
        failures.append("[%s] a ship twin did not borrow its keyed twin's key: %r"
                        % (label, keys))
    if (tele.get("players") or {}).get(":TwinBot:") is not True:
        failures.append("[%s] the twin bot carries no alive verdict: %r"
                        % (label, tele.get("players")))
    # (e) A RECORD-ONLY ship twin: no avatar joins the walk, so the name
    #     signature does NOT change — only the coverage rule (a roster
    #     name without a key) can trigger the probe whose derivation keys
    #     it, and only the re-armed budget lets that probe run.
    battle.players[305] = FakeRecord(
        name=":PaperTwin:", accountDBID=0, realm="",
        shipParamsId=418000002, isBot=True, teamId=1, isAlive=True)
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    keys = tele.get("sortKeys") or {}
    if keys.get(":PaperTwin:") != SHIP_KEYS["Ally02"]:
        failures.append("[%s] a record-only ship twin was never keyed "
                        "(coverage rule / budget re-arm): %r" % (label, keys))
    if (tele.get("players") or {}).get(":PaperTwin:") is not True:
        failures.append("[%s] the record-only twin carries no alive verdict: %r"
                        % (label, tele.get("players")))
    # (f) The bound: a record whose shipParamsId no keyed record shares
    #     can never be keyed, so the map stays uncovered. With no
    #     signature change the retry must latch at exactly the cap and
    #     then stop walking; nothing may invent a key for it.
    battle.players[304] = FakeRecord(
        name=":Lonely:", accountDBID=0, realm="",
        shipParamsId=438000009, isBot=True, teamId=2, isAlive=True)
    if not _drive(ctx, max_tries + 3):
        return
    if probe.sort_key_tries != max_tries:
        failures.append("[%s] the retry budget did not latch at %d: tries=%r"
                        % (label, max_tries, probe.sort_key_tries))
    before = hub.walks.get("ship", 0)
    if not _drive(ctx, 3):
        return
    if hub.walks.get("ship", 0) != before:
        failures.append("[%s] an exhausted budget kept walking the ship "
                        "collection (%d walks in 3 ticks)"
                        % (label, hub.walks.get("ship", 0) - before))
    tele = _read_telemetry(ctx)
    if (tele.get("sortKeys") or {}).get(":Lonely:") is not None:
        failures.append("[%s] an unkeyable name got a key: %r"
                        % (label, tele.get("sortKeys")))
    # (c') A signature change always probes once — but for an UNKEYABLE
    #     name that probe keys nothing, and an unproductive probe must
    #     NOT re-arm the budget: the pre-2026-12-23 cost (one probe per
    #     signature change) is the ceiling on a build whose coverage
    #     never completes. The productive re-arm is pinned by steps
    #     (d)/(e) above (the budget was exhausted before (d)).
    dh_avatars.remove(avatar_by_name["Ally04"])
    if not _drive(ctx):
        return
    if (hub.walks.get("ship", 0) != before + 1 or
            probe.sort_key_tries < max_tries):
        failures.append("[%s] an unproductive signature change re-armed "
                        "the budget for an unkeyable name: walks=%r tries=%r"
                        % (label, hub.walks.get("ship", 0) - before,
                           probe.sort_key_tries))
    # ...and the steady ticks after it stay walk-free: each sink tears an
    #     avatar down, and a full budget per sink is the per-tick-walk
    #     class the cache exists to avoid.
    settled = hub.walks.get("ship", 0)
    if not _drive(ctx, 12):
        return
    if hub.walks.get("ship", 0) != settled:
        failures.append("[%s] an unproductive signature change kept walking "
                        "(%d ship walks in 12 steady ticks)"
                        % (label, hub.walks.get("ship", 0) - settled))
    # (g) Drop the unkeyable record: the map is complete again.
    del battle.players[304]
    if not _drive(ctx):
        return
    # (h) A WALK-ONLY avatar (no roster record, ':'-styled) whose ship
    #     entity is not there yet — only the WALK half of the coverage
    #     rule can want its key. (Its arrival changes the signature once,
    #     which probes unproductively.)
    ghost = FakeAvatarEntity(cc, name=":Ghost:",
                             relation=StubConstants.PlayerRelation.ENEMY,
                             alive=True, entity_id=7308,
                             ship_slot=FakeShipSlot(7777))
    dh_avatars.append(ghost)
    avatar_by_name[":Ghost:"] = ghost
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("sortKeys") or {}).get(":Ghost:") is not None:
        failures.append("[%s] a walk-only avatar was keyed without a ship: %r"
                        % (label, tele.get("sortKeys")))
    # (i) The ship entity appears with NO further signature change: the
    #     walk half of the coverage rule must re-probe and key it.
    # (h)'s unproductive probe left the budget exhausted; re-arm by hand
    #     here to isolate the WALK half of the coverage rule from the
    #     budget (which (c')/(f) pin on their own).
    probe.sort_key_tries = 0
    dh_ships.append(FakeShipEntity(7777, "5999Ghost"))
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    if (tele.get("sortKeys") or {}).get(":Ghost:") != "5999Ghost":
        failures.append("[%s] the WALK half of the coverage rule never keyed "
                        "the walk-only avatar: %r" % (label, tele.get("sortKeys")))


def mid_battle_second_battle(ctx):
    """The per-battle resets: a SECOND battle on the same probe — an
    all-human roster this time — must carry only its own rows. No bot
    name or verdict may leak from the first battle (details_reset clears
    the bots' latched name list and last verdicts at the session open),
    and the strip-panel diagnostic fires once per battle (two lines)."""
    failures, label = ctx["failures"], ctx["label"]
    battle, events, probe = ctx["battle"], ctx["events"], ctx["probe"]
    dh_avatars, utils = ctx["dh_avatars"], ctx["utils"]
    first_lines = [ln for ln in utils.lines if "panel strips put=" in ln]
    if len(first_lines) != 1:
        failures.append("[%s] first battle diagnostic lines: %r"
                        % (label, first_lines))
    probe.quit()
    battle.players = build_roster(with_ship_names=True)
    del battle.players[300]
    for ent in list(dh_avatars):
        try:
            nm = ent.components["avatar"].name
        except Exception:
            continue
        if nm.startswith(":"):
            dh_avatars.remove(ent)
    events.handlers["onBattleStart"]()
    if not _drive(ctx):
        return
    sfm = events.handlers.get("onSFMEvent")
    if sfm is None:
        failures.append("[%s] onSFMEvent vanished before the second battle" % label)
        return
    sfm("action.showBattle", None)
    if not _drive(ctx, 8):
        return
    tele = _read_telemetry(ctx)
    players = tele.get("players") or {}
    leaked = [n for n in players if record_is_bot_name(n)]
    if leaked:
        failures.append("[%s] bot rows leaked into the next battle: %r"
                        % (label, leaked))
    if len(players) != ROSTER_SIZE:
        failures.append("[%s] the second battle's alive map has %d rows "
                        "(expected %d): %r"
                        % (label, len(players), ROSTER_SIZE, players))
    if not all(v is True for v in players.values()):
        failures.append("[%s] a verdict leaked into the next battle: %r"
                        % (label, players))
    panel_lines = [ln for ln in utils.lines if "panel strips put=" in ln]
    if len(panel_lines) != 2:
        failures.append("[%s] the panel diagnostic is not once per battle "
                        "(two battles): %r" % (label, panel_lines))


def mid_battle_walk_bot_sinks(ctx):
    """The records-dead build class (getPlayersInfo empty all battle): a
    bot the WALK alone shows must carry the WALK's verdict — it sinks
    when its avatar dies (latched: no record verdict was ever seen in
    that class), never an assumed-alive hold."""
    failures, label = ctx["failures"], ctx["label"]
    avatar_by_name, probe = ctx["avatar_by_name"], ctx["probe"]
    cc = StubConstants.UiComponents
    avatar_by_name[BOT_NAME]._map[cc.health].isAlive = False
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    players = tele.get("players") or {}
    if players.get(BOT_NAME) is not False:
        failures.append("[%s] a walk-only bot did not sink on its avatar's "
                        "death: %r" % (label, players))
    if BOT_NAME not in probe.dead_latch:
        failures.append("[%s] a walk-only bot's sink never latched" % label)
    if len(players) != ROSTER_SIZE + 1:
        failures.append("[%s] the walk-only bot row disturbed the roster: %r"
                        % (label, players))
    # ...and the sink SURVIVES the avatar's teardown (a sunk ship's entity
    #     leaves the walk): the latched walk-only name keeps its verdict —
    #     a dropped row reads alive again in the companion.
    dh_avatars = ctx["dh_avatars"]
    dh_avatars.remove(avatar_by_name[BOT_NAME])
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    players = tele.get("players") or {}
    if players.get(BOT_NAME) is not False or len(players) != ROSTER_SIZE + 1:
        failures.append("[%s] a sunk walk-only bot dropped out after the "
                        "avatar's teardown: %r" % (label, players))
    # The walk-seen latch is for BOTS only (the name-style rule): a
    #     plain-named avatar that joins after the session's roster was
    #     synthesized is not a Tab row of this map.
    late = FakeAvatarEntity(cc, name="LateHuman",
                            relation=StubConstants.PlayerRelation.ALLY,
                            alive=True, entity_id=7310, ship_slot=None)
    dh_avatars.append(late)
    if not _drive(ctx):
        return
    tele = _read_telemetry(ctx)
    players = tele.get("players") or {}
    if "LateHuman" in players or len(players) != ROSTER_SIZE + 1:
        failures.append("[%s] a plain-named walk-only avatar was latched as "
                        "a bot: %r" % (label, players))


def human_rows(ctx):
    """The stats-roster names of the pass's base roster (build_roster)."""
    names = []
    for rec in build_roster(with_ship_names=True).values():
        try:
            nm = rec["name"]
        except KeyError:
            continue
        if nm and not nm.startswith(":"):
            names.append(nm)
    return names

def record_is_bot_name(name):
    """The harness-side mirror of the bot NAME styles, for leak checks."""
    return name.startswith(":") or name.startswith("IDS_") or name.startswith("#")


def main(argv):
    plugin = argv[1] if len(argv) > 1 else os.path.normpath(DEFAULT_PLUGIN)
    with open(plugin, encoding="utf-8") as fh:
        plugin_src = fh.read()

    failures = []
    # Six ship-less passes (the historical matrix: two encodings with the
    # manifest present — the config path proves it is READ —, one
    # no-manifest pass proving the fallback path — and the handler-type
    # evaluation on it — stays sandbox-safe, one ui-present pass (Lesta
    # injects no `ui`; the WG-family clients do, and the panel path must
    # still work there), one raising-constants pass (Lesta's
    # UiComponents attribute), and one 15.9-quirk pass where the client's
    # own jsonEncode REJECTS plain dict payloads (live WG 2026-10-09 —
    # telemetry.json froze at its quit-clear) and every bridge file must
    # still flow through the hand-rolled serializer) — then four ship
    # passes pinning the game-true sort-key path itself (see the module
    # docstring): the WG shape, the Lesta shape (raising UiComponents —
    # the walk must not need it), the encoder quirk (the key table must
    # survive the hand-rolled serializer), and partial coverage (an
    # unpaired avatar keeps that side on the walk order, keys stay one
    # short) — plus one ship-name-withheld pass pinning the empty-map
    # degrade of the new shipNames bridge (a records shape with no
    # shipName field at all), and one DRIFT pass planting schema-drifted
    # records (one without `isBot`, one without `name` — the 2026-10-11
    # CN360 failure class where a single missing field used to silence
    # the whole roster): the isBot-less row must stay, the nameless row
    # must drop, and the battle must still stabilize.
    passes = [
            (True, True, False, False, False, "none", True, False),
            (False, True, False, False, False, "none", True, False),
            (True, False, False, False, False, "none", True, False),
            (True, True, True, False, False, "none", True, False),
            (True, True, False, True, False, "none", True, False),
            (True, True, False, False, True, "none", True, False),
            (True, True, False, False, False, "full", True, False),
            (True, True, False, True, False, "full", True, False),
            (True, True, False, False, True, "full", True, False),
            (True, True, False, False, False, "partial", True, False),
            (True, True, False, False, False, "full", False, False),
            (True, True, False, False, False, "full", True, True)]
    for (encode_records, with_manifest, with_ui, raising_constants,
         fail_plain, ships, with_ship_names, drift_records) in passes:
        with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
            run_once(plugin_src, workdir, encode_records, with_manifest,
                     with_ui, raising_constants, fail_plain, ships,
                     with_ship_names, drift_records, failures)
    # The live 15.9 `battle` SafeClass does NOT forward the internal
    # getCollection helper. One extra pass pins that shape: the probe must
    # record 'missing', capture no paths and still write its file.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, False, False,
                 "none", True, False, failures, raw_collection=False)
    # The aim-duck pass: UiComponents resolves but carries no `target`
    # attribute, so the aim walk must fall back to duck-typing the raw
    # components mapping — same Foe03 pick, asserted through telemetry's
    # per-tick 'aim' verdict.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, False, False,
                 "full", True, False, failures, aim_duck=True)
    # The degraded-roster passes (the 2026-10-18/19 Steam-13357625 +
    # CN360-13357822 field class: telemetry.json appeared only as the
    # battle-end quit-clear because the roster NEVER stabilized and the
    # session gate stood closed all battle):
    #   "empty"  — getPlayersInfo answers {} every tick. The probe must
    #              synthesize its session off the ENTITY WALK after the
    #              grace ticks: telemetry flows with the walk's names and
    #              alive flags, the identity bridge stays empty (no ids to
    #              route), the heartbeat reports fb=walk rec=0, and the
    #              sortKeys/aim/self bridges keep working (their sources
    #              are records-independent);
    #   "churn"  — one player's accountDBID flips every call, so the
    #              roster differs each tick and never stabilizes. The
    #              synthesis latches the records' rows: the FULL identity
    #              (account ids + realms) survives, fb=records.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, False, False,
                 "full", True, False, failures, degraded="empty")
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, False, False,
                 "full", True, False, failures, degraded="churn")

    # The scene-hold fallback pass (the 2026-11-02 Asia live-crash fix,
    # see SCENE_FALLBACK_TICKS in Main.py): NO scene-up SFM event fires,
    # so the probe must HOLD every engine-collection walk and the panel
    # data component through the loading→battle swap window (the crash
    # itself — training rooms never arm the hold because their roster
    # stabilizes after the mount), and the tick-budget fallback must
    # then lift the hold so telemetry still flows. The budget drive and
    # the hold assertions live in run_once; the artifact assertions
    # below prove the post-arm paths still deliver the full payload.
    scene_passes = 0
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, True, False, False,
                 "full", True, False, failures, with_scene_event=False)
        scene_passes += 1

    # The delayed-scene-event pass (the LIVE-battle order — the 2026-11-02
    # Asia crash's exact precondition): the roster stabilizes while the
    # loading scene is still up, the scene-up event fires only at the HUD
    # mount, and the hold must bridge exactly that gap — telemetry down
    # during it, full frame on the next tick after the event.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, True, False, False,
                 "full", True, False, failures, scene_event_delayed=True)
        scene_passes += 1

    # The builds.json passes (the per-battle build bridge). The planted
    # records carry the live shapes: raw SHIP_CONFIG bytes (the WG family),
    # the base64 body Lesta's SafeClass repr hands over, the py2-str hex
    # codec wrapper, both crew field names (crewModifiersCompactParams /
    # crewParams) and all three read levels (subscript / attribute /
    # __dict__), plus an oversized dump. Assertions: the frame's exact
    # per-player rows and single write, the hand-rolled-serializer path
    # (fail_plain), the oversized-skip soft log, and the quit-clear.
    build_passes = 0
    for builds_mode, builds_plain in (("normal", False), ("b64", False),
                                      ("normal", True), ("oversize", False)):
        allow_soft = (("builds dump too large",)
                      if builds_mode == "oversize" else ())
        with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
            run_once(plugin_src, workdir, True, True, False, False,
                     builds_plain, "full", True, False, failures,
                     builds=builds_mode, allow_soft=allow_soft)
        build_passes += 1

    # The price_catalog.json passes (the server-synced module economy
    # bridge; see check_price_catalog for the per-mode contract). The
    # planted shape pins the exact rows/fields/counts; the deferred shape
    # proves the login-sync retry lands the same file on a later scheduler
    # tick; the withheld shape (UiComponents raising AND every price
    # collection refused — the Lesta sandbox) must leave the file absent
    # with NO swallowed-exception text in the probe log or soft latch.
    price_passes = 0
    # planted: the load-phase dump; deferred: the login-sync retry through
    # the 15.9 encoder quirk (its dict rejection must fall back to the
    # hand-rolled serializer and still land the same payload) landing on
    # the PORT lattice. The dump's cross-first gate (the residual
    # follow-up) changes the arithmetic: attempts 1-2 walk ONLY the gate
    # collection (empty), attempt 3 sees gate data and walks itemPrice
    # (still empty), attempt 4 ditto, attempt 5 gets item data -> ready
    # -> one write. 45 port ticks put attempts at 10/20/30/40: phase
    # 'port', tries 5.
    for price_mode, price_plain in (("planted", False), ("deferred", True)):
        with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
            run_once(plugin_src, workdir, True, True, False, False,
                     price_plain, "full", True, False, failures,
                     prices=price_mode,
                     port_ticks=45 if price_mode == "deferred" else 0)
        price_passes += 1
    # battle-late: the budget survives the port window unspent (only 3
    # port ticks -> no port attempt), so the login-sync retry must land
    # on the LATE-battle lattice instead. Cross-first arithmetic again:
    # gate-only walks until the gate's 3rd call carries data, then two
    # more itemPrice walks until its 3rd call — attempts at battle ticks
    # ~33/43/53/63 -> one ready-gated write, phase 'battle', tries 5.
    # 60 extra ticks (65 battle ticks total) cover the 63rd.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, False, False,
                 "full", True, False, failures, prices="deferred",
                 port_ticks=3, extra_ticks=60,
                 price_expected_phase="battle")
    price_passes += 1
    # raising: the whole retry cap must burn on the port lattice (a
    # raising hub must never earn a battle attempt before tick 30),
    # leaving the file absent, zero log lines and the done latch set.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, True, False,
                 "full", True, False, failures, prices="raising",
                 port_ticks=95)
    price_passes += 1

    # The journal-marks pass: two live marks with a back-dated flush
    # clock prove the crash-window bound's mid-battle write (the ring
    # must land with both event lines) ahead of the quit flush.
    journal_passes = 0
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, False, False,
                 "full", True, False, failures, journal_marks=True)
        journal_passes += 1

    # The 2026-12-23 bot-filled-battle passes (official bots on BOTH
    # teams of a random battle): the bot-sink hook rides a full ui pass
    # (every avatar keyed, the panel path live), the sort-key durability
    # hook rides the PARTIAL pass (one avatar unpaired).
    pvpve_passes = 0
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, True, False, False,
                 "full", True, False, failures,
                 mid_battle=mid_battle_bot_sinks)
        pvpve_passes += 1
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, False, False,
                 "partial", True, False, failures,
                 mid_battle=mid_battle_sort_keys)
        pvpve_passes += 1
    # The per-battle resets: a second, all-human battle on the same probe
    # must carry no bot row or verdict from the first.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, True, False, False,
                 "full", True, False, failures,
                 mid_battle=mid_battle_second_battle)
        pvpve_passes += 1
    # The put's 'failed' verdict: a ui module that refuses every data
    # component must log exactly one honest `put=failed` line.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, True, False, False,
                 "full", True, False, failures, ui_fail_put=True,
                 allow_soft=("ui put failed",))
        pvpve_passes += 1
    # The records-dead class: a walk-only bot carries the walk's verdict.
    with tempfile.TemporaryDirectory(prefix="wowsp-sandbox-") as workdir:
        run_once(plugin_src, workdir, True, True, False, False, False,
                 "full", True, False, failures, degraded="empty",
                 mid_battle=mid_battle_walk_bot_sinks)
        pvpve_passes += 1

    if failures:
        print("SANDBOX CONFORMANCE: FAIL (%d)" % len(failures))
        for line in failures:
            print(" - " + line)
        return 1
    print("SANDBOX CONFORMANCE: PASS (%d passes, %s, crippled builtins: %s)"
          % (len(passes) + 4 + build_passes + price_passes +
             scene_passes + journal_passes + pvpve_passes,
             os.path.basename(os.path.normpath(plugin)),
             ", ".join(SAFE_BUILTINS)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
