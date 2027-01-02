/**
 * Contract tests for StaticReportModal — the AI 战报's first-class window
 * (2026-11-03 extraction): HkModal owns the chrome; the host's data layer
 * (open/report/loading/error) flows in as props and close/seek/pick flow
 * back out (seek is a keyframe pick: the host closes this window, seeks the
 * replay and focuses the analyzed player). The panel child is stubbed — its
 * formatters carry their own suite; this pins the WINDOW wiring, the header
 * COPY action's trip through the shared copy-shot kit
 * (features/share/useShareImage) included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, nextTick } from "vue";

import StaticReportModal from "./StaticReportModal";
import ErrorCard from "@/components/base/ErrorCard";
import { HkModal } from "@celestia-island/hikari";
import type { StaticReport } from "@/api";
import type { ReportSheetView } from "@/features/holographic/reportSheet";

enableAutoUnmount(afterEach);

const report = {
  replayId: "20261103_1",
  entityId: 7,
  durationS: 600,
  roster: [],
  moments: [],
  timeline: [],
} as unknown as StaticReport; /* ts-escape-ok: test double — partial fixture of StaticReport */

/** The host-resolved sheet; the copy signature reads its identity faces. */
function sheet(
  identity: Partial<ReportSheetView["identity"]> = {},
): ReportSheetView {
  return {
    identity: {
      name: "me",
      clanTag: "HOOD",
      dogTag: null,
      shipType: null,
      shipName: null,
      tier: null,
      ...identity,
    },
    meta: {
      mapLang: "zh-CN",
      modeLabel: null,
      modeColor: null,
      battleStart: null,
      replayHash: null,
    },
    roster: new Map(),
  };
}

/** The copy kit, reduced to what the wiring test pins: the render callback
 *  the modal hands it, the busy flag the header button reads, and the copy
 *  trigger the header button calls. The flag is a REAL ref (created in the
 *  factory, where vue is already initialised): the header button must
 *  re-render when the kit reports progress. */
const share = vi.hoisted(() => ({
  holder: {
    render: null as null | (() => Promise<Uint8Array>),
    signature: null as null | (() => string | number),
  },
  busy: { value: false } as { value: boolean },
  copyShot: vi.fn(),
  reset: vi.fn(),
}));

vi.mock("@/features/share/useShareImage", async () => {
  const { ref } = await import("vue");
  share.busy = ref(false);
  return {
    useShareImage: (
      render: () => Promise<Uint8Array>,
      opts?: { signature?: () => string | number },
    ) => {
      share.holder.render = render;
      share.holder.signature = opts?.signature ?? null;
      return { busy: share.busy, copyShot: share.copyShot };
    },
  };
});

/** The panel's capture handle — what the modal's copy action ultimately
 *  drives (the bytes the clipboard receives). */
const panel = vi.hoisted(() => ({
  capturePng: vi.fn(async () => new Uint8Array([1, 2, 3])),
}));

// The hikari window contract, reduced to what the wiring test pins: the
// content class + title reach the modal surface, headerActions render, and
// dismissal emits update:modelValue(false). Defined INSIDE the factory —
// vi.mock hoists above every top-level const.
vi.mock("@celestia-island/hikari", () => {
  const HkModalStub = defineComponent({
    name: "HkModal",
    props: ["modelValue", "title", "width", "contentClass"],
    emits: ["update:modelValue"],
    setup(props, { slots }) {
      return () =>
        props.modelValue
          ? h("div", { class: ["hk-modal-stub", props.contentClass] }, [
              h("div", { class: "hk-modal-stub-title" }, props.title),
              h("div", { class: "hk-modal-stub-actions" }, slots.headerActions?.()),
              h("div", { class: "hk-modal-stub-body" }, slots.default?.()),
            ])
          : null;
    },
  });
  const HkButtonStub = defineComponent({
    name: "HkButton",
    props: ["loading", "variant", "size", "disabled"],
    setup(_, { slots, attrs }) {
      return () => h("button", attrs, slots.default?.());
    },
  });
  const HkSpinnerStub = defineComponent({ name: "HkSpinner", render: () => null });
  // The error/loading body frame is a HkScrollContainer; the wiring test
  // reads its copy, so the stub renders the slot through a plain div (the
  // same pass-through shape ResourcesView's suite uses).
  const HkScrollContainerStub = defineComponent({
    name: "HkScrollContainer",
    setup(_, { slots }) {
      return () => h("div", { class: "hk-scroll-container-stub" }, slots.default?.() ?? []);
    },
  });
  // ErrorCard reads the breakpoint in its setup; the stub keeps the test
  // on the desktop layout.
  const useBreakpoint = () => ({ isMobile: { value: false } });
  // ErrorCard's internals: the raw-details tree + the landing frame it
  // delegates to on failures.
  const HkJsonTreeStub = defineComponent({
    name: "HkJsonTree",
    props: ["value", "ariaLabel"],
    render: () => null,
  });
  const HkErrorLandingStub = defineComponent({
    name: "HkErrorLanding",
    props: ["title", "error"],
    render: () => null,
  });
  // The missing-model prompt's failure note: a pass-through so the wiring
  // test can read its localized message.
  const HkAlertStub = defineComponent({
    name: "HkAlert",
    props: ["variant", "size", "message"],
    setup(props) {
      return () => h("div", { class: "hk-alert-stub" }, props.message);
    },
  });
  return {
    HkModal: HkModalStub,
    HkButton: HkButtonStub,
    HkSpinner: HkSpinnerStub,
    HkScrollContainer: HkScrollContainerStub,
    HkAlert: HkAlertStub,
    useBreakpoint,
    HkJsonTree: HkJsonTreeStub,
    HkErrorLanding: HkErrorLandingStub,
  };
});

