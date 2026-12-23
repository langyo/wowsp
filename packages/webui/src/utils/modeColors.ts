/**
 * WoWS battle-mode keys + colours for replay pills / tags.
 *
 * Mode identity is layered in the replay descriptor:
 *   - matchGroup  — coarse bucket (pvp / ranked / clan / event / brawl / pve)
 *   - scenario    — scenario name (domination_3point, asymm_3point_coop, ...)
 *   - eventType   — GameParams BattleScript id (PCVE027 = EV27AsymCoop, ...)
 *   - botCount    — roster entries with bot nicknames (`:Name:` bots, `IDS_*` / `#Name` scripted units)
 *   - scriptedUnitCount — the scripted-unit half of botCount (`IDS_*` text
 *     keys / `#Name` scenario style); co-op and random fills carry `:Name:`
 *     bots only, so a non-zero count in the pve family means operation (行动)
 *   - singleTeamRoster — listed players but NO enemy-side roster entry
 *     (relation >= 2). Official co-op always fields the enemy bot team, so
 *     this shape inside the pve family is a story operation (行动): the
 *     2026-10-26 WW2 replay arrived as matchGroup "pve" + scenario
 *     "WW2_OPERATION_1_1011LVL" with seven relation-0/1 players and no
 *     enemy side.
 *
 * The eventType is the most specific signal (a WG battle-script id); scenario
 * is next; matchGroup is the fallback. botCount subdivides WITHIN that layering
 * (see modeKey): the same bot-nickname style fills official co-op rosters AND,
 * since the 2026 client, official random-battle rosters too, so the bot count
 * alone never reclassifies a battle with a readable scenario — only the
 * room-only tournament scenario does (a no-scenario descriptor keeps the
 * historical conservative room label).
 */

import { AI_NAME, isScriptedUnitName } from "@/utils/aiNames";

export interface ModeColor {
  background: string;
  color: string;
  borderColor: string;
}

/** Raw hex per canonical mode (without the leading #). */
const MODE_HEX: Record<string, string> = {
  pvp: "e756a3", // Random — pink/magenta
  ranked: "c43030", // Ranked — dark red
  clan: "8a4fff", // Clan battle — purple
  cooperative: "3cb478", // Co-op — green
  pve: "3cb478", // PvE (alt key for co-op) — green
  brawl: "e67e22", // Brawl — orange
  event: "e6a817", // Event — gold
  pve_event: "e6a817", // PvE event — gold
  convoy: "e6a817", // Convoy escort — gold
  training: "8a8a8a", // Training — grey
  sandbox: "8a8a8a", // Sandbox — grey
  squad: "0078c8", // Squad battle — blue
  asymmetric: "0078c8", // Asymmetric — blue
  armsrace: "e756a3", // Arms race — pink (random-like)
  operation: "e6a817", // Operation — gold
  halloween: "8a4fff", // Halloween — purple
  room_bots: "12a5b4", // Custom room vs bots — teal
};

/** Fallback colour (accent gold) for unknown modes. */
const FALLBACK_HEX = "e6a817";

/** Canonical display order of the mode keys — the replay list filter
 *  orders its data-derived mode options by it (keys this table doesn't
 *  know yet sort after). */
export const MODE_KEY_ORDER: readonly string[] = Object.keys(MODE_HEX);

/**
 * Whether a FULL roster is the single-team shape: non-empty, and every
 * entry on the recorder's side (relation < 2). A pve-family battle with
 * listed players and NO enemy-side entry cannot be real co-op — official
 * co-op always fields the enemy bot team — it is the story/operation
 * roster (行动), the shape of the 2026-10-26 WW2 operation replay (seven
 * relation-0/1 players, no enemy side).
 *
 * Callers holding the roster: the live arena (ArenaInfo.vehicles), the
 * replay viewer header, the in-game overlay. Lite-metadata callers (the
 * replay list card / mode filter, the playtime breakdown) have no roster
 * and use the count twin `singleTeamRosterFromCounts` instead.
 */
