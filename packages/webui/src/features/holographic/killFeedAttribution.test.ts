/**
 * Kill-feed attribution: every sink card must resolve to a real ship name and
 * a non-`?` killer label, or fall back to the victim-only card. These cases
 * pin the replay shapes that used to print `?`: negative-keyed AI killers,
 * shared-hull waves, duplicate nicknames, same-hull respawn rows, missing
 * BattleResults, and the tutorial PvE feed gate.
 */
import { describe, expect, it } from "vitest";
import type { PostBattleData, PostBattlePlayer } from "@/features/replay/postBattle";
import {
  attributeKillFeedSink,
  killVictimHasIdentity,
  shouldEmitKillFeed,
  type KillAttributionOptions,
  type KillShipInfo,
  type KillVictimLabel,
} from "./killFeedAttribution";

const BOT = "机器人";

const player = (over: Partial<PostBattlePlayer>): PostBattlePlayer => ({
  accountId: 1,
  name: "Player",
  realm: "asia",
  shipId: 100,
  team: 0,
  alive: false,
  damage: 1000,
  damageTaken: 0,
  frags: 0,
  hpRatio: 0,
  killerId: null,
  exp: 0,
  ribbons: [],
  ...over,
});

/** Self row (team 0) keeps the side joins deterministic. */
const SELF = player({ accountId: 1001, name: "langyo", team: 0, alive: true });

const pbOf = (players: PostBattlePlayer[], selfId: number | null = SELF.accountId): PostBattleData => ({
  players: [SELF, ...players],
  mode: null,
  selfId,
  selfExp: null,
  selfCredits: null,
  raw: "",
});

const label = (over: Partial<KillVictimLabel> = {}): KillVictimLabel => ({
  entityId: 11,
  role: "ally",
  name: "Victim",
  shipName: "Montana",
  shipId: 100,
  type: "Battleship",
  ...over,
});

const SHIPS: Record<number, KillShipInfo> = {
  100: { name: "Montana", type: "Battleship" },
  3751687984: { name: "Z-35", type: "Destroyer" },
  4180621264: { name: "狮级", type: "Battleship" },
  777: { name: "Vermont", type: "Battleship" },
};

const opts = (over: Partial<KillAttributionOptions> = {}): KillAttributionOptions => ({
  operation: false,
  botLabel: BOT,
  resolveShip: (id) => (id != null ? SHIPS[id] ?? { name: "", type: null } : { name: "", type: null }),
  ...over,
});

describe("shouldEmitKillFeed", () => {
  it("gates scripted/bot victims in operations and tutorial PvE, keeping humans", () => {
    const human = label({ name: "MuMu123_1", scripted: false });
    const scripted = label({ name: "Montana", shipName: "Montana", scripted: true });
    const bot = label({ name: ":Z-35:", shipName: "Z-35", scripted: false });
    expect(shouldEmitKillFeed(human, null, { operation: true })).toBe(true);
    expect(shouldEmitKillFeed(scripted, null, { operation: true })).toBe(false);
    expect(shouldEmitKillFeed(bot, { name: ":Z-35:", shipId: 100 }, { operation: true })).toBe(false);
    // Tutorial family: same gate even though the layout is two-team.
    expect(shouldEmitKillFeed(bot, { name: ":Z-35:", shipId: 100 }, { operation: false, tutorialPve: true })).toBe(false);
    expect(shouldEmitKillFeed(human, null, { operation: false, tutorialPve: true })).toBe(true);
    // Plain PvP/co-op: bots still show (human sink records include bot kills).
    expect(shouldEmitKillFeed(bot, { name: ":Z-35:", shipId: 100 }, { operation: false })).toBe(true);
    // Roster-less op wave: no roster entry/name → passes the operation gate.
    expect(shouldEmitKillFeed(label({ name: "Montana", shipName: "Montana" }), null, { operation: true })).toBe(true);
  });

  it("skips a victim label with no real identity (`?` ship or `#entityId` fallback)", () => {
    expect(killVictimHasIdentity(label({ shipName: "?" }), null)).toBe(false);
    expect(killVictimHasIdentity(label({ shipName: "?", name: "#1345420" }), null)).toBe(false);
    expect(killVictimHasIdentity(label({ name: "#1345420", shipName: "" }), null)).toBe(false);
    // A `#id` label that somehow has a roster entry + ship name is still valid.
    expect(
      killVictimHasIdentity(
        label({ name: "#1345420", shipName: "Montana" }),
        { name: "#1345420", shipId: 100 },
      ),
    ).toBe(true);
    expect(
      shouldEmitKillFeed(
        label({ name: "#1345420", shipName: "?" }),
        null,
        { operation: false },
      ),
    ).toBe(false);
  });
});

