/**
 * Post-battle review state (赛后评价卡片) — the orchestration behind the
 * /live page's bottom dock card (LiveBattleKudos), over the pure evaluation
 * in features/replay/battleKudos and the AI evidence extraction in
 * features/replay/reviewAi. Three moments per battle:
 *
 *  - ARM — a battle's roster lands while the battle is still running
 *    (`arm(arena, realm, ended)`, idempotent per battle and cluster): resolve
 *    the local player (the roster's relation-0 entry) and freeze their own
 *    history on the ship they are sailing IN THE BATTLE'S OWN MODE. Random,
 *    ranked and co-op have a same-mode upstream career bucket
 *    (`lookupPlayerShipModeStats`: one document for random, three for
 *    ranked, one `pve` document for co-op), queued through the shared query
 *    pipeline. Every other mode (asymmetric, operations, brawls, events, …)
 *    is modeled from the local replay ledger's decoded rows, filtered to
 *    the SAME ship id and SAME computed mode key. A baseline read BEFORE
 *    the battle ended cannot contain that battle, which is what makes the
 *    card's "your average" a true pre-battle figure with no after-the-fact
 *    backing out and no clock guesswork. The cluster moving under the battle
 *    re-arms under the new one and drops the earlier attempt's answer.
 *    Practice spaces (training / sandbox / custom rooms) and modes/battles
 *    with fewer than ten eligible history rows get no baseline; the review
 *    still appears from the settled result and the AI evidence — as a
 *    neutral, unrated report.
 *
 *  - SETTLE — the finished replay lands (`settle(path, arena)`): put the
 *    self feed on the battle's current roster, make sure the authoritative
 *    parse runs whichever tab is open and ask the local AI model pass for
 *    the recorder's decision report. The review card is visible from this
 *    moment (loading first) and is filled as the result and AI evidence
 *    arrive — every settled battle gets an evaluation, whether it cleared
 *    the player's own average or not.
 *
 *  - JUDGE — the final model is combined with the frozen same-mode
 *    same-ship baseline. With a settled baseline the battle is praised or
 *    encouraged against it; without one (history too thin, read failed,
 *    practice space, or a self row that failed to join) the review is the
 *    neutral unrated report. The AI whole-game score and suspected moments
 *    are display-only and never pick the tone. A verdict is recomputed when
 *    evidence arrives later (e.g. a local-history scan or baseline lookup
 *    landing after the settled result).
 *
 * Session-scoped like the rest of /live's retention. The ARMED state clears
 * with the next battle's roster, the hard duration cap (the arena clears)
 * and the session-identity guard (useLiveSessionGuard calls `reset()`); the
 * card itself goes with the next battle's roster too
 * (docs/en/designs/battle-kudos.md, section 4).
 */
import { defineStore } from "pinia";
import { computed, ref, watch } from "vue";

import { api, type ArenaInfo, type LocalBattle, type ShipModeCareerRow, type VehicleEntry } from "@/api";
import { STATIC_REPORT_READ_TIMEOUT_MS } from "@/api/modules/decision";
import { fetchRosterAccount } from "@/composables/useRosterStats";
import {
  evaluateBattleReview,
  fallbackBattleReview,
  isKudosMode,
  kudosBaselineOf,
  localKudosBaseline,
  supportsKudosHistory,
  type BattleReview,
  type KudosBaseline,
  type KudosMode,
} from "@/features/replay/battleKudos";
import { expectedPrFromTotals } from "@/components/playtime/prTrend";
import { prProxyFromWinrate } from "@/utils/shipStatsScope";
import { isModelPackMissing } from "@/features/replay/modelMissing";
import { summarizeReviewReport, type AiReviewSummary } from "@/features/replay/reviewAi";
import { mapSpaceIdOf, selfTeamOf, tipTrackPlots, type TipPlot } from "@/features/replay/tipTracks";
import { battleEventsOf, type BattleEvent } from "@/features/replay/battleEvents";
import { loadMapBounds, loadMapMinimapImage, type MapBounds } from "@/features/holographic/modelLoader";
import { useCapabilitiesStore } from "@/stores/capabilities";
import { useLiveSelfStore } from "@/stores/liveSelf";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import { useStatsQueryStore } from "@/stores/statsQuery";
import { hasSingleTeamRoster, modeKey } from "@/utils/modeColors";

