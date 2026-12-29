/**
 * LiveView's half of the post-battle review wiring: hands the page's two
 * battle signals to stores/battleKudos, which owns the lookups and the
 * judgment.
 *
 *  - ARM follows every arena replacement and every cluster change. That is
 *    deliberately broader than the battle stamp: the 3 s poll replaces the
 *    arena object without changing the battle, and the store's `arm` is
 *    idempotent — each call simply re-reads its gates (pref, roster, mode,
 *    cluster), so a gate that opens mid-battle is honoured at the next
 *    tick.
 *  - SETTLE follows the settling poll's latched replay.
 *
 * The FIRST arm is handed back to the caller instead of firing here. Only
 * this page's poll maintains the ended flag, so at mount it can still read
 * `false` for a battle that ended while the page was unmounted — LiveView
 * arms once its first arena refresh has answered.
 */
import { watch } from "vue";

import type { ArenaInfo } from "@/api";
import { useBattleKudosStore } from "@/stores/battleKudos";

/** The page state the wiring reads — plain getters, so the wiring is
 *  testable without mounting the page. */
export interface LiveKudosSource {
  arena: () => ArenaInfo | null;
  realm: () => string;
  ended: () => boolean;
  settledReplay: () => string | null;
}

/** Returns the first-arm function the caller runs once its initial arena
 *  read has settled. */
export function useLiveKudos(source: LiveKudosSource): () => void {
  const kudos = useBattleKudosStore();
  const arm = (): void => kudos.arm(source.arena(), source.realm(), source.ended());
  // Element-wise sources: a same-battle poll refresh replaces the arena
  // object and re-arms (idempotently); an unchanged arena stays silent.
  watch([source.arena, source.realm], arm);
  watch(source.settledReplay, (replay) => {
    if (replay) kudos.settle(replay, source.arena());
  });
  return arm;
}
