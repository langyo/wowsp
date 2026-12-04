/**
 * 人员管理 — the 401 / 403 split on a REAL mount.
 *
 * The census caught this view collapsing `forbidden` into `unauthorized`
 * (`PeopleView.tsx:50`), so a signed-in member without the right was thrown
 * back at the sign-in card and signing in again changed nothing (census §3
 * item 10). The mounted contract now is:
 *
 *   `unauthorized` / `HTTP 401`  → `onSessionLost`   (fresh sign-in)
 *   `forbidden` / `HTTP 403`     → a local 403 landing (HkAuthScreen +
 *                                  HkAuthCard + HkAlert, one way back)
 *   anything else                → the view's own error line
 *
 * MUT anchors: `MUT:403-as-401` (route both through `onSessionLost`),
 * `MUT:forbidden-no-landing` (keep the table under a 403).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

import { bindErpAuthCopy, fallbackCopy } from "./authCopy";

const api = {
  users: vi.fn<(token?: string) => Promise<unknown>>(async () => ({
    users: [],
    next_page_token: null,
  })),
  members: vi.fn<() => Promise<unknown>>(async () => ({ members: [], admins: [] })),
  setMember: vi.fn<(id: string, action: string) => Promise<unknown>>(async () => ({
    members: [],
    admins: [],
  })),
};

// Only the locale RESOLUTION is stubbed; the copy table itself is the real
// shipped one (PeopleView resolves through `erpCopyFor`).
vi.mock("@/shared/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/i18n")>();
  return { ...actual, resolveConsoleLocale: () => "zh-CN" };
});

vi.mock("@/shared/api", () => ({
  getErpUsers: (token?: string) => api.users(token),
  getErpMembers: () => api.members(),
  setErpMember: (id: string, action: string) => api.setMember(id, action),
}));

let wrapper: VueWrapper | null = null;

async function mountPeople(onSessionLost = vi.fn()): Promise<VueWrapper> {
  const { default: PeopleView } = await import("./PeopleView");
  const mounted = mount(PeopleView, { props: { onSessionLost }, attachTo: document.body });
  await flushPromises();
  return mounted;
}

beforeEach(() => {
  bindErpAuthCopy((locale) => fallbackCopy(locale as never));
  api.users.mockResolvedValue({ users: [], next_page_token: null });
  api.members.mockResolvedValue({ members: [], admins: [] });
  window.history.replaceState(null, "", "?lang=zh-CN");
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("401 → the session is gone (fresh sign-in)", () => {
  it.each(["unauthorized", "HTTP 401"])("list failure %s calls onSessionLost", async (code) => {
    api.users.mockRejectedValue(new Error(code));
    const onSessionLost = vi.fn();
    wrapper = await mountPeople(onSessionLost);
    expect(onSessionLost).toHaveBeenCalledTimes(1);
    // It must NOT double as a "no permission" landing.
    expect(wrapper.element.querySelector(".hk-auth-screen")).toBeNull();
  });
});

describe("403 → signed in, not allowed: a local landing, not a bounce (MUT:403-as-401)", () => {
  it.each(["forbidden", "HTTP 403"])("list failure %s renders the 403 landing", async (code) => {
    api.users.mockRejectedValue(new Error(code));
    const onSessionLost = vi.fn();
    wrapper = await mountPeople(onSessionLost);

    // THE split under test: a 403 must never read as a dead session.
    expect(onSessionLost).not.toHaveBeenCalled();

    // VTU's `attachTo` keeps its own container around the root vnode, so
    // query the attached tree (`document.body`) rather than guessing depth.
    const view = document.body;
    const card = view.querySelector(".s-auth-card");
    expect(view.querySelector(".hk-auth-screen")).not.toBeNull();
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain(fallbackCopy("zh-CN").forbiddenTitle);
    // The reason rides the family's icon-led alert, stacked ABOVE the
    // card (the card's only body slot is the form).
    const alert = view.querySelector(".hk-alert");
    expect(alert?.textContent).toContain(fallbackCopy("zh-CN").forbiddenDescription);
    expect(card!.closest(".erp-auth-stack")).not.toBeNull();
    expect(card!.contains(alert!)).toBe(false);
    // …and the table is replaced, not left blank underneath (MUT:forbidden-no-landing).
    expect(view.querySelector(".hk-admin-table-page, .erp-table")).toBeNull();
    // One way back, labelled.
    const buttons = [...view.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(buttons).toContain(fallbackCopy("zh-CN").forbiddenBack);
  });

  it("a refused grant column lands too (a 403 on members must not read as 'nobody has access')", async () => {
    api.members.mockRejectedValue(new Error("forbidden"));
    const onSessionLost = vi.fn();
    wrapper = await mountPeople(onSessionLost);
    expect(onSessionLost).not.toHaveBeenCalled();
    // The attached tree is `document.body` (VTU keeps its own container).
    expect(document.body.querySelector(".hk-auth-screen")).not.toBeNull();
  });

  it("返回 re-loads the table and leaves the landing", async () => {
    api.users.mockRejectedValueOnce(new Error("forbidden"));
    const onSessionLost = vi.fn();
    wrapper = await mountPeople(onSessionLost);
    const back = [...(wrapper.element as HTMLElement).querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === fallbackCopy("zh-CN").forbiddenBack,
    );
    expect(back).toBeTruthy();
    await back!.dispatchEvent(new Event("click"));
    await flushPromises();
    expect(api.users).toHaveBeenCalledTimes(2);
    expect((wrapper.element as HTMLElement).querySelector(".hk-auth-screen")).toBeNull();
  });
});

describe("other failures stay the view's own (no auth surface)", () => {
  it("a contact scope error keeps the table and shows the guidance line", async () => {
    api.users.mockRejectedValue(new Error("contact:missing_scope"));
    const onSessionLost = vi.fn();
    wrapper = await mountPeople(onSessionLost);
    expect(onSessionLost).not.toHaveBeenCalled();
    const root = wrapper.element as HTMLElement;
    expect(root.querySelector(".hk-auth-screen")).toBeNull();
    // The view words the code (it strips the `contact:` prefix and keeps
    // the Feishu scope id as the detail).
    expect(root.textContent).toContain("missing_scope");
  });
});
