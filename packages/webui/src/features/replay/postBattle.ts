/**
 * Post-battle statistics parsing (BattleResults 0x22 payload).
 *
 * The payload is a JSON object; `playersPublicInfo` maps account id → the
 * client's fixed-position `CLIENT_PUBLIC_RESULTS` array. Index semantics
 * follow the game-assets constants layout (client 15.2; the vendored
 * constants.json copy went away when the vendor tree slimmed to its
 * library crates — the pinning tests in postBattle.test.ts are now the
 * in-repo authority), re-verified against 126 replays / 417 players on
 * client 15.8: `damage` (426) equals the summed damage_* family, `remained_hp`
 * (20) is 0 exactly for sunk ships, planes killed (280+281) stays ≤ ~40.
 * Arrays shorter than 427 entries (older clients) simply lack the late
 * fields — they surface as null/0 instead of wrong numbers. Two later
 * client generations shifted the LATE block again (everything from `exp`
 * on); the early fields never move, so each layout needs its own offset:
 *
 *  - 15.10+ arrays are 550 entries (client 15.10.0.13533378; verified on
 *    20261108_224310_PASB820-BA-Montana_58_RidgeNew, 24 players: exp 416
 *    equals the recorder's privateDataList[7][3], killer 420 is positive
 *    exactly on the 17 sunk rows, damage 438 is the plausible 50k–200k
 *    figure). A 12-field block now precedes the `exp` pair: exp 404→416,
 *    killer 408→420, damage 426→438, scouting 412→424; the inserted slots
 *    403..414 read as zeros and 415 carries the baseline's 403 field (the
 *    base exp/payout pair's first half).
 *  - 14.x-era replays carry a 485-entry array where the SAME fields sit 15
 *    positions earlier (exp 389, killer 393, damage 411) — the 15.2 client
 *    inserted its field block before `exp`. See LEGACY_LAYOUT_MAX_LEN below.
 *  - 13.x-era replays carry a 468-entry array (clients 13.0.1 / 13.3.0):
 *    the two verified late fields sit still earlier — exp 378, killer 382.
 *    The layout's damage slot does NOT follow the same offset and stays
 *    unpinned (the legacy read is kept so nothing regresses by guesswork);
 *    see THIRTEEN_LAYOUT_MAX_LEN. The 14.x rule misread these at 393, so a
 *    valid killer id surfaced as a numeric XP-like value and the kill feed
 *    read `?`.
 *  - 15.2–15.9 arrays (500..549, 538 on 15.8/15.9) are the baseline and
 *    read unshifted.
 *
 *   [1]  player name          [6]  team number
 *   [7]  ship GameParams id   [9]  realm code
 *   [15] max hull health      [20] remained hull health
 *   [21] survived             [32] ships killed
 *   [35..37] main-gun shots (AP/CS/HE)   [66..68] main-gun hits
 *   [69..74] secondary hits   [75] torpedo hits
 *   [87, 96] depth-charge hits
 *   [280, 281] planes killed (by ship / by carrier aircraft)
 *   [404/416] base exp        [408/420] killer account id (0 = no killer)
 *   [412/424] scouting damage [426/438] battle damage
 *   (slashed pairs: 15.2–15.9 baseline first, 15.10+ second; the 14.x
 *   layout sits another 15 fields earlier than either; the 13.x exp/killer
 *   pair sits at 378/382. Killer ids are SIGNED 32-bit account ids: 0 is
 *   the survivor sentinel, human ids are positive in the corpus, and PvE /
 *   event AI rows are keyed by negative signed ids — compare with
 *   `sameAccountId`.)
 *
 * History: the first implementation guessed the ribbon counters from a
 * replay corpus without the layout table and read first-spotting counts
 * (27), bomb drops (45) and distance (23) as plane kills / plane losses /
 * remaining-HP — producing impossible values like "290 planes shot down".
 */

import { isAiName } from "@/utils/aiNames";

