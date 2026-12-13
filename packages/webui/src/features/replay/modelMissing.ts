/**
 * The AI model channel's MISSING-MODEL classification — the one place the
 * 战报's raw IPC failure is read as "this machine never installed the
 * inference models" instead of "something broke".
 *
 * WHY a string sentinel and not a structured error: Tauri's IPC shim
 * (`wowsp_tauri_shared::CommandError`) serializes the anyhow Display string
 * and nothing else, so the structured wire errors are reserved for the two
 * pre-existing exceptions (lookup / elevate — see AGENTS.md §6). The model
 * ladder therefore prefixes its total-miss message with
 * `ai-models-missing:` (`decision_serve::MODEL_MISSING_CODE`), and this
 * module is the ONLY reader of that prefix: every AI surface that can be
 * reached without a pack asks here before rendering a failure face.
 *
 * Two outcomes, and the difference is the whole point of the fix:
 *
 *  - `isModelPackMissing` returns true — every ladder rung was ABSENT.
 *    Nothing is broken; the player simply has not downloaded the pack. The
 *    surface answers with a download prompt (open Settings → Resources, or
 *    start the pass right here) instead of the raw ladder sentence, which on
 *    an installed app reads as a crash (2026-11 report: the AI 战报 answered
 *    a fresh install with a two-line RpcError dump naming
 *    WOWSP_DEBUG_FIRE_MODEL paths the player has no way to act on).
 *  - anything else — false. A pack that is installed but unreadable, or a
 *    model that is not the contract this build speaks, is a REAL failure
 *    and keeps the standard error card; inviting a re-download there would
 *    only cost the user a few MB and land them back on the same screen.
 */
import { ref } from "vue";

import { api } from "@/api";
import { t } from "@/i18n";
import { useCapabilitiesStore } from "@/stores/capabilities";
import { useDownloadsStore } from "@/stores/downloads";

/** The prefix `decision_serve::debug_model_missing_message` puts on a ladder
 *  whose every rung was absent. Kept in lock-step with the Rust constant. */
export const MODEL_MISSING_CODE = "ai-models-missing";

/** Whether a command rejection is the missing-pack classification. Accepts
 *  the raw rejection (an `Error`, a string, or anything else the transport
 *  threw) so every caller can hand over the value it caught. */
export function isModelPackMissing(err: unknown): boolean {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err == null
          ? ""
          : String(err);
  return raw.includes(`${MODEL_MISSING_CODE}:`);
}

/**
 * The download verb a missing-model surface seats, plus its progress/outcome
 * state. Shared by every surface that can hit the ladder (the 战报 window
 * today) so they all run the SAME pass through the unified download context
 * — the top-right card owns the progress, this only owns the gate.
 *
 * Capability-gated: a portable build has no ONNX Runtime, so it has no
 * download to offer and the caller must fall back to the plain error face.
 */
export function useModelPackDownload() {
  const capabilities = useCapabilitiesStore();
  const downloads = useDownloadsStore();
  /** The last pass failure, for the prompt's inline note. */
  const lastError = () => downloads.errorFor("ai-models");

  /** True when the build can install a pack at all. */
  const canDownload = () => capabilities.aiInference;

  /** Start the shared install pass. Resolves true when the pack is on disk
   *  afterwards, so the caller can retry the surface it was blocking. A pass
   *  already in flight (the settings card's own button) is NOT joined —
   *  `track` raises a fresh ledger entry per call, so piggy-backing would
   *  fight the first caller's entry; the prompt's button stays disabled
   *  through the shared busy flag instead. */
  async function download(): Promise<{ ok: boolean; cancelled: boolean }> {
    if (!capabilities.aiInference || downloads.busyFor("ai-models")) {
      return { ok: false, cancelled: false };
    }
    const outcome = await downloads.track("ai-models", () => api.aiPackDownload());
    return { ok: outcome.ok && !outcome.cancelled, cancelled: outcome.cancelled };
  }

  return { lastError, canDownload, download };
}

/** One surface's download-prompt state machine (idempotent verbs; the
 *  component owns only the rendering). */
export function useModelMissingPrompt() {
  const pack = useModelPackDownload();
  /** True while `install` runs (the button's spinner); the shared pass's
   *  own busy state lives in the download store. */
  const downloading = ref(false);
  /** The pass's failure sentence, shown beside the button it came from. */
  const failed = ref<string | null>(null);

  async function install(): Promise<boolean> {
    if (downloading.value) return false;
    downloading.value = true;
    failed.value = null;
    try {
      const { ok, cancelled } = await pack.download();
      if (!ok && !cancelled) {
        failed.value = pack.lastError() ?? t("settings.downloadFailed");
      }
      return ok;
    } finally {
      downloading.value = false;
    }
  }

  return { canDownload: pack.canDownload, downloading, failed, install };
}