export function hasSingleTeamRoster(
  vehicles: readonly { relation: number }[] | null | undefined,
): boolean {
  return !!vehicles && vehicles.length > 0 && vehicles.every((v) => v.relation < 2);
}

/**
 * Whether the LITE metadata describes the single-team shape: `playerCount`
 * listed players and no enemy-side entry. `playerCount` excludes scripted
 * units and `enemyCount` is the wire struct's count of relation >= 2 roster
 * entries, so this is the count twin of `hasSingleTeamRoster` — the
 * surfaces that only carry the scan's summary counts read the same rule
 * without a roster.
 *
 * Only a LITERAL zero counts as "no enemy side". The current Rust wire
 * always sends the number (0 for a genuinely empty enemy side), so an
 * ABSENT count means UNKNOWN — a lite row from an older host release (the
 * mobile app pairs with desktop hosts that may lag) must keep its
 * historical label instead of being promoted to 行动.
 */
export function singleTeamRosterFromCounts(
  playerCount: number | null | undefined,
  enemyCount: number | null | undefined,
): boolean {
  return (playerCount ?? 0) > 0 && enemyCount === 0;
}

/**
 * Resolve a battle's canonical mode key from its layered identity fields.
 * Battle-script (eventType) wins, then the custom-room subdivision, then
 * scenario, then matchGroup.
 *
 * The custom-room subdivision sits between eventType and scenario because a
 * training room's descriptor reports a pvp-family matchGroup under the
 * room-only "tournament" scenario variants (`domination_tournament_3point` —
 * PR #382's training-room evidence, the one real sample this fingerprint
 * rests on). #382 also let the `:Name:` bot roster relabel ANY pvp-family
 * battle, assuming official bots cannot field there — false since the 2026
 * client fills empty random-battle slots with official bots (the 2026-12-23
 * RandomBattle: 12 humans + 12 `:Name:` bots on `domination_2point`). The
 * tournament scenario is therefore the room fingerprint; the bot roster only
 * refines it, and a readable scenario decides:
 *   - the tournament scenario variants — room-only, regardless of roster:
 *     with bots it is a room vs bots (room_bots), without them a training
 *     room (training);
 *   - a pvp-family matchGroup (pvp / ranked / clan / brawl / squad) whose
 *     scenario names a regular battle template keeps its family label at any
 *     bot count — official random fills carry the same bots as a room;
 *   - a pvp-family descriptor with NO scenario at all (empty / undefined) and
 *     bots keeps the historical room_bots label: the tournament fingerprint
 *     cannot be read there, so the conservative fallback stands instead of
 *     guessing the family.
 * Bot rosters in pve-family groups keep their official labels (Co-op,
 * Asymmetric, Operations).
 *
 * Story operations are also fingerprinted by their NAMES: any scenario or
 * battle script containing "operation" is 行动 (the WW2 story family —
 * `WW2_OPERATION_1_1011LVL` — as well as the new-account escort op), and
 * the optional `singleTeamRoster` shape flag (see `hasSingleTeamRoster` /
 * `singleTeamRosterFromCounts`) marks a pve-family roster with players but
 * no enemy side, which real co-op can never produce. The flag defaults to
 * null (unknown) so every caller that cannot see the roster keeps the
 * historical classification.
 */
