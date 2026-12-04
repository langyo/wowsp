/**
 * The /erp auth copy module must cover EVERY message the surfaces render.
 *
 * Why this exists: `authCopy.ts` ships the English copy as the runtime
 * fallback for locales the injected table did not fill, so that table is a
 * second, hand-kept copy of `res/i18n/locales/en-US/erp.json`. `check_i18n`
 * compares locale FILES with each other and never looks at the module — a
 * key added to the JSON and forgotten in the module would silently degrade
 * to English at runtime with every gate green. This suite closes that gap.
 *
 * It also proves the fail-open paths are real: a half-empty injected table
 * and an unknown locale must both still render a sentence.
 *
 * MUT anchors: `MUT:missing-key-blank` (drop the per-locale fill),
 * `MUT:unknown-code-raw` (return the raw reason instead of a sentence).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { ERP_TABLE, erpCopyFor } from "@/shared/i18n";

import {
  authErrorText,
  bindErpAuthCopy,
  classifyAuthFailure,
  CONSOLE_LOCALE_STORAGE_KEY,
  copyFor,
  ERP_LOCALES,
  fallbackCopy,
  landsOnFailedScreen,
  normalizeReason,
  pickConsoleLocale,
  PROBE_REFUSED_REASON,
  type ErpAuthCopy,
} from "./authCopy";

/** Twice `src/views/erp` → the console package root. */
const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** …and the repository's locale tree. */
const LOCALES_DIR = join(PKG_DIR, "..", "..", "..", "res", "i18n", "locales");
const readCopy = (locale: string): ErpAuthCopy =>
  (JSON.parse(readFileSync(join(LOCALES_DIR, locale, "erp.json"), "utf8")) as { auth: ErpAuthCopy })
    .auth;

afterEach(() => {
  // The binding is module state: leave it as the app leaves it (English
  // fallbacks), never a test's half-built table.
  bindErpAuthCopy((locale) => fallbackCopy(locale as never));
});

describe("locale files vs the module's fallbacks", () => {
  it("every family locale has a directory with the full key set", () => {
    expect(ERP_LOCALES).toHaveLength(11);
    const dirs = readdirSync(LOCALES_DIR, { withFileTypes: true })
      .filter((entry: { isDirectory(): boolean }) => entry.isDirectory())
      .map((entry: { name: string }) => entry.name);
    const keys = Object.keys(fallbackCopy("en-US")).sort();
    for (const locale of ERP_LOCALES) {
      expect(dirs, `${locale} directory`).toContain(locale);
      const copy = readCopy(locale);
      expect(Object.keys(copy).sort(), `${locale} key set`).toEqual(keys);
      for (const [key, value] of Object.entries(copy)) {
        expect(value.trim(), `${locale}.${key}`).not.toBe("");
      }
    }
  });

  it("the module's English fallback IS the shipped en-US table (no silent drift)", () => {
    expect(readCopy("en-US")).toEqual(fallbackCopy("en-US"));
  });

  it("the surfaces' copy resolver reads the shipped table, NOT the module fallback (MUT:copy-not-bound)", () => {
    // `erpCopyFor` is what ErpApp / PeopleView resolve through. Both
    // ladders agree on the shipped strings (that is pinned above), so this
    // test proves WHICH one is read by swapping one entry and looking for
    // it — a resolver that silently degraded to the module fallbacks would
    // never see the swap.
    const live = "オンライン";
    const shipped = readCopy("ja-JP");
    ERP_TABLE["ja-JP"] = { ...shipped, loginTitle: live };
    try {
      expect(erpCopyFor("ja-JP").loginTitle).toBe(live);
    } finally {
      ERP_TABLE["ja-JP"] = shipped;
    }
    expect(erpCopyFor("ja-JP").loginTitle).toBe(shipped.loginTitle);
  });

  it("zh-Hans is really translated — every string, not a copied English table", () => {
    const zh = readCopy("zh-CN");
    expect(zh).toEqual(fallbackCopy("zh-CN"));
    for (const [key, value] of Object.entries(zh)) {
      expect(value, `zh-CN.${key}`).toMatch(/[\u4e00-\u9fff]/);
    }
    // …and it differs from English everywhere that matters (a table that
    // simply echoed English would still "be Chinese-free" per-key above).
    const en = readCopy("en-US") as unknown as Record<string, string>;
    for (const key of Object.keys(zh) as (keyof ErpAuthCopy)[]) {
      if (key === "navTitle") continue; // same loanword in zh-TW
      expect(zh[key], `zh-CN.${key}`).not.toBe(en[key]);
    }
  });

  it("no locale's sentence carries an unresolved placeholder", () => {
    for (const locale of ERP_LOCALES) {
      for (const reason of ["denied", "unconfigured", "state", "access_denied", "zzz"]) {
        expect(authErrorText(reason, locale)).not.toContain("{code}");
      }
    }
  });
});

