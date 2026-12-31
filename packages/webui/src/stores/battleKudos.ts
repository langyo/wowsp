/**
 * Post-battle review state (赛后评价卡片) — the orchestration behind the
 * /live page's bottom dock card (LiveBattleKudos), over the pure evaluation
 * in features/replay/battleKudos and the AI evidence extraction in
 * features/replay/reviewAi. Three moments per battle:
 *
 *  - ARM — a battle's roster lands while the battle is still running
 *    (`arm(arena, realm, ended)`, idempotent per battle and cluster): for a
 *    random/ranked battle, resolve the local player (the roster's
 *    relation-0 entry) and freeze their career on the ship they are sailing.
 *    A baseline read BEFORE the battle ended cannot contain that battle,
 *    which is what makes the card's "your average" a true pre-battle
 *    figure with no after-the-fact backing out and no clock guesswork. It
 *    costs one single-name account lookup (free once the roster's own batch
 *    warmed it) and one lean career read for the battle's own battle type
 *    (`lookupPlayerShipModeStats`: one upstream document for random
 *    battles, three for ranked), the latter queued through the shared query
 *    pipeline. The cluster moving under the battle re-arms under the new
 *    one and drops the earlier attempt's answer. Other battle types simply
 *    skip the baseline; the review still appears from the settled result
 *    and the AI evidence.
 *
 *  - SETTLE — the finished replay lands (`settle(path, arena)`): put the
 *    self feed on the battle's current roster, make sure the authoritative
 *    parse runs whichever tab is open and ask the local AI model pass for
 *    the recorder's decision report. The review card is visible from this
 *    moment (loading first) and is filled as the result and AI evidence
 *    arrive — every settled battle gets an evaluation, whether it cleared
 *    the player's own average or not.
 *
 *  - JUDGE — the final model is combined with whichever evidence is on hand:
 *    the frozen baseline, the AI whole-game score (only when no own baseline
 *    applies), and the AI suspicious moments shown as tips. A verdict is
 *    recomputed when evidence arrives later (e.g. the baseline lookup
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

import { api, type ArenaInfo, type VehicleEntry } from "@/api";
import { STATIC_REPORT_READ_TIMEOUT_MS } from "@/api/modules/decision";
import { fetchRosterAccount } from "@/composables/useRosterStats";
import {
  evaluateBattleReview,
  fallbackBattleReview,
  isKudosMode,
  kudosBaselineOf,
  type BattleReview,
  type KudosBaseline,
  type KudosMode,
} from "@/features/replay/battleKudos";
import { isModelPackMissing } from "@/features/replay/modelMissing";
import { summarizeReviewReport, type AiReviewSummary } from "@/features/replay/reviewAi";
import { mapSpaceIdOf, tipTrackPlots, type TipPlot } from "@/features/replay/tipTracks";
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

  /** Read the local player's career on the ship they sail. Null — no
   *  baseline — when the account cannot be resolved, the lookup fails, or
   *  the answer carries no row for the ship; a row whose career is too thin
   *  yields null through `kudosBaselineOf`. `live` says whether the attempt
   *  still speaks for the card: one the card left behind (the battle or the
   *  cluster moved) sends no second lookup. */
  async function snapshot(
    me: VehicleEntry,
    realm: string,
    mode: KudosMode,
    live: () => boolean,
  ): Promise<KudosBaseline | null> {
    const account = await fetchRosterAccount(me.name, realm);
    if (!account || !live()) return null;
    // The lean read, fresh on every call by design — no cache can hand back
    // an answer from an earlier battle this process, because the baseline
    // is meant to be the career as this battle began.
    const rows = await useStatsQueryStore().enqueue(
      { kind: "ship-stats", accountId: account.accountId, realm: account.realm, ttlMs: 0 },
      () => api.lookupPlayerShipModeStats(account.accountId, account.realm, mode),
    );
    const row = rows.find((s) => s.shipId === me.shipId);
    return row ? kudosBaselineOf(row) : null;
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
    if (!isKudosMode(mode)) return;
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
    void snapshot(me, realm, mode, () => seq === epoch)
      .then((found) => {
        if (seq !== epoch) return;
        baseline.value = found;
      })
      .catch(() => {
        /* a refused lookup leaves this battle without a baseline; the
         * card still evaluates from the settled result */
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

  return {
    armedStamp,
    baseline,
    settledPath,
    verdict,
    aiStatus,
    aiSummary,
    aiUnavailable,
    tipPlots,
    mapArt,
    dismissed,
    arm,
    settle,
    reset,
    dismiss,
  };
});
