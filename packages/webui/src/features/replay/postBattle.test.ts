/** Tests for the post-battle parser's CLIENT_PUBLIC_RESULTS field mapping.
 *
 * The index semantics come from the game-assets constants layout (client
 * 15.2; the vendored constants.json copy is gone — these tests are the
 * in-repo authority) and were verified against 126 replays / 417 players
 * on client 15.8, plus real client 15.10 replays (550-entry arrays, exp
 * 416 / killer 420 / damage 438 — see postBattle.ts). These tests pin the
 * mapping so layout regressions (first-spotting read as plane kills, bomb
 * drops as plane losses, distance as HP ratio, or the 15.10 shift read as
 * zeros) can't silently return.
 */
import { describe, expect, it } from "vitest";

import {
  findNpcVictimRow,
  findPlayerByAccount,
  parsePostBattle,
  sameAccountId,
  type PostBattlePlayer,
} from "./postBattle";

/** Build a zeroed CLIENT_PUBLIC_RESULTS array with sparse overrides. */
function arr(overrides: Record<number, unknown>, len = 538): unknown[] {
  const a: unknown[] = new Array(len).fill(0);
  Object.assign(a, overrides);
  return a;
}

/** A minimal but well-formed BattleResults payload around one player. */
function payload(entry: unknown[], accountId = 42): string {
  const privateDataList = new Array(54).fill(0);
  privateDataList[7] = [1_250_000, 0, 0, 1450, 0];
  return JSON.stringify({
    accountDBID: accountId,
    commonList: [7, "pvp_domination"],
    playersPublicInfo: { [accountId]: entry },
    privateDataList,
  });
}

