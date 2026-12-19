import { computed, ref, watch, onBeforeUnmount } from "vue";

import { battleClockLabel, battleElapsedS } from "./battleClock";

/**
 * Elapsed battle clock. tempArenaInfo.json carries the battle start as a
 * "DD.MM.YYYY HH:MM:SS" local timestamp; we tick a re-render every second so
 * the live card and the rail entry can show the current battle time.
 *
 * The parse itself is shared with the bare-DOM overlay (see ./battleClock):
 * the live win-probability estimate samples on this clock, and two surfaces
 * disagreeing about how far into the battle we are would be two different
 * numbers for one battle.
 */
export function useBattleClock(dateTime: () => string | null | undefined) {
  const now = ref(Date.now());

  let timer: ReturnType<typeof setInterval> | null = null;
  function ensureTimer() {
    if (!timer) timer = setInterval(() => (now.value = Date.now()), 1000);
  }
  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  const elapsed = computed(() => battleElapsedS(dateTime(), now.value));

  watch(
    elapsed,
    (v) => {
      if (v != null) ensureTimer();
      else stopTimer();
    },
    { immediate: true },
  );
  onBeforeUnmount(stopTimer);

  const label = computed(() => battleClockLabel(elapsed.value));

  return { elapsed, label };
}
