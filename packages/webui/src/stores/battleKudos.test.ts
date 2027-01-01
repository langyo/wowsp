/** battleKudos store: the arm → settle → judge orchestration behind the
 *  /live page's post-battle review card. Pins the pre-battle baseline (one
 *  lean career read per random/ranked battle and cluster, the pref / mode /
 *  identity / ended gates, the cluster re-arm), the reset semantics (next
 *  battle, late snapshot, session reset), the every-settled-battle parse and
 *  AI request, the loading / loading-failure states, and the judgment
 *  (baseline, AI tone, tips, both halves in either order, dismissal).
 *  The api module is mocked partially (buildSelfStats needs the real
 *  foldDamageStats); the account resolver and the query pipeline are
 *  stubbed so the store's exact requests are observable. */
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ArenaInfo,
  LocalBattle,
  LocalBattleLog,
  ReplayStream,
  ShipModeCareerRow,
  StaticMoment,
  StaticReport,
} from "@/api";
import { STATIC_REPORT_READ_TIMEOUT_MS } from "@/api/modules/decision";
import { loadMapBounds, loadMapMinimapImage } from "@/features/holographic/modelLoader";

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    api: {
      liveTempReplay: vi.fn(),
      readLiveReplaySnapshot: vi.fn(),
      readReplayPositions: vi.fn(),
      lookupPlayerShipModeStats: vi.fn(),
      readLocalShipBattles: vi.fn(),
      getExpectedPrTable: vi.fn(),
      decisionStaticReport: vi.fn(),
    },
  };
});

vi.mock("@/i18n/useLanguage", () => ({
  useLanguage: () => ({ dataLanguage: { value: "zh-CN" } }),
}));

vi.mock("@/composables/useRosterStats", () => ({
  fetchRosterAccount: vi.fn(),
}));

vi.mock("@/features/holographic/modelLoader", () => ({
  loadMapBounds: vi.fn(),
  loadMapMinimapImage: vi.fn(),
}));

const { enqueue } = vi.hoisted(() => ({
  enqueue: vi.fn((_message: unknown, run: () => Promise<unknown>) => run()),
}));

vi.mock("@/stores/statsQuery", () => ({
  useStatsQueryStore: () => ({ enqueue }),
}));

import { api } from "@/api";
import { fetchRosterAccount } from "@/composables/useRosterStats";
import { useCapabilitiesStore } from "@/stores/capabilities";
import { useLiveSelfStore } from "@/stores/liveSelf";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import { KUDOS_LOCAL_SCAN_ROUNDS, REVIEW_BASE_FALLBACK_MS, useBattleKudosStore } from "./battleKudos";

const lookupShipMode = vi.mocked(api.lookupPlayerShipModeStats);
const readLocalShip = vi.mocked(api.readLocalShipBattles);
const expectedTable = vi.mocked(api.getExpectedPrTable);
const readReplayPositions = vi.mocked(api.readReplayPositions);
const decisionStaticReport = vi.mocked(api.decisionStaticReport);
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
  wins: 110,
};

/** The same career at half the damage: distinguishes one attempt's answer
 *  from another's in the cluster re-arm cases. */
const OTHER_ROW: ShipModeCareerRow = { ...SHIP_ROW, damageCaused: 10_000_000 };

const BASELINE = {
  battles: 200,
  avgDamage: 100_000,
  avgFrags: 1.2,
  pr: 1650,
  origin: "career",
};

/** An empty local replay ledger: no same-mode same-ship history on disk. */
function emptyLocalLog(over: Partial<LocalBattleLog> = {}): LocalBattleLog {
  return { battles: [], scanned: 0, decoded: 0, cacheHits: 0, pending: 0, ...over };
}

/** One local replay row for the sailed ship's asymmetric battles. */
function localRow(over: Partial<LocalBattle> = {}): LocalBattle {
  return {
    timestamp: 1_700_000_000,
    dateTime: "20261120_120000",
    matchGroup: "pve",
    scenario: "asymm_3point_coop",
    eventType: "pve_asym",
    botCount: 0,
    scriptedUnitCount: 0,
    singleTeamRoster: false,
    shipId: SHIP,
    team: 0,
    won: true,
    damage: 80_000,
    frags: 2,
    survived: true,
    exp: 1200,
    ...over,
  };
}

/** One AI static report around the recorder's own row. */
function aiReport(opts: {
  wholeGame?: number | null;
  coverage?: number;
  moments?: StaticMoment[];
  fallbackFrom?: number;
  fireApplicable?: boolean;
} = {}): StaticReport {
  const coverage = opts.coverage ?? 1;
  const wholeGame = opts.wholeGame === undefined ? 0.5 : opts.wholeGame;
  return {
    replayPath: "finished.wowsreplay",
    replayId: "replay-id",
    mapName: null,
    gameMode: null,
    durationS: 900,
    losLoaded: false,
    modelSources: { fire: "pack", moveModel: "pack", torpedoModel: null },
    entityId: 1,
    ...(opts.fallbackFrom !== undefined ? { fallbackFrom: opts.fallbackFrom } : {}),
    roster: [
      {
        entityId: 1,
        shipId: SHIP,
        shipClass: "Battleship",
        fireApplicable: opts.fireApplicable ?? true,
        torpedoApplicable: true,
        name: "Amagi",
        playerName: "Me",
        teamId: 0,
        isRecorder: true,
        diedAt: null,
        coverage: {
          aliveFrom: 0,
          aliveTo: 900,
          samples: 225,
          gapSeconds: 900 * (1 - coverage),
          completeness: coverage,
          gapSegments: [],
        },
        whole:
          wholeGame == null
            ? null
            : {
                wholeGame,
                wholeFire: wholeGame,
                wholeMove: wholeGame,
                contribution: null,
                contributionShots: null,
                torpedo: null,
              },
        outcome: null,
      },
    ],
    timeline: [],
    moments: opts.moments ?? [],
  };
}