export function modeKey(
  matchGroup?: string | null,
  scenario?: string | null,
  eventType?: string | null,
  botCount = 0,
  scriptedUnitCount = 0,
  singleTeamRoster: boolean | null = null,
): string {
  const et = (eventType ?? "").toLowerCase();
  const sc = (scenario ?? "").toLowerCase();
  const mg = (matchGroup ?? "").toLowerCase();

  // Battle-script level — the WG id encodes the exact event/operation. The
  // PCVO* scripts are the operation scenarios themselves (verified against
  // the vendored Narai golden replay: eventType
  // `PCVO009_OP_02_02_...`), so the prefix alone decides.
  if (et.startsWith("pcvo")) return "operation";
  if (et.startsWith("low_lvl_operation")) return "operation";
  if (et.includes("asym")) return "asymmetric";
  if (et.includes("convoy")) return "convoy";
  if (et.includes("armsrace")) return "armsrace";
  if (et.includes("halloween") || et.includes("_hl_")) return "halloween";
  if (et.includes("firstapril")) return "event";
  if (et.includes("pinata")) return "event";
  if (et.includes("d_day")) return "operation";
  if (et.includes("portal")) return "event";
  if (et.includes("classic")) return "event";
  if (et.includes("moderera")) return "event";
  if (et.includes("skirmish")) return "brawl";
  if (et.includes("airships")) return "event";
  if (et.includes("airbarrier")) return "event";
  if (et.includes("respawns")) return "event";
  // Generic operation fingerprint — any battle script whose id says
  // "operation" is 行动 (the `WW2_OPERATION_*` family; the new-account
  // `LOW_LVL_OPERATION_*` prefix is caught by its own line above). Placed
  // after the event/asymmetric branches so it never steals a more specific
  // label.
  if (et.includes("operation")) return "operation";
  if (et.includes("_op_")) return "operation";

  // Custom-room level (see doc above). The tournament scenario is the
  // room-only fingerprint — with bots a room vs bots, without them a
  // training room. The bot roster alone relabels a pvp-family battle only
  // when the descriptor carries NO scenario at all: the tournament
  // fingerprint cannot be read there, so the historical conservative rule
  // (PR #382's `botCount > 0 && pvpFamily`) stands. A readable
  // non-tournament scenario is read as official random fill (since the
  // 2026 client) and falls through to the family label.
  const tournamentRoom = sc.includes("tournament");
  const pvpFamily =
    mg === "pvp" ||
    mg.includes("random") ||
    mg.startsWith("ranked") ||
    mg.includes("clan") ||
    mg.includes("brawl") ||
    mg.includes("squad");
  const scenarioAbsent = sc.trim().length === 0;
  if (botCount > 0 && (tournamentRoom || (pvpFamily && scenarioAbsent))) return "room_bots";
  if (tournamentRoom) return "training";

  // Scenario level. A `pcvo*` scenario id is an operation script echoed
  // into the scenario field by some client versions.
  if (sc.includes("asymm")) return "asymmetric";
  if (sc.includes("convoy")) return "convoy";
  if (sc.includes("armsrace")) return "armsrace";
  if (sc.includes("ranked")) return "ranked";
  if (sc.startsWith("pcvo") || sc.includes("_op_") || sc.includes("_hl_")) return "operation";
  // Generic scenario-level operation fingerprint — any scenario id naming an
  // operation labels 行动: the WW2 story family (`WW2_OPERATION_1_1011LVL`,
  // the user's misclassified 2026-10-26 WW2 replay) as much as the
  // new-account escort op (`LOW_LVL_OPERATION_*`, whose roster LAYOUT stays
  // two-team — isOperationBattle keeps that split; only the label here is
  // operation).
  if (sc.includes("operation")) return "operation";

  // matchGroup level. `pve` alone (no operation fingerprint above) is the
  // plain co-op bucket — operations normally arrive as `pve` too, but they
  // are caught by the scenario/script levels first. Two late-caught cases
  // remain, both descriptors with NO operation fingerprint at all:
  // scripted units (`IDS_*` / `#Name`) never field in plain co-op, so their
  // presence inside the co-op family marks an operation (the escort op
  // arrives this way when the scenario field is empty); and the single-team
  // roster shape (players listed, no enemy-side entry) is impossible for
  // real co-op — its rosters always carry the enemy bot team — so it marks
  // a story operation (the 2026-10-26 WW2 replay's shape).
  if (mg.startsWith("ranked")) return "ranked";
  if (mg === "pvp" || mg.includes("random")) return "pvp";
  if (mg.includes("clan")) return "clan";
  if (mg.includes("brawl")) return "brawl";
  const coopFamily =
    mg.includes("coop") ||
    mg.includes("cooperative") ||
    mg.startsWith("pve") ||
    // Lesta's new-account tutorial arrives as matchGroup "intro"
    // (gameType "CooperativeBattle"); WG's equivalent arrives as
    // low_lvl_operation.
    mg === "intro";
  if (coopFamily && (scriptedUnitCount > 0 || singleTeamRoster === true)) return "operation";
  if (coopFamily) return "cooperative";
  if (mg.includes("event")) return "event";
  if (mg.includes("train") || mg.includes("sandbox")) return "training";
  if (mg.includes("squad")) return "squad";
  return mg;
}