describe("parsePostBattle field mapping", () => {
  it("reads identity, damage, damage taken and HP ratio from the authoritative indices", () => {
    const data = parsePostBattle(
      payload(
        arr({
          1: "TestCV",
          6: 0,
          7: 4178556624,
          9: "ASIA",
          15: 74900, // max_health
          20: 7490, // remained_hp → 10%
          21: true, // is_alive
          426: 96429, // damage
          404: 910, // exp
        }),
      ),
    );
    expect(data).not.toBeNull();
    const p = data!.players[0];
    expect(p.name).toBe("TestCV");
    expect(p.realm).toBe("asia");
    expect(p.shipId).toBe(4178556624);
    expect(p.team).toBe(0);
    expect(p.alive).toBe(true);
    expect(p.damage).toBe(96429);
    expect(p.damageTaken).toBe(67410);
    expect(p.hpRatio).toBeCloseTo(10, 5);
    expect(p.exp).toBe(910);
  });

  it("maps the 15.10 layout (550 entries) onto the 12-shifted late indices", () => {
    // Client 15.10 ground truth (replay 20261108_224310_PASB820-BA-Montana_58
    // _RidgeNew, 24 players): the client inserted a 12-field block before
    // `exp`, moving exp 404→416, killer 408→420 and damage 426→438; the
    // inserted slots 403..414 read 0 there, which is exactly why the 经验
    // column went all-zero and the kill feed lost its killer ids. The old
    // positions stay 0 in this fixture: a parser that does not shift must
    // read 0 / null and fail the assertions below.
    const data = parsePostBattle(
      payload(
        arr(
          {
            1: "Ridge",
            21: false,
            32: 2, // frags — below the inserted block, unshifted
            404: 0, // old exp slot: the inserted zero block
            408: 0, // old killer slot
            426: 0, // old damage slot
            416: 1224, // exp — equals privateDataList[7][3]
            420: 2040518414, // killer account id (sunk row)
            438: 53941, // battle damage
          },
          550,
        ),
      ),
    );
    const p = data!.players[0];
    expect(p.exp).toBe(1224);
    expect(p.killerId).toBe(2040518414);
    expect(p.damage).toBe(53941);
    expect(p.frags).toBe(2);
    expect(p.alive).toBe(false);
  });

  it("keeps the 15.2–15.9 baseline below the 15.10 length (549 entries)", () => {
    // The 15.10 block exists only from 550 entries on; the 500..549 gap
    // stays on the unshifted 15.2–15.9 layout.
    const data = parsePostBattle(
      payload(
        arr(
          {
            404: 910, // exp — unshifted below 550
            408: 12345, // killer — unshifted
            426: 96429, // damage — unshifted
            416: 7, // 15.10 slot on a pre-15.10 array - must be ignored
            438: 9,
          },
          549,
        ),
      ),
    );
    const p = data!.players[0];
    expect(p.exp).toBe(910);
    expect(p.killerId).toBe(12345);
    expect(p.damage).toBe(96429);
  });

  it("treats a sunk ship as full damage taken and 0% HP", () => {
    const data = parsePostBattle(
      payload(
        arr({
          1: "Sunk",
          15: 52600,
          20: 0, // remained_hp
          21: false,
          408: 2040518414, // killer_db_id
        }),
      ),
    );
    const p = data!.players[0];
    expect(p.alive).toBe(false);
    expect(p.damageTaken).toBe(52600);
    expect(p.hpRatio).toBe(0);
    expect(p.killerId).toBe(2040518414);
  });

  it("normalizes the wire's 0 killer sentinel to null on a survivor", () => {
    // Client 15.9 evidence (replay 20261026_183956_PBSD107-Jervis_41_Conquest):
    // playersPublicInfo carries 0 for survivors — never null — while every
    // sunk row carries a positive account id. Leaving that 0 on the row made
    // the dark-death inference (shipHp.ts) treat every survivor as a
    // definite sink.
    const data = parsePostBattle(
      payload(
        arr({
          1: "Survivor",
          15: 19400,
          20: 19400,
          21: true, // is_alive
          408: 0, // killer_db_id sentinel: no killer
        }),
      ),
    );
    const p = data!.players[0];
    expect(p.alive).toBe(true);
    expect(p.killerId).toBeNull();
  });

  it("keeps a positive killer account id on a sunk row", () => {
    const data = parsePostBattle(
      payload(arr({ 15: 19400, 20: 0, 21: false, 408: 12345 })),
    );
    const p = data!.players[0];
    expect(p.alive).toBe(false);
    expect(p.killerId).toBe(12345);
  });

  it("sums plane kills from planes_killed_by_ship + planes_killed_by_plane", () => {
    const data = parsePostBattle(
      payload(
        arr({
          280: 24, // planes_killed_by_ship
          281: 2, // planes_killed_by_plane
        }),
      ),
    );
    const plane = data!.players[0].ribbons.find((x) => x.key === "plane");
    expect(plane?.value).toBe(26);
  });

  it("aggregates main/secondary/torpedo/depth-charge counters", () => {
    const data = parsePostBattle(
      payload(
        arr({
          32: 2, // ships_killed → frag
          35: 10, 36: 3, 37: 69, // shots_main ap/cs/he → main_caliber_shots 82
          66: 4, 67: 1, 68: 27, // hits_main → main_caliber 32
          69: 2, 70: 5, 71: 38, // hits_atba (3 of the 6 slots)
          75: 13, // hits_tpd → torpedo
          87: 1, 96: 2, // hits_dbomb + airsupport → dbomb 3
        }),
      ),
    );
    const byKey = Object.fromEntries(data!.players[0].ribbons.map((x) => [x.key, x.value]));
    expect(byKey).toEqual({
      frag: 2,
      main_caliber: 32,
      main_caliber_shots: 82,
      secondary_caliber: 45,
      torpedo: 13,
      dbomb: 3,
    });
  });

  it("never maps first-spotting counts or bomb drops onto plane ribbons (290-planes regression)", () => {
    // Real 15.8 values for a CV: index 27 = first ships spotted by plane,
    // 45 = bombs dropped (the number users misread as ~290 planes down).
    const data = parsePostBattle(
      payload(
        arr({
          27: 5,
          45: 295,
          46: 295, // shots_bomb_avia (same drops, per-plane-family split)
        }),
      ),
    );
    expect(data!.players[0].ribbons).toEqual([]);
  });

  it("drops zero counters instead of rendering them", () => {
    const data = parsePostBattle(payload(arr({ 32: 3 })));
    expect(data!.players[0].ribbons).toEqual([{ key: "frag", value: 3 }]);
  });

  it("degrades gracefully on legacy short arrays (pre-15.x layouts)", () => {
    const data = parsePostBattle(
      payload(
        arr(
          {
            1: "Legacy",
            6: 1,
            15: 20000,
            20: 20000,
            21: true,
          },
          100,
        ),
      ),
    );
    const p = data!.players[0];
    expect(p.damage).toBe(0);
    expect(p.exp).toBeNull();
    expect(p.ribbons).toEqual([]);
    expect(p.damageTaken).toBe(0);
    expect(p.hpRatio).toBe(100);
  });

  it("maps the 14.x legacy layout (485 entries) onto the shifted late indices", () => {
    // Ground truth from client-14.5 replays (485-entry arrays): the 15.2
    // client inserted 15 fields before `exp`, moving exp 389→404, damage
    // 411→426 and the killer id 393→408. Reading the new indices on the old
    // layout lands on the inserted zero fields — the all-zero XP column.
    const data = parsePostBattle(
      payload(
        arr(
          {
            1: "Legacy145",
            21: false,
            32: 2, // frags — below the inserted block, unshifted
            389: 1189, // exp
            393: 2026777155, // killer_db_id
            411: 75309, // damage
          },
          485,
        ),
      ),
    );
    const p = data!.players[0];
    expect(p.exp).toBe(1189);
    expect(p.damage).toBe(75309);
    expect(p.killerId).toBe(2026777155);
    expect(p.frags).toBe(2);
  });

  it("normalizes the 0 killer sentinel on the legacy shifted layout", () => {
    // The insertion sits before the killer field, so 14.x arrays keep it 15
    // slots earlier (393). A legacy survivor's 0 must normalize to null just
    // like the modern 408 case.
    const data = parsePostBattle(payload(arr({ 21: true, 393: 0 }, 485)));
    expect(data!.players[0].killerId).toBeNull();
  });

  it("maps the 13.x layout (468 entries) onto killer 382 / exp 378", () => {
    // Ground truth from the two restored 13.x captures
    // (20240203_000551_... 13.0.1 and 20240505_212201_... 13.3.0): the
    // killer account id sits at 382 (exp 378) — reading the 14.x slot 393
    // landed on XP-like numbers (27800 etc.) and broke kill attribution.
    // The 13.x damage slot is NOT shifted here (unverified), so 411 stays.
    const data = parsePostBattle(
      payload(
        arr(
          {
            1: "Legacy130",
            21: false,
            32: 1,
            378: 777, // exp — 13.x slot
            382: 2042792162, // killer_db_id — 13.x slot
            389: 9999, // 14.x exp slot: must not be read
            393: 27800, // 14.x killer slot: must not be read
            411: 12345, // damage — legacy read kept untouched
          },
          468,
        ),
      ),
    );
    const p = data!.players[0];
    expect(p.killerId).toBe(2042792162);
    expect(p.exp).toBe(777);
    expect(p.damage).toBe(12345);
  });

  it("keeps a negative signed killer id and resolves it to the negative-keyed AI row", () => {
    // Real 15.11 WW2_OPERATION_1 shape: the victim's killer field is the AI
    // wave's negative signed account id, and playersPublicInfo is keyed by
    // that same negative string. `rawKiller > 0` used to drop it to null.
    const raw = JSON.stringify({
      accountDBID: 3020905244,
      playersPublicInfo: {
        "3020905244": arr(
          { 1: "MuMu123_1", 6: 0, 7: 4180621264, 15: 45000, 20: 0, 21: false, 420: -3801112546, 438: 50000 },
          550,
        ),
        "-3801112546": arr(
          { 1: "IDS_OP_12_ENEMY_WAVE_ADD_5", 6: 1, 7: 3751687984, 15: 18000, 20: 0, 21: false, 420: 0, 438: 1000 },
          550,
        ),
      },
    });
    const data = parsePostBattle(raw)!;
    const victim = data.players.find((p) => p.name === "MuMu123_1")!;
    expect(victim.killerId).toBe(-3801112546);
    const killer = findPlayerByAccount(data.players, victim.killerId)!;
    expect(killer.name).toBe("IDS_OP_12_ENEMY_WAVE_ADD_5");
    expect(killer.shipId).toBe(3751687984);
  });

  it("matches signed and two's-complement unsigned account id spellings", () => {
    expect(sameAccountId(123, 123)).toBe(true);
    // -740765829 is the signed spelling of 3554201467 (two's complement).
    expect(sameAccountId(-740765829, 3554201467)).toBe(true);
    expect(sameAccountId(3554201467, -740765829)).toBe(true);
    expect(sameAccountId(123, 124)).toBe(false);
    expect(sameAccountId(null, 0)).toBe(false);
    expect(sameAccountId(undefined, undefined)).toBe(false);
    const players = [{ accountId: 3554201467 }];
    expect(findPlayerByAccount(players, -740765829)).toBe(players[0]);
  });

  it("parses mode, self id and the recorder's private settlement", () => {
    const data = parsePostBattle(payload(arr({ 1: "Self" })));
    expect(data!.mode).toBe("pvp_domination");
    expect(data!.selfId).toBe(42);
    expect(data!.selfCredits).toBe(1_250_000);
    expect(data!.selfExp).toBe(1450);
  });

  it("sorts players by damage and falls back to #id for non-string names", () => {
    const raw = JSON.stringify({
      playersPublicInfo: {
        7: arr({ 1: "LowDmg", 426: 1000 }),
        9: arr({ 426: 200000 }),
      },
    });
    const data = parsePostBattle(raw)!;
    expect(data.players.map((p) => p.name)).toEqual(["#9", "LowDmg"]);
    expect(data.players.map((p) => p.damage)).toEqual([200000, 1000]);
  });

  it("rejects malformed payloads", () => {
    expect(parsePostBattle(null)).toBeNull();
    expect(parsePostBattle("not json")).toBeNull();
    expect(parsePostBattle('{"playersPublicInfo": {}}')).toBeNull();
  });
});

