/** The one-shot name-keyed roster lookup's contracts around the module
 *  statCache: entries it returns are COPIES (attaching per-ship lists to
 *  the shared cache objects used to leak a stale or empty list verdict
 *  into every future battle's live-panel cache hit, defeating the per
 *  battle re-attach), fully-warm calls still attach the ship lists (the
 *  post-battle dims watch re-runs warm), and the hidden-profile clan
 *  verdict settles onto the returned copies (they no longer receive the
 *  cache entry's in-place writeback). */
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

import { api, type ArenaInfo, type PlayerShipStats, type PlayerStats } from "@/api";
import { statsPrefsState } from "@/stores/statsPrefs";
import { fetchRosterAccount, fetchRosterStatsByNames, useRosterStats } from "./useRosterStats";

// The progress bus is a module-scope singleton wired ONCE per window — the
// transport-level registration only happens on the first useRosterStats
// call, so the fired handler is whatever the first wiring captured. Record
// it at the factory level (clearAllMocks keeps factory implementations).
const progressStream = vi.hoisted(() => ({
  handler: undefined as undefined | ((p: unknown) => void),
}));

vi.mock("@/api", () => ({
  api: {
    lookupPlayersStatsBatch: vi.fn(),
    lookupPlayerShipStats: vi.fn(),
    listenRosterStatsProgress: vi.fn((h: (p: unknown) => void) => {
      progressStream.handler = h;
      return () => {};
    }),
  },
}));
vi.mock("@/utils/clanWinrate", () => ({
  lookupClanWinrate: vi.fn(async () => 62),
}));

const { lookupClanWinrate } = await import("@/utils/clanWinrate");

function mockPlayer(overrides: Partial<PlayerStats> = {}): PlayerStats {
  return {
    accountId: 202_779_553_4,
    name: "tina_999_tian",
    battles: 100,
    winrate: 52,
    avgDamage: 60_000,
    pr: 1400,
    rankedBattles: 30,
    rankedWinrate: 55,
    rankedAvgDamage: 61_000,
    rankedPr: 1500,
    globalBattles: 130,
    globalWinrate: 53,
    globalAvgDamage: 60_200,
    globalPr: 1420,
    clanId: null,
    clanTag: null,
    realm: "asia",
    hidden: false,
    ...overrides,
  } as PlayerStats;
}

function mockShipList(): PlayerShipStats[] {
  return [
    {
      shipId: 4_185_386_512,
      name: "Yamato",
      battles: 40,
      wins: 22,
      damageCaused: 4_000_000,
      frags: 30,
      survivedBattles: 12,
      winrate: 55,
      avgDamage: 100_000,
      lastBattleTime: 1_700_000_000,
    },
  ];
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  // A ship-scoped column on, so the one-shot attaches the per-ship lists.
  statsPrefsState.value.overlayColumns = [{ scope: "ship", metric: "winrate" }];
  statsPrefsState.value.overlayBattleScope = "follow";
});

describe("fetchRosterStatsByNames cache isolation", () => {
  it("returns copies, attaches ship lists on warm re-runs, and keeps requests deduped", async () => {
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([mockPlayer()]);
    vi.mocked(api.lookupPlayerShipStats).mockResolvedValue(mockShipList());

    const first = await fetchRosterStatsByNames(["tina_999_tian"], "asia");
    // The caller gets the attached list — the aggregation has its data.
    expect(first.get("tina_999_tian")?.ships).toEqual(mockShipList());
    expect(api.lookupPlayersStatsBatch).toHaveBeenCalledTimes(1);
    expect(api.lookupPlayerShipStats).toHaveBeenCalledTimes(1);

    // The warm second call (the post-battle dims watch's re-run) answers a
    // DIFFERENT object — the shared cache entry is never handed out — and
    // still attaches the list from the session cache: no new RPCs, and the
    // ship-scoped columns keep their numbers instead of dashing.
    const second = await fetchRosterStatsByNames(["tina_999_tian"], "asia");
    const a = first.get("tina_999_tian");
    const b = second.get("tina_999_tian");
    expect(b).not.toBe(a);
    expect(b?.ships).toEqual(mockShipList());
    expect(api.lookupPlayersStatsBatch).toHaveBeenCalledTimes(1);
    expect(api.lookupPlayerShipStats).toHaveBeenCalledTimes(1);
  });

  it("settles the hidden-profile clan verdict onto the returned copies", async () => {
    // A fresh name — the module statCache carries the previous test's
    // entry for tina (hidden false), and a cache hit would answer that.
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([
      mockPlayer({ name: "ghost_rat", accountId: 1, hidden: true, clanId: 501, clanTag: "HOOD" }),
    ]);
    vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);

    const out = await fetchRosterStatsByNames(["ghost_rat"], "asia");
    // The verdict lands asynchronously on the COPY — hidden rows never
    // attach ships, and the stamp gate reads the settled clan winrate.
    await vi.waitFor(() => {
      expect(out.get("ghost_rat")?.clanWinrate).toBe(62);
    });
    expect(lookupClanWinrate).toHaveBeenCalledWith("asia", 501);
  });
});