/**
 * Whether this battle is an operation scenario (行动模式) — drives the
 * VISUAL rules only: the single allies column (their scripted enemy block
 * is a list nobody reads, and its Tab rows grow mid-battle past the roster
 * tempArenaInfo ever captured) and the one-pool map marker colors. The
 * roster's `relation` values DO carry real side semantics in operations
 * (allied escort waves ≤ 1, enemy warships > 1 — verified against the
 * operation replay fixtures), so ally/enemy SPLITS keep working there.
 *
 * The fingerprints mirror the operation branches of `modeKey`, plus the
 * roster scan every caller needs when the arena file carries no
 * scenario/script (operations with an empty scenario field exist): scenario
 * units keep their `IDS_OP_*` ship name as nickname.
 *
 * EXCEPT the new-account scripted battles (the `FIRST_BATTLE` tutorial and
 * the `LOW_LVL_OPERATION_*` escort op) — those are coop-shaped two-team
 * battles whose enemy block reads like any co-op's, so they take the
 * ordinary two-column layout. Their mode LABEL is still "operation" (see
 * modeKey) — only the roster layout stays two-team here.
 *
 * Two fingerprints since the 2026-10-26 WW2 operation report: any scenario
 * or battle script containing "operation" is 行动 (`WW2_OPERATION_*`; the
 * tutorial-family exclusions above still win), and — for arenas whose
 * descriptor carries no operation fingerprint at all — the optional
 * `singleTeamRoster` shape flag: a pve-family battle with listed players
 * but no enemy-side roster entry cannot be real co-op (its rosters always
 * carry the enemy bot team), so it is a story operation. The flag defaults
 * to null (unknown), keeping every roster-blind caller's behaviour.
 */
export function isOperationBattle(
  matchGroup?: string | null,
  scenario?: string | null,
  eventType?: string | null,
  names: string[] = [],
  singleTeamRoster: boolean | null = null,
): boolean {
  const et = (eventType ?? "").toLowerCase();
  const sc = (scenario ?? "").toLowerCase();
  if (sc.startsWith("low_lvl_operation") || sc === "first_battle") return false;
  if (et.startsWith("low_lvl_operation") || et === "first_battle") return false;
  if (names.some((n) => n.toUpperCase().startsWith("IDS_OP_15_"))) return false;
  // Generic descriptor fingerprint: any operation-named scenario / battle
  // script is 行动 — `WW2_OPERATION_1_1011LVL` (the 2026-10-26 WW2 replay)
  // included. The tutorial-family exclusions above still keep their
  // two-team layouts.
  if (et.includes("operation") || sc.includes("operation")) return true;
  if (et.startsWith("pcvo") || sc.startsWith("pcvo")) return true;
  if (et.includes("_op_") || sc.includes("_op_") || sc.includes("_hl_")) return true;
  // Single-team roster rule: inside the co-op family a roster with listed
  // players but no enemy-side entries is the story-operation shape (real
  // co-op always fields the enemy bot team). The pvp family never takes
  // this rule — its battles are always two-team, and a 1v0 roster there is
  // a parsing accident, not an operation layout.
  const mg = (matchGroup ?? "").toLowerCase();
  const coopFamily = mg.startsWith("pve") || mg.includes("coop") || mg.includes("cooperative");
  if (coopFamily && singleTeamRoster === true) return true;
  if (mg === "pve" && names.some((n) => n.toUpperCase().startsWith("IDS_OP_"))) {
    return true;
  }
  return false;
}

