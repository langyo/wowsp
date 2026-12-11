/**
 * DownloadToast — the shared resource-download pass card.
 *
 * The card is thin store wiring over ToastCardBase, so these tests pin the
 * wiring the refactor exists for: every resource pass renders HERE (never
 * inline in a settings pane), the mount grace keeps instant passes from
 * flashing, the fold-out serves a frozen snapshot, and the cancel action goes
 * through the unified context rather than a per-store copy.
 */
import { nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";

const mocks = vi.hoisted(() => ({
  resCancel: vi.fn(),
  aiPackCancel: vi.fn(),
  listenDownloadProgress: vi.fn((_handler: unknown) => () => undefined),
}));

vi.mock("@/api", () => ({ api: mocks }));

import { initLocaleMessages, t } from "@/i18n";
import { DOWNLOAD_CARD_GRACE_MS, useDownloadsStore } from "@/stores/downloads";
import DownloadToast from "./DownloadToast";

enableAutoUnmount(afterEach);

const CARD = ".download-toast";

function card(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(CARD);
}

beforeAll(async () => {
  await initLocaleMessages();
});

beforeEach(() => {
  setActivePinia(createPinia());
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("mount grace", () => {
  it("never mounts for a pass that ends inside the grace", async () => {
    const downloads = useDownloadsStore();
    mount(DownloadToast);

    const pass = downloads.track("res-pack", async () => undefined);
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS - 1);
    await pass;
    // The pass is over and the card never appeared — the store's success toast
    // is the whole feedback (a flash-in/flash-out reads as a glitch).
    expect(card()).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(card()).toBeNull();
  });

  it("mounts once the pass outlives the grace", async () => {
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    let release!: () => void;
    const pass = downloads.track(
      "res-pack",
      () => new Promise<void>((resolve) => { release = resolve; }),
    );
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS - 1);
    expect(card()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await nextTick();
    expect(card()).not.toBeNull();
    expect(card()?.textContent).toContain(t("settings.resPackTitle"));
    release();
    await pass;
  });
});

describe("live pass rendering", () => {
  it("renders the phase line, the percent/speed meta and a determinate bar", async () => {
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    downloads.begin("ai-models");
    downloads.ensureWired();
    const handler = mocks.listenDownloadProgress.mock.calls[0][0] as (p: unknown) => void;
    handler({
      id: "ai-models",
      kind: "ai-models",
      phase: "download",
      received: 512 * 1024,
      total: 1024 * 1024,
      speedBps: 2 * 1024 * 1024,
      detail: { file: "fire_model.onnx" },
      error: null,
    });
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS + 1);
    await nextTick();

    const text = card()?.textContent ?? "";
    expect(text).toContain(t("settings.resourcesDecisionsName"));
    expect(text).toContain(t("settings.downloadStreaming"));
    expect(text).toContain("50%");
    expect(text).toContain("2.0 MB/s");
    // The live readout lands in the foot row — its dedicated home between
    // the body and the bar, no longer beside the headline.
    const foot = card()?.querySelector<HTMLElement>(".toast-card__foot");
    expect(foot).not.toBeNull();
    expect(foot?.querySelector(".download-toast__meta")?.textContent).toContain("50%");
    // A known fraction fills the bar instead of animating the indeterminate
    // slide, so the bar and the numbers agree.
    const fill = card()?.querySelector(".toast-card__fill:not(.toast-card__fill--ghost)");
    expect(fill?.classList.contains("toast-card__fill--indeterminate")).toBe(false);
    expect((fill as HTMLElement).style.width).toBe("50%");
  });

  it("slides the bar while the phase has no fraction", async () => {
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    downloads.begin("res-pack", "race");
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS + 1);
    await nextTick();
    const text = card()?.textContent ?? "";
    expect(text).toContain(t("settings.downloadRacing"));
    expect(card()?.querySelector(".toast-card__fill--indeterminate")).not.toBeNull();
  });

  it("offers cancel through the unified context", async () => {
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    downloads.begin("res-pack", "download");
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS + 1);
    await nextTick();

    // The cancel is the icon × action now — the pill's label survives as
    // its accessible name and tooltip.
    const cancel = card()?.querySelector<HTMLElement>(".toast-card__actions .toast-card__close");
    expect(cancel).not.toBeNull();
    expect(cancel?.getAttribute("aria-label")).toBe(t("settings.cacheCancel"));
    expect(cancel?.getAttribute("data-hint")).toBe(t("settings.cacheCancel"));
    cancel?.click();
    await nextTick();
    // The card's cancel IS the registry verb — no per-context copy.
    expect(mocks.resCancel).toHaveBeenCalledTimes(1);
  });

  it("folds out on completion instead of snapping away", async () => {
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    downloads.begin("res-pack", "download");
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS + 1);
    await nextTick();
    expect(card()).not.toBeNull();

    downloads.settle("res-pack", null);
    await nextTick();
    // The card stays mounted for the leave transition, serving the frozen
    // pass (still naming the resource that finished), then unmounts.
    expect(card()).not.toBeNull();
    expect(card()?.textContent).toContain(t("settings.resPackTitle"));
    await vi.advanceTimersByTimeAsync(1_000);
    await nextTick();
    expect(card()).toBeNull();
  });
});