describe("fetchRosterStatsByNames karma mapping", () => {
  it("lands the batch answer's karma (业力) on the roster rows, null stays null", async () => {
    // Global columns only — this test exercises the name phase.
    statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([
      mockPlayer({ name: "karma_probe", karma: 12 }),
      mockPlayer({ name: "karma_none", karma: null }),
    ]);

    const out = await fetchRosterStatsByNames(["karma_probe", "karma_none"], "asia");
    // The figure rides the same copy handed to the rows — the nickname
    // superscript (KarmaSup) reads it off RosterStat.
    expect(out.get("karma_probe")?.karma).toBe(12);
    // A missing figure (hidden profile / older answer) stays null so the
    // superscript renders nothing rather than a fake 0.
    expect(out.get("karma_none")?.karma).toBeNull();
  });
});

describe("fetchRosterStatsByNames roster account ids", () => {
  it("rides the roster ids per chunk and nulls a duplicated nickname's slot", async () => {
    // Global columns only — this test exercises the ids the batch carries.
    statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([
      mockPlayer({ name: "twin_flame", accountId: 11 }),
      mockPlayer({ name: "solo_sailor", accountId: 22 }),
    ]);
    vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
    // twin_flame sits in TWO roster rows (a duplicated nickname): the old
    // first-match find() handed BOTH rows account 11 — pinning a stranger's
    // row where the name path would have live-verified the answer. The
    // duplicated slot must null out while unique names keep their real ids
    // (and a walk-sourced id-less row stays unknown too).
    const vehicles = [
      { id: 11, name: "twin_flame", relation: 0, shipId: 1 },
      { id: 12, name: "twin_flame", relation: 1, shipId: 2 },
      { id: 22, name: "solo_sailor", relation: 2, shipId: 3 },
      { id: 0, name: "walked_in", relation: 2, shipId: 4 },
    ];

    const out = await fetchRosterStatsByNames(
      ["twin_flame", "solo_sailor", "walked_in"],
      "asia",
      undefined,
      vehicles,
    );

    // All misses fit one chunk (ROSTER_QUERY_CHUNK = 6), index-aligned.
    const batch = vi.mocked(api.lookupPlayersStatsBatch).mock.calls[0];
    expect(batch?.[0]).toEqual(["twin_flame", "solo_sailor", "walked_in"]);
    expect(batch?.[1]).toEqual([null, 22, null]);
    expect(out.get("solo_sailor")?.accountId).toBe(22);
  });

  it("keeps the name-only shape when the caller holds no roster", async () => {
    statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([
      mockPlayer({ name: "bare_name", accountId: 3 }),
    ]);
    vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);

    await fetchRosterStatsByNames(["bare_name"], "asia");

    // No roster → the request keeps its array-less shape (never an array
    // of nulls).
    expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls[0]?.[1]).toBeNull();
  });
});

