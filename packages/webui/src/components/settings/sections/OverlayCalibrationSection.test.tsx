/**
 * The overlay-calibration section's read-failure signal.
 *
 * The section has TWO different "it did not work" facts and they are not
 * interchangeable:
 *
 *  - `loadError` — this pane has never shown a list at all; it gates the card
 *    RENDER (install-only cards would read as "not calibrated" and their
 *    edit buttons could create entries over state the section never showed);
 *  - `lastReadFailed` — the LAST read failed while a list is on screen. The
 *    card keeps the previous list (that is the right behaviour for the card),
 *    so without this flag the status row would present stale numbers as
 *    current.
 *
 * A review round caught the row being driven off `loadError`, whose
 * `loaded ? null : msg` sentinel deliberately does NOT move after the first
 * success — and a comment claiming it kept "the last list". Both are pinned
 * here: a failure AFTER a good read must be visible in the row (`state:
 * "error"`), and the render gate must stay where it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { useStatusMessages } from "@celestia-island/hikari";
import { createPinia, setActivePinia } from "pinia";

import type { SettingsBodyCtx } from "@/components/settings/useSettingsBody";
import { nextTick } from "vue";

vi.mock("@/api", () => ({
  api: {
    fetchOverlayCalibrationList: vi.fn(),
    // The section's other reads; only the list matters to this suite.
    fetchOverlayCalibration: vi.fn(async () => null),
    saveOverlayCalibration: vi.fn(async () => undefined),
    pickOverlayReference: vi.fn(async () => null),
    // The overlay sub-section's diagnostics stream (not this suite's subject).
    listenOverlayDiag: vi.fn(async () => () => undefined),
    getOverlayDiag: vi.fn(async () => null),
  },
}));

enableAutoUnmount(afterEach);

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("OverlayCalibrationSection read failures", () => {
  it("MUT:overlay-stale-row — a failed re-read after a good one says so", async () => {
    const { api } = await import("@/api");
    const listRead = vi.mocked(api.fetchOverlayCalibrationList);
    listRead.mockResolvedValueOnce([]);
    const OverlayCalibrationSection = (await import("./OverlayCalibrationSection")).default;

    // The section takes the settings body's context (its install list and the
    // overlay sub-section's own bindings); only the list read is under test
    // here, so the context is a shallow stand-in with the shapes it touches.
    const wrapper = mount(OverlayCalibrationSection, {
      props: {
        ctx: {
          gamePaths: {
            ingamePluginInstalled: { value: false },
            ingamePluginDiscussion: { value: false },
          },
          installs: [],
        } as unknown as SettingsBodyCtx,
      },
    });
    await flushPromises();
    const row = () =>
      useStatusMessages().messages.value.find((m) => m.source === "settings.overlay-calibration");

    // A clean first read: the row counts.
    expect(row(), "the section posted a row").toBeTruthy();
    expect(row()!.state).toBe("info");

    // A later read fails while the (empty) list stays on screen: the row
    // must switch to its failure wording — the count is the PREVIOUS read's.
    listRead.mockRejectedValueOnce(new Error("backend refused"));
    // Trigger a re-read through the section's own path: a successful
    // calibration submit bumps `manualLocate.calibrationVersion`, and the
    // section watches it to re-read the list.
    const { useManualLocateStore } = await import("@/stores/manualLocate");
    const manual = useManualLocateStore();
    manual.calibrationVersion += 1;
    await flushPromises();
    await nextTick();

    expect(row()!.state, "the stale read is said out loud").toBe("error");
    expect(row()!.text).toContain("backend refused");
    wrapper.unmount();
  });
});
