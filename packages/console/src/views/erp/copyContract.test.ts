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
 * `MUT:unknown-code-raw` (return the raw reason instead of a sentence),
 * `MUT:probe-code-unknown` (swap the upstream table's export for an empty
 * one: `invalid_grant` falls back to `errorUnknown` and the pin goes red),
 * `MUT:dialect-english` (hand `oauthErrorText` a hard-coded English
 * translator: the RFC sentence stops following the console locale).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { KNOWN_OAUTH_ERROR_CODES, oauthErrorText, useI18n } from "@celestia-island/hikari";

import { hikariLocaleOf } from "@/shared/hikariLocale";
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

/** Three hops up from this file (`erp` → `views` → `src` → the package
 *  root) — the file sits at `src/views/erp/<this>`, so the comment's old
 *  "twice" was a naming error, not a live bug: every consumer below
 *  (`LOCALES_DIR`, `WORKER_SRC`) was written two hops BACK from the
 *  package root to compensate. Both are now named what they are, which is
 *  a cleanup — the master suite was green at the time. */
const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
/** …and the repository's locale tree. */
const LOCALES_DIR = join(PKG_DIR, "..", "..", "res", "i18n", "locales");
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
  // The extraction lives in `workerReasons()` above: `PKG_DIR` is
  // `packages/console`, so the relay worker crate is its sibling one hop
  // back (`packages/pairing-relay/…`).
  const mintedReasons = workerReasons;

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
    expect((authErrorText("profile10005", "en-US")).startsWith("10005")).toBe(false);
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

/** The relay worker's source — the wire vocabulary's only authority. */
const WORKER_SRC = join(
  PKG_DIR,
  "..",
  "pairing-relay",
  "crates",
  "relay-worker",
  "src",
  "erp.rs",
);

/** Every `login_failed(&origin, "<lit>")` literal in the worker. */
function relayLiterals(): string[] {
  return [...readFileSync(WORKER_SRC, "utf8").matchAll(/login_failed\(&origin, "([a-z-]+)"\)/g)].map(
    (m) => m[1],
  );
}

/** The worker's literals plus the `profile<N>` family it formats. */
function workerReasons(): { literals: string[]; profileFamily: boolean } {
  const src = readFileSync(WORKER_SRC, "utf8");
  return { literals: relayLiterals(), profileFamily: /format!\("profile\{api_code\}"\)/.test(src) };
}

/** The copy key the module words a relay literal under — the pairing is
 *  read back through `authErrorText` in the test below; this is only the
 *  lookup the expectation is built from. */
function relayKeyOf(reason: string): string {
  const keys: Record<string, string> = {
    state: "errorState",
    config: "errorConfig",
    code: "errorCode",
    token: "errorToken",
    "profile-net": "errorProfileNet",
    "profile-shape": "errorProfileShape",
    unconfigured: "errorUnconfigured",
    denied: "errorDenied",
  };
  return keys[reason] ?? "";
}

/** The installed hikari's version, read from the tarball's manifest. */
function hikariPackageVersion(): string {
  const manifest = join(PKG_DIR, "node_modules", "@celestia-island", "hikari", "package.json");
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
}

/** `KNOWN_OAUTH_ERROR_CODES`' element type, without importing it twice. */
type KnownCodes = readonly string[];

