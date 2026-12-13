/**
 * modelMissing tests — the ONE reader of the ladder's missing-pack sentinel.
 *
 * Pins the classification contract the AI 战报's download prompt rides:
 * `decision_serve::debug_model_missing_message` prefixes a ladder whose
 * every rung was ABSENT with `ai-models-missing:`, and NOTHING else is
 * classified that way. The distinction is the whole fix — an absent pack is a
 * pending download, a present-but-unusable one is a real failure that must
 * keep the standard error card.
 */
import { createPinia, setActivePinia } from "pinia";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  aiPackDownload: vi.fn<() => Promise<null>>(),
  aiPackCancel: vi.fn<() => Promise<null>>(),
  listenDownloadProgress: vi.fn((_handler: unknown) => () => undefined),
  aiInference: true,
}));

vi.mock("@/api", () => ({ api: mocks }));
vi.mock("@/stores/capabilities", () => ({
  useCapabilitiesStore: () => ({ aiInference: mocks.aiInference }),
}));

import { initLocaleMessages, t } from "@/i18n";
import { useDownloadsStore } from "@/stores/downloads";
import { MODEL_MISSING_CODE, isModelPackMissing, useModelMissingPrompt } from "./modelMissing";

describe("isModelPackMissing", () => {
  it("classifies the ladder's absent-pack sentence", () => {
    expect(
      isModelPackMissing(
        `${MODEL_MISSING_CODE}: no AI model pack is installed for WOWSP_DEBUG_FIRE_MODEL — ` +
          "download the inference models from Settings → Resources",
      ),
    ).toBe(true);
  });

  it("accepts the rejection in every shape the transport throws", () => {
    const message = `${MODEL_MISSING_CODE}: no AI model pack is installed`;
    // The Tauri invoke rejects with an Error carrying the Display string.
    expect(isModelPackMissing(new Error(message))).toBe(true);
    // Some transports hand back the bare string.
    expect(isModelPackMissing(message)).toBe(true);
    // A wrapped rejection object still stringifies to it.
    expect(isModelPackMissing({ toString: () => message })).toBe(true);
  });

  it("leaves a BROKEN pack on the ordinary error path", () => {
    // Present but unusable: a re-download is not the fix, so the raw
    // sentence keeps the standard error card (and the bug report payload).
    expect(
      isModelPackMissing(
        "no usable debug model for WOWSP_DEBUG_FIRE_MODEL (tried a | b; failures: " +
          "a: invalid ONNX) — reinstall the AI model pack",
      ),
    ).toBe(false);
  });

  it("ignores unrelated failures", () => {
    expect(isModelPackMissing("replay not found: C:/x.wowsreplay")).toBe(false);
    expect(isModelPackMissing("AI report read timed out after 60s")).toBe(false);
    expect(isModelPackMissing("")).toBe(false);
    expect(isModelPackMissing(undefined)).toBe(false);
    expect(isModelPackMissing(null)).toBe(false);
  });

  it("requires the colon-delimited prefix, not a bare mention", () => {
    // A prose mention (e.g. a doc string or a nested cause) must not flip
    // the classification — only the emitted code does.
    expect(isModelPackMissing("see ai-models-missing in the log")).toBe(false);
  });
});

describe("useModelMissingPrompt.install", () => {
  beforeAll(async () => {
    await initLocaleMessages();
  });

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mocks.aiInference = true;
  });

  it("keeps a user cancel neutral without showing a failed message", async () => {
    let rejectDownload!: (e: Error) => void;
    mocks.aiPackDownload.mockImplementation(
      () => new Promise<null>((_resolve, reject) => { rejectDownload = reject; }),
    );
    const downloads = useDownloadsStore();
    const prompt = useModelMissingPrompt();

    const run = prompt.install();
    await downloads.cancel("ai-models");
    rejectDownload(new Error("AI model pack download cancelled"));

    expect(await run).toBe(false);
    expect(prompt.failed.value).toBeNull();
  });

  it("records a localized fallback when download cannot start", async () => {
    mocks.aiInference = false;
    const prompt = useModelMissingPrompt();
    expect(await prompt.install()).toBe(false);
    expect(prompt.failed.value).toBe(t("settings.downloadFailed"));
  });
});
