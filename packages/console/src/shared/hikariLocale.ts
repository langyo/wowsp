/**
 * Console locale (wowsp BCP 47) → hikari i18n dir — the ONE mapping, read
 * by both halves of the hikari bridge: the shell bootstrap
 * (`shared/theme.ts` seeds the component copy with it) and the auth copy
 * (an RFC code is worded from hikari's own catalog in the same dialect).
 *
 * Its own module on purpose: `shared/theme.ts` runs `initTheme` and imports
 * the stylesheet, so a module that only needs the mapping must not drag the
 * bootstrap in.
 *
 * The directory names are HIKARI's ACTUAL eleven, not a remembered subset:
 * `en`, `es`, `fr`, `ja`, `ko`, `ru`, `zh-Hans`, `zh-Hant` and — the three
 * this mapping used to drop — `de`, `ar`, `pt`. All three ship real copy in
 * hikari (each directory carries hundreds of keys that differ from `en`),
 * so sending them to `en` left German / Arabic / Portuguese users reading
 * English through a mapping that looked complete.
 *
 * Verified against the release's own `src/i18n/locales/` (0.55.543).
 */
const HIKARI_DIRS = ["ja", "ko", "ru", "fr", "es", "de", "ar", "pt"] as const;

export function hikariLocaleOf(locale: string): string {
  // `undefined` is not reachable from either caller today (the console's
  // locale resolver always answers a string), but the function is exported:
  // a future caller passing nothing must land on the English fallback, not on
  // a TypeError. An empty tag already falls through to "en" below.
  const tag = (locale ?? "").toLowerCase();
  if (tag.startsWith("zh")) {
    return /(^|[-_])(tw|hk|mo|hant)\b/.test(tag) ? "zh-Hant" : "zh-Hans";
  }
  const primary = tag.split(/[-_]/)[0];
  const dir = HIKARI_DIRS.find((candidate) => candidate === primary);
  // Everything else — a locale hikari has no directory for — reads English.
  return dir ?? "en";
}
