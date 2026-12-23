/** Tests for the per-battle sunk tracker (utils/sunkTracker.ts): row
 *  indices from the Rust sink solver resolve into names against the
 *  caller's believed alive order; anything unexplainable degrades the
 *  side for the rest of the battle — never a guess. */
import { describe, expect, it } from "vitest";

import { BATTLE_20261223, arenaVehicles, sunkBySide } from "@/overlay/tabOrderBattle20261223";
import { SunkTracker, telemetrySunkSets } from "@/utils/sunkTracker";

describe("SunkTracker", () => {
  it("resolves sink rows into names against the alive order", () => {
    const t = new SunkTracker();
    t.reset("battle-1");
    const order = () => ["alice", "bob", "carol"];
    t.applyAttribution({ ally: [1], enemy: [] }, order);
    expect(t.sunkNames("ally")).toEqual(new Set(["bob"]));
    expect(t.isSunk("ally", "bob")).toBe(true);
    expect(t.sunkNames("enemy")).toEqual(new Set());
  });

  it("resolves consecutive sinks against the shrinking alive order", () => {
    const t = new SunkTracker();
    t.reset("battle-1");
    let alive = ["alice", "bob", "carol"];
    const order = () => alive;
    t.applyAttribution({ ally: [2], enemy: [] }, order); // carol sinks
    alive = alive.filter((n) => n !== "carol");
    t.applyAttribution({ ally: [0], enemy: [] }, order); // alice sinks
    expect(t.sunkNames("ally")).toEqual(new Set(["alice", "carol"]));
  });

  it("degrades a side on an out-of-range row", () => {
    const t = new SunkTracker();
    t.reset("battle-1");
    t.applyAttribution({ ally: [5], enemy: [] }, () => ["alice"]);
    expect(t.sunkNames("ally")).toBeNull();
    // Degraded is final for the battle: later events cannot resurrect it.
    t.applyAttribution({ ally: [0], enemy: [] }, () => ["alice"]);
    expect(t.sunkNames("ally")).toBeNull();
  });

  it("degrades a side when the anchor's sunk count disagrees", () => {
    const t = new SunkTracker();
    t.reset("battle-1");
    t.applyAttribution({ ally: [0], enemy: [] }, () => ["alice", "bob"]);
    t.reconcile("ally", 2); // anchor says TWO sunk, the set has one
    expect(t.sunkNames("ally")).toBeNull();
  });

  it("stays exact while the counts agree", () => {
    const t = new SunkTracker();
    t.reset("battle-1");
    t.applyAttribution({ ally: [0], enemy: [] }, () => ["alice", "bob"]);
    t.reconcile("ally", 1);
    expect(t.sunkNames("ally")).toEqual(new Set(["alice"]));
  });

  it("an empty attribution (solver gave up) degrades on the next reconcile", () => {
    const t = new SunkTracker();
    t.reset("battle-1");
    // A sink happened (anchor will report 1 sunk) but the solver explained
    // nothing: the empty event keeps the set, the reconcile degrades.
    t.applyAttribution({ ally: [], enemy: [] }, () => ["alice", "bob"]);
    expect(t.sunkNames("ally")).toEqual(new Set());
    t.reconcile("ally", 1);
    expect(t.sunkNames("ally")).toBeNull();
  });

  it("a battle switch resets both sides to exact", () => {
    const t = new SunkTracker();
    t.reset("battle-1");
    t.applyAttribution({ ally: [9], enemy: [] }, () => ["alice"]);
    expect(t.sunkNames("ally")).toBeNull();
    t.reset("battle-2");
    expect(t.sunkNames("ally")).toEqual(new Set());
    expect(t.sunkNames("enemy")).toEqual(new Set());
  });

  it("an event before any reset (null battle) is tracked under the null battle", () => {
    const t = new SunkTracker();
    t.applyAttribution({ enemy: [0] }, () => ["eve"]);
    expect(t.sunkNames("enemy")).toEqual(new Set(["eve"]));
  });

  it("keeps the bot names the telemetry reports sunk — they hold Tab rows too", () => {
    // The 2026-12-23 battle (see overlay/tabOrderBattle20261223.ts): the
    // plugin's `players` map carries the `:Name:` bots, and every dead
    // bot is a trusted sunk member of its side — the old bot-less map
    // believed them alive all battle and the dead block sat wrong. The
    // only membership filter is the roster: a bot the arena file omits is
    // dropped like any stale name.
    const t = new SunkTracker();
    t.reset(BATTLE_20261223);
    const { ally, enemy } = sunkBySide();
    const roster = new Set(arenaVehicles().map((v) => v.name));
    t.applyNamedSunk({ ally, enemy }, roster);
    expect(t.sunkNames("ally")).toEqual(ally);
    expect(t.isSunk("ally", ":Kuznetsov:")).toBe(true);
    expect(t.isSunk("ally", ":Tegetthoff:")).toBe(true);
    expect(t.isSunk("enemy", ":Krabbe:")).toBe(true);
    expect(t.isSunk("ally", "[HOOD]langyo")).toBe(false);
    expect(t.isSunk("enemy", "Metropolitan_Symphony")).toBe(false);
    t.applyNamedSunk({ ally: new Set([":Ghost:", ":Kuznetsov:"]) }, roster);
    expect(t.sunkNames("ally")).toEqual(new Set([":Kuznetsov:"]));
  });
});

describe("telemetrySunkSets", () => {
  it("builds bot-inclusive sunk sets from a telemetry players map", () => {
    const sides = {
      allies: [{ name: "langyo" }, { name: ":Kuznetsov:" }, { name: "unmapped" }],
      enemies: [{ name: "enemy" }, { name: ":Fisher:" }],
    };
    const out = telemetrySunkSets(
      { langyo: true, ":Kuznetsov:": false, enemy: true, ":Fisher:": false },
      sides,
    );
    expect([...out.ally]).toEqual([":Kuznetsov:"]);
    expect([...out.enemy]).toEqual([":Fisher:"]);
    expect([...out.rosterNames].sort()).toEqual(
      [":Fisher:", ":Kuznetsov:", "enemy", "langyo", "unmapped"].sort(),
    );
    expect(out.rosterNames.has(":Kuznetsov:")).toBe(true);
    expect(out.rosterNames.has("unmapped")).toBe(true);
    expect(out.ally.has("unmapped")).toBe(false);
    const empty = telemetrySunkSets(null, sides);
    expect(empty.ally.size).toBe(0);
    expect(empty.enemy.size).toBe(0);
    expect(empty.rosterNames.size).toBe(0);
  });
});