describe("fetchRosterAccount", () => {
  it("answers from the warm cache with no request and no side lookup", async () => {
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([mockPlayer()]);
    vi.mocked(api.lookupPlayerShipStats).mockResolvedValue(mockShipList());
    await fetchRosterStatsByNames(["tina_999_tian"], "asia");
    vi.mocked(api.lookupPlayersStatsBatch).mockClear();
    vi.mocked(api.lookupPlayerShipStats).mockClear();
    vi.mocked(lookupClanWinrate).mockClear();

    const key = await fetchRosterAccount("tina_999_tian", "asia");

    expect(key).toEqual({ accountId: 202_779_553_4, realm: "asia" });
    expect(api.lookupPlayersStatsBatch).not.toHaveBeenCalled();
    expect(api.lookupPlayerShipStats).not.toHaveBeenCalled();
    expect(lookupClanWinrate).not.toHaveBeenCalled();
  });

  it("sends one single-name batch on a cold cache, warms it and attaches no ship list", async () => {
    // Ship-scoped columns are active (beforeEach): fetchRosterStatsByNames
    // would attach the per-ship list on this very answer.
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([mockPlayer()]);
    vi.mocked(api.lookupPlayerShipStats).mockClear();

    const key = await fetchRosterAccount("cold_probe", "asia");

    expect(key).toEqual({ accountId: 202_779_553_4, realm: "asia" });
    expect(api.lookupPlayersStatsBatch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls[0]?.[0]).toEqual(["cold_probe"]);
    expect(api.lookupPlayerShipStats).not.toHaveBeenCalled();

    vi.mocked(api.lookupPlayersStatsBatch).mockClear();
    await fetchRosterAccount("cold_probe", "asia");
    expect(api.lookupPlayersStatsBatch).not.toHaveBeenCalled();
  });

  it("skips the clan gate a hidden, clanful row would otherwise raise", async () => {
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([
      mockPlayer({ name: "ghost_kudos", hidden: true, clanId: 7 }),
    ]);
    vi.mocked(lookupClanWinrate).mockClear();

    expect(await fetchRosterAccount("ghost_kudos", "asia")).toBeNull();
    expect(api.lookupPlayerShipStats).not.toHaveBeenCalled();
    expect(lookupClanWinrate).not.toHaveBeenCalled();
  });

  it("answers null for an unanswered name, an id-less row and an empty realm", async () => {
    vi.mocked(api.lookupPlayersStatsBatch)
      .mockResolvedValueOnce([null])
      .mockResolvedValueOnce([mockPlayer({ accountId: undefined })]);

    expect(await fetchRosterAccount("nobody", "asia")).toBeNull();
    expect(await fetchRosterAccount("idless", "asia")).toBeNull();
    // An empty realm asks nothing at all.
    expect(await fetchRosterAccount("anyone", "")).toBeNull();
    expect(api.lookupPlayersStatsBatch).toHaveBeenCalledTimes(2);
  });

  it("keeps the cluster the row resolved on", async () => {
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([mockPlayer({ realm: "eu" })]);

    expect(await fetchRosterAccount("traveler", "asia")).toEqual({
      accountId: 202_779_553_4,
      realm: "eu",
    });
  });

  it("answers null when the batch rejects, with no retry of its own", async () => {
    vi.mocked(api.lookupPlayersStatsBatch).mockRejectedValue("wg down");

    expect(await fetchRosterAccount("refused", "asia")).toBeNull();
    expect(api.lookupPlayersStatsBatch).toHaveBeenCalledTimes(1);
  });

  it("rides a roster account id through the single-name batch when one is known", async () => {
    // The mock answers accountId 88 while the request carries the roster's
    // 77 — the result must shape from the ANSWER's own id (the wire row is
    // authoritative), which is exactly what battleKudos consumes.
    vi.mocked(api.lookupPlayersStatsBatch)
      .mockResolvedValueOnce([mockPlayer({ name: "id_rider", accountId: 88 })])
      .mockResolvedValueOnce([mockPlayer({ name: "id_walker", accountId: 78 })]);

    // The battle carried a real id: the batch resolves the name with ONE
    // account/info request — no nickname account/list sweep.
    expect(await fetchRosterAccount("id_rider", "asia", 77)).toEqual({
      accountId: 88,
      realm: "asia",
    });
    expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls[0]?.[1]).toEqual([77]);

    // No id source → the name-only shape.
    await fetchRosterAccount("id_walker", "asia");
    expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls[1]?.[1]).toBeNull();
  });
});

