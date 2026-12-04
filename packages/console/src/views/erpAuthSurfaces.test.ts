/**
 * The mounted /erp auth surfaces — real Vue mounts against the INSTALLED
 * hikari (0.55.539), not stubs.
 *
 * What this pins (census §2.4 S0/S1, the family ruling of 2026-12-04):
 *
 * 1. the sign-in panel is `HkAuthScreen` + `HkAuthCard`, and a transient
 *    failure reason renders ABOVE the form as an alert — never as the
 *    card's form body (that was the S0: the reason sat in `default`);
 * 2. the card's geometry is hikari's: no host `.erp-login-wrap`
 *    `100dvh`/flex centering, no inline auth stylesheet;
 * 3. a standing failure lands on `HkAuthHandoff status="failed"` with BOTH
 *    actions — upstream's default is `["back"]` only, so `retry` must be
 *    passed explicitly (census §1.2 / §5.2);
 * 4. a session the console ended lands on `status="expired"`;
 * 5. retry / back move the real state machine (retry → the OAuth entry,
 *    back → the card).
 *
 * MUT anchors: `MUT:reason-in-default-slot` (reason back inside the card
 * body), `MUT:no-explicit-retry` (drop the `actions` prop),
 * `MUT:back-login-only` (both buttons wired to the login card).
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

import { bindErpAuthCopy, fallbackCopy, type ErpAuthCopy } from "./erp/authCopy";

/**
 * `vi.mock` factories are hoisted ABOVE the imports, so they cannot close
 * over anything this file imports. These stubs live with the factories and
 * are read from the module namespace after the dynamic import instead.
 */
const h = vi.hoisted(() => ({
  SESSION: { ok: false } as Record<string, unknown>,
  SESSION_CALLS: { count: 0 },
  LOGOUT: { count: 0 },
  LOGIN: { count: 0 },
  LOCALE: "zh-CN",
  /** Set by a test to make the session probe REFUSE (4xx/5xx) instead of
   *  answering `ok:false`. */
  SESSION_REJECT: false,
}));

vi.mock("@/shared/api", () => ({
  getErpSession: async () => {
    h.SESSION_CALLS.count += 1;
    if (h.SESSION_REJECT) throw new Error("HTTP 500");
    return { ...h.SESSION };
  },
  erpLogout: async () => {
    h.LOGOUT.count += 1;
  },
  erpLogin: () => {
    h.LOGIN.count += 1;
  },
}));

// `@/shared/i18n` pulls EVERY locale namespace (the console's 11 locale
// tables) — and it is mocked out by thunk in PeopleView.test.ts in a
// parallel file. Here the real copy tables are bound by hand from the
// shipped erp.json files, so this file proves the surfaces read the
// SHIPPED copy, not the module's fallback.
// Only the RESOLUTION is stubbed (it reads window/localStorage, which this
// suite does not care about); the copy itself is the real shipped table,
// read straight off disk by `erpCopyFor`.
vi.mock("@/shared/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/i18n")>();
  return { ...actual, resolveConsoleLocale: () => h.LOCALE };
});

/** Land on a given URL (the console reads ?login / ?reason / ?lang). */
function at(href: string): void {
  window.history.replaceState(null, "", href);
}

/** Console package root — every fixture path below resolves from here. */
const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The console's own strings come from the SHIPPED locale tables, so the
 * suite binds them exactly the way main-erp.ts does (the component's
 * module-level fallbacks are the safety net, not the normal path).
 */