/**
 * Whether this battle is the scripted tutorial/sandbox PvE family
 * (`LOW_LVL_OPERATION_*` escort op and `FIRST_BATTLE`). `isOperationBattle`
 * deliberately returns false for these so their roster keeps the ordinary
 * two-team layout, but their enemy waves are scripted AI just like an
 * operation's — the KILL FEED therefore gates them with the operation rule
 * (see killFeedAttribution.ts): scripted/bot victims sit out, human sinks
 * still show. Mirrors the exclusions at the top of `isOperationBattle`.
 */
export function isTutorialPveBattle(
  matchGroup?: string | null,
  scenario?: string | null,
  eventType?: string | null,
): boolean {
  const sc = (scenario ?? "").toLowerCase();
  const et = (eventType ?? "").toLowerCase();
  const mg = (matchGroup ?? "").toLowerCase();
  return (
    sc.startsWith("low_lvl_operation") ||
    sc === "first_battle" ||
    et.startsWith("low_lvl_operation") ||
    et === "first_battle" ||
    mg === "intro"
  );
}

/**
 * Whether this battle is PLAIN co-op (合作人机): a coop-family descriptor
 * (coop/pve matchGroup, coop scenario, or a PCVE co-op script) with NO
 * operation fingerprint and NO scripted scenario units. The scripted-unit
 * half is the load-bearing discriminator within the pve family — co-op
 * fills (regular and asymmetric alike) carry `:Name:` bots ONLY, while a
 * single `IDS_*` / `#Name` nickname means an operation-style, script-driven
 * battle (the same rule `modeKey` applies to the scripted-unit count). The
 * new-account battles (tutorial / escort op) fail the roster scan on their
 * `IDS_*` fleets, and their layout is two-team regardless.
 *
 * Accepted corner: a story battle whose descriptor is coop-family AND whose
 * roster carries only `:Name:` bots is descriptor-side indistinguishable
 * from co-op and keeps the aux. The anchoring fix never depended on this
 * gate, so such a battle still re-anchors correctly — only the bot/intel
 * suppression is left on the table.
 *
 * Consumers: the in-game overlay keeps its versus-human aux (per-row "bot"
 * fill labels, the radar/hydro/smoke intel card) on co-op battles and
 * suppresses it on the story/operation single-team layouts — see the
 * overlay page's `storyLayout` gate.
 *
 * The optional `singleTeamRoster` (5th) is forwarded to
 * `isOperationBattle`, so a caller that can see the roster opts into the
 * single-team operation rule: a pve-family battle with listed players and
 * no enemy side is an operation, not plain co-op.
 */
export function isCoopBattle(
  matchGroup?: string | null,
  scenario?: string | null,
  eventType?: string | null,
  names: string[] = [],
  singleTeamRoster: boolean | null = null,
): boolean {
  const mg = (matchGroup ?? "").toLowerCase();
  const sc = (scenario ?? "").toLowerCase();
  const et = (eventType ?? "").toLowerCase();
  const coopFamily =
    mg.includes("coop") ||
    mg.startsWith("pve") ||
    sc.includes("coop") ||
    et.startsWith("pcve");
  if (!coopFamily) return false;
  if (isOperationBattle(matchGroup, scenario, eventType, names, singleTeamRoster)) return false;
  return !names.some((n) => {
    const u = n.toUpperCase();
    return u.startsWith("IDS_") || u.startsWith("#");
  });
}

