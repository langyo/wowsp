/**
 * The /erp console's locale resolution + copy table.
 *
 * Two things share one locale:
 *
 * - the /feedback entry's own messages (`res/i18n/locales/<l>/feedback.json`,
 *   the 8-locale table this module used to own);
 * - the /erp entry's auth surfaces (`erp/authCopy.ts`), whose copy lives in
 *   `res/i18n/locales/<l>/erp.json` and which follows the FAMILY baseline
 *   (hikari's 11 locales) rather than the app's eight (2026-12-04 ruling).
 *
 * Every locale directory carries BOTH namespaces (scripts/check_i18n.py
 * enforces key parity against en-US), so adding a locale is a directory
 * plus both files — there is no second list to keep in sync.
 */
import { createI18n, type DefineLocaleMessage } from "vue-i18n";

import {
  bindErpAuthCopy,
  CONSOLE_LOCALE_STORAGE_KEY,
  ERP_LOCALES,
  fallbackCopy,
  pickConsoleLocale,
  type ErpAuthCopy,
} from "@/views/erp/authCopy";

/** The /feedback entry's locales — the app's own table, unchanged. */
export const FEEDBACK_LOCALES = [
  "en-US",
  "zh-CN",
  "zh-TW",
  "ja-JP",
  "ko-KR",
  "ru-RU",
  "fr-FR",
  "es-ES",
] as const;

import enUS from "@res/i18n/locales/en-US/feedback.json";
import zhCN from "@res/i18n/locales/zh-CN/feedback.json";
import zhTW from "@res/i18n/locales/zh-TW/feedback.json";
import jaJP from "@res/i18n/locales/ja-JP/feedback.json";
import koKR from "@res/i18n/locales/ko-KR/feedback.json";
import ruRU from "@res/i18n/locales/ru-RU/feedback.json";
import frFR from "@res/i18n/locales/fr-FR/feedback.json";
import esES from "@res/i18n/locales/es-ES/feedback.json";

import enErp from "@res/i18n/locales/en-US/erp.json";
import zhCNErp from "@res/i18n/locales/zh-CN/erp.json";
import zhTWErp from "@res/i18n/locales/zh-TW/erp.json";
import jaErp from "@res/i18n/locales/ja-JP/erp.json";
import koErp from "@res/i18n/locales/ko-KR/erp.json";
import ruErp from "@res/i18n/locales/ru-RU/erp.json";
import frErp from "@res/i18n/locales/fr-FR/erp.json";
import esErp from "@res/i18n/locales/es-ES/erp.json";
import arErp from "@res/i18n/locales/ar-SA/erp.json";
import ptErp from "@res/i18n/locales/pt-BR/erp.json";
import deErp from "@res/i18n/locales/de-DE/erp.json";

const TABLE: Record<string, DefineLocaleMessage> = {
  "en-US": enUS,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  "ja-JP": jaJP,
  "ko-KR": koKR,
  "ru-RU": ruRU,
  "fr-FR": frFR,
  "es-ES": esES,
};

/** `/erp` copy per locale, keyed by the SAME directory names as the file
 *  system (`res/i18n/locales/<locale>/erp.json`). The JSON carries the
 *  copy nested under `auth.*` (a namespace file, like every other locale
 *  table); the surfaces read it flat through `authCopy.ts`. */
/** `/erp` copy per locale as shipped (exported for the copy contract test,
 *  which proves the surfaces read THIS ladder and not the module
 *  fallbacks). */
export const ERP_TABLE: Record<string, ErpAuthCopy> = {
  "en-US": enErp.auth,
  "zh-CN": zhCNErp.auth,
  "zh-TW": zhTWErp.auth,
  "ja-JP": jaErp.auth,
  "ko-KR": koErp.auth,
  "ru-RU": ruErp.auth,
  "fr-FR": frErp.auth,
  "es-ES": esErp.auth,
  "ar-SA": arErp.auth,
  "pt-BR": ptErp.auth,
  "de-DE": deErp.auth,
};

/**
 * Resolve the locale for the whole console: an explicit `?lang=` (the
 * desktop app's hand-off links carry its own UI locale) outranks the saved
 * pick, which outranks the browser. See `pickConsoleLocale` for the
 * precedence and the short-tag / alias handling.
 *
 * Deliberately tolerant of a missing DOM (unit tests): no location, no
 * storage, no navigator — then `zh-CN`, the console's historical default.
 */
export function resolveConsoleLocale(): string {
  let query: string | null = null;
  let saved: string | null = null;
  let browser: string | null = null;
  try {
    query = new URLSearchParams(window.location.search).get("lang");
  } catch {
    /* no location */
  }
  try {
    saved = localStorage.getItem(CONSOLE_LOCALE_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
  try {
    browser = typeof navigator === "undefined" ? null : navigator.language;
  } catch {
    /* no navigator */
  }
  return pickConsoleLocale({ query, saved, browser });
}

/** Every locale the /erp copy table carries — the family baseline. */
export const ERP_COPY_LOCALES = ERP_LOCALES;

export function createFeedbackI18n() {
  return createI18n({
    legacy: false,
    locale: detectLocale(),
    fallbackLocale: "en-US",
    messages: TABLE,
  });
}

/**
 * Hand the /erp copy table to `erp/authCopy.ts` so every auth surface
 * (including ones mounted before an i18n instance exists) resolves through
 * it. Missing keys fall back per locale, then to English — never to a raw
 * code.
 */
export function bindErpCopy(): void {
  bindErpAuthCopy((locale) => ERP_TABLE[locale] ?? fallbackCopy(locale as never));
}

/** Resolve the `/erp` copy for `locale` — the SAME table `bindErpCopy`
 *  installs, WITHOUT the side effect. A surface that was imported after
 *  another one already bound a table (or that must never touch module
 *  state) resolves through this instead. */
export function erpCopyFor(locale: string): ErpAuthCopy {
  return ERP_TABLE[locale] ?? fallbackCopy(locale as never);
}

function detectLocale(): string {
  try {
    const wanted = new URLSearchParams(window.location.search)
      .get("lang")
      ?.toLowerCase();
    if (wanted) {
      const hit = FEEDBACK_LOCALES.find((code) => code.toLowerCase() === wanted);
      if (hit) return hit;
    }
  } catch {
    /* no location — fall through to the stored pick */
  }
  try {
    const saved = localStorage.getItem("wowsp-fb-locale");
    if (saved && saved in TABLE) return saved;
  } catch {
    /* storage unavailable */
  }
  const nav = navigator.language || "zh-CN";
  if (nav in TABLE) return nav;
  const short = nav.split("-")[0];
  const hit = FEEDBACK_LOCALES.find((code) => code.startsWith(`${short}-`));
  return hit ?? "zh-CN";
}
