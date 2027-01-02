/**
 * Localized hover/announce copy for the shared battle-event dots — one
 * module so the post-battle card's axis and the AI report's timeline render
 * the SAME labels for the same dots (2027-01-02 review: neutral-attributed
 * dots were announced as enemy actions). */
import { t } from "@/i18n";

import type { BattleEvent } from "./battleEvents";

export function battleEventHint(e: BattleEvent): string {
  const zone = e.zone != null ? { zone: e.zone } : {};
  switch (e.kind) {
    case "capture":
      return t(
        e.side === "self"
          ? "replay.kudos.ai.tipEventCaptureSelf"
          : e.side === "enemy"
            ? "replay.kudos.ai.tipEventCaptureEnemy"
            : "replay.kudos.ai.tipEventCaptureNeutral",
        zone,
      );
    case "flip":
      return t(
        e.side === "self"
          ? "replay.kudos.ai.tipEventFlipSelf"
          : e.side === "enemy"
            ? "replay.kudos.ai.tipEventFlipEnemy"
            : "replay.kudos.ai.tipEventFlipNeutral",
        zone,
      );
    case "cv-sunk":
      return t(
        e.side === "self"
          ? "replay.kudos.ai.tipEventCvSunkSelf"
          : e.side === "enemy"
            ? "replay.kudos.ai.tipEventCvSunkEnemy"
            : "replay.kudos.ai.tipEventCvSunkNeutral",
      );
    case "super-bb-sunk":
      return t(
        e.side === "self"
          ? "replay.kudos.ai.tipEventSuperSunkSelf"
          : e.side === "enemy"
            ? "replay.kudos.ai.tipEventSuperSunkEnemy"
            : "replay.kudos.ai.tipEventSuperSunkNeutral",
      );
  }
}