describe("fetchRosterStatsByNames progressive arrival", () => {
  it("sub-batches the misses and settles each chunk's names through onArrive", async () => {
    // Every column global — this test exercises the name phase only.
    statsPrefsState.value.overlayColumns = [
      { scope: "global", metric: "winrate" },
      { scope: "global", metric: "damage" },
    ];
    const calls: string[][] = [];
    vi.mocked(api.lookupPlayersStatsBatch).mockImplementation(async (names: string[]) => {
      calls.push(names);
      return names.map((name, i) => mockPlayer({ name, accountId: 9_000 + i }));
    });
    const arrived: string[] = [];
    const names = ["p01", "p02", "p03", "p04", "p05", "p06", "p07"];

    const out = await fetchRosterStatsByNames(names, "asia", (name) => {
      arrived.push(name);
    });

    // 7 misses → 6 + 1 chunks, dispatched in FIFO order.
    expect(calls).toHaveLength(2);
    expect(calls[0]).toHaveLength(6);
    expect(calls[1]).toHaveLength(1);
    expect(out.size).toBe(7);
    expect([...arrived].sort()).toEqual([...names].sort());
  });

  it("marks the copy ships-loading, then re-settles onArrive when its list lands", async () => {
    // Ship scope on (the beforeEach default).
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([
      mockPlayer({ name: "luna_sea", accountId: 77 }),
    ]);
    let resolveShips!: (v: PlayerShipStats[]) => void;
    vi.mocked(api.lookupPlayerShipStats).mockImplementation(
      () =>
        new Promise<PlayerShipStats[]>((r) => {
          resolveShips = r;
        }),
    );
    const events: Array<{ shipsLoading?: boolean; hasShips: boolean }> = [];
    const pending = fetchRosterStatsByNames(["luna_sea"], "asia", (_name, st) => {
      events.push({ shipsLoading: st.shipsLoading, hasShips: st.ships != null });
    });

    // Career settle first (no ship flag yet), then the pending flag the
    // moment the ship phase starts — the row spinner rides it.
    await vi.waitFor(() => {
      expect(events.some((e) => e.shipsLoading === true)).toBe(true);
    });
    expect(events[0]).toEqual({ shipsLoading: undefined, hasShips: false });

    resolveShips(mockShipList());
    const out = await pending;
    // The attach re-settles: list on, flag cleared.
    expect(events[events.length - 1]).toEqual({ shipsLoading: false, hasShips: true });
    expect(out.get("luna_sea")?.ships).toEqual(mockShipList());
    expect(out.get("luna_sea")?.shipsLoading).toBe(false);
  });

  it("settles a failed sub-batch's names to dashes instead of leaving them loading", async () => {
    statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
    let call = 0;
    vi.mocked(api.lookupPlayersStatsBatch).mockImplementation(async (names: string[]) => {
      call += 1;
      // The FIRST-dispatched chunk (6 names) fails; the second lands.
      if (call === 1) throw new Error("wg down");
      return names.map((name, i) => mockPlayer({ name, accountId: 8_000 + i }));
    });

    const out = await fetchRosterStatsByNames(
      ["fail_a", "fail_b", "ok_c", "ok_d", "ok_e", "ok_f", "ok_g"],
      "asia",
    );

    // The landed chunk answers as before; the failed chunk's names settle
    // to the dash so the panels do not hold the loading face on a wave
    // that will never come (they are NOT cached — see the next test).
    expect(out.has("ok_g")).toBe(true);
    expect(out.get("fail_a")?.loading).toBe(false);
    expect(out.get("fail_a")?.winrate).toBeNull();
  });

  it("never memoizes a one-shot null row — the next view re-asks", async () => {
    vi.mocked(api.lookupPlayersStatsBatch).mockImplementation(async (names: string[]) =>
      names.map(() => null),
    );

    const first = await fetchRosterStatsByNames(["oneshot_null"], "ru");
    // The dash face settles the caller's row...
    expect(first.get("oneshot_null")?.loading).toBe(false);
    expect(first.get("oneshot_null")?.winrate).toBeNull();
    const callsAfterFirst = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length;

    // ...but seeds NOTHING: a memoized dash would leak this view's verdict
    // into the live pipeline's cache and pin "no data" past the battle.
    const second = await fetchRosterStatsByNames(["oneshot_null"], "ru");
    expect(second.get("oneshot_null")?.winrate).toBeNull();
    expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it("never memoizes a failed chunk either — the next view re-asks", async () => {
    vi.mocked(api.lookupPlayersStatsBatch).mockRejectedValueOnce(new Error("wg down"));

    // The rejection handler settles dashes and must cache NOTHING: a cached
    // dash here would silently end every future view's ask for the name.
    const first = await fetchRosterStatsByNames(["rejected_row"], "ru");
    expect(first.get("rejected_row")?.loading).toBe(false);
    const callsAfterFirst = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length;

    const second = await fetchRosterStatsByNames(["rejected_row"], "ru");
    expect(second.get("rejected_row")?.winrate).toBeNull();
    expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });
});

describe("roster-stats progress stream (CN per-slot events)", () => {
  it("paints an event-settled row into the reactive slots the moment it lands", async () => {
    const row = mockPlayer({ name: "stream_row", accountId: 7, pr: 900, winrate: 48 });
    // The authoritative chunk carries the identical row — whichever lands
    // first (event or resolve), the slot reads the same.
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([row]);
    vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
    const arena = {
      dateTime: "2026-11-01 10:00:00",
      vehicles: [{ id: 11, name: "stream_row" }],
    } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
    const { stats } = useRosterStats({ realm: () => "cn", arena: () => arena });
    expect(progressStream.handler).toBeTypeOf("function");

    progressStream.handler!({ realm: "cn", name: "stream_row", algo: "winrate", stats: row });
    await vi.waitFor(() => {
      const slot = stats.get(11);
      expect(slot?.loading).toBe(false);
      expect(slot?.winrate).toBe(48);
      expect(slot?.accountId).toBe(7);
    });
  });

  it("seeds the module statCache under the current pref key even for names this arena lacks", async () => {
    vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([]);
    const arena = {
      dateTime: "2026-11-01 10:00:00",
      vehicles: [{ id: 11, name: "stream_row" }],
    } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
    useRosterStats({ realm: () => "cn", arena: () => arena });

    // A row for a name NOT on the arena: no slot write, but the module
    // cache is seeded (the stream listener writes unconditionally). The
    // wired handler is the bus's ONE transport registration — this test
    // fires it directly (the same stream, a different tick).
    const row = mockPlayer({ name: "cache_only", accountId: 8, winrate: 51 });
    progressStream.handler!({ realm: "cn", name: "cache_only", algo: "winrate", stats: row });

    const warm = await fetchRosterStatsByNames(["cache_only"], "cn");
    expect(warm.get("cache_only")?.winrate).toBe(51);
    // The warm answer came from the cache — no RPC ever carried the name.
    expect(
      vi
        .mocked(api.lookupPlayersStatsBatch)
        .mock.calls.every((c) => !c[0].includes("cache_only")),
    ).toBe(true);
  });

  it("keeps a null tick pending — painted loading, never cached", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([]);
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
      const arena = ref({
        dateTime: "2026-11-01 streamed",
        vehicles: [{ id: 12, name: "stream_null", relation: 0, shipId: 1 }],
      } as unknown as ArenaInfo); /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      const { stats } = useRosterStats({ realm: () => "cn", arena: () => arena.value });

      // A degraded CN slot streamed as null keeps the PENDING face (the
      // chunk path's own paint — the stream tick is early paint, the
      // chunk's soft ladder owns the re-ask) and seeds nothing: caching
      // a streamed null would pin a permanent dash, the S1 bug class on
      // this path.
      progressStream.handler!({ realm: "cn", name: "stream_null", algo: "winrate", stats: null });
      expect(stats.get(12)?.loading).toBe(true);

      // Behavioral not-cached proof: the next battle re-asks the name (a
      // cached entry would have answered the seeding from the module
      // cache and the RPC would never fire for it).
      arena.value = {
        dateTime: "2026-11-01 streamed next",
        vehicles: [{ id: 12, name: "stream_null", relation: 0, shipId: 1 }],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      await vi.advanceTimersByTimeAsync(400);
      const lastCall = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.at(-1);
      expect(lastCall?.[0]).toEqual(["stream_null"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never lets a foreign null tick resurrect dots on a settled row", async () => {
    vi.useFakeTimers();
    try {
      statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
      // A hard-failed wave settles the row to the honest dash (cache-less).
      vi.mocked(api.lookupPlayersStatsBatch).mockRejectedValue(new Error("wg down"));
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
      const arena = ref({
        dateTime: "2026-11-01 guarded",
        vehicles: [{ id: 31, name: "settled_row", relation: 0, shipId: 1 }],
      } as unknown as ArenaInfo); /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      const { stats } = useRosterStats({ realm: () => "ru", arena: () => arena.value });
      await vi.advanceTimersByTimeAsync(1000);
      expect(stats.get(31)?.loading).toBe(false);

      // A null tick from ANOTHER batch in this window (the markers modal's
      // preview, a one-shot view) must not flip the settled dash back to
      // the chasing dots — nothing would ever re-ask it. The pending paint
      // lands only on missing-or-still-loading slots.
      progressStream.handler!({ realm: "ru", name: "settled_row", algo: "winrate", stats: null });
      expect(stats.get(31)?.loading).toBe(false);
      // And past the whole soft/hard ladder schedule it STAYS settled.
      await vi.advanceTimersByTimeAsync(130_000);
      expect(stats.get(31)?.loading).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("live roster batch account ids", () => {
  it("ships the roster's account ids aligned to the chunk, and null when unknown", async () => {
    vi.useFakeTimers();
    try {
      // Name-phase only: this test watches the batch's wire arguments.
      statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
      vi.mocked(api.lookupPlayersStatsBatch).mockResolvedValue([]);
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);

      // A live roster whose rows carry real account ids (the probe's
      // records on Lesta, the arena file's rows on WG), one row parked on
      // the walk-sourced 0 placeholder, and one co-op bot that must stay
      // out of the batch exactly as before.
      const identified = {
        dateTime: "2026-12-27 ids",
        vehicles: [
          { id: 501, name: "id_row_a", relation: 0, shipId: 1 },
          { id: 502, name: "id_row_b", relation: 1, shipId: 2 },
          { id: 0, name: "id_row_unknown", relation: 2, shipId: 3 },
          { id: 7, name: ":Seal:", relation: 2, shipId: 4 },
        ],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      useRosterStats({ realm: () => "ru", arena: () => identified });
      await vi.advanceTimersByTimeAsync(1000);

      const calls = vi.mocked(api.lookupPlayersStatsBatch).mock.calls;
      expect(calls[0]?.[0]).toEqual(["id_row_a", "id_row_b", "id_row_unknown"]);
      // Index-aligned with the names: the unknown row keeps a null slot,
      // so only that one name falls back to the account/list sweep.
      expect(calls[0]?.[1]).toEqual([501, 502, null]);

      // A walk-sourced frame (the probe's name-only `sides` bridge) parks
      // every row on the 0 placeholder, so the chunk knows NO id and
      // answers null rather than an array of nulls — the RPC keeps its
      // nickname-only request shape.
      const walkOnly = {
        dateTime: "2026-12-27 walk",
        vehicles: [{ id: 0, name: "id_row_walk", relation: 0, shipId: 1 }],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      useRosterStats({ realm: () => "ru", arena: () => walkOnly });
      await vi.advanceTimersByTimeAsync(1000);

      const second = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.at(-1);
      expect(second?.[0]).toEqual(["id_row_walk"]);
      expect(second?.[1]).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("soft misses (null rows) stay out of the session cache", () => {
  it("keeps the loading face for a null row while its ladder lives, keeps the real row cached, and re-asks the null one next battle", async () => {
    vi.useFakeTimers();
    try {
      // Global columns only — this test is about the name phase.
      statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
      // The 2026-12-27 RU incident shape: one name in the chunk is
      // rate-limited and degrades to a null row, beside a row that answers
      // normally.
      vi.mocked(api.lookupPlayersStatsBatch).mockImplementation(async (names: string[]) =>
        names.map((name) =>
          name === "throttled_row" ? null : mockPlayer({ name, winrate: 52 }),
        ),
      );
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
      const arena = ref({
        dateTime: "2026-12-27 throttled",
        vehicles: [
          { id: 9_001, name: "throttled_row", relation: 0, shipId: 1 },
          { id: 9_002, name: "answered_row", relation: 1, shipId: 2 },
        ],
      } as unknown as ArenaInfo); /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      const { stats } = useRosterStats({ realm: () => "ru", arena: () => arena.value });
      await vi.advanceTimersByTimeAsync(1000);

      // (a) The degraded row keeps the LOADING face (the chasing dots — a
      // null row is "not known yet", not a verdict); the row beside it
      // lands normally.
      expect(stats.get(9_001)?.loading).toBe(true);
      expect(stats.get(9_001)?.winrate).toBeNull();
      expect(stats.get(9_001)?.accountId).toBeNull();
      expect(stats.get(9_002)?.winrate).toBe(52);

      // (b)/(c) A battle switch re-seeds both slots from the module cache:
      // the answered row is served from cache (no new request), the degraded
      // row is ASKED AGAIN — its null was never memoized, so one throttle
      // cannot pin "no data" for the rest of the process. The re-asked row
      // returns to the loading face: its fresh battle's soft ladder lives
      // again (the exhaustion settle is per battle).
      arena.value = {
        dateTime: "2026-12-27 throttled next",
        vehicles: [
          { id: 9_001, name: "throttled_row", relation: 0, shipId: 1 },
          { id: 9_002, name: "answered_row", relation: 1, shipId: 2 },
        ],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      await vi.advanceTimersByTimeAsync(400);

      const lastCall = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.at(-1);
      expect(lastCall?.[0]).toEqual(["throttled_row"]);
      expect(stats.get(9_002)?.winrate).toBe(52);
      expect(stats.get(9_001)?.loading).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles the soft-missed name to the dash once its soft ladder is exhausted", async () => {
    vi.useFakeTimers();
    try {
      // Global columns only — this test is about the name phase.
      statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
      // Every ask answers a null row: the soft ladder runs its full course
      // (the initial wave + 2 bursts @3 s + 3 re-probes @30 s) and must
      // then stop asking AND settle the chasing dots to the honest dash —
      // dots that can never resolve would lie, while a memoized dash would
      // pin "no data" past this battle (this row must re-ask next battle,
      // pinned by the round-2 test above).
      vi.mocked(api.lookupPlayersStatsBatch).mockImplementation(async (names: string[]) =>
        names.map(() => null),
      );
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
      const arena = ref({
        dateTime: "2026-12-28 exhausted",
        vehicles: [{ id: 8_001, name: "exhausted_row", relation: 0, shipId: 1 }],
      } as unknown as ArenaInfo); /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      const { stats } = useRosterStats({ realm: () => "ru", arena: () => arena.value });
      await vi.advanceTimersByTimeAsync(1000);
      // The ladder is alive: the chasing dots.
      expect(stats.get(8_001)?.loading).toBe(true);

      // Past the whole soft ladder (2 bursts + 3 re-probes + slack): the
      // dots settle to the loading:false dash — no eternal loader, no
      // memoized verdict.
      await vi.advanceTimersByTimeAsync(110_000);
      expect(stats.get(8_001)?.loading).toBe(false);
      expect(stats.get(8_001)?.winrate).toBeNull();
      // Exactly six asks fired (initial + 2 bursts + 3 re-probes).
      const settledCalls = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length;
      expect(settledCalls).toBe(6);

      // Exhaustion is final for the battle: nothing further is scheduled.
      await vi.advanceTimersByTimeAsync(40_000);
      expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length).toBe(settledCalls);

      // The settled dash was painted, NEVER memoized (the S1 rule — this is
      // the settle path's own promise): the next battle re-asks the name. A
      // memoized dash would answer the re-seed from the module cache and the
      // RPC would stay silent.
      arena.value = {
        dateTime: "2026-12-28 exhausted next",
        vehicles: [{ id: 8_001, name: "exhausted_row", relation: 0, shipId: 1 }],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      await vi.advanceTimersByTimeAsync(400);
      const nextCall = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.at(-1);
      expect(nextCall?.[0]).toEqual(["exhausted_row"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("soft-miss budget is independent of the hard failure ladder", () => {
  it("spends the soft bursts first, then still gives a later transport failure its own fresh burst", async () => {
    vi.useFakeTimers();
    try {
      // Global columns only — this test is about the name phase.
      statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
      const asked: string[] = [];
      vi.mocked(api.lookupPlayersStatsBatch).mockImplementation(async (names: string[]) => {
        asked.push(...names);
        // The hard name's chunk always rejects (a transport failure); every
        // other chunk answers a null row (a soft miss).
        if (names.includes("hard_fail_row")) throw new Error("wg down");
        return names.map(() => null);
      });
      const soft = { id: 7_001, name: "soft_budget_row", relation: 0, shipId: 1 };
      const hard = { id: 7_002, name: "hard_fail_row", relation: 1, shipId: 2 };
      const arena = ref({
        dateTime: "2026-12-28 budgets",
        vehicles: [soft],
      } as unknown as ArenaInfo); /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      useRosterStats({
        realm: () => "ru",
        arena: () => arena.value,
        // Per-name realms keep the two names in SEPARATE chunks, so the
        // hard chunk's rejection never drags the soft name into the hard set.
        realms: () => ({ soft_budget_row: "ru", hard_fail_row: "eu" }),
      });
      const askedFor = (name: string) => asked.filter((n) => n === name).length;

      // Burn the WHOLE soft burst budget: the initial wave plus two 3 s
      // retries — three asks, then the ladder moves to its 30 s re-probes.
      await vi.advanceTimersByTimeAsync(250);
      expect(askedFor("soft_budget_row")).toBe(1);
      await vi.advanceTimersByTimeAsync(3_200);
      expect(askedFor("soft_budget_row")).toBe(2);
      await vi.advanceTimersByTimeAsync(3_200);
      expect(askedFor("soft_budget_row")).toBe(3);

      // A genuine transport failure lands LATER in the same battle (a
      // roster addition): it must still get its own FRESH two-round burst,
      // even though the soft budget is spent.
      arena.value = {
        dateTime: "2026-12-28 budgets",
        vehicles: [soft, hard],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      await vi.advanceTimersByTimeAsync(300);
      expect(askedFor("hard_fail_row")).toBe(1);
      const softBaseline = askedFor("soft_budget_row");

      // Hard burst round 1: only the hard name is re-asked — the soft name
      // sits on its OWN timer and must not ride the hard rounds.
      await vi.advanceTimersByTimeAsync(3_200);
      expect(askedFor("hard_fail_row")).toBe(2);
      expect(askedFor("soft_budget_row")).toBe(softBaseline);
      // Hard burst round 2.
      await vi.advanceTimersByTimeAsync(3_200);
      expect(askedFor("hard_fail_row")).toBe(3);
      expect(askedFor("soft_budget_row")).toBe(softBaseline);

      // The soft re-probe budget is its own SMALLER ladder: exactly three
      // 30 s rounds (six asks in total, initial + 2 bursts + 3 re-probes),
      // then nothing more for the rest of the battle.
      await vi.advanceTimersByTimeAsync(100_000);
      expect(askedFor("soft_budget_row")).toBe(6);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(askedFor("soft_budget_row")).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("CN region refusal (issue #2016)", () => {
  it("stops the retry ladder when the backend reports a refusal", async () => {
    // The CN backend prefixes wholesale 401/403 rejections with the
    // refusal marker. Retrying a block is what made a two-battle scrape
    // into a lasting ban, so the composable must settle the names and
    // schedule NOTHING further — no burst retry, no 30 s re-probe.
    vi.useFakeTimers();
    try {
      vi.mocked(api.lookupPlayersStatsBatch).mockRejectedValue(
        "[cn-api-refused] CN vortex: HTTP 403 Forbidden",
      );
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
      const arena = {
        dateTime: "2026-11-01 11:00:00",
        vehicles: [{ id: 21, name: "refused_player" }],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      const { stats } = useRosterStats({ realm: () => "cn", arena: () => arena });

      // Drain the scheduler (the 100 ms first kick + any queued ticks).
      await vi.advanceTimersByTimeAsync(1000);
      expect(stats.get(21)?.loading).toBe(false);
      const baseline = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length;
      // Past the 3 s burst AND the 30 s re-probe: no further call may fire.
      await vi.advanceTimersByTimeAsync(40_000);
      expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length).toBe(baseline);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles soft-missed names to the dash too when the region refusal stops the battle", async () => {
    vi.useFakeTimers();
    try {
      // Global columns only — this test is about the name phase.
      statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
      // One wave carries BOTH shapes, parked on separate chunks (per-name
      // realms): a null row — the soft miss that keeps its chasing dots —
      // beside a chunk the region edge REFUSES (the marker). The refusal
      // ends the battle's lookups, and a blocked client is not "loading",
      // it is "no data this battle": the soft-missed name must settle to
      // the dash beside the refused one instead of spinning forever.
      const refusal = "[cn-api-refused] CN vortex: HTTP 403 Forbidden";
      vi.mocked(api.lookupPlayersStatsBatch).mockImplementation(async (names: string[]) => {
        if (names.includes("refused_row")) {
          return Promise.reject(refusal);
        }
        return names.map(() => null);
      });
      const arena = {
        dateTime: "2026-11-01 13:00:00",
        vehicles: [
          { id: 31, name: "soft_row" },
          { id: 32, name: "refused_row" },
        ],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      const { stats } = useRosterStats({
        realm: () => "cn",
        arena: () => arena,
        realms: () => ({ soft_row: "ru", refused_row: "eu" }),
      });

      // Drain the scheduler (the 100 ms first kick + any queued ticks).
      await vi.advanceTimersByTimeAsync(1000);
      // Both faces settled: the refused name through the spinner loop, the
      // soft-missed one through the refusal's settle — neither is loading.
      expect(stats.get(31)?.loading).toBe(false);
      expect(stats.get(31)?.winrate).toBeNull();
      expect(stats.get(32)?.loading).toBe(false);
      const baseline = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length;
      // Past the 3 s burst AND the 30 s re-probe: no further call may fire.
      await vi.advanceTimersByTimeAsync(40_000);
      expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length).toBe(baseline);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the retry ladder for ordinary transient failures", async () => {
    // A plain 5xx / network shape has no marker: the existing backoff
    // behaviour must be untouched, so the burst retry DOES fire.
    vi.useFakeTimers();
    try {
      vi.mocked(api.lookupPlayersStatsBatch).mockRejectedValue("CN vortex: HTTP 503");
      vi.mocked(api.lookupPlayerShipStats).mockResolvedValue([]);
      const arena = {
        dateTime: "2026-11-01 12:00:00",
        vehicles: [{ id: 22, name: "flaky_player" }],
      } as unknown as ArenaInfo; /* ts-escape-ok: test double — partial fixture of ArenaInfo */
      const { stats } = useRosterStats({ realm: () => "cn", arena: () => arena });

      await vi.advanceTimersByTimeAsync(1000);
      expect(stats.get(22)?.loading).toBe(false);
      const baseline = vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length;
      // The 3 s burst retry fires for a transient shape: the count grows.
      await vi.advanceTimersByTimeAsync(5000);
      expect(vi.mocked(api.lookupPlayersStatsBatch).mock.calls.length).toBeGreaterThan(
        baseline,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
