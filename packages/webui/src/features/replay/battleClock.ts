/**
 * The battle clock — pure, zero imports, so every surface that needs battle
 * seconds agrees on what they mean: the Vue composable (useBattleClock) and
 * the bare-DOM Tab overlay both read THIS parse of tempArenaInfo's
 * "DD.MM.YYYY HH:MM:SS" start stamp.
 */

/** Parse "12.07.2026 21:45:00" (game-local) into a ms epoch, or null when
 *  the stamp is absent or malformed. */
export function battleStartMs(dt?: string | null): number | null {
  if (!dt) return null;
  const m = dt.match(/^(\d{2})\.(\d{2})\.(\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [, d, mo, y, hh, mm, ss] = m;
  const epoch = new Date(
    Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mm), Number(ss ?? "0"),
  ).getTime();
  return Number.isFinite(epoch) ? epoch : null;
}

/** Whole battle seconds elapsed at `nowMs`, or null when the start stamp is
 *  unreadable. Never negative — a clock skewed behind the stamp reads 0. */
export function battleElapsedS(
  dt: string | null | undefined,
  nowMs: number,
): number | null {
  const start = battleStartMs(dt);
  if (start == null) return null;
  return Math.max(0, Math.floor((nowMs - start) / 1000));
}

/** "12:34" / "1:02:03" battle-time label. */
export function battleClockLabel(elapsedS: number | null): string | null {
  if (elapsedS == null) return null;
  const h = Math.floor(elapsedS / 3600);
  const m = Math.floor((elapsedS % 3600) / 60);
  const s = elapsedS % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
