/**
 * GamePathSection's primary create action (the page-chrome ruling: the
 * section's "add a game path" entry is a solid labelled button in the
 * primary variant, never a bare plus glyph and never an unlabelled icon).
 *
 * The section itself is thin — the install rows and the add-path dialog live
 * in the section's ctx, so this suite drives it with a hand-rolled ctx and
 * pins exactly the control contract:
 *  - one primary button carrying the localized title text alongside the
 *    plus glyph (both present — a title-only or glyph-only control fails);
 *  - it opens the add-path dialog through the ctx's own opener;
 *  - the retired dashed placeholder button is gone from the markup.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount, type VueWrapper } from "@vue/test-utils";
import { ref } from "vue";
import { createPinia, setActivePinia } from "pinia";

import { t } from "@/i18n";
import type { SettingsBodyCtx } from "@/components/settings/useSettingsBody";
import GamePathSection from "./GamePathSection";

vi.mock("@celestia-island/hikari", async (importOriginal) => {
  const { defineComponent, h } = await import("vue");
  const actual = await importOriginal<typeof import("@celestia-island/hikari")>();

  const HkSettingsGroup = defineComponent({
    name: "HkSettingsGroup",
    setup(_props, { slots }) {
      return () => h("section", {}, slots.default?.() ?? []);
    },
  });
  const HkSettingsHint = defineComponent({
    name: "HkSettingsHint",
    setup(_props, { slots }) {
      return () => h("p", { class: "hint" }, slots.default?.() ?? []);
    },
  });
  const HkTag = defineComponent({
    name: "HkTag",
    setup(_props, { slots }) {
      return () => h("span", {}, slots.default?.() ?? []);
    },
  });
  const HkModal = defineComponent({
    name: "HkModal",
    props: { modelValue: { type: Boolean, default: false } },
    setup(props, { slots }) {
      return () => (props.modelValue ? h("div", { class: "modal" }, slots.default?.() ?? []) : null);
    },
  });
  const HkDraggableList = defineComponent({
    name: "HkDraggableList",
    setup(_props, { slots }) {
      return () => h("div", {}, slots.item ? [] : slots.default?.() ?? []);
    },
  });

  return {
    ...actual,
    // HkButton stays REAL: the assertion this suite exists for is which
    // variant the control carries, and a passthrough stub would only echo
    // back whatever this test handed it. The heavier shell widgets below
    // are stubbed because they own chrome the section does not assert.
    HkSettingsGroup,
    HkSettingsHint,
    HkTag,
    HkModal,
    HkDraggableList,
  };
});

enableAutoUnmount(afterEach);

/** A ctx with just the surface this section reads. */
function makeCtx() {
  const openAddPath = vi.fn();
  return {
    openAddPath,
    ctx: {
      gamePaths: {
        installRows: ref([]),
        activePath: ref(null),
        installArmed: ref(null),
        runningInstall: ref(null),
        addPathOpen: ref(false),
        detecting: ref(false),
        pickingPath: ref(false),
        openAddPath,
        activateInstall: vi.fn(),
        removeInstall: vi.fn(),
        useRunning: vi.fn(),
        browseFolder: vi.fn(),
      },
    } as unknown as SettingsBodyCtx, /* ts-escape-ok: test double — ctx holding only the slice under test */
  };
}

beforeAll(async () => {
  // The section renders through the real i18n bundle (labels are asserted).
  const { initLocaleMessages } = await import("@/i18n");
  await initLocaleMessages();
});

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe("GamePathSection create action", () => {
  it("renders the add-path entry as a labelled primary button", async () => {
    const wrapper: VueWrapper = mount(GamePathSection, { props: { ctx: makeCtx().ctx } });
    const add = wrapper.findAll("button").find((b) => b.text().includes(t("common.gamePath.addAction")));
    expect(add).toBeTruthy();
    // The visible title rides the control…
    expect(add!.text()).toContain(t("common.gamePath.addAction"));
    // …beside the plus glyph (the ruling's primary-create face).
    expect(add!.find("svg").exists()).toBe(true);
    // The REAL HkButton is what pins the variant, and the assertion has to
    // discriminate: the component emits `hk-btn-<variant>` (HkButton.tsx),
    // so the EXACT class is checked — a loose /primary/ regex would also
    // accept any future class carrying that word, and a "variant attribute
    // exists" check would pass for `secondary` too.
    const classes = add!.classes();
    expect(classes, "primary face").toContain("hk-btn-primary");
    expect(
      classes.filter((c) => /^hk-btn-(primary|secondary|ghost|danger|success)$/.test(c)),
      "exactly one variant class, and it is primary",
    ).toEqual(["hk-btn-primary"]);
  });

  it("opens the add-path dialog through the ctx opener", async () => {
    const { ctx, openAddPath } = makeCtx();
    const wrapper: VueWrapper = mount(GamePathSection, { props: { ctx } });
    const add = wrapper.findAll("button").find((b) => b.text().includes(t("common.gamePath.addAction")));
    await add!.trigger("click");
    expect(openAddPath).toHaveBeenCalledOnce();
  });

  it("no longer ships the retired dashed placeholder row", async () => {
    const wrapper: VueWrapper = mount(GamePathSection, { props: { ctx: makeCtx().ctx } });
    expect(wrapper.find(".settings-modal__install-add").exists()).toBe(false);
  });
});