/** Lifecycle of this battle's AI evidence. */
export type AiReviewStatus = "idle" | "loading" | "ready" | "unavailable";
/** Why the AI evidence is not on the card (the base evaluation stays). */
export type AiReviewUnavailableReason =
  | "model-missing"
  | "no-runtime"
  | "failed"
  | "no-data";

/** Wait this long for the settled self parse before ending the card's
 *  loading face with a review from whatever evidence is on hand. A late
 *  model still upgrades the fallback in place. */
export const REVIEW_BASE_FALLBACK_MS = 10_000;

/** Follow-up reads a local-history snapshot may run while the backend's
 *  bounded decode pool reports `pending` (24 fresh replays per call). The
 *  backend caps the candidate window at the ship's newest 96 replays across
 *  all modes, so 3 follow-ups cover the whole window; if decoding still has
 *  pending work after that, the already-decoded subset (newest battles
 *  first) is used. */
export const KUDOS_LOCAL_SCAN_ROUNDS = 3;

export const useBattleKudosStore = defineStore("battleKudos", () => {
  const self = useLiveSelfStore();
  const prefs = useStatsPrefsStore();
  const capabilities = useCapabilitiesStore();

  /** The battle (arena dateTime) the armed snapshot speaks for. */
  const armedStamp = ref<string | null>(null);
  /** The cluster the current snapshot attempt speaks to — and the one the
   *  baseline it produced belongs to. */
  let armedRealm: string | null = null;
  /** The local player's pre-battle averages on that ship; null = no
   *  baseline (pref off, unsupported mode, unresolvable account, lookup
   *  refused, career too thin). */
  const baseline = ref<KudosBaseline | null>(null);
  /** The settled replay the card speaks for — non-null is what makes the
   *  card visible, even while the result/AI evidence is still arriving. */
  const settledPath = ref<string | null>(null);
  /** This battle's review — null until the settled model is available. */
  const verdict = ref<BattleReview | null>(null);
  /** The AI pass for this settled battle. */
  const aiStatus = ref<AiReviewStatus>("idle");
  const aiSummary = ref<AiReviewSummary | null>(null);
  const aiUnavailable = ref<AiReviewUnavailableReason | null>(null);
  /** The settled battle's real map rectangle (baked minimaps.json) and
   *  the game's own minimap art — the situation maps' base layer. Null
   *  until loaded (or for unknown maps): plots then fit the window's own
   *  box and the card drops the grid-cell label. */
  const mapBounds = ref<MapBounds | null>(null);
  const mapArtSrc = ref<string | null>(null);
  let mapEpoch = 0;
  /** The art rides ONLY on a real-bounds viewport: without the baked
   *  rectangle the plot view is a fitted local box and the real map would
   *  stretch over it — the sea+grid fallback is the designed look there. */
  const mapArt = computed(() => (mapBounds.value != null ? mapArtSrc.value : null));
  watch(
    () => self.track?.mapName || self.arena?.mapName || null,
    // Primary source: the settled stream's Map packet name. Fallback: the
    // arena broadcast's own mapName — a client build whose 0x28 method id
    // is not pinned leaves the stream name null, while the arena (which
    // the live map-name tag already renders from) reliably names the map.
    (mapName) => {
      // Bump FIRST: an in-flight callback for the previous map must never
      // write its bounds/art back after this watch cleared (or skipped)
      // the layer for a null/unknown name.
      const spaceId = mapSpaceIdOf(mapName);
      const seq = ++mapEpoch;
      mapBounds.value = null;
      mapArtSrc.value = null;
      if (!spaceId) return;
      void loadMapBounds().then((all) => {
        if (seq !== mapEpoch) return;
        const key = spaceId.toLowerCase();
        mapBounds.value =
          all.get(spaceId) ??
          all.get(key) ??
          [...all.entries()].find(([k]) => k.toLowerCase() === key)?.[1] ??
          null;
      });
      void loadMapMinimapImage(spaceId).then((img) => {
        if (seq !== mapEpoch) return;
        mapArtSrc.value = img?.src ?? null;
      });
    },
    { immediate: true },
  );
  /** The user closed this battle's card. */
  const dismissed = ref(false);
  /** Bumped by every reset AND every re-arm: a snapshot still in flight
   *  for a battle (or a cluster) the card left behind compares against it
   *  and lands nowhere. */
  let epoch = 0;
  /** Bumped by reset AND every settle: the AI read's late answer for an
   *  older battle (or an older replay on the same card) lands nowhere. */
  let reviewEpoch = 0;
  let aiTimer: ReturnType<typeof setTimeout> | null = null;
  let baseTimer: ReturnType<typeof setTimeout> | null = null;
  /** A settlement that happened while the pref was off and still needs its
   *  self parse + AI pass started when the pref is switched back on (the
   *  card's loading face must never hang). */
  let pendingStart = false;
  /** The roster captured at settle, so a deferred start can seed the feed. */
  let settleArena: ArenaInfo | null = null;

  function clearAiTimer(): void {
    if (aiTimer !== null) {
      clearTimeout(aiTimer);
      aiTimer = null;
    }
  }

  function clearBaseTimer(): void {
    if (baseTimer !== null) {
      clearTimeout(baseTimer);
      baseTimer = null;
    }
  }

  function reset(): void {
    epoch += 1;
    reviewEpoch += 1;
    // The map layer belongs to the dismissed battle: kill in-flight
    // loads with the epoch and drop the resolved bounds/art with it.
    mapEpoch += 1;
    mapBounds.value = null;
    mapArtSrc.value = null;
    clearAiTimer();
    clearBaseTimer();
    armedStamp.value = null;
    armedRealm = null;
    baseline.value = null;
    settledPath.value = null;
    verdict.value = null;
    dismissed.value = false;
    pendingStart = false;
    settleArena = null;
    aiStatus.value = "idle";
    aiSummary.value = null;
    aiUnavailable.value = null;
  }

  /** The historical PR for an upstream career row under the active algorithm.
   *  Random battles support both the winrate anchors and the expected-values
   *  formula; ranked has only the winrate anchors (the app's own scope rules
   *  show "—" for ranked expected PR); PvE families have no PR caliber at all
   *  and never borrow another mode's. Any lookup failure degrades to null —
   *  the baseline itself stays usable. */
  async function historyPr(
    mode: KudosMode,
    row: ShipModeCareerRow,
    prAlgo: "winrate" | "expected",
  ): Promise<number | null> {
    if (!Number.isFinite(row.battles) || row.battles <= 0) return null;
    if (!Number.isFinite(row.wins) || row.wins < 0) return null;
    // PR caliber exists ONLY for random battles under either algorithm and
    // ranked under the winrate anchors — exactly the app's own scope rules.
    // PvE families (co-op included) never borrow a PR from random battles.
    if (mode !== "pvp" && !(mode === "ranked" && prAlgo === "winrate")) return null;
    if (prAlgo === "winrate") {
      return prProxyFromWinrate((row.wins / row.battles) * 100);
    }
    try {
      const table = await api.getExpectedPrTable();
      const ev = table.find((e) => e.shipId === row.shipId);
      if (!ev) return null;
      return expectedPrFromTotals(
        row.damageCaused,
        row.frags,
        row.wins,
        ev.avgDamage * row.battles,
        ev.avgFrags * row.battles,
        (ev.winrate / 100) * row.battles,
      );
    } catch {
      return null;
    }
  }

  /** One ship's own history in ONE mode from the local replay ledger — the
   *  baseline source for modes whose career bucket does not exist upstream.
   *  The window's upper bound freezes at arm time; the current battle's own
   *  row is excluded by its dateTime stamp too, so follow-up reads after
   *  settlement can never fold this battle into its own baseline. `live`
   *  aborts the scan when the battle/cluster moved on. */
  async function localSnapshot(
    account: { accountId: number; realm: string },
    shipId: number,
    mode: string,
    battleStamp: string | null,
    armedAtSec: number,
    live: () => boolean,
  ): Promise<KudosBaseline | null> {
    const toSec = armedAtSec;
    let rows: LocalBattle[] = [];
    for (let round = 0; round <= KUDOS_LOCAL_SCAN_ROUNDS; round++) {
      const log = await api.readLocalShipBattles(
        account.accountId,
        account.realm,
        shipId,
        0,
        toSec,
      );
      if (!live()) return null;
      rows = log.battles;
      if (log.pending <= 0) break;
    }
    return localKudosBaseline(rows, mode, shipId, battleStamp);
  }

  /** Read the local player's history on the ship they sail IN THIS MODE.
   *  Random/ranked/co-op read their same-mode career bucket first. A FAILED
   *  lookup (refused/hidden/no row for this ship) falls back to the local
   *  replay ledger's rows for the SAME ship and mode; a row that exists but
   *  is too thin does NOT fall back — local rows are a subset of those same
   *  career battles and can never reach the ten-row gate. Modes without an
   *  upstream bucket (asymmetric, operations, brawls, events, …) go straight
   *  to the local ledger. Null — no baseline, neutral review — when the
   *  account cannot be resolved or the history has fewer than ten eligible
   *  rows. `live` says whether the attempt still speaks for the card: one
   *  the card left behind (the battle or the cluster moved) sends no second
   *  lookup. */
  async function snapshot(
    me: VehicleEntry,
    realm: string,
    mode: string,
    battleStamp: string | null,
    armedAtSec: number,
    live: () => boolean,
  ): Promise<KudosBaseline | null> {
    const account = await fetchRosterAccount(me.name, realm);
    if (!account || !live()) return null;
    if (isKudosMode(mode)) {
      try {
        // The lean read, fresh on every call by design — no cache can hand
        // back an answer from an earlier battle this process, because the
        // baseline is meant to be the career as this battle began.
        const rows = await useStatsQueryStore().enqueue(
          { kind: "ship-stats", accountId: account.accountId, realm: account.realm, ttlMs: 0 },
          () => api.lookupPlayerShipModeStats(account.accountId, account.realm, mode),
        );
        if (!live()) return null;
        const row = rows.find((s) => s.shipId === me.shipId);
        if (row) {
          const base = kudosBaselineOf(row);
          // A same-mode career row exists but is too thin (or junk): the
          // local replay rows are a subset of those very career battles, so
          // scanning them can never reach the ten-row gate — stop here.
          if (!base) return null;
          const pr = prefs.prefs.prEnabled
            ? await historyPr(mode, row, prefs.prefs.prAlgo)
            : null;
          if (!live()) return null;
          return { ...base, pr, origin: "career" };
        }
      } catch {
        /* a refused/hidden career read falls through to the local ledger;
         * the card still evaluates from the settled result */
      }
    }
    return localSnapshot(account, me.shipId, mode, battleStamp, armedAtSec, live);
  }

  /** A roster arrived on its poll, or the panel cluster resolved. LiveView
   *  calls this on every arena replacement and cluster change; idempotent
   *  per battle and cluster, and it re-reads its gates (pref, roster,
   *  mode) on each call. The baseline arm is still skipped for a battle
   *  that already ended without one (the page opened after the fact): a
   *  lookup that late could already contain the battle. The card itself no
   *  longer depends on that arm — `settle()` evaluates every settled replay. */
  function arm(arena: ArenaInfo | null, realm: string, ended: boolean): void {
    const stamp = arena?.dateTime ?? null;
    if (stamp !== armedStamp.value) {
      reset();
      armedStamp.value = stamp;
    }
    if (stamp == null || !arena || realm === armedRealm) return;
    if (!prefs.prefs.kudosEnabled || !realm || ended) return;
    const me = arena.vehicles.find((v) => v.relation === 0);
    if (!me) return;
    const mode = modeKey(
      arena.matchGroup,
      arena.scenario,
      arena.eventType,
      arena.botCount ?? 0,
      arena.scriptedUnitCount ?? 0,
      hasSingleTeamRoster(arena.vehicles),
    );
    if (!supportsKudosHistory(mode)) return;
    // The cluster moved under this battle (the probe's identity landed
    // after the roster, the selection changed): the earlier attempt asked
    // another cluster's view of the name — a same-nickname account there
    // would hand back someone else's career — so its answer, landed or on
    // the way, gives way to this one's.
    if (armedRealm != null) {
      epoch += 1;
      baseline.value = null;
    }
    armedRealm = realm;
    const seq = epoch;
    // The local-history window freezes at THIS second — before the account
    // resolve and any career read that may fail slowly — so a scan that runs
    // past settlement can never include the battle being judged.
    const armedAtSec = Math.floor(Date.now() / 1000);
    void snapshot(me, realm, mode, stamp, armedAtSec, () => seq === epoch)
      .then((found) => {
        if (seq !== epoch) return;
        baseline.value = found;
      })
      .catch(() => {
        /* an unavailable history leaves this battle without a baseline; the
         * card still evaluates from the settled result as a neutral report */
      });
  }

  /** Judge the settled battle against whatever evidence is on hand. Runs
   *  whenever the self feed's phase, model or error changes, whenever the
   *  baseline lands, when the AI pass completes, and once the settled parse
   *  settles — the halves arrive in either order. `settle()` put the self
   *  feed on the settled battle before asking it to parse, so the final model
   *  it reaches belongs to that same battle. The AI evidence never colors
   *  the verdict — it is display-only (score + tips). */
  function evaluate(): void {
    if (!settledPath.value) return;
    // A fallback verdict may already be on screen (parse failed or the base
    // watchdog fired); later evidence still upgrades it in place. A normal
    // loading card only judges once the settled parse reaches phase final.
    if (self.phase !== "final" && !verdict.value) return;
    verdict.value = self.model
      ? evaluateBattleReview(self.model, baseline.value)
      : fallbackBattleReview();
    clearBaseTimer();
  }

  /** End a stalled or failed base parse with the review from whatever evidence
   *  is on hand, so the loading face can never outlive the wait. */
  function settleBaseFallback(seq: number): void {
    if (seq !== reviewEpoch || !settledPath.value || verdict.value) return;
    clearBaseTimer();
    verdict.value = self.model
      ? evaluateBattleReview(self.model, baseline.value)
      : fallbackBattleReview();
  }

  watch([() => self.phase, () => self.model, () => baseline.value], evaluate);
  watch(
    () => self.error,
    (error) => {
      if (error && settledPath.value && !verdict.value) {
        settleBaseFallback(reviewEpoch);
      }
    },
  );

  /** Fetch + summarize the local AI decision report for the settled replay.
   *  Runs for every settled battle regardless of the baseline, because the
   *  loss/win tips are the card's actionable half. The invoke has no cancel;
   *  on timeout the visible state stands down but a late answer may still
   *  upgrade it in place (the PostBattlePanel column's pattern). */
  async function loadAi(path: string, seq: number): Promise<void> {
    aiStatus.value = "loading";
    aiSummary.value = null;
    aiUnavailable.value = null;
    if (!capabilities.aiInference) {
      aiStatus.value = "unavailable";
      aiUnavailable.value = "no-runtime";
      evaluate();
      return;
    }
    aiTimer = setTimeout(() => {
      if (seq !== reviewEpoch) return;
      aiTimer = null;
      aiStatus.value = "unavailable";
      aiUnavailable.value = "failed";
    }, STATIC_REPORT_READ_TIMEOUT_MS);
    try {
      const report = await api.decisionStaticReport(path, null);
      if (seq !== reviewEpoch) return;
      const summary = summarizeReviewReport(report);
      if (!summary) {
        aiStatus.value = "unavailable";
        aiUnavailable.value = "no-data";
      } else {
        aiSummary.value = summary;
        aiStatus.value = "ready";
        aiUnavailable.value = null;
      }
    } catch (e) {
      if (seq !== reviewEpoch) return;
      aiStatus.value = "unavailable";
      aiUnavailable.value = isModelPackMissing(e) ? "model-missing" : "failed";
    } finally {
      if (seq === reviewEpoch) clearAiTimer();
    }
    if (seq === reviewEpoch) evaluate();
  }

  /** The finished replay landed (LiveView's settling poll). `arena` is the
   *  battle's CURRENT roster — handed to the self feed so the settled parse
   *  resolves identity off the complete roster rather than the one the
   *  panels mirrored at battle start — and the authoritative parse is made
   *  to run in EITHER tab. Every settled battle is evaluated: the baseline
   *  is optional, and the local AI pass runs for the tips. The card shows
   *  its loading face from this call until `evaluate` produces the review. */
  /** Start the self parse and the AI pass for one settled replay. Called at
   *  settle when the pref is on, or later when the pref is switched back on.
   *  The base watchdog guarantees the loading face ends even if the parse
   *  never produces a final model; a late answer still upgrades the fallback. */
  function startReview(path: string, seq: number): void {
    pendingStart = false;
    clearBaseTimer();
    if (settleArena?.dateTime) {
      self.setArena(settleArena);
    } else {
      // No timestamped roster at settle (arena cleared by the duration cap, or
      // an ArenaInfo without dateTime, which liveSelf deliberately keeps the
      // old model for): drop the live feed's previous-battle model so a
      // failed/silent parse can never dress the last battle's figures or
      // achievements as this one's review. Keep a timestamp-less arena's
      // vehicles as the current roster for the parse.
      self.reset();
      if (settleArena) self.setArena(settleArena);
    }
    baseTimer = setTimeout(() => {
      baseTimer = null;
      settleBaseFallback(seq);
    }, REVIEW_BASE_FALLBACK_MS);
    // evaluate() is settledPath-guarded, so a late parse callback after a
    // battle/path switch is a harmless no-op without a second epoch check.
    void self.settle(path).then(evaluate);
    void loadAi(path, seq);
  }

  /** The finished replay landed (LiveView's settling poll). `arena` is the
   *  battle's CURRENT roster — handed to the self feed so the settled parse
   *  resolves identity off the complete roster rather than the one the
   *  panels mirrored at battle start — and the authoritative parse is made
   *  to run in EITHER tab. Every settled battle is evaluated: the baseline
   *  is optional, and the local AI pass runs for the tips. The card shows
   *  its loading face from this call until `evaluate` (or the base watchdog)
   *  produces the review. */
  function settle(path: string, arena: ArenaInfo | null): void {
    if (settledPath.value === path) return;
    reviewEpoch += 1;
    clearAiTimer();
    clearBaseTimer();
    settledPath.value = path;
    settleArena = arena;
    pendingStart = false;
    verdict.value = null;
    dismissed.value = false;
    aiStatus.value = "idle";
    aiSummary.value = null;
    aiUnavailable.value = null;
    if (!prefs.prefs.kudosEnabled) {
      pendingStart = true;
      return;
    }
    startReview(path, reviewEpoch);
  }

  // Turning the pref back on after a settlement that happened while it was
  // off starts the deferred review; the card was hidden until now and would
  // otherwise sit on its loading face forever.
  watch(
    () => prefs.prefs.kudosEnabled,
    (on) => {
      const path = settledPath.value;
      if (!on || !path || !pendingStart) return;
      startReview(path, reviewEpoch);
    },
  );

  function dismiss(): void {
    dismissed.value = true;
  }

  /** One situation plot per AI tip (see features/replay/tipTracks): the
   *  last minute of every rostered ship's track plus the own-ship marker,
   *  over the real map when its bounds are known. Display-only — the AI
   *  evidence never colors the verdict. */
  const tipPlots = computed<TipPlot[] | null>(() => {
    const tips = aiSummary.value?.tips;
    if (!tips || tips.length === 0) return null;
    return tipTrackPlots(self.track, tips, mapBounds.value);
  });

  /** The raw team-score timeline behind the tip axis's line chart (see
   *  `ReplayStream.score_events`): both teams' running score over battle
   *  time, plus the recorder's team slot and the mode's ceiling so the
   *  chart can color the own side and scale the axis. Display-only. */
  const tipScoreSeries = computed(() => ({
    events: self.track?.scoreEvents ?? null,
    // The SAME attribution the plots draw (isSelf / recorder-vehicle
    // fallbacks included) — the chart's own-side ink must never disagree
    // with the score row beside it.
    selfTeam: self.track ? selfTeamOf(self.track) : null,
    winScore: self.track?.teamWinScore ?? null,
  }));

  /** Notable battle events (zone ownership changes, notable sinkings) for
   *  the tip axis's event row — derived display-only from the same track
   *  slice the situation maps read. */
  const battleEvents = computed<BattleEvent[]>(() =>
    battleEventsOf({
      trajectories: self.track?.trajectories ?? null,
      arenaPlayers: self.track?.arenaPlayers ?? null,
      selfTeam: self.track ? selfTeamOf(self.track) : null,
      recorderVehicleId: self.track?.recorderVehicleId ?? null,
    }),
  );

  /** The tip axis's battle horizon (seconds): the settled model's furthest
   *  decoded second, raised over every tip (a report that flags near the
   *  end must not clip the lane) and floored at one minute. Display-only. */
  const tipDuration = computed(() => {
    let t = self.model?.battleTime ?? 0;
    for (const tip of aiSummary.value?.tips ?? []) {
      t = Math.max(t, tip.t + 30);
    }
    // Battle events ride the same axis — a late sinking/capture dot must
    // not overflow it.
    for (const e of battleEvents.value) {
      t = Math.max(t, e.t + 15);
    }
    return Math.max(t, 60);
  });

  return {
    armedStamp,
    baseline,
    settledPath,
    verdict,
    aiStatus,
    aiSummary,
    aiUnavailable,
    tipPlots,
    tipDuration,
    tipScoreSeries,
    battleEvents,
    mapArt,
    dismissed,
    arm,
    settle,
    reset,
    dismiss,
  };
});