export interface PostBattlePlayer {
  accountId: number;
  name: string;
  /** Realm code (playersPublicInfo[9], e.g. "asia") — for global stats. */
  realm: string | null;
  shipId: number | null;
  team: 0 | 1 | 2 | null;
  alive: boolean;
  /** Battle damage dealt — index 426 (438 on 15.10+, 411 on 14.x). */
  damage: number;
  /** Damage taken — max hull HP (15) − remained HP (20). */
  damageTaken: number;
  /** Frags (ships sunk). Index 32 — verified: the sum across players equals
   *  the match's sunk count. */
  frags: number;
  /** Remaining-HP percent (0..100) — remained HP (20) / max HP (15). */
  hpRatio: number | null;
  /** Killer player accountId (index 408; 420 on 15.10+, 393 on the
   *  pre-15.2 layout, 382 on 13.x) — null when the ship survived. The wire
   *  carries the game's 0 "no killer" sentinel (never null); any non-zero
   *  signed account id counts as a kill (PvE/event AI rows use negative
   *  signed ids), so only 0 is normalized away here. Compare through
   *  `sameAccountId` (signed first, unsigned-32 fallback). */
  killerId: number | null;
  /** Settlement base exp (index 404; 416 on 15.10+, 389 on 14.x) — bots
   *  report 0; null when the array is too short (older client layouts). */
  exp: number | null;
  /** Named stat counters (see RIBBON_SOURCES). Only stats with an
   * authoritative counter are emitted; zero values are dropped. */
  ribbons: PostBattleRibbon[];
}

/** 14.x-era arrays (485 entries on client 14.5) vs the 15.2+ ones (538 on
 *  15.8/15.9): anything shorter than this cap is a legacy layout whose late
 *  fields sit LATE_INDEX_SHIFT positions earlier. The 500 cap sits in the
 *  485..538 gap — no intermediate layout is known, and one landing in
 *  486..499 would misread as legacy (shifted-late, values likely null/0). */
const LEGACY_LAYOUT_MAX_LEN = 500;
/** 13.x-era arrays (468 entries on clients 13.0.1 / 13.3.0) vs the 14.x
 *  ones (485): the 480 cap sits in the 468..485 gap — no intermediate
 *  layout is known. Below this cap the verified late indices are exp 378
 *  and killer 382; the other late fields keep their existing reads because
 *  the 13.x damage slot does not follow the same offset. */
const THIRTEEN_LAYOUT_MAX_LEN = 480;
/** Verified 13.x late-field slots (two restored 468-entry captures). */
const THIRTEEN_EXP_INDEX = 378;
const THIRTEEN_KILLER_INDEX = 382;
/** 15.10+ arrays (550 entries on client 15.10.0.13533378) widened the table
 *  again: a second LATE_INDEX_SHIFT_1510-field block precedes `exp`, so the
 *  late fields sit that many positions LATER. Arrays in the 500..549 gap
 *  keep the 15.2–15.9 baseline. */
const LATE_LAYOUT_1510_MIN_LEN = 550;
/** First NEW-table index a client LATE-field insertion affects (exp at 404). */
const LATE_SHIFT_MIN_INDEX = 404;
/** Width of the block the 15.2 client inserted before `exp`. */
const LATE_INDEX_SHIFT = 15;
/** Width of the block the 15.10 client inserted before `exp`. */
const LATE_INDEX_SHIFT_1510 = 12;

/**
 * Ribbon kind → the CLIENT_PUBLIC_RESULTS indices summed for that counter.
 * Each entry maps 1:1 onto a bundled ribbon icon (res/images/ribbons via
 * ribbonIcons.ts). Counters without an authoritative source are not shown
 * at all: there is no AA-hit counter in the public array, and the old
 * "plane_losses" position (45) is actually bombs dropped.
 */
export const RIBBON_SOURCES: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["frag", [32]],
  ["main_caliber", [66, 67, 68]],
  ["main_caliber_shots", [35, 36, 37]],
  // Ship torpedoes (75) + torpedo-bomber hits (80, the total; the *_avia /
  // *_alt splits at 81-83 are subsets of it).
  ["torpedo", [75, 80]],
  ["secondary_caliber", [69, 70, 71, 72, 73, 74]],
  // Regular (87) and air-dropped (96) depth charges — mutually exclusive
  // per weapon fit, so summing is safe.
  ["dbomb", [87, 96]],
  ["plane", [280, 281]],
];

export interface PostBattleRibbon {
  /** Ribbon kind key (see RIBBON_SOURCES / ribbon_names.json). */
  key: string;
  value: number;
}

export interface PostBattleData {
  players: PostBattlePlayer[];
  mode: string | null;
  /** The recorder's account id (battleResults.accountDBID), when present. */
  selfId: number | null;
  /** The recorder's own private settlement (battleResults.privateDataList):
   *  [credits, _, _, exp] at index 7. Only the recorder's data is streamed. */
  selfExp: number | null;
  selfCredits: number | null;
  raw: string;
}

