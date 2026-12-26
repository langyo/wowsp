/** battleKudos store: the arm → settle → judge orchestration behind the
 *  /live page's post-battle card. Pins the pre-battle baseline (one lean
 *  career read per battle and cluster, for the battle's own battle type,
 *  the pref / mode / identity / ended gates, the cluster re-arm), the
 *  reset semantics (next battle, late snapshot, session reset), what the
 *  settled replay asks of the self feed (the parse only while a card is
 *  possible) and the judgment (both halves in either order, once per
 *  settled replay, silent on an average battle, dismissal).
 *  The api module is mocked partially (buildSelfStats needs the real
 *  foldDamageStats); the account resolver and the query pipeline are
 *  stubbed so the store's exact requests are observable. */
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ArenaInfo, ReplayStream, ShipModeCareerRow } from "@/api";

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    api: {
      liveTempReplay: vi.fn(),
      readLiveReplaySnapshot: vi.fn(),
      readReplayPositions: vi.fn(),
      lookupPlayerShipModeStats: vi.fn(),
    },
  };
});

vi.mock("@/i18n/useLanguage", () => ({
  useLanguage: () => ({ dataLanguage: { value: "zh-CN" } }),
}));

vi.mock("@/composables/useRosterStats", () => ({
  fetchRosterAccount: vi.fn(),
}));

const { enqueue } = vi.hoisted(() => ({
  enqueue: vi.fn((_message: unknown, run: () => Promise<unknown>) => run()),
}));

vi.mock("@/stores/statsQuery", () => ({
  useStatsQueryStore: () => ({ enqueue }),
}));

import { api } from "@/api";
import { fetchRosterAccount } from "@/composables/useRosterStats";
import { useLiveSelfStore } from "@/stores/liveSelf";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import { useBattleKudosStore } from "./battleKudos";

const lookupShipMode = vi.mocked(api.lookupPlayerShipModeStats);
const readReplayPositions = vi.mocked(api.readReplayPositions);
const accountOf = vi.mocked(fetchRosterAccount);

const SHIP = 4180049440;

const ARENA = {
  dateTime: "2026-12-25T15:30:00",
  matchGroup: "pvp",
  vehicles: [
    { id: 10, name: "Me", relation: 0, shipId: SHIP },
    { id: 11, name: "Ally", relation: 1, shipId: 1 },
    { id: 20, name: "Enemy", relation: 2, shipId: 2 },
  ],
  raw: null,
} as ArenaInfo;

/** The random-battle career on the sailed ship: 200 battles, 100 000
 *  average damage, 1.2 average frags. */
const SHIP_ROW: ShipModeCareerRow = {
  shipId: SHIP,
  battles: 200,
  damageCaused: 20_000_000,
  frags: 240,
};

/** The same career at half the damage: distinguishes one attempt's answer
 *  from another's in the cluster re-arm cases. */
const OTHER_ROW: ShipModeCareerRow = { ...SHIP_ROW, damageCaused: 10_000_000 };

const BASELINE = { battles: 200, avgDamage: 100_000, avgFrags: 1.2 };

/** A BattleResults payload with the recorder's row: damage at the 15.2–15.9
 *  baseline index (426), frags at 32, the account id as its key. */
function resultsJson(damage: number, frags: number): string {
  const row: unknown[] = new Array(538).fill(0);
  row[1] = "Me";
  row[6] = 0;
  row[7] = SHIP;
  row[15] = 80_000;
  row[20] = 80_000;
  row[21] = true;
  row[32] = frags;
  row[426] = damage;
  return JSON.stringify({ playersPublicInfo: { "10": row }, accountDBID: 10 });
}

/** A settled replay stream: no ship entity (the early self path), the
 *  server damage stream present, the results payload merged. */
