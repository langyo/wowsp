/**
 * Progressive battle-outcome resolution for the replay list.
 *
 * `list_replays_meta` only carries an outcome the on-disk cache already
 * knows; every other row comes back with `outcome: null` and its card shows
 * no badge until `resolve_replay_outcomes` decodes the file. That decode is
 * real CPU per replay, so the command answers at most `budget` FRESH decodes
 * per call and hands the rest back as `pending`. This composable drives those
 * rounds for the rows the rail actually SHOWS (the paged, filtered, sorted
 * sequence — the scanned list and the session's external picks alike):
 *
 *  - the first round of a generation goes out at once, every later one after
 *    a short setTimeout yield so the UI breathes between decode batches;
 *  - each round asks for the shown rows still lacking an outcome (capped per
 *    round), merges the reply through the store and re-derives the pending
 *    set from the — now reactive — input;
 *  - a generation token retires stale rounds when the input changes in a way
 *    the running loop cannot absorb (another order / page / reload) or the
 *    host unmounts: a retired round's late reply is dropped, never applied;
 *  - never more than ONE call in flight — a restart waits for the retired
 *    round's call to settle (its cache entries make the re-ask free) instead
 *    of stacking a second decode batch on the backend;
 *  - a reply that resolved nothing ends the chain (re-asking cannot help),
 *    and so does a reply that CHANGED nothing (entries without an outcome,
 *    paths no longer shown) — the pending set is compared across the round,
 *    so a host that keeps answering without progress is never re-asked;
 *    and a REJECTION ends it silently and for the whole session: an older
 *    pairing host that does not serve the command would otherwise be asked
 *    again on every rail change. No toast — the list simply stays bare.
 */
import { onUnmounted, watch, type Ref } from "vue";

import { api, type ReplayMetaLite, type ReplayOutcomeResolution } from "@/api";
import { pendingOutcomePaths } from "@/features/replay/outcome";
import { useReplayStore } from "@/stores/replay";

/** FRESH decodes one round may cost — the command's own default. */
export const OUTCOME_ROUND_BUDGET = 24;
/** Paths one round asks for at most (the rail shows a few hundred rows). */
export const OUTCOME_ROUND_PATH_CAP = 200;
/** The setTimeout yield between two rounds of one generation. */
export const OUTCOME_ROUND_YIELD_MS = 50;

/** Session-wide: the host rejected the command once (not served by this host /
 *  an older pairing host) — never asked again until the app restarts. */
let commandFailed = false;

/** Test seam: re-arm the session failure memo between cases. */
export function resetOutcomeResolverFailureForTests(): void {
  commandFailed = false;
}

/** Did the input change in a way the running loop cannot absorb? Merging
 *  outcomes replaces row objects — same sequence, outcomes only ever GAINED —
 *  and the loop re-derives its pending set after every apply, so such a
 *  change must NOT restart it (a restart would fire the next round with no
 *  yield and storm the command). Everything else restarts: another order,
 *  another page, a reload that drops outcomes back to unknown. */
function restartNeeded(
  prev: readonly ReplayMetaLite[] | undefined,
  next: readonly ReplayMetaLite[],
): boolean {
  if (!prev || prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i++) {
    if (prev[i].path !== next[i].path) return true;
    if (prev[i].outcome && !next[i].outcome) return true;
  }
  return false;
}

export function useReplayOutcomeResolver(rows: Ref<readonly ReplayMetaLite[]>) {
  const store = useReplayStore();
  /** Bumped by every restart and by the unmount; a round compares its
   *  captured generation before applying or continuing. */
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** The one resolve call in flight, whichever generation issued it. */
  let inflight: Promise<ReplayOutcomeResolution> | null = null;

  function cancelYield(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function yieldTick(): Promise<void> {
    return new Promise((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        resolve();
      }, OUTCOME_ROUND_YIELD_MS);
    });
  }

  /** A rejection is a fact about the HOST, whatever generation saw it: memo
   *  it for the session and leave the console a line — no toast, no throw. */
  function fail(e: unknown): void {
    commandFailed = true;
    console.debug(
      "[wowsp] replay outcome resolution unavailable:",
      e instanceof Error ? e.message : e,
    );
  }

  /** Issue one round's call. Null when the host rejected it (memoised and
   *  logged above) — never rejects. */
  async function issue(paths: string[]): Promise<ReplayOutcomeResolution | null> {
    let call: Promise<ReplayOutcomeResolution>;
    try {
      call = api.resolveReplayOutcomes(paths, OUTCOME_ROUND_BUDGET);
    } catch (e) {
      fail(e);
      return null;
    }
    inflight = call;
    try {
      return await call;
    } catch (e) {
      fail(e);
      return null;
    } finally {
      // Identity-checked: a restart that already issued its own call owns
      // the slot now.
      if (inflight === call) inflight = null;
    }
  }

 async function run(gen: number): Promise<void> {
   let first = true;
   while (gen === generation && !commandFailed) {
     // Nothing left to ask: the chain ends here, with no yield and no call.
      const pending = pendingOutcomePaths(rows.value);
      if (pending.length === 0) return;
      const paths = pending.slice(0, OUTCOME_ROUND_PATH_CAP);
     if (!first) await yieldTick();
      first = false;
      if (gen !== generation) return;
      if (inflight) {
        // A retired round's call is still decoding on the backend: let it
        // settle (the owning round reports its own rejection) rather than
        // stack a second batch beside it.
        await inflight.then(() => undefined, () => undefined);
      }
      if (gen !== generation) return;
      const reply = await issue(paths);
      if (gen !== generation) return;
      // A rejection (memoised above): the chain ends.
      if (!reply) return;
      store.applyOutcomes(Array.isArray(reply.resolved) ? reply.resolved : []);
      // The round's PROOF of progress is the pending set shrinking (a reply
      // may carry entries that merge nothing — no outcome, a path no longer
      // shown). No progress means asking again cannot help: the chain ends,
      // and the rows stay bare until a later reload changes the input.
      if (pendingOutcomePaths(rows.value).length >= pending.length) return;
    }
  }

  watch(
    rows,
    (next, prev) => {
      if (!restartNeeded(prev, next)) return;
      ++generation;
      cancelYield();
      void run(generation);
    },
    { immediate: true },
  );
  onUnmounted(() => {
    ++generation;
    cancelYield();
  });
}