describe("fail-open copy (MUT:missing-key-blank)", () => {
  it("a half-empty injected table falls back per key, never to a blank sentence", () => {
    const zh = fallbackCopy("zh-CN");
    bindErpAuthCopy(() => ({ ...zh, errorDenied: "", forbiddenTitle: "" }));
    expect(copyFor("zh-CN").errorDenied).toBe(zh.errorDenied);
    expect(copyFor("zh-CN").forbiddenTitle).toBe(zh.forbiddenTitle);
    // A locale the console ships NO fallback for degrades to English.
    bindErpAuthCopy(() => ({ errorDenied: "x" }) as ErpAuthCopy);
    expect(copyFor("xx-YY").loginTitle).toBe(fallbackCopy("en-US").loginTitle);
    expect(copyFor("xx-YY").errorDenied).toBe("x");
  });

  it("an unknown locale resolves to English, never to nothing", () => {
    expect(copyFor("xx-YY").loginTitle).toBe(fallbackCopy("en-US").loginTitle);
  });
});

describe("reason codes become sentences (MUT:unknown-code-raw)", () => {
  it("the relay's own reasons use the active locale", () => {
    const zh = fallbackCopy("zh-CN");
    expect(authErrorText("denied", "zh-CN")).toBe(zh.errorDenied);
    expect(authErrorText("unconfigured", "zh-CN")).toBe(zh.errorUnconfigured);
    expect(authErrorText("state", "zh-CN")).toBe(zh.errorState);
  });

  it("a provider's RFC 6749 access_denied is worded, not echoed", () => {
    const text = authErrorText("access_denied", "en-US");
    expect(text).toBe(fallbackCopy("en-US").errorAccessDenied);
    expect(text).not.toContain("access_denied");
  });

  it("an unknown code is NAMED inside a translated sentence", () => {
    const text = authErrorText("brand_new_code", "en-US");
    expect(text).toBe(fallbackCopy("en-US").errorUnknown.replace("{code}", "brand_new_code"));
    // …the sentence leads, the token follows.
    expect(text.startsWith("brand_new_code")).toBe(false);
    // An empty / absent reason still renders something readable.
    expect(authErrorText("", "en-US")).toBe(
      fallbackCopy("en-US").errorUnknown.replace("{code}", "unknown"),
    );
    expect(authErrorText(null, "en-US")).toBe(authErrorText("unknown", "en-US"));
  });

  it("normalizes case / whitespace so one code has one sentence", () => {
    expect(normalizeReason("  Access_Denied ")).toBe("access_denied");
    expect(authErrorText("Access_Denied", "en-US")).toBe(authErrorText("access_denied", "en-US"));
    expect(authErrorText(undefined, "en-US")).toBe(authErrorText("unknown", "en-US"));
  });

  it("en and zh-Hans word the same code differently (both are real translations)", () => {
    for (const reason of ["denied", "unconfigured", "state", "access_denied", "zzz"]) {
      expect(authErrorText(reason, "zh-CN"), reason).not.toBe(authErrorText(reason, "en-US"));
    }
  });
});

