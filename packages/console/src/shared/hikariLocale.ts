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
 * Hikari carries copy for these eleven languages; everything else falls
 * back to English.
 */
export function hikariLocaleOf(locale: string): string {
  const tag = locale.toLowerCase();
  if (tag.startsWith("zh")) {
    return /(^|[-_])(tw|hk|mo|hant)\b/.test(tag) ? "zh-Hant" : "zh-Hans";
  }
  const primary = tag.split(/[-_]/)[0];
  return ["ja", "ko", "ru", "fr", "es"].includes(primary) ? primary : "en";
}
