/**
 * hikari runtime bootstrap for both console entries — the SAME calls the
 * website's main.ts makes (theme vars, font context, viewport policy).
 * hikari's initTheme() owns every --color-* token on the page; nothing
 * hand-rolls a palette here.
 */
import {
  applyViewportPolicy,
  initFontContext,
  initTheme,
  setLocale as setHikariLocale,
} from "@celestia-island/hikari";

import "@/styles/hikari.scss";

// The console locale → hikari dir mapping. Without this seeding the error
// card's built-in micro-labels would stay English in the zh UI, and an RFC
// error code (erp/authCopy.ts) would be worded in English under it.
import { hikariLocaleOf } from "./hikariLocale";

export function bootHikari(locale: string): void {
  document.documentElement.lang = locale;
  initTheme();
  initFontContext();
  applyViewportPolicy();
  void setHikariLocale(hikariLocaleOf(locale));
}