/** Parse a BattleResults 0x22 JSON string into a readable summary. */
export function parsePostBattle(raw: string | null): PostBattleData | null {
  if (!raw) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null) return null;
  const br = obj as Record<string, unknown>;
  const ppi = br.playersPublicInfo as Record<string, unknown> | undefined;
  const players: PostBattlePlayer[] = [];
  if (ppi && typeof ppi === "object") {
    for (const [pidStr, entry] of Object.entries(ppi)) {
      if (!Array.isArray(entry)) continue;
      const arr = entry as unknown[];
      const num = (i: number): number | null =>
        typeof arr[i] === "number" && Number.isFinite(arr[i] as number)
          ? (arr[i] as number)
          : null;
      // Each client generation moved the LATE block (everything from `exp`
      // on) by inserting a field run before it; the early fields keep their
      // index in every layout. Shift the late reads back onto the 15.2–15.9
      // baseline: 14.x (< 500) inserted 15 fields (exp 389→404, killer
      // 393→408, damage 411→426; arrays grew 485→538), while 15.10+ (>= 550)
      // inserted 12 more (exp 404→416, killer 408→420, damage 426→438;
      // arrays grew 538→550). Reading the baseline indices on those layouts
      // lands on the inserted zero block or the neighbouring field, which
      // surfaced as an all-zero XP column, "?" killer ids and broken damage
      // on 15.10 replays. Detect by length and shift the late fields;
      // everything below the block (name, team, ship, HP, frags, ribbons)
      // keeps its index either way.
      // 13.x (468 entries) precedes the 14.x block: only exp/killer are
      // pinned there (378/382); damage keeps the legacy read until a data
      // pass pins its slot.
      const isThirteen = arr.length < THIRTEEN_LAYOUT_MAX_LEN;
      const lateShift =
        arr.length >= LATE_LAYOUT_1510_MIN_LEN
          ? LATE_INDEX_SHIFT_1510
          : arr.length < LEGACY_LAYOUT_MAX_LEN
            ? -LATE_INDEX_SHIFT
            : 0;
      const late = (i: number): number =>
        i >= LATE_SHIFT_MIN_INDEX ? i + lateShift : i;
      const expIndex = isThirteen ? THIRTEEN_EXP_INDEX : late(404);
      const killerIndex = isThirteen ? THIRTEEN_KILLER_INDEX : late(408);
      const sum = (idx: readonly number[]): number => {
        let acc = 0;
        for (const i of idx) {
          const v = num(i);
          if (v != null) acc += v;
        }
        return acc;
      };
      const team = num(6);
      const shipId = num(7);
      const maxHp = num(15);
      const remained = num(20);
      // Damage taken = hull HP lost = max − remained. Damage dealt to planes
      // is not part of hull HP, so this stays a hull-only figure.
      const damageTaken =
        maxHp != null && remained != null ? Math.max(0, Math.round(maxHp - remained)) : 0;
      const hpRatio =
        maxHp != null && remained != null && maxHp > 0 ? (remained / maxHp) * 100 : null;
      // Killer attribution (408 on the 15.2–15.9 baseline; 393 on 14.x,
      // 382 on 13.x, 420 on 15.10+). The wire carries the game's 0 sentinel
      // for SURVIVORS — never null: verified on client 15.9 replay
      // 20261026_183956_PBSD107-Jervis_41_Conquest (24/24 rows non-null, 7
      // exactly 0; every sunk row carries a non-zero account id). Account
      // ids are SIGNED 32-bit values: human rows are keyed positively even
      // above 2^31 (e.g. 3020905244), while PvE/event AI rows are keyed by
      // negative signed ids (e.g. -3801112546) and the killer field carries
      // that same signed value (233/233 negative killer values in the
      // 189-replay corpus match a negative row key directly). Keep any
      // non-zero signed id; only 0 is the survivor sentinel. Left as 0,
      // shipHp.ts::inferDarkDeaths reads the row as a definitive sink and
      // stamps every survivor's death at its last observed moment (the
      // whole-roster-sunk bug); dropping negative ids made every AI kill
      // resolve to `?` and hid AI-killed dark deaths. Two's-complement
      // spellings of one id can differ across rows/captures, so consumers
      // compare through `sameAccountId`.
      const rawKiller = num(killerIndex);
      const killerId = rawKiller != null && rawKiller !== 0 ? rawKiller : null;
      players.push({
        accountId: Number(pidStr) || 0,
        name: typeof arr[1] === "string" ? (arr[1] as string) : `#${pidStr}`,
        realm: typeof arr[9] === "string" ? (arr[9] as string).toLowerCase() : null,
        shipId: shipId != null && shipId > 0 ? shipId : null,
        team: team === 0 || team === 1 || team === 2 ? team : null,
        alive: arr[21] === true,
        damage: num(late(426)) ?? 0,
        damageTaken,
        frags: num(32) ?? 0,
        hpRatio,
        killerId,
        exp: num(expIndex),
        ribbons: RIBBON_SOURCES.map(
          ([key, idx]): PostBattleRibbon => ({ key, value: sum(idx) }),
        ).filter((x) => x.value > 0),
      });
    }
  }
  if (players.length === 0) return null;
  players.sort((a, b) => b.damage - a.damage);
  const common = br.commonList;
  let mode: string | null = null;
  if (Array.isArray(common)) {
    const m = common.find((v) => typeof v === "string" && v.includes("_"));
    if (typeof m === "string") mode = m;
  }
  // Own private settlement: privateDataList[7] = [credits, _, _, exp, _].
  let selfExp: number | null = null;
  let selfCredits: number | null = null;
  const pdl = (br.privateDataList as unknown[] | undefined) ?? null;
  if (Array.isArray(pdl) && Array.isArray(pdl[7])) {
    const p7 = pdl[7] as unknown[];
    if (typeof p7[3] === "number") selfExp = p7[3] as number;
    if (typeof p7[0] === "number") selfCredits = p7[0] as number;
  }
  return {
    players,
    mode,
    selfId: typeof br.accountDBID === "number" ? (br.accountDBID as number) : null,
    selfExp,
    selfCredits,
    raw,
  };
}