describe("attributeKillFeedSink", () => {
  it("resolves a negative-keyed AI killer, exposes the unified bot label and the ship from its row", () => {
    // Real WW2_OP1 shape: victim MuMu123_1 / 狮级 sunk by
    // IDS_OP_12_ENEMY_WAVE_ADD_5 (Z-35), killer field -3801112546.
    const pb = pbOf([
      player({
        accountId: 3020905244,
        name: "MuMu123_1",
        team: 0,
        shipId: 4180621264,
        alive: false,
        killerId: -3801112546,
      }),
      player({
        accountId: -3801112546,
        name: "IDS_OP_12_ENEMY_WAVE_ADD_5",
        team: 1,
        shipId: 3751687984,
        alive: false,
        killerId: null,
      }),
    ]);
    const attr = attributeKillFeedSink(
      label({ name: "MuMu123_1", shipName: "狮级", shipId: 4180621264, role: "ally" }),
      null,
      pb,
      opts(),
    );
    expect(attr.killerKnown).toBe(true);
    expect(attr.killerIsBot).toBe(true);
    expect(attr.killerName).toBe(BOT);
    expect(attr.killerShipName).toBe("Z-35");
    expect(attr.killerShipType).toBe("Destroyer");
    expect(attr.killerShipId).toBe(3751687984);
    expect(attr.killerRole).toBe("enemy");
    expect(attr.text).toBe("MuMu123_1");
    expect(attr.shipName).toBe("狮级");
    expect(JSON.stringify(attr)).not.toContain("IDS_");
    expect(JSON.stringify(attr)).not.toContain("?");
  });

  it("keeps a human killer's nickname unchanged", () => {
    const pb = pbOf([
      player({ accountId: 200, name: "Victim", team: 0, shipId: 100, alive: false, killerId: 201 }),
      player({ accountId: 201, name: "Stubberz", team: 1, shipId: 777, alive: true, killerId: null }),
    ]);
    const attr = attributeKillFeedSink(label({ name: "Victim", shipName: "Montana", shipId: 100 }), null, pb, opts());
    expect(attr.killerKnown).toBe(true);
    expect(attr.killerIsBot).toBe(false);
    expect(attr.killerName).toBe("Stubberz");
    expect(attr.killerShipName).toBe("Vermont");
    expect(attr.killerRole).toBe("enemy");
  });

  it("tie-breaks duplicate nicknames by hull + side + sunk (`:Cradock:` case)", () => {
    // team 1 :Cradock: (Navarra hull) sank; team 0 :Cradock: (other hull) is alive.
    const pb = pbOf([
      player({ accountId: -268559741, name: ":Cradock:", team: 1, shipId: 4186879408, alive: false, killerId: 7068883785, damage: 50000 }),
      player({ accountId: -268559730, name: ":Cradock:", team: 0, shipId: 4293867216, alive: true, killerId: null, damage: 900000 }),
      player({ accountId: 7068883785, name: "神楽坂柚咲", team: 0, shipId: 777, alive: true, killerId: null, damage: 1000 }),
    ]);
    const attr = attributeKillFeedSink(
      label({ name: ":Cradock:", shipName: "纳瓦拉", shipId: 4186879408, role: "enemy", scripted: false }),
      null,
      pb,
      opts(),
    );
    expect(attr.killerKnown).toBe(true);
    expect(attr.killerName).toBe("神楽坂柚咲");
    expect(attr.killerShipName).toBe("Vermont");
  });

  it("re-resolves a survivor row to an unused sunk same-hull teammate (Bermuda respawn case)", () => {
    const shared = 3247355152;
    const pb = pbOf([
      player({ accountId: 2026170832, name: "wz1115A130", team: 0, shipId: shared, alive: true, killerId: null, damage: 900000 }),
      player({ accountId: 3019954104, name: "0524", team: 0, shipId: shared, alive: false, killerId: -2956032629, damage: 800000 }),
      player({ accountId: -2956032629, name: "IDS_BER_BOT_1", team: 1, shipId: 3751687984, alive: false, killerId: null, damage: 1000 }),
    ]);
    const used = new Set<number>();
    const attr = attributeKillFeedSink(
      label({ name: "wz1115A130", shipName: "远征者", shipId: shared, role: "ally", type: "Battleship" }),
      null,
      pb,
      opts({ consumedVictimRows: used }),
    );
    expect(attr.killerKnown).toBe(true);
    expect(attr.killerIsBot).toBe(true);
    expect(attr.killerName).toBe(BOT);
    expect(attr.killerShipName).toBe("Z-35");
    expect(used.has(3019954104)).toBe(true);
    expect(used.has(2026170832)).toBe(false);
  });

  it("consumes distinct sunk rows for repeated sinks of one shared hull", () => {
    const hull = 4180000000;
    const pb = pbOf([
      player({ accountId: 11, name: ":WaveOne:", team: 1, shipId: hull, alive: false, killerId: 201, damage: 3000 }),
      player({ accountId: 12, name: ":WaveTwo:", team: 1, shipId: hull, alive: false, killerId: 202, damage: 2000 }),
      player({ accountId: 201, name: "KillerA", team: 0, shipId: 100, alive: true, killerId: null }),
      player({ accountId: 202, name: "KillerB", team: 0, shipId: 100, alive: true, killerId: null }),
    ]);
    const used = new Set<number>();
    const first = attributeKillFeedSink(
      label({ name: "Montana", shipName: "Montana", shipId: hull, role: "enemy" }),
      null,
      pb,
      opts({ operation: true, consumedVictimRows: used }),
    );
    const second = attributeKillFeedSink(
      label({ entityId: 12, name: "Montana", shipName: "Montana", shipId: hull, role: "enemy" }),
      null,
      pb,
      opts({ operation: true, consumedVictimRows: used }),
    );
    expect(first.killerName).toBe("KillerA");
    expect(second.killerName).toBe("KillerB");
  });

  it("falls back to the roster entry for a killer row with a null shipId", () => {
    const pb = pbOf([
      player({ accountId: 200, name: "Victim", team: 0, shipId: 100, alive: false, killerId: 201 }),
      player({ accountId: 201, name: "Alice", team: 1, shipId: null, alive: true, killerId: null }),
    ]);
    const attr = attributeKillFeedSink(
      label({}),
      null,
      pb,
      opts({ roster: [{ name: "Alice", shipId: 777 }] }),
    );
    expect(attr.killerKnown).toBe(true);
    expect(attr.killerName).toBe("Alice");
    expect(attr.killerShipName).toBe("Vermont");
    expect(attr.killerShipId).toBe(777);
  });

  it("returns a victim-only attribution when no killer exists (no BR / killer=0 / missing row)", () => {
    const victimOnly = attributeKillFeedSink(
      label({ name: "MuMu123_1", shipName: "狮级", shipId: 4180621264, role: "ally" }),
      null,
      null,
      opts(),
    );
    expect(victimOnly.killerKnown).toBe(false);
    expect(victimOnly.killerIsBot).toBe(false);
    expect(victimOnly.killerName).toBeNull();
    expect(victimOnly.killerShipName).toBe("");
    expect(victimOnly.killerRole).toBe("enemy");
    expect(victimOnly.text).toBe("MuMu123_1");
    expect(victimOnly.shipName).toBe("狮级");
    expect(JSON.stringify(victimOnly)).not.toContain("?");

    // A sunk row whose killer field is 0 (scripted/objective sink).
    const pb = pbOf([
      player({ accountId: 500, name: "鳣", team: 1, shipId: 4074714832, alive: false, killerId: null }),
    ]);
    const zero = attributeKillFeedSink(
      label({ name: "鳣", shipName: "鳣", shipId: 4074714832, role: "enemy" }),
      null,
      pb,
      opts({ operation: true }),
    );
    expect(zero.killerKnown).toBe(false);
    expect(zero.killerName).toBeNull();
    expect(zero.killerShipName).toBe("");

    // killerId points at no row at all.
    const pbMissing = pbOf([
      player({ accountId: 501, name: "Ghosted", team: 0, shipId: 100, alive: false, killerId: 99999 }),
    ]);
    const missing = attributeKillFeedSink(label({ name: "Ghosted", shipName: "Montana", shipId: 100 }), null, pbMissing, opts());
    expect(missing.killerKnown).toBe(false);
    expect(missing.killerName).toBeNull();
  });

  it("a known AI killer with no resolvable ship still shows the unified bot label (never `?`)", () => {
    const pb = pbOf([
      player({ accountId: 200, name: "Victim", team: 0, shipId: 100, alive: false, killerId: -7 }),
      player({ accountId: -7, name: ":Unknown:", team: 1, shipId: 999999, alive: false, killerId: null }),
    ]);
    const attr = attributeKillFeedSink(label({ name: "Victim", shipName: "Montana", shipId: 100 }), null, pb, opts());
    expect(attr.killerKnown).toBe(true);
    expect(attr.killerIsBot).toBe(true);
    expect(attr.killerName).toBe(BOT);
    expect(attr.killerShipName).toBe("");
    expect(JSON.stringify(attr)).not.toContain("?");
    expect(JSON.stringify(attr)).not.toContain(":Unknown:");
  });

  it("keeps AI victim text blank and resolves scripted victims through their raw roster key", () => {
    const pb = pbOf([
      player({ accountId: -55, name: "IDS_OP_15_DUMMY_01", team: 1, shipId: 100, alive: false, killerId: 201 }),
      player({ accountId: 201, name: "Killer", team: 0, shipId: 777, alive: true, killerId: null }),
    ]);
    const attr = attributeKillFeedSink(
      label({ name: "Montana", shipName: "Montana", shipId: 100, role: "enemy", scripted: true }),
      { name: "IDS_OP_15_DUMMY_01", shipId: 100 },
      pb,
      opts({ operation: true }),
    );
    expect(attr.text).toBe("");
    expect(attr.killerKnown).toBe(true);
    expect(attr.killerName).toBe("Killer");
    expect(JSON.stringify(attr)).not.toContain("IDS_");
  });
});