function moment(
  category: StaticMoment["category"],
  t: number,
  weight: number,
  extra: Partial<StaticMoment> = {},
): StaticMoment {
  return {
    t,
    category,
    weight,
    hpFrac: 0.7,
    speedKt: 25,
    enemiesObserved: 2,
    nearestEnemy: {
      entityId: 20,
      distM: 11_200,
      bearingRelRad: 0,
      inRange: true,
    },
    fired: category === "forcedShot",
    fireProb: category === "missedOpportunity" ? 0.7 : 0.2,
    moveSector: 2,
    advisedSector: 1,
    advisedProb: 0.6,
    inst: 0.4,
    fireAlignment: 0.5,
    moveAlignment: 0.5,
    confidence: 0.7,
    hpLostWindow: null,
    hpFracAfter: 0.6,
    ...extra,
  };
}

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

/** A settled replay stream whose BattleResults payload is absent (the parse
 *  still yields a model, with no final row to merge). */
function settledStreamWithoutResults(): ReplayStream {
  const stream = settledStream(0, 0) as unknown as Record<string, unknown>;
  delete stream.battleResults;
  return stream as unknown as ReplayStream;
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
const flush = async () => {
  await new Promise<void>((done) => setTimeout(done, 0));
  await new Promise<void>((done) => setTimeout(done, 0));
};

describe("battleKudos store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    lookupShipMode.mockReset();
    readLocalShip.mockReset();
    expectedTable.mockReset();
    readReplayPositions.mockReset();
    decisionStaticReport.mockReset();
    accountOf.mockReset();
    enqueue.mockClear();
    accountOf.mockResolvedValue({ accountId: 10, realm: "asia" });
    lookupShipMode.mockResolvedValue([SHIP_ROW]);
    readLocalShip.mockResolvedValue(emptyLocalLog());
    expectedTable.mockResolvedValue([]);
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    decisionStaticReport.mockResolvedValue(aiReport());
    useCapabilitiesStore().aiInference = true;
    useStatsPrefsStore().setKudosEnabled(true);
    useStatsPrefsStore().setPrEnabled(true);
    useStatsPrefsStore().setPrAlgo("winrate");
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
    expect(readLocalShip).not.toHaveBeenCalled();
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
      { shipId: SHIP, battles: 40, damageCaused: 4_400_000, frags: 60, wins: 22 },
    ]);
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "ranked" }, "asia", false);
    await flush();

    expect(lookupShipMode).toHaveBeenCalledWith(10, "asia", "ranked");
    expect(kudos.baseline).toEqual({
      battles: 40,
      avgDamage: 110_000,
      avgFrags: 1.5,
      pr: 1650,
      origin: "career",
    });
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

  it("asks for the cooperative career bucket of a co-op battle", async () => {
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "pve" }, "asia", false);
    await flush();

    expect(lookupShipMode).toHaveBeenCalledWith(10, "asia", "cooperative");
    // Co-op has no PR caliber — the averages stand alone, never a borrowed PR.
    expect(kudos.baseline).toEqual({ ...BASELINE, pr: null });
    expect(readLocalShip).not.toHaveBeenCalled();
  });

  it.each(["clan", "brawl"])(
    "models a %s battle from the same ship's local replay history instead of an upstream bucket",
    async (group) => {
      const kudos = useBattleKudosStore();
      kudos.arm({ ...ARENA, matchGroup: group }, "asia", false);
      await flush();

      expect(accountOf).toHaveBeenCalledTimes(1);
      expect(lookupShipMode).not.toHaveBeenCalled();
      expect(readLocalShip).toHaveBeenCalledWith(10, "asia", SHIP, 0, expect.any(Number));
      expect(kudos.baseline).toBeNull();
    },
  );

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
    expect(kudos.baseline).toEqual({ ...BASELINE, avgDamage: 50_000 });

    stale.resolve([SHIP_ROW]);
    await flush();

    expect(kudos.baseline).toEqual({ ...BASELINE, avgDamage: 50_000 });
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
    expect(kudos.baseline).toEqual({ ...BASELINE, avgDamage: 50_000 });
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
    expect(kudos.baseline).toEqual({ ...BASELINE, avgDamage: 50_000 });

    // The first battle's answer arrives last and must never land.
    // MUT:epoch-guard — without the `seq !== epoch` comparison it
    // overwrites the newer battle's baseline, and the assertion below
    // goes red.
    stale.resolve([SHIP_ROW]);
    await flush();

    expect(kudos.armedStamp).toBe("2026-12-25T16:10:00");
    expect(kudos.baseline).toEqual({ ...BASELINE, avgDamage: 50_000 });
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

  it("judges the settled battle and always includes the AI review", async () => {
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(kudos.verdict).toBeNull();
    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(decisionStaticReport).toHaveBeenCalledExactlyOnceWith("finished.wowsreplay", null);
    expect(kudos.aiStatus).toBe("ready");
    expect(kudos.aiUnavailable).toBeNull();
    expect(kudos.verdict).toEqual({
      tone: "praise",
      tier: "great",
      source: "baseline",
      highlights: [{ dim: "damage", value: 180_000, avg: 100_000, ratio: 1.8 }],
      achievements: [],
      damage: 180_000,
      frags: 2,
      sunk: false,
      settled: true,
    });
  });

  it("judges when the baseline lands after the settled parse", async () => {
    // MUT:baseline-watch-source — the feed is already final when the slow
    // lookup lands; without the baseline among the watch sources this
    // battle never upgrades to the baseline praise. The AI evidence still
    // yields a neutral report in the meantime.
    const pending = deferred<ShipModeCareerRow[]>();
    lookupShipMode.mockReturnValueOnce(pending.promise);
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(readReplayPositions).toHaveBeenCalledTimes(1);
    expect(useLiveSelfStore().phase).toBe("final");
    expect(kudos.verdict).toEqual({
      tone: "neutral",
      tier: "neutral",
      source: "default",
      highlights: [],
      achievements: [],
      damage: 180_000,
      frags: 2,
      sunk: false,
      settled: true,
    });

    pending.resolve([SHIP_ROW]);
    await flush();

    expect(kudos.verdict).toEqual({
      tone: "praise",
      tier: "great",
      source: "baseline",
      highlights: [{ dim: "damage", value: 180_000, avg: 100_000, ratio: 1.8 }],
      achievements: [],
      damage: 180_000,
      frags: 2,
      sunk: false,
      settled: true,
    });
  });

  it("shows the card loading face as soon as the replay settles", async () => {
    const pending = deferred<ReplayStream>();
    readReplayPositions.mockReturnValueOnce(pending.promise);
    const kudos = useBattleKudosStore();
    kudos.settle("loading.wowsreplay", ARENA);
    await flush();

    expect(kudos.settledPath).toBe("loading.wowsreplay");
    expect(kudos.verdict).toBeNull();
    expect(useLiveSelfStore().phase).not.toBe("final");

    pending.resolve(settledStream(90_000, 1));
    await flush();

    expect(kudos.verdict).not.toBeNull();
    expect(kudos.verdict?.tone).toBe("neutral");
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
    expect(decisionStaticReport).toHaveBeenCalledTimes(1);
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

  it("encourages a settled battle that did not clear the baseline", async () => {
    readReplayPositions.mockResolvedValue(settledStream(100_000, 1));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(kudos.settledPath).toBe("finished.wowsreplay");
    expect(kudos.verdict).toEqual({
      tone: "encourage",
      tier: "encourage",
      source: "baseline",
      highlights: [],
      achievements: [],
      damage: 100_000,
      frags: 1,
      sunk: false,
      settled: true,
    });
  });

  it("evaluates every settled replay even when no baseline exists", async () => {
    // MUT:settle-baseline-gate — a failed/absent baseline would previously
    // skip the parse and the card altogether. Every settled battle now
    // parses the self feed and asks the AI pass, then shows a review.
    lookupShipMode.mockResolvedValue([]);
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(readReplayPositions).toHaveBeenCalledTimes(1);
    expect(decisionStaticReport).toHaveBeenCalledTimes(1);
    expect(kudos.settledPath).toBe("finished.wowsreplay");
    expect(kudos.verdict).toEqual({
      tone: "neutral",
      tier: "neutral",
      source: "default",
      highlights: [],
      achievements: [],
      damage: 180_000,
      frags: 2,
      sunk: false,
      settled: true,
    });
  });

  it("keeps the neutral voice outside the baseline modes while exposing AI tip moments", async () => {
    decisionStaticReport.mockResolvedValue(
      aiReport({
        wholeGame: 0.78,
        coverage: 0.8,
        moments: [
          moment("weakWindow", 200, 1.2),
          moment("forcedShot", 300, 1.9),
          moment("missedOpportunity", 123, 2.2),
        ],
      }),
    );
    lookupShipMode.mockResolvedValue([]);
    readReplayPositions.mockResolvedValue(settledStream(90_000, 1));
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "pve" }, "asia", false);
    await flush();
    // Co-op reads its own career bucket; here it has no row, so the local
    // ledger is consulted too — with no history either, the review stays
    // neutral.
    expect(accountOf).toHaveBeenCalledTimes(1);
    expect(lookupShipMode).toHaveBeenCalledWith(10, "asia", "cooperative");
    expect(readLocalShip).toHaveBeenCalledTimes(1);

    kudos.settle("pve.wowsreplay", ARENA);
    await flush();

    // The AI score is informational only — it never promotes the tone.
    expect(kudos.verdict).toEqual({
      tone: "neutral",
      tier: "neutral",
      source: "default",
      highlights: [],
      achievements: [],
      damage: 90_000,
      frags: 1,
      sunk: false,
      settled: true,
    });
    expect(kudos.aiStatus).toBe("ready");
    expect(kudos.aiSummary?.tips.map((m) => m.category)).toEqual([
      "missedOpportunity",
      "weakWindow",
      "forcedShot",
    ]);
    expect(kudos.aiSummary?.wholeGame).toBe(0.78);
  });

  it("keeps a neutral report when the AI score is low and no baseline applies", async () => {
    decisionStaticReport.mockResolvedValue(aiReport({ wholeGame: 0.4 }));
    readReplayPositions.mockResolvedValue(settledStream(70_000, 0));
    const kudos = useBattleKudosStore();
    kudos.settle("pve.wowsreplay", { ...ARENA, matchGroup: "pve" });
    await flush();

    expect(kudos.verdict).toMatchObject({
      tone: "neutral",
      tier: "neutral",
      source: "default",
      damage: 70_000,
      frags: 0,
    });
  });

  it("keeps the base review when the AI request fails", async () => {
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    decisionStaticReport.mockRejectedValueOnce(new Error("backend down"));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(kudos.aiStatus).toBe("unavailable");
    expect(kudos.aiUnavailable).toBe("failed");
    expect(kudos.aiSummary).toBeNull();
    expect(kudos.verdict).toMatchObject({
      tone: "praise",
      tier: "great",
      source: "baseline",
    });
  });

  it("classifies a missing AI model pack", async () => {
    readReplayPositions.mockResolvedValue(settledStream(80_000, 1));
    decisionStaticReport.mockRejectedValueOnce(new Error("ai-models-missing: no pack"));
    const kudos = useBattleKudosStore();
    kudos.settle("pve.wowsreplay", { ...ARENA, matchGroup: "pve" });
    await flush();

    expect(kudos.aiStatus).toBe("unavailable");
    expect(kudos.aiUnavailable).toBe("model-missing");
    expect(kudos.verdict).toMatchObject({
      tone: "neutral",
      source: "default",
    });
  });

  it("shows the no-runtime state without calling AI on a portable build", async () => {
    useCapabilitiesStore().aiInference = false;
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(decisionStaticReport).not.toHaveBeenCalled();
    expect(kudos.aiStatus).toBe("unavailable");
    expect(kudos.aiUnavailable).toBe("no-runtime");
    expect(kudos.verdict).toMatchObject({ tone: "praise", source: "baseline" });
  });

  it("treats a fallback-perspective report as no own AI data", async () => {
    decisionStaticReport.mockResolvedValue(aiReport({ wholeGame: 0.9, fallbackFrom: 7 }));
    readReplayPositions.mockResolvedValue(settledStream(50_000, 0));
    const kudos = useBattleKudosStore();
    kudos.settle("pve.wowsreplay", { ...ARENA, matchGroup: "pve" });
    await flush();

    expect(kudos.aiStatus).toBe("unavailable");
    expect(kudos.aiUnavailable).toBe("no-data");
    expect(kudos.aiSummary).toBeNull();
    expect(kudos.verdict).toMatchObject({ tone: "neutral", source: "default" });
  });

  it("marks an AI timeout as unavailable and lets a late answer upgrade in place", async () => {
    vi.useFakeTimers();
    try {
      readReplayPositions.mockResolvedValue(settledStream(100_000, 1));
      const pending = deferred<StaticReport>();
      decisionStaticReport.mockReturnValueOnce(pending.promise);
      const kudos = useBattleKudosStore();
      kudos.settle("slow.wowsreplay", ARENA);
      await vi.advanceTimersByTimeAsync(0);
      expect(kudos.aiStatus).toBe("loading");
      expect(kudos.aiSummary).toBeNull();

      await vi.advanceTimersByTimeAsync(STATIC_REPORT_READ_TIMEOUT_MS);
      expect(kudos.aiStatus).toBe("unavailable");
      expect(kudos.aiUnavailable).toBe("failed");

      pending.resolve(aiReport({ wholeGame: 0.8 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(kudos.aiStatus).toBe("ready");
      expect(kudos.aiSummary?.wholeGame).toBe(0.8);
      // The AI score is informational: it lands in the summary but never
      // picks the tone.
      expect(kudos.verdict).toMatchObject({ tone: "neutral", tier: "neutral", source: "default" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores an AI answer that lands after the card moved on", async () => {
    const pending = deferred<StaticReport>();
    decisionStaticReport.mockReturnValueOnce(pending.promise);
    readReplayPositions.mockResolvedValue(settledStream(100_000, 1));
    const kudos = useBattleKudosStore();
    kudos.settle("old.wowsreplay", ARENA);
    await flush();

    kudos.arm({ ...ARENA, dateTime: "2026-12-25T16:10:00" }, "asia", false);
    pending.resolve(aiReport({ wholeGame: 0.9 }));
    await flush();

    expect(kudos.settledPath).toBeNull();
    expect(kudos.aiStatus).toBe("idle");
    expect(kudos.aiSummary).toBeNull();
    expect(kudos.verdict).toBeNull();
  });

  it("asks the feed and AI for nothing while the pref is off", async () => {
    // MUT:settle-pref-gate — the card is hidden and its lookups are stopped
    // while the pref is off; a settle that still parses or asks the AI pass
    // spends the work for nothing, and both call counts below leave zero.
    useStatsPrefsStore().setKudosEnabled(false);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    readReplayPositions.mockResolvedValue(settledStream(180_000, 2));

    kudos.settle("finished.wowsreplay", ARENA);
    await flush();

    expect(readReplayPositions).not.toHaveBeenCalled();
    expect(decisionStaticReport).not.toHaveBeenCalled();
    expect(kudos.verdict).toBeNull();
    // The prefs blob is module-level state across store instances; clearing
    // this settled path keeps the old store's pref watcher from starting a
    // deferred review when the NEXT test re-enables the pref.
    kudos.reset();
  });

  it("starts the deferred review when the pref is switched back on after settle", async () => {
    const prefs = useStatsPrefsStore();
    prefs.setKudosEnabled(false);
    readReplayPositions.mockResolvedValue(settledStream(100_000, 1));
    decisionStaticReport.mockResolvedValue(aiReport({ wholeGame: 0.7 }));
    const kudos = useBattleKudosStore();
    kudos.settle("deferred.wowsreplay", ARENA);
    await flush();

    expect(kudos.settledPath).toBe("deferred.wowsreplay");
    expect(readReplayPositions).not.toHaveBeenCalled();
    expect(decisionStaticReport).not.toHaveBeenCalled();

    prefs.setKudosEnabled(true);
    await flush();

    expect(readReplayPositions).toHaveBeenCalledTimes(1);
    expect(decisionStaticReport).toHaveBeenCalledTimes(1);
    // No baseline was armed for this battle, so the review is the neutral
    // default voice — the AI score never picks the tone.
    expect(kudos.verdict).toMatchObject({
      tone: "neutral",
      tier: "neutral",
      source: "default",
      damage: 100_000,
      frags: 1,
    });
  });

  it("reviews a decoded stream without BattleResults instead of staying in loading", async () => {
    readReplayPositions.mockResolvedValue(settledStreamWithoutResults());
    decisionStaticReport.mockResolvedValue(aiReport({ wholeGame: 0.5 }));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();
    kudos.settle("no-results.wowsreplay", ARENA);
    await flush();

    expect(kudos.verdict).not.toBeNull();
    expect(kudos.verdict).toMatchObject({
      tone: "neutral",
      tier: "neutral",
      source: "default",
      settled: false,
    });
    expect(kudos.verdict?.statsAvailable).toBeUndefined();
  });

  it("ends loading with a no-figures fallback after both replay parse attempts fail", async () => {
    vi.useFakeTimers();
    try {
      readReplayPositions.mockRejectedValue(new Error("corrupt replay"));
      decisionStaticReport.mockResolvedValue(aiReport({ wholeGame: 0.5 }));
      const kudos = useBattleKudosStore();
      kudos.settle("broken.wowsreplay", ARENA);
      await vi.advanceTimersByTimeAsync(0);
      expect(kudos.verdict).toBeNull();

      // liveSelf retries once after 2.5 s; its second failure sets self.error.
      await vi.advanceTimersByTimeAsync(2500);
      expect(kudos.verdict).not.toBeNull();
      expect(kudos.verdict).toMatchObject({
        tone: "neutral",
        tier: "neutral",
        source: "default",
        settled: false,
        statsAvailable: false,
        damage: 0,
        frags: 0,
      });
      kudos.reset();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a silent loading face at the base watchdog and upgrades when evidence arrives", async () => {
    vi.useFakeTimers();
    try {
      const replay = deferred<ReplayStream>();
      const ai = deferred<StaticReport>();
      readReplayPositions.mockReturnValueOnce(replay.promise);
      decisionStaticReport.mockReturnValueOnce(ai.promise);
      const kudos = useBattleKudosStore();
      kudos.settle("slow.wowsreplay", ARENA);
      await vi.advanceTimersByTimeAsync(REVIEW_BASE_FALLBACK_MS);

      expect(kudos.verdict).toMatchObject({
        tone: "neutral",
        tier: "neutral",
        source: "default",
        statsAvailable: false,
        settled: false,
        damage: 0,
        frags: 0,
      });
      expect(kudos.aiStatus).toBe("loading");

      replay.resolve(settledStream(120_000, 2));
      await vi.advanceTimersByTimeAsync(0);
      expect(kudos.verdict).toMatchObject({
        tone: "neutral",
        source: "default",
        settled: true,
        damage: 120_000,
        frags: 2,
      });
      expect(kudos.verdict?.statsAvailable).toBeUndefined();

      ai.resolve(aiReport({ wholeGame: 0.9, coverage: 1 }));
      await vi.advanceTimersByTimeAsync(0);
      // The late AI evidence lands in the summary for display, but the
      // verdict stays the neutral default (no baseline was armed).
      expect(kudos.verdict).toMatchObject({ tone: "neutral", tier: "neutral", source: "default" });
      kudos.reset();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores an older AI response after the same card settles a new replay", async () => {
    const firstAi = deferred<StaticReport>();
    const secondAi = deferred<StaticReport>();
    decisionStaticReport.mockReturnValueOnce(firstAi.promise).mockReturnValueOnce(secondAi.promise);
    readReplayPositions.mockResolvedValue(settledStream(90_000, 1));
    const kudos = useBattleKudosStore();
    kudos.settle("first.wowsreplay", ARENA);
    await flush();
    kudos.settle("second.wowsreplay", ARENA);
    await flush();

    firstAi.resolve(aiReport({ wholeGame: 0.9, coverage: 1 }));
    await flush();
    expect(kudos.aiStatus).toBe("loading");
    expect(kudos.aiSummary).toBeNull();
    expect(kudos.verdict).toMatchObject({ tone: "neutral", source: "default" });

    secondAi.resolve(aiReport({ wholeGame: 0.6, coverage: 1 }));
    await flush();
    expect(kudos.aiSummary?.wholeGame).toBe(0.6);
    // The AI evidence is display-only: it never flips the neutral voice.
    expect(kudos.verdict).toMatchObject({ tone: "neutral", tier: "neutral", source: "default" });
  });

  it("does not reuse the previous battle's model when the settle arena has no dateTime", async () => {
    const kudos = useBattleKudosStore();
    kudos.settle("first.wowsreplay", ARENA);
    await flush();
    expect(kudos.verdict).toMatchObject({
      damage: 180_000,
      frags: 2,
      settled: true,
    });

    vi.useFakeTimers();
    try {
      readReplayPositions.mockRejectedValue(new Error("corrupt replay"));
      const rosterWithoutStamp = { ...ARENA, dateTime: undefined } as unknown as ArenaInfo;
      kudos.settle("second.wowsreplay", rosterWithoutStamp);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2500);
      expect(kudos.verdict).toMatchObject({
        tone: "neutral",
        tier: "neutral",
        source: "default",
        settled: false,
        statsAvailable: false,
        damage: 0,
        frags: 0,
      });
      expect(kudos.verdict?.damage).not.toBe(180_000);
      kudos.reset();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reuse the previous battle's model when a new replay settles without a roster", async () => {
    const kudos = useBattleKudosStore();
    kudos.settle("first.wowsreplay", ARENA);
    await flush();
    expect(kudos.verdict).toMatchObject({
      damage: 180_000,
      frags: 2,
      settled: true,
    });

    vi.useFakeTimers();
    try {
      readReplayPositions.mockRejectedValue(new Error("corrupt replay"));
      kudos.settle("second.wowsreplay", null);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2500);
      expect(kudos.verdict).not.toBeNull();
      expect(kudos.verdict).toMatchObject({
        tone: "neutral",
        tier: "neutral",
        source: "default",
        settled: false,
        statsAvailable: false,
        damage: 0,
        frags: 0,
      });
      expect(kudos.verdict?.damage).not.toBe(180_000);
      kudos.reset();
    } finally {
      vi.useRealTimers();
    }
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
    expect(kudos.verdict).toMatchObject({
      tone: "praise",
      tier: "great",
      source: "baseline",
      damage: 180_000,
      frags: 2,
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
    expect(kudos.aiStatus).toBe("idle");
    expect(kudos.aiSummary).toBeNull();
    expect(kudos.aiUnavailable).toBeNull();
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
  it("builds asymmetric history from the same ship's local replays and praises 176k", async () => {
    const asymmetric = {
      ...ARENA,
      dateTime: "2026-12-25T15:30:00",
      matchGroup: "pve",
      scenario: "asymm_3point_coop",
      eventType: "pve_asym",
    } as ArenaInfo;
    const rows: LocalBattle[] = [
      ...Array.from({ length: 10 }, (_, i) =>
        localRow({ timestamp: 1_700_000_000 + i, dateTime: `202611${10 + i}_120000` }),
      ),
      localRow({ shipId: 1 }),
      localRow({ matchGroup: "pvp", scenario: "domination", eventType: "pvp" }),
      // The current battle's own row (its replay row appears after settlement).
      localRow({ dateTime: "20261225_153000", damage: 176_314, frags: 7 }),
    ];
    readLocalShip.mockResolvedValueOnce(emptyLocalLog({ battles: rows, decoded: rows.length }));
    readReplayPositions.mockResolvedValue(settledStream(176_314, 7));
    const kudos = useBattleKudosStore();
    kudos.arm(asymmetric, "asia", false);
    await flush();

    expect(lookupShipMode).not.toHaveBeenCalled();
    expect(readLocalShip).toHaveBeenCalledWith(10, "asia", SHIP, 0, expect.any(Number));
    expect(kudos.baseline).toEqual({
      battles: 10,
      avgDamage: 80_000,
      avgFrags: 2,
      pr: null,
      origin: "local",
    });

    kudos.settle("asym.wowsreplay", asymmetric);
    await flush();
    expect(kudos.verdict).toMatchObject({
      tone: "praise",
      tier: "stellar",
      source: "baseline",
      damage: 176_314,
      frags: 7,
    });
  });

  it("follows pending local decode rounds until the same-mode history is complete", async () => {
    const brawlRows = Array.from({ length: 10 }, (_, i) =>
      localRow({
        timestamp: 1_700_000_000 + i,
        dateTime: `202611${10 + i}_120000`,
        matchGroup: "brawl",
        scenario: null,
        eventType: null,
      }),
    );
    readLocalShip
      .mockResolvedValueOnce(emptyLocalLog({ battles: brawlRows.slice(0, 5), pending: 1 }))
      .mockResolvedValueOnce(emptyLocalLog({ battles: brawlRows, pending: 0 }));
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "brawl" }, "asia", false);
    await flush();

    expect(readLocalShip).toHaveBeenCalledTimes(2);
    expect(kudos.baseline).toEqual({
      battles: 10,
      avgDamage: 80_000,
      avgFrags: 2,
      pr: null,
      origin: "local",
    });
  });

  it("computes historical PR from career wins under the expected algorithm", async () => {
    useStatsPrefsStore().setPrAlgo("expected");
    expectedTable.mockResolvedValueOnce([
      { shipId: SHIP, avgDamage: 80_000, avgFrags: 1, winrate: 50 },
    ]);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(expectedTable).toHaveBeenCalledTimes(1);
    expect(kudos.baseline).toEqual({ ...BASELINE, pr: 1558 });
  });

  it("never fabricates expected-value PR for ranked (no PR caliber there)", async () => {
    useStatsPrefsStore().setPrAlgo("expected");
    lookupShipMode.mockResolvedValue([
      { shipId: SHIP, battles: 40, damageCaused: 4_400_000, frags: 60, wins: 22 },
    ]);
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "ranked" }, "asia", false);
    await flush();

    expect(expectedTable).not.toHaveBeenCalled();
    expect(kudos.baseline).toEqual({
      battles: 40,
      avgDamage: 110_000,
      avgFrags: 1.5,
      pr: null,
      origin: "career",
    });
  });

  it("falls back to local history when the career lookup fails", async () => {
    lookupShipMode.mockRejectedValueOnce(new Error("wg down"));
    const pvpRows = Array.from({ length: 10 }, (_, i) =>
      localRow({
        timestamp: 1_700_000_000 + i,
        dateTime: `202611${10 + i}_120000`,
        matchGroup: "pvp",
        scenario: "domination",
        eventType: null,
      }),
    );
    readLocalShip.mockResolvedValueOnce(emptyLocalLog({ battles: pvpRows }));
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(kudos.baseline).toEqual({
      battles: 10,
      avgDamage: 80_000,
      avgFrags: 2,
      pr: null,
      origin: "local",
    });
  });

  it("gives practice spaces no baseline and a neutral review", async () => {
    readReplayPositions.mockResolvedValue(settledStream(50_000, 0));
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "training" }, "asia", false);
    await flush();

    expect(accountOf).not.toHaveBeenCalled();
    expect(lookupShipMode).not.toHaveBeenCalled();
    expect(readLocalShip).not.toHaveBeenCalled();

    kudos.settle("training.wowsreplay", { ...ARENA, matchGroup: "training" });
    await flush();
    expect(kudos.verdict).toMatchObject({ tone: "neutral", tier: "neutral", source: "default" });
  });

  it("never fabricates co-op PR under the expected algorithm either", async () => {
    useStatsPrefsStore().setPrAlgo("expected");
    lookupShipMode.mockResolvedValue([{ ...SHIP_ROW }]);
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "pve" }, "asia", false);
    await flush();

    expect(expectedTable).not.toHaveBeenCalled();
    expect(kudos.baseline).toEqual({ ...BASELINE, pr: null });
  });

  it("freezes the local-history window at the arm-time second", async () => {
    // MUT:arm-window — the account resolve may settle long after the arm;
    // a Date.now() taken inside the scan would let replays written between
    // arm and the scan (the settled battle itself!) into the window.
    vi.useFakeTimers();
    try {
      const accountGate = deferred<{ accountId: number; realm: string }>();
      accountOf.mockReturnValueOnce(accountGate.promise);
      const kudos = useBattleKudosStore();
      const armSec = Math.floor(Date.now() / 1000);
      kudos.arm({ ...ARENA, matchGroup: "brawl" }, "asia", false);

      // Time passes while the account resolves (the battle settles, its
      // replay lands) — the window must stay pinned to the arm second.
      await vi.advanceTimersByTimeAsync(120_000);
      accountGate.resolve({ accountId: 10, realm: "asia" });
      await vi.advanceTimersByTimeAsync(0);

      expect(readLocalShip).toHaveBeenCalledWith(10, "asia", SHIP, 0, armSec);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops following pending local decode rounds after the capped count", async () => {
    // MUT:rounds-cap — 1 initial call + KUDOS_LOCAL_SCAN_ROUNDS follow-ups;
    // a wedged decode pool must never spin an unbounded request loop, and
    // whatever decoded by then still builds the baseline.
    const brawlRows = Array.from({ length: 10 }, (_, i) =>
      localRow({
        timestamp: 1_700_000_000 + i,
        dateTime: `202611${10 + i}_120000`,
        matchGroup: "brawl",
        scenario: null,
        eventType: null,
      }),
    );
    readLocalShip
      .mockResolvedValueOnce(emptyLocalLog({ battles: [], pending: 1 }))
      .mockResolvedValueOnce(emptyLocalLog({ battles: [], pending: 1 }))
      .mockResolvedValueOnce(emptyLocalLog({ battles: [], pending: 1 }))
      .mockResolvedValueOnce(
        emptyLocalLog({ battles: brawlRows.slice(0, 10), pending: 1 }),
      );
    const kudos = useBattleKudosStore();
    kudos.arm({ ...ARENA, matchGroup: "brawl" }, "asia", false);
    await flush();

    expect(readLocalShip).toHaveBeenCalledTimes(1 + KUDOS_LOCAL_SCAN_ROUNDS);
    expect(kudos.baseline).toEqual({
      battles: 10,
      avgDamage: 80_000,
      avgFrags: 2,
      pr: null,
      origin: "local",
    });
  });

  it("skips the local scan when a same-mode career row exists but is too thin", async () => {
    lookupShipMode.mockResolvedValue([{ ...SHIP_ROW, battles: 5 }]);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(kudos.baseline).toBeNull();
    expect(readLocalShip).not.toHaveBeenCalled();
  });

  it("omits the historical PR reference while the rating display is disabled", async () => {
    useStatsPrefsStore().setPrEnabled(false);
    const kudos = useBattleKudosStore();
    kudos.arm(ARENA, "asia", false);
    await flush();

    expect(kudos.baseline).toEqual({
      battles: 200,
      avgDamage: 100_000,
      avgFrags: 1.2,
      pr: null,
      origin: "career",
    });
  });
});

describe("battleKudos tipPlots (situation maps)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // The watch hits the loaders whenever a track names a map; default
    // them to the empty-index fallback (bounds null, no art).
    vi.mocked(loadMapBounds).mockResolvedValue(new Map());
    vi.mocked(loadMapMinimapImage).mockResolvedValue(null as unknown as HTMLImageElement);
  });

  it("builds one plot per tip from the self feed's track slice", () => {
    const kudos = useBattleKudosStore();
    const self = useLiveSelfStore();
    self.track = {
      trajectories: [
        {
          entityId: 7,
          samples: [
            { time: 30, entityId: 7, vehicleId: 7, x: 100, y: 0, z: 200, yaw: 0 },
            { time: 100, entityId: 7, vehicleId: 7, x: 150, y: 0, z: 250, yaw: 0 },
          ],
        },
      ],
      arenaPlayers: [{ entityId: 7, teamId: 0, isSelf: true }],
      selfTeam: 0,
      recorderVehicleId: 7,
      mapName: "spaces/map_1",
    };
    kudos.aiStatus = "ready";
    kudos.aiSummary = {
      wholeGame: 0.7,
      wholeFire: 0.7,
      wholeMove: 0.7,
      coverage: 1,
      fireApplicable: true,
      tips: [
        {
          t: 100,
          category: "missedOpportunity",
          weight: 2,
          hpFrac: null,
          speedKt: null,
          enemiesObserved: 1,
          nearestEnemy: null,
          fired: false,
          fireProb: 0.7,
          moveSector: 2,
          advisedSector: 6,
          advisedProb: 0.6,
          inst: 0.3,
          fireAlignment: null,
          moveAlignment: 0.4,
          confidence: 0.7,
          hpLostWindow: null,
          hpFracAfter: null,
        },
      ],
      moreTips: 0,
    };
    const plots = kudos.tipPlots;
    expect(plots).toHaveLength(1);
    expect(plots![0].marker).toEqual({ x: 150, z: 250, yaw: 0 });
    expect(plots![0].tracks[0]!.side).toBe("self");
  });

  it("stays null while the AI pass has no tips", () => {
    const kudos = useBattleKudosStore();
    expect(kudos.tipPlots).toBeNull();
  });
});