/**
 * Whether this battle's Tab table is the SINGLE-team layout — the
 * green-only header (overlay_detect's team_split exactly 1.0): operations
 * (行动) render the human team only, and plain co-op draws the one-column
 * table too. Every OTHER battle — PvP family, rooms, and the ASYMMETRIC
 * co-op family — renders the standard two-team table (the 2026-10-22
 * anchoring note keys the asymmetric anchor as the PvP class).
 *
 * This is the descriptor + roster classifier used by the live panel's
 * pill AND (since 2026-12-24) the overlay's layout, static, sort and
 * exact-order gates alike, so one battle cannot grade its name column on
 * one layout model while sorting rows on another. The tutorial-family
 * scripted battles (low_lvl_operation / first_battle / IDS_OP_15_*) field
 * their scripted units as real team rows and correctly fail both halves;
 * a story battle whose descriptor carries no operation fingerprint is
 * miscalled two-team — the rare tail the roster alone cannot classify.
 * That tail is an accepted calibration trade-off: the overlay follows
 * this shared classifier too (the anchor still drives geometry and the
 * aim card's row count, not the CN layout gates).
 *
 * Consumers: the CN HUD quirks (the pinyin ship-name row order and the
 * never-re-sorts static layout) were calibrated on the single-team table
 * and gate on it — issue #1360 proved the 360 client renders the
 * WG-family key order on a two-team table (utils/realms's
 * realmUsesShipNameOrder answers "could this client?", this answers "is
 * this the calibrated table?").
 *
 * The optional `singleTeamRoster` (5th) is forwarded to the two
 * classifiers: a pve-family roster with players but no enemy side takes
 * the operation branch and reads as the single-team table.
 */
export function isSingleTeamTabLayout(
  matchGroup?: string | null,
  scenario?: string | null,
  eventType?: string | null,
  names: string[] = [],
  singleTeamRoster: boolean | null = null,
): boolean {
  if (isOperationBattle(matchGroup, scenario, eventType, names, singleTeamRoster)) return true;
  if (!isCoopBattle(matchGroup, scenario, eventType, names, singleTeamRoster)) return false;
  return modeKey(matchGroup, scenario, eventType) !== "asymmetric";
}

/**
 * `modeKey` for a roster-carrying surface that holds the descriptor's match
 * group and scenario (the holographic map's header): the bot and
 * scripted-unit counts come off the roster, and the scenario is FORWARDED —
 * a dropped scenario would fall into the no-scenario fallback and label a
 * bot-filled random battle a custom room. */
export function rosterModeKey(
  matchGroup: string | null | undefined,
  scenario: string | null | undefined,
  vehicles: readonly { name: string; relation: number }[],
): string {
  const rosterNames = vehicles.map((v) => v.name);
  return modeKey(
    matchGroup,
    scenario || undefined,
    undefined,
    rosterNames.filter((n) => AI_NAME.test(n)).length,
    rosterNames.filter((n) => isScriptedUnitName(n)).length,
    hasSingleTeamRoster(vehicles),
  );
}

/** Resolve the colour triple for a battle mode. Unknown modes fall back to
 *  accent gold so the pill always has a colour. The optional
 *  `singleTeamRoster` flag is forwarded into `modeKey` (default null keeps
 *  the historical colour for roster-blind callers). */
export function modeColor(
  matchGroup?: string | null,
  scenario?: string | null,
  eventType?: string | null,
  botCount = 0,
  scriptedUnitCount = 0,
  singleTeamRoster: boolean | null = null,
): ModeColor {
  return modeColorOfKey(
    modeKey(matchGroup, scenario, eventType, botCount, scriptedUnitCount, singleTeamRoster),
  );
}

/** Colour triple for an ALREADY-RESOLVED canonical mode key — for callers
 *  that grouped entries through `modeKey` and only hold the key (the replay
 *  list filter's option dots). */
export function modeColorOfKey(key: string): ModeColor {
  const hex = MODE_HEX[key] || FALLBACK_HEX;
  return {
    background: `rgb(${parseHex(hex)} / 18%)`,
    color: `#${hex}`,
    borderColor: `rgb(${parseHex(hex)} / 45%)`,
  };
}

/** "rrggbb" → "r g b" (space-separated decimal, for use in rgb() with /alpha). */
function parseHex(hex: string): string {
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return `${r} ${g} ${b}`;
}
