/**
 * Post-battle kudos state (赛后鼓励卡片) — the orchestration behind the /live
 * page's bottom dock card (LiveBattleKudos), over the pure evaluation in
 * features/replay/battleKudos. Two moments per battle:
 *
 *  - ARM — a battle's roster lands while the battle is still running
 *    (`arm(arena, realm, ended)`, idempotent per battle and cluster):
 *    resolve the local player (the roster's relation-0 entry) and freeze
 *    their career on the ship they are sailing. A baseline read BEFORE the
 *    battle ended cannot contain that battle, which is what makes the
 *    card's "your average" a true pre-battle figure with no after-the-fact
 *    backing out and no clock guesswork. It costs one single-name account
 *    lookup (free once the roster's own batch warmed it) and one lean
 *    career read for the battle's own battle type
 *    (`lookupPlayerShipModeStats`: one upstream document for random
 *    battles, three for ranked), the latter queued through the shared
 *    query pipeline.
 *    The cluster moving under the battle (the probe's identity landing
 *    after the roster) re-arms under the new one and drops the earlier
 *    attempt's answer.
 *
 *  - SETTLE — the finished replay lands (`settle(path, arena)`): put the
 *    self feed on the battle's current roster and make sure the
 *    authoritative parse runs whichever tab is open (the mine tab's panel
 *    asks on its own; the roster tab's does not), then judge once the
 *    baseline and the final model are both on hand — in either order. A
 *    battle that can no longer yield a card (the pref is off, or the
 *    baseline failed) asks the feed for nothing: the decode is
 *    seconds-scale CPU the game has first claim on.
 *
 * Session-scoped like the rest of /live's retention. The ARMED state clears
 * with the next battle's roster, the hard duration cap (the arena clears)
 * and the session-identity guard (useLiveSessionGuard calls `reset()`); a
 * shown card exists only once its battle ended, so in practice it goes with
 * the next battle's roster (docs/en/designs/battle-kudos.md, section 4).
 */
import { defineStore } from "pinia";
import { ref, watch } from "vue";

import { api, type ArenaInfo, type VehicleEntry } from "@/api";
import { fetchRosterAccount } from "@/composables/useRosterStats";
import {
  evaluateBattleKudos,
  isKudosMode,
  kudosBaselineOf,
  type KudosBaseline,
  type KudosMode,
  type KudosVerdict,
} from "@/features/replay/battleKudos";
import { useLiveSelfStore } from "@/stores/liveSelf";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import { useStatsQueryStore } from "@/stores/statsQuery";
import { hasSingleTeamRoster, modeKey } from "@/utils/modeColors";

export const useBattleKudosStore = defineStore("battleKudos", () => {
  const self = useLiveSelfStore();
  const prefs = useStatsPrefsStore();

  /** The battle (arena dateTime) the armed snapshot speaks for. */
  const armedStamp = ref<string | null>(null);
  /** The cluster the current snapshot attempt speaks to — and the one the
   *  baseline it produced belongs to. */
  let armedRealm: string | null = null;
  /** True from the moment a snapshot is sent until its attempt settles:
   *  a baseline may still land while it holds. */
  let snapshotInFlight = false;
  /** The local player's pre-battle averages on that ship; null = no
   *  baseline (pref off, unsupported mode, unresolvable account, lookup
   *  refused, career too thin) and therefore no card for this battle. */
  const baseline = ref<KudosBaseline | null>(null);
  /** The settled replay the card speaks for. */
  const settledPath = ref<string | null>(null);
  /** This battle's verdict — null until judged, and after a judgment that
   *  found nothing above the player's usual level. */
  const verdict = ref<KudosVerdict | null>(null);
  /** The user closed this battle's card. */
  const dismissed = ref(false);
  /** Bumped by every reset AND every re-arm: a snapshot still in flight
   *  for a battle (or a cluster) the card left behind compares against it
   *  and lands nowhere. */
  let epoch = 0;

  function reset(): void {
    epoch += 1;
    armedStamp.value = null;
    armedRealm = null;
    snapshotInFlight = false;
    baseline.value = null;
    settledPath.value = null;
    verdict.value = null;
    dismissed.value = false;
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
   *  mode) on each call. A battle that already ended without a baseline
   *  (the page opened after the fact) arms nothing: a lookup that late
   *  could already contain the battle, and `settle()` asks the feed for
   *  nothing while no baseline can arrive. */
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
    snapshotInFlight = true;
    const seq = epoch;
    void snapshot(me, realm, mode, () => seq === epoch)
      .then((found) => {
        if (seq !== epoch) return;
        snapshotInFlight = false;
        baseline.value = found;
      })
      .catch(() => {
        if (seq === epoch) snapshotInFlight = false;
        /* a refused lookup leaves this battle without a card */
      });
  }

  /** Judge the settled battle against its armed baseline. Runs whenever
   *  the self feed's phase or model changes, whenever the baseline lands,
   *  and once the settled parse settles — the two halves arrive in either
   *  order. `settle()` put the feed on the settled battle before asking it
   *  to parse, so the final model it reaches belongs to that same battle. */
  function evaluate(): void {
    const b = baseline.value;
    const m = self.model;
    // Nothing to judge until a replay settled and both the baseline and a
    // final model are on hand; a verdict, once reached, stands.
    if (!settledPath.value || !b || !m || self.phase !== "final") return;
    if (verdict.value) return;
    verdict.value = evaluateBattleKudos(m, b);
  }

  watch([() => self.phase, () => self.model, () => baseline.value], evaluate);

  /** The finished replay landed (LiveView's settling poll). `arena` is the
   *  battle's CURRENT roster — handed to the self feed so the settled parse
   *  resolves identity off the complete roster rather than the one the
   *  panels mirrored at battle start — and the authoritative parse is made
   *  to run in EITHER tab (the roster tab's panel asks for nothing itself).
   *  The feed drops a parse that outlives its battle on its own, and
   *  `evaluate` reads only the current battle's state, so a parse settling
   *  late for a replay the card left behind judges nothing. */
  function settle(path: string, arena: ArenaInfo | null): void {
    if (settledPath.value === path) return;
    settledPath.value = path;
    verdict.value = null;
    dismissed.value = false;
    // No card can come of a parse while the card is switched off, or while
    // this battle's baseline already failed to resolve (one still in
    // flight may land): the roster tab would otherwise run a whole-file
    // replay decode per battle for nothing, while the game still has
    // first claim on the CPU.
    if (!prefs.prefs.kudosEnabled || (baseline.value == null && !snapshotInFlight)) return;
    if (arena) self.setArena(arena);
    void self.settle(path).then(evaluate);
  }

  function dismiss(): void {
    dismissed.value = true;
  }

  return {
    armedStamp,
    baseline,
    settledPath,
    verdict,
    dismissed,
    arm,
    settle,
    reset,
    dismiss,
  };
});