describe("owner-driven batch (plugin updates)", () => {
  it("renders the batch item as the step line and the owner percent", async () => {
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    downloads.begin("mod-package");
    downloads.report("mod-package", {
      phase: "download",
      step: "mod-a (2/3)",
      percent: 75,
      speedBps: 1_048_576,
    });
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS + 1);
    await nextTick();

    const text = card()?.textContent ?? "";
    // One card, both shapes: the batch names its item as the step and shows
    // the owner's overall fraction — the exact job the retired ModUpdateToast
    // did, with no second component.
    expect(text).toContain(t("resources.pluginUpdateCardLabel"));
    expect(text).toContain("mod-a (2/3)");
    expect(text).toContain("75%");
    expect(text).toContain("1.0 MB/s");
    const fill = card()?.querySelector<HTMLElement>(".toast-card__fill:not(.toast-card__fill--ghost)");
    expect(fill?.style.width).toBe("75%");
  });

  it("trails the live percent with a translucent ghost layer", async () => {
    // The comet trail: the ghost renders the fill's PREVIOUS value
    // (translucent, slower ease) under the solid fill, so bursty tick
    // arrival reads as one smooth motion. At the first determinate value
    // there is nothing to trail — the ghost sits at 0, invisible.
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    downloads.begin("mod-package");
    downloads.report("mod-package", { phase: "download", step: "mod-a (1/2)", percent: 30, speedBps: 0 });
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS + 1);
    await nextTick();
    const ghost = card()?.querySelector<HTMLElement>(".toast-card__fill--ghost");
    expect(ghost).not.toBeNull();
    expect(ghost?.style.width).toBe("0%");

    downloads.report("mod-package", { phase: "download", step: "mod-a (1/2)", percent: 60, speedBps: 0 });
    await nextTick();
    // One beat behind: the ghost now trails at the value the solid fill
    // just left; the solid fill itself is at the live number.
    const solid = card()?.querySelector<HTMLElement>(".toast-card__fill:not(.toast-card__fill--ghost)");
    expect(solid?.style.width).toBe("60%");
    expect(card()?.querySelector<HTMLElement>(".toast-card__fill--ghost")?.style.width).toBe("30%");
  });

  it("keeps the readout band and the step line across a boundary that has no number", async () => {
    // The 2026-12-11 flash, pinned at the card: a batch boundary leaves
    // the pass with no fraction and (between items) no step of its own.
    // Both lines keep their boxes — the readout empties, the step swaps
    // through hikari's morph host — so the card's height, and the bar's
    // position with it, never move between two ticks.
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    downloads.begin("mod-package");
    downloads.report("mod-package", {
      phase: "download",
      step: "mod-a (1/2)",
      percent: 50,
      speedBps: 2 * 1024 * 1024,
    });
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS + 1);
    await nextTick();
    const before = card();
    expect(before?.querySelector(".toast-card__meta")?.textContent).toContain("50%");

    downloads.report("mod-package", { phase: "download", step: "", percent: null, speedBps: 0 });
    await nextTick();
    const after = card();
    // The readout's band survives with no text in it…
    const meta = after?.querySelector<HTMLElement>(".toast-card__meta");
    expect(meta).not.toBeNull();
    expect(meta?.textContent).toBe("");
    expect(meta?.classList.contains("toast-card__meta--band")).toBe(true);
    // …the foot row stays mounted…
    expect(after?.querySelector(".toast-card__foot")).not.toBeNull();
    // …and the step line keeps its box while the pass has nothing to say.
    const step = after?.querySelector<HTMLElement>(".download-toast__step");
    expect(step).not.toBeNull();
    // The card's own height is the sheet's business (no layout here); the
    // contract pinned is the DOM: both bands are present on both shapes.
    expect(before?.querySelector(".download-toast__step")).not.toBeNull();
  });

  it("offers no cancel action for the batch (catalog installs cannot abort)", async () => {
    const downloads = useDownloadsStore();
    mount(DownloadToast);
    downloads.begin("mod-package");
    downloads.report("mod-package", { phase: "download", percent: 10 });
    await vi.advanceTimersByTimeAsync(DOWNLOAD_CARD_GRACE_MS + 1);
    await nextTick();
    expect(card()?.querySelector(".toast-card__actions")).toBeNull();
  });
});

describe("idle", () => {
  it("renders nothing while every card context is idle", async () => {
    mount(DownloadToast);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(card()).toBeNull();
  });
});