describe("battleKudos map layer (bounds/art gating)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(loadMapBounds).mockReset();
    vi.mocked(loadMapMinimapImage).mockReset();
  });

  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((ok) => { resolve = ok; });
    return { promise, resolve };
  }

  const BOUNDS = { minX: 0, maxX: 1000, minZ: 0, maxZ: 1000 };
  function trackWith(mapName: string | null) {
    const self = useLiveSelfStore();
    self.track = {
      trajectories: [
        { entityId: 7, samples: [{ time: 100, entityId: 7, vehicleId: 7, x: 250, y: 0, z: 750, yaw: 0 }] },
      ],
      arenaPlayers: [{ entityId: 7, teamId: 0, isSelf: true }],
      selfTeam: 0,
      recorderVehicleId: 7,
      mapName,
    };
    return self;
  }
  function tipsOn() {
    const kudos = useBattleKudosStore();
    kudos.aiStatus = "ready";
    kudos.aiSummary = {
      wholeGame: 0.7, wholeFire: 0.7, wholeMove: 0.7, coverage: 1,
      fireApplicable: true,
      tips: [{
        t: 100, category: "missedOpportunity", weight: 2, hpFrac: null,
        speedKt: null, enemiesObserved: 1, nearestEnemy: null, fired: false,
        fireProb: 0.7, moveSector: 2, advisedSector: 6, advisedProb: 0.6,
        inst: 0.3, fireAlignment: null, moveAlignment: 0.4, confidence: 0.7,
        hpLostWindow: null, hpFracAfter: null,
      }],
      moreTips: 0,
    };
    return kudos;
  }

  it("exposes art only on a real-bounds viewport", async () => {
    vi.mocked(loadMapBounds).mockResolvedValueOnce(new Map([["map_15_2", BOUNDS]]));
    vi.mocked(loadMapMinimapImage).mockResolvedValueOnce({ src: "/m/15.webp" } as HTMLImageElement);
    trackWith("spaces/map_15_2");
    const kudos = tipsOn();
    await flush(); await flush();
    expect(kudos.mapArt).toBe("/m/15.webp");
    expect(kudos.tipPlots![0]!.cell).toBe("C3");

    // Bounds miss on the next map: the art resolves fine but MUST stay
    // hidden — a real map stretched over a fitted local box is wrong.
    vi.mocked(loadMapBounds).mockResolvedValueOnce(new Map());
    vi.mocked(loadMapMinimapImage).mockResolvedValueOnce({ src: "/m/22.webp" } as HTMLImageElement);
    trackWith("spaces/map_22");
    await flush(); await flush();
    expect(kudos.mapArt).toBeNull();
    expect(kudos.tipPlots![0]!.cell).toBeNull();
  });

  it("discards in-flight loads when the map name clears", async () => {
    vi.mocked(loadMapBounds).mockResolvedValueOnce(new Map([["map_15_2", BOUNDS]]));
    vi.mocked(loadMapMinimapImage).mockResolvedValueOnce({ src: "/m/15.webp" } as HTMLImageElement);
    trackWith("spaces/map_15_2");
    const kudos = tipsOn();
    await flush(); await flush();
    expect(kudos.tipPlots![0]!.cell).toBe("C3");

    // The NEXT map's loads are still in flight when its name clears:
    // the unconditional epoch bump must drop their late writes.
    const staleBounds = deferred<Map<string, { minX: number; maxX: number; minZ: number; maxZ: number }>>();
    const staleArt = deferred<HTMLImageElement>();
    vi.mocked(loadMapBounds).mockReturnValueOnce(staleBounds.promise);
    vi.mocked(loadMapMinimapImage).mockReturnValueOnce(staleArt.promise);
    trackWith("spaces/map_22");
    await flush();
    trackWith(null);
    await flush();
    staleBounds.resolve(new Map([["map_22", { minX: 0, maxX: 10, minZ: 0, maxZ: 10 }]]));
    staleArt.resolve({ src: "/m/stale.webp" } as HTMLImageElement);
    await flush(); await flush();
    expect(kudos.mapArt).toBeNull();
    expect(kudos.tipPlots![0]!.cell).toBeNull(); // stale bounds never land
  });

  it("falls back to the arena broadcast's mapName when the stream has none", async () => {
    // A client build whose 0x28 method id is not pinned leaves the stream
    // name null while the arena (the live map-name tag's source) reliably
    // names the map — the map layer must still load off that fallback.
    vi.mocked(loadMapBounds).mockResolvedValueOnce(new Map([["map_15_2", BOUNDS]]));
    vi.mocked(loadMapMinimapImage).mockResolvedValueOnce({ src: "/m/15.webp" } as HTMLImageElement);
    // setArena FIRST (the sync watch wipes the slice on a fresh stamp),
    // then the track slice with the null stream name.
    const self = useLiveSelfStore();
    self.setArena({ ...ARENA, mapName: "spaces/map_15_2" } as ArenaInfo);
    trackWith(null);
    const kudos = tipsOn();
    await flush(); await flush();
    expect(kudos.mapArt).toBe("/m/15.webp");
    expect(kudos.tipPlots![0]!.cell).toBe("C3");
  });

  it("drops the resolved map layer on reset", async () => {
    vi.mocked(loadMapBounds).mockResolvedValueOnce(new Map([["map_15_2", BOUNDS]]));
    vi.mocked(loadMapMinimapImage).mockResolvedValueOnce({ src: "/m/15.webp" } as HTMLImageElement);
    trackWith("spaces/map_15_2");
    const kudos = tipsOn();
    await flush(); await flush();
    expect(kudos.mapArt).toBe("/m/15.webp");
    expect(kudos.tipPlots![0]!.cell).toBe("C3");
    kudos.reset();
    await flush();
    // The reset clears the AI side too — bring the tips back so the plot
    // pipeline proves the map layer itself was dropped: a surviving bound
    // would still compute the grid cell, a surviving art URL would show.
    tipsOn();
    await flush(); await flush();
    expect(kudos.mapArt).toBeNull();
    expect(kudos.tipPlots![0]!.cell).toBeNull();
  });

  it("discards in-flight map loads after reset", async () => {
    vi.mocked(loadMapBounds).mockResolvedValueOnce(new Map([["map_15_2", BOUNDS]]));
    vi.mocked(loadMapMinimapImage).mockResolvedValueOnce({ src: "/m/15.webp" } as HTMLImageElement);
    trackWith("spaces/map_15_2");
    const kudos = tipsOn();
    await flush(); await flush();
    expect(kudos.tipPlots![0]!.cell).toBe("C3");

    // A next map's loads are still in flight when the card resets: the
    // epoch bump in reset() must drop their late writes (a surviving epoch
    // would let the stale bounds/art land, flipping both assertions).
    const staleBounds = deferred<Map<string, { minX: number; maxX: number; minZ: number; maxZ: number }>>();
    const staleArt = deferred<HTMLImageElement>();
    vi.mocked(loadMapBounds).mockReturnValueOnce(staleBounds.promise);
    vi.mocked(loadMapMinimapImage).mockReturnValueOnce(staleArt.promise);
    trackWith("spaces/map_22");
    await flush();
    kudos.reset();
    await flush();
    staleBounds.resolve(new Map([["map_22", BOUNDS]]));
    staleArt.resolve({ src: "/m/stale.webp" } as HTMLImageElement);
    await flush(); await flush();
    tipsOn();
    await flush(); await flush();
    expect(kudos.mapArt).toBeNull();
    expect(kudos.tipPlots![0]!.cell).toBeNull();
  });
});