describe("the worker's whole mint vocabulary is worded (MUT:worker-verb-not-mapped)", () => {
  // The literals here are read from the worker's own source, so a reason the
  // relay starts minting tomorrow shows up as a RED here rather than as a raw
  // token on someone's screen. Source of truth:
  // packages/pairing-relay/crates/relay-worker/src/erp.rs `login_failed` calls.
  // `PKG_DIR` is `packages/console`; the relay worker crate is its SIBLING
  // under `packages/`, so this is `../pairing-relay/…` — i.e. two hops back
  // from `src/views/erp`.
  const WORKER_SRC = join(PKG_DIR, "..", "..", "pairing-relay", "crates", "relay-worker", "src", "erp.rs");

  /** Every `login_failed(&origin, "<lit>")` literal, plus the one format! family. */
  function mintedReasons(): { literals: string[]; profileFamily: boolean } {
    const src = readFileSync(WORKER_SRC, "utf8");
    const literals = [...src.matchAll(/login_failed\(&origin, "([a-z-]+)"\)/g)].map((m) => m[1]);
    const profileFamily = /format!\("profile\{api_code\}"\)/.test(src);
    return { literals, profileFamily };
  }

  it("every login_failed literal in the worker resolves to copy, not to errorUnknown", () => {
    const { literals, profileFamily } = mintedReasons();
    // Guard the extractor itself: an empty set would make the loop vacuous.
    expect(literals.length).toBeGreaterThanOrEqual(8);
    expect(profileFamily).toBe(true);
    const unknown = fallbackCopy("en-US").errorUnknown;
    // One copy property that holds for EVERY key: none of the sentences
    // interpolates anything — the only `{code}` slots are `errorUnknown`
    // (unnamed) and `errorProfileCode` (reached through the family arm).
    const plain = Object.entries(fallbackCopy("en-US"))
      .filter(([, value]) => !value.includes("{code}"))
      .map(([, value]) => value);
    for (const reason of literals) {
      const text = authErrorText(reason, "en-US");
      expect(text, `mint "${reason}" falls through to errorUnknown`).not.toBe(
        unknown.replace("{code}", reason),
      );
      // An echo test on the substring is useless — "config" lives inside
      // "configured". What matters is WHERE it came from: a named key, or
      // the unknown fallback carrying it in the {code} slot.
      expect(text, `mint "${reason}" appears outside a {code} slot`).not.toContain(
        `(${reason})`,
      );
      expect(plain, `mint "${reason}" is not a shipped sentence`).toContain(text);
    }
  });

  it("the profile<N> family keeps the sentence and only the number rides {code}", () => {
    const code = fallbackCopy("en-US").errorProfileCode;
    expect(authErrorText("profile10005", "en-US")).toBe(code.replace("{code}", "10005"));
    expect(authErrorText("profile10005", "en-US").startsWith("10005")).toBe(false);
    // The two dash-suffixed reasons are NAMED members, not this family.
    expect(authErrorText("profile-net", "en-US")).toBe(fallbackCopy("en-US").errorProfileNet);
    expect(authErrorText("profile-shape", "en-US")).toBe(fallbackCopy("en-US").errorProfileShape);
    expect(authErrorText("profile-net", "en-US")).not.toBe(
      code.replace("{code}", "-net"),
    );
  });

  it("a rejected session probe has its own neutral sentence", () => {
    const text = authErrorText(PROBE_REFUSED_REASON, "en-US");
    expect(text).toBe(fallbackCopy("en-US").errorProbe);
    // …and it is NOT the terminal screen: a probe refusal is transient.
    expect(landsOnFailedScreen(PROBE_REFUSED_REASON)).toBe(false);
  });

  it("every locale words every minted reason in its own language", () => {
    const { literals } = mintedReasons();
    const reasons = [...literals, "profile10005", PROBE_REFUSED_REASON];
    for (const locale of ERP_LOCALES) {
      for (const reason of reasons) {
        const text = authErrorText(reason, locale);
        expect(text.trim().length, `${locale}/${reason}`).toBeGreaterThan(0);
        expect(text, `${locale}/${reason}`).not.toContain("{code}");
      }
    }
    for (const reason of reasons) {
      expect(authErrorText(reason, "zh-CN"), reason).not.toBe(authErrorText(reason, "en-US"));
      expect(authErrorText(reason, "ja-JP"), reason).not.toBe(authErrorText(reason, "en-US"));
    }
  });
});