/** The download prompt's verb, reduced to what the window pins: whether it
 *  may seat at all, whether a pass runs, and the install outcome. The REAL
 *  classifier has its own suite (modelMissing.test.ts). */
const prompt = vi.hoisted(() => ({
  /** Whether this build can install a pack at all (false = portable build). */
  canInstall: true,
  downloading: { value: false } as { value: boolean },
  failed: { value: null as string | null },
  install: vi.fn(async () => true),
}));

vi.mock("./modelMissing", () => ({
  useModelMissingPrompt: () => ({
    canDownload: () => prompt.canInstall,
    downloading: prompt.downloading,
    failed: prompt.failed,
    install: prompt.install,
  }),
  isModelPackMissing: () => true,
  MODEL_MISSING_CODE: "ai-models-missing",
}));

vi.mock("@/features/holographic/StaticReportPanel", () => ({
  default: defineComponent({
    name: "StaticReportPanel",
    props: ["report", "loading", "events"],
    setup(_, { expose }) {
      expose({ capturePng: panel.capturePng });
      return () => h("div", { class: "panel-stub" });
    },
  }),
}));

function mountModal(overrides: Record<string, unknown> = {}) {
  return mount(StaticReportModal, {
    props: { open: true, report: null, loading: false, error: null, ...overrides },
  });
}

beforeEach(() => {
  share.busy.value = false;
  share.holder.render = null;
  share.copyShot.mockClear();
  panel.capturePng.mockClear();
  panel.capturePng.mockResolvedValue(new Uint8Array([1, 2, 3]));
  prompt.canInstall = true;
  prompt.downloading.value = false;
  prompt.failed.value = null;
  prompt.install.mockClear();
  prompt.install.mockResolvedValue(true);
});