/** Whether two account ids name the same player. The wire mixes signed and
 *  unsigned 32-bit spellings of one account id across clients/captures
 *  (two's-complement values above 2^31, and negative-keyed PvE/event AI
 *  rows beside positive-keyed human rows), so comparisons try the exact
 *  signed value first and then the unsigned-32 view. Null/undefined never
 *  match anything. */
export function sameAccountId(
  a: number | null | undefined,
  b: number | null | undefined,
): boolean {
  if (a == null || b == null) return false;
  return a === b || (a >>> 0) === (b >>> 0);
}

/** First row in `players` whose accountId matches `accountId` under
 *  `sameAccountId` (exact signed match first, then unsigned-32 fallback).
 *  Use this instead of `players.find((p) => p.accountId === id)` for
 *  killer/victim joins: ids are signed 32-bit on the wire. */
export function findPlayerByAccount<T extends { accountId: number }>(
  players: readonly T[],
  accountId: number | null | undefined,
): T | undefined {
  if (accountId == null) return undefined;
  return (
    players.find((p) => p.accountId === accountId) ??
    players.find((p) => sameAccountId(p.accountId, accountId))
  );
}

/** Post-battle row matching an AI-controlled victim hull, for the replay
 *  kill feed's killer resolution: operations (行动) and PvE waves field
 *  hostile units the arena roster never lists (an op roster covers the
 *  player team only — waves spawn mid-battle), so the replay side cannot
 *  join by nickname. The ship's GameParams id plus an AI-shaped name
 *  (`:bot:` fill / `IDS_*` / `#` text keys — a human nickname is never
 *  shaped like either) is the whole signature. `victimIsEnemy` + the
 *  recorder's team slot keep a same-hull human row on the other side from
 *  absorbing the join.
 *
 *  Wave rows share hulls, so the old first-match join could land on a
 *  SURVIVOR of the same hull and lose the killer (`?`). Prefer a row that
 *  actually sank (`alive === false`), then one carrying a killer id; when
 *  `consumed` is passed, skip rows an earlier sink of the same hull
 *  already consumed so repeated sink events get distinct sunk rows.
 *  Undefined when no row qualifies — the caller renders a victim-only
 *  entry instead of a `?` killer. */
export function findNpcVictimRow(
  players: readonly PostBattlePlayer[],
  shipId: number,
  victimIsEnemy: boolean,
  selfTeam: 0 | 1 | 2 | null,
  consumed?: ReadonlySet<number>,
): PostBattlePlayer | undefined {
  const candidates = players.filter(
    (p) =>
      p.shipId === shipId &&
      isAiName(p.name) &&
      (selfTeam == null ||
        p.team == null ||
        (p.team === selfTeam) !== victimIsEnemy),
  );
  if (candidates.length === 0) return undefined;
  const sunk = candidates.filter((p) => !p.alive);
  const pool = sunk.length > 0 ? sunk : candidates;
  const unused = consumed ? pool.filter((p) => !consumed.has(p.accountId)) : pool;
  return (
    unused.find((p) => p.killerId != null) ??
    unused[0] ??
    pool.find((p) => p.killerId != null) ??
    pool[0]
  );
}