describe("401 vs 403 — one split, two verdicts (MUT:403-as-401)", () => {
  it.each([
    ["forbidden", "forbidden"],
    ["HTTP 403", "forbidden"],
    [new Error("forbidden"), "forbidden"],
    [new Error("HTTP 403"), "forbidden"],
    [new Error(" forbidden\n"), "forbidden"],
    ["unauthorized", "unauthorized"],
    ["HTTP 401", "unauthorized"],
    [new Error("unauthorized"), "unauthorized"],
    [new Error("HTTP 401"), "unauthorized"],
    [" HTTP 401 ", "unauthorized"],
    ["contact:missing_scope", "other"],
    [new Error("HTTP 500"), "other"],
    [undefined, "other"],
    [null, "other"],
  ])("classifies %s as %s", (input, verdict) => {
    expect(classifyAuthFailure(input)).toBe(verdict);
  });

  it("the two auth verdicts are never the same answer", () => {
    // The census defect in one line: one predicate, one recovery.
    expect(classifyAuthFailure("forbidden")).not.toBe(classifyAuthFailure("unauthorized"));
  });
});

describe("which failed sign-in is terminal (MUT:transient-goes-terminal)", () => {
  it("standing verdicts are terminal; transient ones keep the form", () => {
    expect(landsOnFailedScreen("denied")).toBe(true);
    expect(landsOnFailedScreen("unconfigured")).toBe(true);
    expect(landsOnFailedScreen("state")).toBe(false);
    expect(landsOnFailedScreen("access_denied")).toBe(false);
    expect(landsOnFailedScreen("")).toBe(false);
    expect(landsOnFailedScreen(null)).toBe(false);
    // Same normalization as the copy, so the screen matches the sentence.
    expect(landsOnFailedScreen(" Denied ")).toBe(true);
  });
});

describe("console locale precedence (MUT:locale-precedence)", () => {
  const source = (query: string | null, saved: string | null, browser: string | null) => ({
    query,
    saved,
    browser,
  });

  it("the hand-off parameter wins over the stored pick and the browser", () => {
    expect(pickConsoleLocale(source("ja-JP", "de-DE", "fr-FR"))).toBe("ja-JP");
    expect(pickConsoleLocale(source(null, "de-DE", "fr-FR"))).toBe("de-DE");
    expect(pickConsoleLocale(source(null, null, "fr-FR"))).toBe("fr-FR");
  });

  it("short tags, underscores and hikari's zh spelling all land on a real locale", () => {
    expect(pickConsoleLocale(source("pt", null, null))).toBe("pt-BR");
    expect(pickConsoleLocale(source("zh_CN", null, null))).toBe("zh-CN");
    expect(pickConsoleLocale(source("zh-Hans", null, null))).toBe("zh-CN");
    expect(pickConsoleLocale(source("ar", null, null))).toBe("ar-SA");
    expect(pickConsoleLocale(source("en", null, null))).toBe("en-US");
  });

  it("an unknown value falls through to the next source, then to the default", () => {
    expect(pickConsoleLocale(source("xx-YY", "ko-KR", null))).toBe("ko-KR");
    expect(pickConsoleLocale(source(null, null, null))).toBe("zh-CN");
  });

  it("the storage key is the console's own (not the feedback entry's)", () => {
    expect(CONSOLE_LOCALE_STORAGE_KEY).toBe("wowsp-console-locale");
  });
});