describe("StaticReportModal", () => {
  it("mounts the hikari window with the unified title and reading frame", () => {
    const w = mountModal();
    const modal = w.find(".hk-modal-stub");
    expect(modal.exists()).toBe(true);
    expect(modal.classes()).toContain("wowsp-report-modal");
    expect(w.find(".hk-modal-stub-title").text()).toBe("replay.report.title");
  });

  it("renders the embedded panel inside and forwards pick/seek through it", async () => {
    const w = mountModal({ report });
    expect(w.find(".panel-stub").exists()).toBe(true);
    const child = w.findComponent({ name: "StaticReportPanel" });
    await child.vm.$emit("pick", 42);
    await flushPromises();
    expect(w.emitted("pick")?.[0]).toEqual([42]);
    await child.vm.$emit("seek", 89000);
    await flushPromises();
    expect(w.emitted("seek")?.[0]).toEqual([89000]);
  });

  it("offers the long-image copy action only once a report is in hand", () => {
    expect(mountModal().find(".hk-modal-stub-actions button").exists()).toBe(false);
    const withReport = mountModal({ report });
    expect(withReport.find(".hk-modal-stub-actions button").exists()).toBe(true);
    expect(withReport.find(".hk-modal-stub-actions").text()).toContain("replay.report.copy");
  });

  it("drives the shared copy pipeline with the panel's PNG bytes", async () => {
    const w = mountModal({ report });
    await w.find(".hk-modal-stub-actions button").trigger("click");
    expect(share.copyShot).toHaveBeenCalledTimes(1);

    // The render callback the modal handed the kit is the panel capture —
    // the same call the clipboard write receives.
    expect(share.holder.render).toBeTypeOf("function");
    const bytes = await share.holder.render!();
    expect(panel.capturePng).toHaveBeenCalledTimes(1);
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
  });

  it("keys the cached long image on the identity's late ship faces", async () => {
    const w = mountModal({ report, sheet: sheet() });
    expect(share.holder.signature).toBeTypeOf("function");
    const bare = share.holder.signature!();
    // The same content re-copies from the cache (the signature is stable).
    expect(share.holder.signature!()).toBe(bare);
    // Facts the sheet only learns ASYNC (encyclopedia realm list / stats
    // batch) must re-render a copy made before they landed — the identity
    // head prints them, so a stale cached image would show a bare name.
    await w.setProps({
      sheet: sheet({ shipType: "Battleship", shipName: "Yamato", tier: 10 }),
    });
    expect(share.holder.signature!()).not.toBe(bare);
  });

  it("surfaces the copy busy state on the header action", async () => {
    const w = mountModal({ report });
    share.busy.value = true;
    await nextTick();
    const actions = w.find(".hk-modal-stub-actions");
    expect(actions.text()).toContain("replay.report.copying");
  });

  it("shows the loading placeholder while the first fetch runs", () => {
    const w = mountModal({ loading: true });
    expect(w.find(".wowsp-report-modal__loading").exists()).toBe(true);
    expect(w.find(".wowsp-report-modal__loading").text()).toContain("replay.report.loading");
  });

  it("renders the failure card and hides the copy action with it", () => {
    const w = mountModal({ error: "boom" });
    const card = w.findComponent(ErrorCard);
    expect(card.exists()).toBe(true);
    expect(card.props("error")).toBe("boom");
    expect(w.find(".hk-modal-stub-actions button").exists()).toBe(false);
  });

  it("emits close when the window is dismissed", async () => {
    const w = mountModal();
    await w.findComponent(HkModal).vm.$emit("update:modelValue", false);
    await flushPromises();
    expect(w.emitted("close")).toHaveLength(1);
  });

  /* ── the missing-model face (2026-11 report) ─────────────────────────────
   * A published install ships no model pack, so the report's very first open
   * fails with the ladder's diagnostic sentence. That is a pending download,
   * not breakage: the window must ask for the pack instead of rendering the
   * raw RpcError through the generic error card. */
  describe("missing model pack", () => {
    it("replaces the raw error card with the download prompt", () => {
      const w = mountModal({ error: "ai-models-missing: no AI model pack", modelMissing: true });
      // The generic failure face is GONE — the raw ladder sentence must never
      // reach the player as an error card.
      expect(w.findComponent(ErrorCard).exists()).toBe(false);
      expect(w.find(".wowsp-report-modal__missing").exists()).toBe(true);
      expect(w.find(".wowsp-report-modal__missing-title").text()).toBe(
        "replay.report.modelMissingTitle",
      );
      expect(w.find(".wowsp-report-modal__missing-desc").text()).toBe(
        "replay.report.modelMissingDesc",
      );
    });

    it("keeps the ordinary error card for a REAL model failure", () => {
      // A corrupt/foreign pack is not fixed by re-downloading: the raw
      // sentence is what a bug report needs.
      const w = mountModal({ error: "no usable debug model for WOWSP_DEBUG_FIRE_MODEL" });
      expect(w.findComponent(ErrorCard).exists()).toBe(true);
      expect(w.find(".wowsp-report-modal__missing").exists()).toBe(false);
    });

    it("runs the shared install pass and re-asks the host afterwards", async () => {
      const w = mountModal({ error: "ai-models-missing", modelMissing: true });
      const buttons = w.findAll(".wowsp-report-modal__missing-actions button");
      expect(buttons).toHaveLength(2);
      await buttons[0].trigger("click");
      await flushPromises();
      // The pass is the SAME ai-models download the settings card runs.
      expect(prompt.install).toHaveBeenCalledTimes(1);
      // A successful install re-runs the report fetch (the ladder retries a
      // merely-absent pack, so no restart is needed).
      expect(w.emitted("retry")).toHaveLength(1);
    });

    it("does not re-ask the host when the install failed", async () => {
      prompt.install.mockResolvedValueOnce(false);
      const w = mountModal({ error: "ai-models-missing", modelMissing: true });
      await w.findAll(".wowsp-report-modal__missing-actions button")[0].trigger("click");
      await flushPromises();
      expect(w.emitted("retry")).toBeUndefined();
    });

    it("hands the user to the resource settings as the escape hatch", async () => {
      const w = mountModal({ error: "ai-models-missing", modelMissing: true });
      const buttons = w.findAll(".wowsp-report-modal__missing-actions button");
      await buttons[1].trigger("click");
      expect(w.emitted("openResources")).toHaveLength(1);
    });

    it("shows the pass failure inline instead of a toast-only dead end", () => {
      prompt.failed.value = "no endpoint";
      const w = mountModal({ error: "ai-models-missing", modelMissing: true });
      expect(w.find(".hk-alert-stub").text()).toBe(
        "replay.report.modelMissingDownloadFailed",
      );
    });

    it("seats no download verb in a build that cannot run inference", () => {
      // A portable build has no ONNX Runtime: offering the download would
      // install models it can never load.
      prompt.canInstall = false;
      const w = mountModal({ error: "ai-models-missing", modelMissing: true });
      const buttons = w.findAll(".wowsp-report-modal__missing-actions button");
      expect(buttons).toHaveLength(1);
      expect(buttons[0].text()).toBe("replay.report.modelMissingOpenResources");
    });
  });
});

describe("StaticReportModal — battle events passthrough", () => {
  it("forwards the events array to the panel", () => {
    const events = [{ t: 60, kind: "capture", side: "self", zone: "A" }];
    const wrapper = mountModal({ open: true, report: { roster: [], entityId: 1 }, events });
    const panel = wrapper.findComponent({ name: "StaticReportPanel" });
    expect(panel.props("events")).toEqual(events);
  });
});