describe("findNpcVictimRow", () => {
  /** A post-battle row with only the fields the join reads. */
  const row = (over: Partial<PostBattlePlayer>): PostBattlePlayer => ({
    accountId: 1,
    name: ":Z-35:",
    realm: null,
    shipId: 4180000000,
    team: 2,
    alive: false,
    damage: 0,
    damageTaken: 0,
    frags: 0,
    hpRatio: 0,
    killerId: 42,
    exp: 0,
    ribbons: [],
    ...over,
  });
  const SHIP = 4180000000;

  it("joins the AI row by ship id on the enemy side of the recorder", () => {
    const players = [
      row({ accountId: 10, name: "HumanTeamMate", shipId: SHIP, team: 1, killerId: null }),
      row({ accountId: 11, name: ":Z-35:", shipId: SHIP, team: 2, killerId: 10 }),
    ];
    // Self team 1, the sinking ship is an enemy wave → the enemy AI row.
    const victim = findNpcVictimRow(players, SHIP, true, 1);
    expect(victim?.accountId).toBe(11);
    expect(victim?.killerId).toBe(10);
  });

  it("joins an ally-side AI row for an ally victim", () => {
    const players = [
      row({ accountId: 11, name: ":Z-35:", shipId: SHIP, team: 2 }),
      row({ accountId: 12, name: ":Escort:", shipId: SHIP, team: 1, killerId: 20 }),
    ];
    expect(findNpcVictimRow(players, SHIP, false, 1)?.accountId).toBe(12);
  });

  it("never joins a human row sharing the hull", () => {
    const players = [
      row({ accountId: 10, name: "SomePlayer", shipId: SHIP, team: 2 }),
    ];
    expect(findNpcVictimRow(players, SHIP, true, 1)).toBeUndefined();
  });

  it("skips AI rows on the wrong side when the recorder team is known", () => {
    const players = [
      row({ accountId: 12, name: ":Escort:", shipId: SHIP, team: 1 }),
    ];
    // Enemy victim must not absorb an ally-side row.
    expect(findNpcVictimRow(players, SHIP, true, 1)).toBeUndefined();
  });

  it("accepts IDS text keys and the parser's #id fallback names", () => {
    const players = [
      row({ accountId: 13, name: "IDS_OP_WAVE_01", shipId: SHIP, team: 2, killerId: 9 }),
      row({ accountId: 14, name: "#14", shipId: 1234, team: 2, killerId: 8 }),
    ];
    expect(findNpcVictimRow(players, SHIP, true, null)?.killerId).toBe(9);
    expect(findNpcVictimRow(players, 1234, true, null)?.killerId).toBe(8);
  });

  it("returns undefined when nothing matches the ship id", () => {
    expect(findNpcVictimRow([row({})], 999, true, null)).toBeUndefined();
  });

  it("prefers a SUNK row over a survivor of the same hull", () => {
    // Real WW2-op shape: several waves share one hull and the first row in
    // damage order can be a survivor — joining it lost the killer (`?`).
    const players = [
      row({ accountId: 21, name: ":Wright:", shipId: SHIP, team: 2, alive: true, killerId: null }),
      row({ accountId: 22, name: "IDS_OP_12_ENEMY_WAVE_ADD_5", shipId: SHIP, team: 2, alive: false, killerId: -3801112546 }),
    ];
    const victim = findNpcVictimRow(players, SHIP, true, 1);
    expect(victim?.accountId).toBe(22);
    expect(victim?.killerId).toBe(-3801112546);
  });

  it("consumes distinct sunk rows across repeated sinks of one hull", () => {
    const players = [
      row({ accountId: 22, name: "IDS_OP_WAVE_01", shipId: SHIP, team: 2, alive: false, killerId: 1 }),
      row({ accountId: 23, name: "IDS_OP_WAVE_02", shipId: SHIP, team: 2, alive: false, killerId: 2 }),
      row({ accountId: 24, name: "IDS_OP_WAVE_03", shipId: SHIP, team: 2, alive: false, killerId: null }),
    ];
    const used = new Set<number>([22]);
    expect(findNpcVictimRow(players, SHIP, true, 1, used)?.accountId).toBe(23);
    used.add(23);
    expect(findNpcVictimRow(players, SHIP, true, 1, used)?.accountId).toBe(24);
    // Already-consumed hull-mates fall back to the pool instead of undefined.
    used.add(24);
    expect(findNpcVictimRow(players, SHIP, true, 1, used)?.accountId).toBe(22);
  });
});