describe("the upstream RFC table is what words a provider's code", () => {
  // The runtime self-check (ayane #91): the import must BE hikari's
  // function, not a local stand-in, and the tarball on disk must be the
  // release that carries the 37-code table. A green suite against the
  // wrong artifact is the failure mode this pins.
  const hikariVersion = (): number[] =>
    hikariPackageVersion().split("-")[0].split(".").map(Number);
  /** `a >= b` on dotted numeric versions. */
  const atLeast = (have: number[], want: number[]): boolean => {
    for (let i = 0; i < Math.max(have.length, want.length); i++) {
      const a = have[i] ?? 0;
      const b = want[i] ?? 0;
      if (a !== b) return a > b;
    }
    return true;
  };

  it("the installed hikari carries the error table (not a local copy)", () => {
    expect(typeof oauthErrorText).toBe("function");
    expect(Array.isArray(KNOWN_OAUTH_ERROR_CODES)).toBe(true);
    expect<KnownCodes>(KNOWN_OAUTH_ERROR_CODES).toContain("invalid_grant");
    // The 0.55.543 floor is the release that carries the whole 37-code
    // table (0.55.540 shipped a shorter one); a lock that resolves BELOW
    // it typechecks and even passes the echo pins, and is still wrong.
    expect(atLeast(hikariVersion(), [0, 55, 543]), `hikari ${hikariPackageVersion()}`).toBe(
      true,
    );
  });

  it("an RFC code the standard sets name is worded upstream — never `(code)`", () => {
    // `invalid_grant` is RFC 6749 §5.2's token-endpoint code: the one a
    // relay reports after a replayed code, i.e. exactly the case a user
    // needs a sentence for. It is NOT a relay-worker reason.
    const text = authErrorText("invalid_grant", "en-US");
    expect(text).not.toContain("invalid_grant");
    expect(text).not.toBe(fallbackCopy("en-US").errorUnknown.replace("{code}", "invalid_grant"));
    expect(text.startsWith("Sign-in failed")).toBe(false);
    // …and it is the upstream table's sentence, not a paraphrase of it.
    expect(text).toBe(oauthErrorText("invalid_grant", useI18n().t));
    // The whole §5.2 / OIDC / bearer surface is reachable, not just one code.
    for (const code of ["invalid_scope", "consent_required", "temporarily_unavailable", "insufficient_scope"]) {
      const sentence = authErrorText(code, "en-US");
      expect(sentence, `${code} fell through to errorUnknown`).not.toContain(`(${code})`);
      expect(sentence, `${code} is not the upstream sentence`).toBe(oauthErrorText(code, useI18n().t));
    }
  });

  it("the relay's own reasons win over the upstream table — same spelling, different meaning", () => {
    // Five of the relay's nine literals are ALSO upstream members, with
    // different meanings: its `state` is OIDC's "response no longer
    // valid", this relay's is the CSRF leg. The layering order is the only
    // thing that keeps them apart, so both halves are pinned.
    const { literals } = workerReasons();
    const upstreamOnly = literals.filter((r: string) => KNOWN_OAUTH_ERROR_CODES.includes(r as never));
    expect(upstreamOnly.sort(), "the collision this order exists for").toEqual([
      "code",
      "denied",
      "state",
      "token",
      "unconfigured",
    ]);
    for (const reason of literals) {
      const local = authErrorText(reason, "en-US");
      const copy = fallbackCopy("en-US");
      const expected =
        reason === "profile-net"
          ? copy.errorProfileNet
          : reason === "profile-shape"
            ? copy.errorProfileShape
            : (copy as unknown as Record<string, string>)[relayKeyOf(reason)];
      expect(local, `relay "${reason}"`).toBe(expected);
      // A colliding literal must NOT read as the upstream sentence.
      if (upstreamOnly.includes(reason)) {
        expect(local, `relay "${reason}" was reworded upstream`).not.toBe(
          oauthErrorText(reason, useI18n().t),
        );
      }
    }
    // The named pin from the task: `state` stays the local CSRF sentence.
    const zhState = authErrorText("state", "zh-CN");
    expect(zhState).toBe(fallbackCopy("zh-CN").errorState);
    expect(zhState).not.toBe(oauthErrorText("state", useI18n().t));
  });

  it("a code the table does NOT name keeps the console's own fail-open sentence", () => {
    // `errorUnknown` says "…Try again."; upstream's generic sentence says
    // "Unknown sign-in error" with no recovery advice. The raw code rides
    // the local sentence, exactly as #2165 shipped it.
    const text = authErrorText("feishu_tenant_mismatch", "en-US");
    expect(text).toBe(
      fallbackCopy("en-US").errorUnknown.replace("{code}", "feishu_tenant_mismatch"),
    );
    expect(text).not.toBe(oauthErrorText("feishu_tenant_mismatch", useI18n().t));
  });

  it("an RFC sentence follows the CONSOLE locale, not hikari's default", () => {
    const code = "invalid_scope";
    // The mapping is the whole truth about WHICH dialect a console locale
    // reads. hikari ships ELEVEN directories — `en`, `es`, `fr`, `ja`,
    // `ko`, `ru`, `zh-Hans`, `zh-Hant`, `de`, `ar`, `pt` — so every console
    // locale except an unknown tag has real copy upstream, and a mapping
    // that dropped `de`/`ar`/`pt` silently sent three languages to English.
    expect(hikariLocaleOf("zh-CN")).toBe("zh-Hans");
    expect(hikariLocaleOf("zh-TW")).toBe("zh-Hant");
    expect(hikariLocaleOf("ja-JP")).toBe("ja");
    expect(hikariLocaleOf("ru-RU")).toBe("ru");
    expect(hikariLocaleOf("de-DE")).toBe("de");
    expect(hikariLocaleOf("ar-SA")).toBe("ar");
    expect(hikariLocaleOf("pt-BR")).toBe("pt");
    // …and the fallback is reserved for a tag hikari has no directory for.
    expect(hikariLocaleOf("xx-YY")).toBe("en");

    // The English answer is the one computable without asking hikari: the
    // table constant. A branch that forgot to reach the upstream table (or
    // a stand-in that is not hikari's function) cannot produce it.
    const en = authErrorText(code, "en-US");
    expect(en).toBe(oauthErrorText(code));
    expect(en).not.toContain("invalid_scope");

    // THE pin. A translator keyed by the bare wire code instead of
    // hikari's `hikari::oauthError.<code>` answers every lookup with
    // `undefined`, `oauthErrorText`'s `?? fallback` renders the English
    // constant, and the screen is English in every locale while every
    // other assertion above still holds. Real catalogue text is the only
    // thing that catches it.
    const zh = authErrorText(code, "zh-CN");
    const zhTw = authErrorText(code, "zh-TW");
    const ja = authErrorText(code, "ja-JP");
    expect(zh, "zh-CN must read Chinese, not hikari's English fallback").toMatch(
      /[\u4e00-\u9fff]/,
    );
    expect(ja, "ja-JP must reach hikari's ja catalogue").toMatch(/[\u3040-\u30ff]/);
    expect(zh).not.toBe(en);
    expect(ja).not.toBe(en);
    // Traditional and Simplified are different catalogues upstream, so the
    // zh script pin holds for both console spellings.
    expect(zhTw).toMatch(/[\u4e00-\u9fff]/);
    expect(zhTw).not.toBe(zh);
  });

  it("the mapping covers every directory the installed hikari actually ships", () => {
    // The whitelist in `shared/hikariLocale.ts` is a hand-kept list, and it
    // was ALREADY one language short three times over (`de`, `ar`, `pt`
    // shipped and were mapped to `en`). Read the release's own locale
    // directory set and require a mapping for each — a new hikari language
    // must show up here as a missing mapping, never as silent English.
    const localesDir = join(
      PKG_DIR,
      "node_modules",
      "@celestia-island",
      "hikari",
      "src",
      "i18n",
      "locales",
    );
    const shipped = readdirSync(localesDir, { withFileTypes: true })
      .filter((entry: { isDirectory(): boolean }) => entry.isDirectory())
      .map((entry: { name: string }) => entry.name);
    expect(shipped.length, `hikari ships ${shipped.join(", ")}`).toBeGreaterThanOrEqual(11);
    // `en` is the fallback of the mapping and has no console locale of its
    // own to translate; `zh-Hans` / `zh-Hant` are reached through the zh
    // region rule. Everything else must be a directory the mapping names.
    const viaConsoleTag: Record<string, string> = {
      "zh-Hans": "zh-CN",
      "zh-Hant": "zh-TW",
    };
    for (const dir of shipped) {
      if (dir === "en") continue;
      const consoleLocale = viaConsoleTag[dir] ?? `${dir}-XX`;
      expect(hikariLocaleOf(consoleLocale), `hikari dir "${dir}" has no mapping`).toBe(dir);
    }
  });

  it("every console locale words the whole upstream table without a raw code", () => {
    for (const locale of ERP_LOCALES) {
      for (const code of KNOWN_OAUTH_ERROR_CODES) {
        // The relay's literals and `access_denied` are answered earlier by
        // design; everything else in the table must come back worded.
        if (code === "access_denied" || relayLiterals().includes(code)) continue;
        const text = authErrorText(code, locale);
        expect(text.trim().length, `${locale}/${code}`).toBeGreaterThan(0);
        expect(text, `${locale}/${code}`).not.toContain("{code}");
        expect(text, `${locale}/${code} echoes the code`).not.toContain(`(${code})`);
      }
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