function settledStream(damage: number, frags: number): ReplayStream {
  return {
    trajectories: [],
    shotKills: [],
    damageStats: [{ time: 20, weapon: 1, category: 0, count: 6, total: 5123 }],
    achievements: [],
    arenaPlayers: [],
    battleResults: resultsJson(damage, frags),
  } as unknown as ReplayStream;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Let the store's await chain (account → pipeline → career row) and the
 *  Vue watchers run out. */
const flush = () => new Promise<void>((done) => setTimeout(done, 0));

describe("battleKudos store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    lookupShipMode.mockReset();
    readReplayPositions.mockReset();
    accountOf.mockReset();
    enqueue.mockClear();
    accountOf.mockResolvedValue({ accountId: 10, realm: "asia" });
    lookupShipMode.mockResolvedValue([SHIP_ROW]);
    useStatsPrefsStore().setKudosEnabled(true);
  });

  it("freezes the player's pre-battle baseline once per battle", async () => {
    // MUT:single-snapshot — the second arm call is the 3 s poll's re-read;
    // without the per-battle-and-cluster idempotence it would hit the
    // account lookup twice and the count below goes red.
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    kudos.arm({ ...ARENA }, "asia", false);
    await flush();

    expect(accountOf).toHaveBeenCalledTimes(1);
    expect(accountOf).toHaveBeenCalledWith("Me", "asia");
    expect(kudos.baseline).toEqual(BASELINE);
    expect(kudos.armedStamp).toBe(ARENA.dateTime);
  });

  it("runs one career read through the shared query pipeline, for the battle's own battle type", async () => {
    // MUT:lean-read — the baseline needs one battle type's counters and
    // nothing else: the full per-ship list command answers it at eight
    // upstream documents plus a racer, so a call to that one here fails
    // the spy this case reads.
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toEqual({
      kind: "ship-stats",
      accountId: 10,
      realm: "asia",
      ttlMs: 0,
    });
    expect(lookupShipMode).toHaveBeenCalledTimes(1);
    expect(lookupShipMode).toHaveBeenCalledWith(10, "asia", "pvp");
  });

  it("reads the career on the cluster the account resolved on", async () => {
    accountOf.mockResolvedValue({ accountId: 10, realm: "eu" });
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(lookupShipMode).toHaveBeenCalledWith(10, "eu", "pvp");
  });

  it("asks for the ranked career of a ranked battle", async () => {
    lookupShipMode.mockResolvedValue([
      { shipId: SHIP, battles: 40, damageCaused: 4_400_000, frags: 60 },
    ]);
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "ranked" }, "asia", false);
    await flush();

    expect(lookupShipMode).toHaveBeenCalledWith(10, "asia", "ranked");
    expect(kudos.baseline).toEqual({ battles: 40, avgDamage: 110_000, avgFrags: 1.5 });
  });

  it("yields no baseline with the pref off", async () => {
    useStatsPrefsStore().setKudosEnabled(false);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(accountOf).not.toHaveBeenCalled();
    expect(lookupShipMode).not.toHaveBeenCalled();
    expect(kudos.baseline).toBeNull();
  });

  it("arms nothing for a battle that already ended", async () => {
    // MUT:ended-gate — the lookups run only while the battle is live;
    // dropping the `ended` check sends them for a battle no settle will
    // follow.
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", true);
    await flush();

    expect(accountOf).not.toHaveBeenCalled();
    expect(kudos.armedStamp).toBe(ARENA.dateTime);
    expect(kudos.baseline).toBeNull();
  });

  it.each(["pve", "clan", "brawl"])("skips a %s battle: no career bucket to compare", async (group) => {
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: group }, "asia", false);
    await flush();

    expect(accountOf).not.toHaveBeenCalled();
  });

  it("re-arms once the cluster resolves", async () => {
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "", false);
    kudos.arm(ARENA, "", false);
    expect(accountOf).not.toHaveBeenCalled();

    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(accountOf).toHaveBeenCalledTimes(1);
    expect(kudos.baseline).toEqual(BASELINE);
  });

  it("re-arms when the cluster moves under the battle and drops the earlier attempt's answer", async () => {
    // MUT:cluster-rearm — the first attempt asked another cluster's view of
    // the name and its career read is still out when the cluster moves.
    // Without the epoch bump on re-arm its late answer lands last and the
    // baseline reads 100 000; without the re-arm itself the second cluster
    // is never asked and the lookup count stays at one.
    accountOf.mockImplementation(async (_name, realm) => ({ accountId: 10, realm }));
    const stale = deferred<ShipModeCareerRow[]>();
    lookupShipMode.mockReturnValueOnce(stale.promise);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "eu", false);
    await flush();
    expect(lookupShipMode).toHaveBeenCalledTimes(1);
    expect(lookupShipMode).toHaveBeenCalledWith(10, "eu", "pvp");

    lookupShipMode.mockResolvedValueOnce([OTHER_ROW]);
    kudos.arm(ARENA, "na", false);
    await flush();
    expect(accountOf).toHaveBeenLastCalledWith("Me", "na");
    expect(lookupShipMode).toHaveBeenCalledTimes(2);
    expect(lookupShipMode).toHaveBeenLastCalledWith(10, "na", "pvp");
    expect(kudos.baseline).toEqual({ battles: 200, avgDamage: 50_000, avgFrags: 1.2 });

    stale.resolve([SHIP_ROW]);
    await flush();

    expect(kudos.baseline).toEqual({ battles: 200, avgDamage: 50_000, avgFrags: 1.2 });
  });

  it("sends no career read for an attempt the cluster superseded", async () => {
    // MUT:stale-attempt — the first cluster's account answer arrives after
    // the re-arm; without the liveness check between the two lookups the
    // superseded attempt still sends its career read and the spy reads two
    // calls, the first one for the cluster the card left.
    const staleAccount = deferred<{ accountId: number; realm: string } | null>();
    accountOf.mockReturnValueOnce(staleAccount.promise);
    accountOf.mockResolvedValueOnce({ accountId: 10, realm: "na" });
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "eu", false);
    kudos.arm(ARENA, "na", false);
    await flush();
    expect(lookupShipMode).toHaveBeenCalledTimes(1);

    staleAccount.resolve({ accountId: 10, realm: "eu" });
    await flush();

    expect(lookupShipMode).toHaveBeenCalledTimes(1);
    expect(lookupShipMode).toHaveBeenCalledWith(10, "na", "pvp");
    expect(kudos.baseline).toEqual(BASELINE);
  });

  it("replaces a landed baseline when the cluster moves under the battle", async () => {
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "eu", false);
    await flush();
    expect(kudos.baseline).toEqual(BASELINE);

    lookupShipMode.mockResolvedValueOnce([OTHER_ROW]);
    kudos.arm(ARENA, "na", false);
    await flush();

    expect(accountOf).toHaveBeenCalledTimes(2);
    expect(kudos.baseline).toEqual({ battles: 200, avgDamage: 50_000, avgFrags: 1.2 });
  });

  it("keeps an unresolvable account off the card", async () => {
    accountOf.mockResolvedValue(null);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(lookupShipMode).not.toHaveBeenCalled();
    expect(kudos.baseline).toBeNull();
  });

  it("yields no baseline when the answer carries no row for the ship", async () => {
    lookupShipMode.mockResolvedValue([{ ...SHIP_ROW, shipId: 1 }]);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(kudos.baseline).toBeNull();
  });

  it("skips a roster without the local player's entry", async () => {
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, vehicles: ARENA.vehicles.slice(1) }, "asia", false);
    await flush();

    expect(accountOf).not.toHaveBeenCalled();
  });

  it("clears with the next battle's roster", async () => {
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    kudos.settle("first.wowsreplay", ARENA);
    expect(kudos.settledPath).toBe("first.wowsreplay");

    kudos.arm({ ...ARENA, dateTime: "2026-12-25T16:10:00" }, "asia", false);

    expect(kudos.settledPath).toBeNull();
    expect(kudos.verdict).toBeNull();
    expect(kudos.dismissed).toBe(false);
  });

  it("clears with a dropped roster", async () => {
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.arm(null, "asia", false);

    expect(kudos.armedStamp).toBeNull();
    expect(kudos.baseline).toBeNull();
  });

  it("drops a snapshot that lands after the battle changed", async () => {
    const stale = deferred<ShipModeCareerRow[]>();
    lookupShipMode.mockReturnValueOnce(stale.promise);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    expect(lookupShipMode).toHaveBeenCalledTimes(1);

    lookupShipMode.mockResolvedValueOnce([OTHER_ROW]);
    kudos.arm({ ...ARENA, dateTime: "2026-12-25T16:10:00" }, "asia", false);
    await flush();
    expect(kudos.baseline).toEqual({ battles: 200, avgDamage: 50_000, avgFrags: 1.2 });

    // The first battle's answer arrives last and must never land.
    // MUT:epoch-guard — without the `seq !== epoch` comparison it
    // overwrites the newer battle's baseline, and the assertion below
    // goes red.
    stale.resolve([SHIP_ROW]);
    await flush();

    expect(kudos.armedStamp).toBe("2026-12-25T16:10:00");
    expect(kudos.baseline).toEqual({ battles: 200, avgDamage: 50_000, avgFrags: 1.2 });
  });

  it("leaves the battle without a card when the career read fails", async () => {
    // MUT:lookup-catch — the rejection is swallowed by the catch the arm
    // path adds to its snapshot call; removing it turns this case into an
    // unhandled rejection and a failed run.
    lookupShipMode.mockRejectedValueOnce(new Error("wg down"));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(kudos.baseline).toBeNull();
  });

  it("judges the settled battle once its authoritative model is final", async () => {
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(kudos.verdict).toBeNull();
    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(kudos.verdict).toEqual({
      tier: "great",
      highlights: [{ dim: "damage", value: 180_000, avg: 100_000, ratio: 1.8 }],
      achievements: [],
    });
  });

  it("judges when the baseline lands after the settled parse", async () => {
    // MUT:baseline-watch-source — the feed is already final when the slow
    // lookup lands; without the baseline among the watch sources this
    // battle is never judged and the card never appears.
    const pending = deferred<ShipModeCareerRow[]>();
    lookupShipMode.mockReturnValueOnce(pending.promise);
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    // The lookup was in flight at settle, so the parse ran.
    expect(readReplayPositions).toHaveBeenCalledTimes(1);
    expect(useLiveSelfStore().phase).toBe("final");
    expect(kudos.verdict).toBeNull();

    pending.resolve([SHIP_ROW]);
    await flush();

    expect(kudos.verdict).toEqual({
      tier: "great",
      highlights: [{ dim: "damage", value: 180_000, avg: 100_000, ratio: 1.8 }],
      achievements: [],
    });
  });

  it("asks the self feed for the settled parse", async () => {
    readReplayPositions.mockResolvedValue(settledStream(100_000, 1));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.settle("finished.wowsreplay", ARENA);
    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(readReplayPositions).toHaveBeenCalledTimes(1);
    expect(readReplayPositions).toHaveBeenCalledWith("finished.wowsreplay");
    expect(useLiveSelfStore().phase).toBe("final");
  });

  it("hands the battle's current roster to the self feed before parsing", async () => {
    readReplayPositions.mockResolvedValue(settledStream(100_000, 1));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    const setArena = vi.spyOn(useLiveSelfStore(), "setArena");

    // The poll grew the roster past the battle-start snapshot.
    const fuller: ArenaInfo = {
      ...ARENA,
      vehicles: [...ARENA.vehicles, { id: 12, name: "Late", relation: 1, shipId: 3 }],
    } as ArenaInfo;
    kudos.settle("finished.wowsreplay", fuller);
    await flush();

    expect(setArena).toHaveBeenCalledTimes(1);
    expect(setArena).toHaveBeenCalledWith(fuller);
  });

  it("stays silent when nothing cleared the baseline", async () => {
    readReplayPositions.mockResolvedValue(settledStream(100_000, 1));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(kudos.settledPath).toBe("finished.wowsreplay");
    expect(kudos.verdict).toBeNull();
  });

  it("asks the feed for nothing when the battle has no baseline", async () => {
    // MUT:settle-baseline-gate — a battle whose baseline already failed can
    // yield no card; without the gate the roster tab decodes the whole
    // replay for nothing, and the call count below leaves zero.
    lookupShipMode.mockResolvedValue([]);
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(readReplayPositions).not.toHaveBeenCalled();
    expect(kudos.settledPath).toBe("finished.wowsreplay");
    expect(kudos.verdict).toBeNull();
  });

  it("asks the feed for nothing while the pref is off", async () => {
    // MUT:settle-pref-gate — the card is hidden and its lookups are stopped
    // while the pref is off; a settle that still parses decodes the replay
    // for nothing, and the call count below leaves zero.
    useStatsPrefsStore().setKudosEnabled(false);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));

    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(readReplayPositions).not.toHaveBeenCalled();
    expect(kudos.verdict).toBeNull();
  });

  it("dismiss latches until the next settled replay", async () => {
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    kudos.settle("first.wowsreplay", ARENA);
    await flush();

    kudos.dismiss();
    expect(kudos.dismissed).toBe(true);
    expect(kudos.verdict).toEqual({
      tier: "great",
      highlights: [{ dim: "damage", value: 180_000, avg: 100_000, ratio: 1.8 }],
      achievements: [],
    });

    kudos.settle("second.wowsreplay", ARENA);
    await flush();

    expect(kudos.dismissed).toBe(false);
  });

  it("ignores a parse that settles after the card moved to a newer battle", async () => {
    const pending = deferred<ReplayStream>();
    readReplayPositions.mockReturnValueOnce(pending.promise);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.settle("old.wowsreplay", ARENA);
    kudos.arm({ ...ARENA, dateTime: "2026-12-25T16:10:00" }, "asia", false);
    pending.resolve(settledStream(180_000, 2));
    await flush();

    expect(kudos.settledPath).toBeNull();
    expect(kudos.verdict).toBeNull();
  });

  it("reset clears everything", async () => {
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    kudos.settle("finished.wowsreplay", ARENA);
    await flush();
    kudos.dismiss();

    kudos.reset();

    expect(kudos.armedStamp).toBeNull();
    expect(kudos.baseline).toBeNull();
    expect(kudos.settledPath).toBeNull();
    expect(kudos.verdict).toBeNull();
    expect(kudos.dismissed).toBe(false);
  });

  it("re-arms after a reset for the same battle", async () => {
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    kudos.reset();

    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(accountOf).toHaveBeenCalledTimes(2);
    expect(kudos.baseline).toEqual(BASELINE);
  });
});