/** Mount the console with `locale` resolved (ErpApp resolves it once). */
async function mountApp(locale = "zh-CN"): Promise<VueWrapper> {
  h.LOCALE = locale;
  await bindShippedCopy();
  const { default: ErpApp } = await import("./ErpApp");
  const wrapper = mount(ErpApp, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

let wrapper: VueWrapper | null = null;

/** The shipped copy for one console locale. */
function readCopy(locale: string): ErpAuthCopy {
  return (
    JSON.parse(
      readFileSync(join(PKG_DIR, "..", "..", "res", "i18n", "locales", locale, "erp.json"), "utf8"),
    ) as { auth: ErpAuthCopy }
  ).auth;
}

/** Bind the shipped per-locale erp.json tables the way main-erp does. */
async function bindShippedCopy(): Promise<void> {
  const { bindErpAuthCopy } = await import("./erp/authCopy");
  bindErpAuthCopy(
    (locale) =>
      JSON.parse(
        readFileSync(
          join(PKG_DIR, "..", "..", "res", "i18n", "locales", locale, "erp.json"),
          "utf8",
        ),
      ).auth,
  );
}



beforeEach(() => {
  h.SESSION = { ok: false };
  h.SESSION_REJECT = false;
  h.SESSION_CALLS.count = 0;
  h.LOGOUT.count = 0;
  h.LOGIN.count = 0;
  bindErpAuthCopy((locale) => fallbackCopy(locale as never));
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("sign-in panel — hikari's shell and card (MUT:reason-in-default-slot)", () => {
  it("renders HkAuthScreen + HkAuthCard with the form action, and no host centering wrapper", async () => {
    at("?lang=zh-CN");
    wrapper = await mountApp();
    const root = wrapper.element as HTMLElement;

    expect(root.querySelector(".hk-auth-screen")).not.toBeNull();
    expect(root.querySelector(".s-auth-card")).not.toBeNull();
    // The retired hand-rolled geometry must not come back…
    expect(root.querySelector(".erp-login-wrap")).toBeNull();
    expect(root.querySelector(".erp-login-col")).toBeNull();
    // …nor may the view's own stylesheet carry it (the inline <style>
    // stays for the admin tables, never for auth geometry).
    const style = root.querySelector("style")?.textContent ?? "";
    expect(style).not.toContain("erp-login");
    expect(style).not.toContain("100dvh");
    // The action the user needs is on screen, in the console's locale.
    expect(root.textContent).toContain(fallbackCopy("zh-CN").loginAction);
  });

  it("shows a transient failure reason ABOVE the form — outside the card's body (MUT:reason-in-default-slot)", async () => {
    at("?login=failed&reason=state&lang=zh-CN");
    wrapper = await mountApp();
    const card = document.body.querySelector(".s-auth-card");
    expect(card).not.toBeNull();

    // The reason is the family's icon-led error alert…
    const alert = document.body.querySelector(".erp-auth-stack > .hk-alert");
    expect(alert).not.toBeNull();
    expect(alert!.classList.contains("hk-alert-error")).toBe(true);
    expect(alert!.textContent).toContain(fallbackCopy("zh-CN").errorState);

    // …stacked ABOVE the card, not inside it: HkAuthCard's only body slot
    // is `default` (its form area), so an alert "in the card" IS the card
    // body — the census' S0. Both properties are required to catch it:
    // the alert must sit in the stage stack, AND the card must follow it.
    const stack = card!.closest(".erp-auth-stack");
    expect(stack).not.toBeNull();
    expect(card!.contains(alert!)).toBe(false);
    expect(stack!.firstElementChild).toBe(alert);

    // The card's form area stays empty: the action is the footer row.
    expect(card!.querySelector(".s-auth-form")?.textContent?.trim()).toBe("");
    // The way forward stays on screen.
    expect(card!.textContent).toContain(fallbackCopy("zh-CN").loginAction);
  });

  it("shows no alert at all for a plain unauthenticated visit", async () => {
    at("?lang=zh-CN");
    wrapper = await mountApp();
    expect(wrapper.element.querySelector(".hk-alert")).toBeNull();
    expect(wrapper.element.querySelector(".hk-auth-handoff")).toBeNull();
  });
});

describe("failed terminal screen — HkAuthHandoff with retry AND back (MUT:no-explicit-retry)", () => {
  it("lands a standing verdict on the failed hand-off, with two actions", async () => {
    at("?login=failed&reason=denied&lang=zh-CN");
    wrapper = await mountApp();
    const handoff = wrapper.element.querySelector(".hk-auth-handoff--failed");
    expect(handoff).not.toBeNull();
    // The terminal screen replaces the sign-in panel — no form underneath.
    expect(wrapper.element.querySelector(".s-auth-form")).toBeNull();

    const copy = fallbackCopy("zh-CN");
    expect(handoff!.textContent).toContain(copy.failedTitle);
    expect(handoff!.textContent).toContain(copy.errorDenied);

    // THE explicit half of the family ruling: upstream's failed default is
    // ["back"] only, so two buttons prove `actions` was passed.
    // Upstream's own labels ("Try again" / "Back to sign in" in hikari
    // 0.55.539 without a bound locale table) prove BOTH built-ins rendered;
    // with a table bound they read localized. Count is what matters here.
    const buttons = [...handoff!.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(buttons).toHaveLength(2);
    expect(buttons.every((label) => !!label && label.length > 0)).toBe(true);
  });

  it("also lands `unconfigured` there (the allowlist itself is empty)", async () => {
    at("?login=failed&reason=unconfigured&lang=en-US");
    wrapper = await mountApp("en-US");
    expect(wrapper.element.querySelector(".hk-auth-handoff--failed")).not.toBeNull();
    expect(wrapper.element.textContent).toContain(fallbackCopy("en-US").errorUnconfigured);
  });

  it("keeps the card for a transient reason instead of a dead end", async () => {
    at("?login=failed&reason=state&lang=zh-CN");
    wrapper = await mountApp();
    expect(wrapper.element.querySelector(".hk-auth-handoff")).toBeNull();
    expect(wrapper.element.querySelector(".s-auth-card")).not.toBeNull();
  });
});

describe("the terminal screen's actions move the real state machine (MUT:back-login-only)", () => {
  it("retry goes back out to the OAuth entry; back returns to the card", async () => {
    at("?login=failed&reason=denied&lang=zh-CN");
    wrapper = await mountApp();
    const handoff = wrapper.element.querySelector(".hk-auth-handoff--failed")!;
    const [retry, back] = [...handoff.querySelectorAll("button")];

    await retry.dispatchEvent(new Event("click"));
    await flushPromises();
    expect(h.LOGIN.count).toBe(1);

    await back.dispatchEvent(new Event("click"));
    await flushPromises();
    expect(wrapper.element.querySelector(".hk-auth-handoff")).toBeNull();
    expect(wrapper.element.querySelector(".s-auth-card")).not.toBeNull();
    // The login card the user lands on carries no stale failure alert.
    expect(wrapper.element.querySelector(".hk-alert")).toBeNull();
  });
});

describe("the relay's whole failure vocabulary on the mounted surface (MUT:worker-verb-not-mapped)", () => {
  // Probes every reason the relay worker actually mints, so a new one cannot
  // ship as a raw token on the card. Mirrors `copyContract`'s worker-derived
  // list; here it is the RENDERED sentence that is checked.
  const WORKER = ["state", "config", "code", "token", "profile-net", "profile-shape", "unconfigured", "denied"];

  it.each(WORKER)("renders a readable sentence for reason=%s", async (reason) => {
    at(`?login=failed&reason=${reason}&lang=en-US`);
    wrapper = await mountApp("en-US");
    const els = [...(wrapper.element as HTMLElement).querySelectorAll("h1, .hk-alert-text, button")]
      .map((el) => el.textContent?.trim() ?? "");
    const shown = els.join("\n");
    // Never the bare token, never the unknown-wrapped token.
    expect(shown).not.toContain(`(${reason})`);
    const copy = readCopy("en-US");
    const expected = {
      state: copy.errorState,
      config: copy.errorConfig,
      code: copy.errorCode,
      token: copy.errorToken,
      "profile-net": copy.errorProfileNet,
      "profile-shape": copy.errorProfileShape,
    } as Record<string, string>;
    if (expected[reason]) expect(shown).toContain(expected[reason]);
    // The allowlist verdicts are the terminal screen (both ways out).
    if (reason === "denied" || reason === "unconfigured") {
      expect(wrapper.element.querySelector(".hk-auth-handoff--failed")).not.toBeNull();
    }
  });

  it("renders the profile<N> family with the provider's number as detail", async () => {
    at("?login=failed&reason=profile10005&lang=en-US");
    wrapper = await mountApp("en-US");
    const shown = [...(wrapper.element as HTMLElement).querySelectorAll("h1, .hk-alert-text")]
      .map((el) => el.textContent?.trim() ?? "")
      .join("\n");
    expect(shown).toContain(readCopy("en-US").errorProfileCode.replace("{code}", "10005"));
  });

  it("a REFUSED session probe says so instead of showing a blank card (MUT:probe-refusal-silent)", async () => {
    // The session call does not ANSWER (the worker 4xx/5xx'd) — before this
    // piece the card rendered with no alert at all, which reads as "your
    // account is broken" with no words for it.
    h.SESSION_REJECT = true;
    at("?lang=en-US");
    wrapper = await mountApp("en-US");
    const alert = (wrapper.element as HTMLElement).querySelector(".erp-auth-stack > .hk-alert");
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain(readCopy("en-US").errorProbe);
    // A probe refusal is transient: the form (and its way forward) stays.
    expect((wrapper.element as HTMLElement).querySelector(".hk-auth-handoff")).toBeNull();
    expect((wrapper.element as HTMLElement).textContent).toContain(readCopy("en-US").loginAction);
  });
});

describe("the shipped tables drive the surfaces (MUT:copy-not-bound)", () => {
  it("renders the shipped locale table's own strings for the resolved locale", async () => {
    // ErpApp resolves its locale ONCE (setup), so one mount reads one
    // shipped table. Pick a locale whose copy differs from BOTH the
    // module fallback and English — a surface that bypassed the shipped
    // table would then have to match by accident.
    at("?login=failed&reason=denied&lang=ja-JP");
    const w = await mountApp("ja-JP");
    const shipped = readCopy("ja-JP");
    // The console's inline <style> precedes the tree in textContent, so
    // read the rendered elements rather than the whole blob.
    const text = [...w.element.querySelectorAll("h1, .hk-alert-text, button")]
      .map((el) => el.textContent ?? "")
      .join("\n");
    expect(text).toContain(shipped.failedTitle);
    expect(text).toContain(shipped.errorDenied);
    expect(text).not.toContain(fallbackCopy("en-US").failedTitle);
    expect(text).not.toContain(fallbackCopy("zh-CN").failedTitle);
  });
});
