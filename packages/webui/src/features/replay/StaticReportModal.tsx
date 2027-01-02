import { defineComponent, ref, type PropType } from "vue";
import { Camera, Download } from "@lucide/vue";
import {
  HkAlert,
  HkButton,
  HkModal,
  HkScrollContainer,
  HkSpinner,
} from "@celestia-island/hikari";

import type { StaticReport } from "@/api";
import ErrorCard from "@/components/base/ErrorCard";
import { t } from "@/i18n";
import { useShareImage } from "@/features/share/useShareImage";
import StaticReportPanel from "@/features/holographic/StaticReportPanel";
import type { BattleEvent as TimelineEventMarker } from "@/features/replay/battleEvents";
import type { ReportSheetView } from "@/features/holographic/reportSheet";
import { useModelMissingPrompt } from "./modelMissing";
import "./StaticReportModal.scss";

/**
 * StaticReportModal — the AI 战报 as a first-class window (2026-11-03
 * extraction): the E25 report had been living in a hand-rolled
 * `.replay-view__modal` overlay with a custom head, no open animation and
 * none of the hikari motion/back-guard machinery — visibly "a different
 * kind of window" next to the ship-detail modal and the settings one. It
 * is now the SAME window recipe as ShipDetailModal: HkModal owns the
 * chrome (title, close, enter/leave animation, animationBus motion
 * reporting, history-back guard, phone sheet docking) and this component
 * owns only the report-specific head actions.
 *
 * The long-image COPY action rides HkModal's `headerActions` slot: the
 * capture itself stays in StaticReportPanel (its exposed `capturePng`
 * renders the panel's export root to PNG bytes), while the clipboard write
 * and the success/failure toast ride the shared copy-shot kit
 * (features/share/useShareImage) — the SAME pipeline every 战绩图片 export
 * uses. It used to trigger an `<a download>` click instead: WebView2
 * dropped the file into the Downloads folder with no in-app feedback, so
 * the button read as dead (2026-11-06 report), and the toast contract was
 * missing either way.
 *
 * ## The missing-model face (2026-11 report)
 *
 * The report is served by the decision-model ladder, and a published install
 * ships NO model: the models are an out-of-band pack the player downloads
 * from Settings → Resources. Until they do, `decision_static_report` fails
 * with the ladder's diagnostic sentence — a two-line RpcError naming
 * `WOWSP_DEBUG_FIRE_MODEL` and dev-checkout paths, rendered through the
 * generic error card as if the app had broken. That is the wrong answer for
 * the most common state of a fresh install: nothing is broken, a download is
 * simply pending.
 *
 * So a rejection the classifier (features/replay/modelMissing) tags as
 * "every ladder rung absent" renders a PURPOSE-BUILT prompt instead: what is
 * missing, one button that starts the very same `ai-models` pass the
 * settings card runs (the shared top-right card owns the progress), the
 * pass's failure note when it does fail, an escape hatch to the resource
 * settings, and a retry that re-asks the host for the report once the pack
 * is on disk. Everything else
 * — a corrupt pack, an unreadable file, a schema this build cannot speak —
 * keeps the standard error card: a re-download is not the fix there, and
 * the raw sentence is exactly what a bug report needs.
 *
 * Props are the host's data layer, kept in ReplayView (parser-coupled
 * fetch, stale-response seq guard, out-of-band replay swap watch): open
 * flag, the report (or null while the first fetch runs), the loading and
 * error flags. Events mirror the panel's: `close` (HkModal dismissed),
 * `seek` (keyframe pick → the host closes this window, seeks the battle
 * map and locks the 3D camera to the analyzed player), `pick`
 * (perspective switch → the host refetches), `retry` (the pack finished
 * installing → the host re-runs the same fetch).
 *
 * The report sheet itself stays dark inside the themed chrome on purpose —
 * it is a share artifact (the copied long image captures the dark sheet),
 * and the CHROME is what this component unifies, not the sheet's palette.
 */
export default defineComponent({
  name: "StaticReportModal",
  props: {
    open: { type: Boolean, default: false },
    report: { type: Object as PropType<StaticReport | null>, default: null },
    loading: { type: Boolean, default: false },
    error: { type: String as PropType<string | null>, default: null },
    /** True when the failure is the missing-pack classification (resolved
     *  by the host, which owns the fetch; the prop keeps this component
     *  presentational and testable without the stores). */
    modelMissing: { type: Boolean, default: false },
    /** Host-resolved sheet faces (player identity, battle meta, roster ship
     *  icons) — passed straight through to the chromeless panel. */
    sheet: { type: Object as PropType<ReportSheetView | null>, default: null },
    /** Notable battle events (zone captures, notable sinkings) shared from
     *  the host — forwarded to the panel's timeline so it marks the same
     *  nodes the post-battle card's axis does. Optional: absent = no row. */
    events: {
      type: Array as PropType<TimelineEventMarker[]>,
      default: () => [],
    },
  },
  emits: {
    close: () => true,
    seek: (_t0: number) => true,
    pick: (_entityId: number) => true,
    retry: () => true,
    /** Ask the host to open Settings → Resources (the AI pack's home). */
    openResources: () => true,
  },
  setup(props, { emit }) {
    /** The chromeless panel's capture handle — the header action's only job
     *  is to drive it. */
    const panelRef = ref<{ capturePng: () => Promise<Uint8Array> } | null>(null);
    /** The missing-pack prompt's download verb (the shared `ai-models`
     *  pass; the top-right card reports the progress). */
    const prompt = useModelMissingPrompt();
    /** Copy the report's long image onto the clipboard: render → clipboard
     *  → toast, all owned by the shared kit (native IPC first, webview
     *  clipboard fallback, one toast on either outcome). */
    const shot = useShareImage(
      async () => {
        const panel = panelRef.value;
        if (!panel) throw new Error("report panel is not mounted");
        return panel.capturePng();
      },
      {
        // The cached long image belongs to ONE report + perspective + sheet:
        // any of these changing means re-render before copying (a repeated
        // click on the same content re-copies instantly instead). The ship
        // faces are part of the identity head and land ASYNC (encyclopedia
        // realm list, stats batch): a copy made before they resolve must not
        // pin the image without the tier/ship line, so they ride the
        // signature too (2026-11-07 review).
        signature: () =>
          [
            props.report?.entityId ?? "",
            props.report?.durationS ?? "",
            props.report?.moments.length ?? "",
            props.report?.timeline.length ?? "",
            props.sheet?.identity.name ?? "",
            props.sheet?.identity.clanTag ?? "",
            props.sheet?.identity.dogTag ? 1 : 0,
            props.sheet?.identity.shipType ?? "",
            props.sheet?.identity.shipName ?? "",
            props.sheet?.identity.tier ?? "",
            props.sheet?.meta.battleStart ?? "",
            props.sheet?.meta.replayHash ?? "",
          ].join("|"),
      },
    );

    /** The install pass the prompt's button runs. A success re-asks the host
     *  for the report: the backend keeps a MERELY ABSENT pack retryable
     *  (only a broken one is sticky), so the next fetch — not an app restart
     *  — is what picks the freshly installed models up. */
    async function installModels(): Promise<void> {
      const ok = await prompt.install();
      if (ok) emit("retry");
    }

    /** The prompt body: what is missing, one download verb, its failure
     *  note, and the resource-settings escape hatch. Rendered inside the
     *  same scroll frame the error face uses so the two swap in place. */
    const renderMissingPrompt = () => (
      <HkScrollContainer class="wowsp-report-modal__body">
        <div class="wowsp-report-modal__inner wowsp-report-modal__missing">
          <div class="wowsp-report-modal__missing-icon" aria-hidden="true">
            <Download size={22} />
          </div>
          <h3 class="wowsp-report-modal__missing-title">
            {t("replay.report.modelMissingTitle")}
          </h3>
          <p class="wowsp-report-modal__missing-desc">
            {t("replay.report.modelMissingDesc")}
          </p>
          {prompt.failed.value ? (
            <HkAlert
              variant="error"
              size="sm"
              message={t("replay.report.modelMissingDownloadFailed", {
                message: prompt.failed.value,
              })}
              class="wowsp-report-modal__missing-note"
            />
          ) : null}
          <div class="wowsp-report-modal__missing-actions">
            {prompt.canDownload() ? (
              <HkButton
                variant="primary"
                size="sm"
                loading={prompt.downloading.value}
                onClick={() => void installModels()}
              >
                {prompt.downloading.value ? null : <Download size={13} />}
                <span>
                  {t(
                    prompt.downloading.value
                      ? "replay.report.modelMissingDownloading"
                      : "replay.report.modelMissingDownload",
                  )}
                </span>
              </HkButton>
            ) : null}
            <HkButton
              variant="secondary"
              size="sm"
              onClick={() => emit("openResources")}
            >
              {t("replay.report.modelMissingOpenResources")}
            </HkButton>
          </div>
          <p class="wowsp-report-modal__missing-hint">
            {t("replay.report.modelMissingRestart")}
          </p>
        </div>
      </HkScrollContainer>
    );

    return () => (
      <HkModal
        modelValue={props.open}
        onUpdate:modelValue={(v: boolean) => {
          if (!v) emit("close");
        }}
        title={t("replay.report.title")}
        width="min(1180px, 94vw)"
        contentClass="wowsp-report-modal"
      >
        {{
          headerLead: props.loading
            ? () => <HkSpinner size="xs" tone="current" />
            : undefined,
          headerActions:
            props.report && !props.error
              ? () => (
                  <HkButton
                    variant="secondary"
                    size="sm"
                    loading={shot.busy.value}
                    onClick={() => void shot.copyShot()}
                  >
                    {shot.busy.value ? null : <Camera size={13} />}
                    <span>
                      {t(
                        shot.busy.value
                          ? "replay.report.copying"
                          : "replay.report.copy",
                      )}
                    </span>
                  </HkButton>
                )
              : undefined,
          default: () => {
            if (props.error) {
              /* A missing PACK is a pending download, not a failure — the
                 purpose-built prompt replaces the raw ladder sentence. Every
                 other rejection keeps the standard card (the raw payload is
                 what a bug report needs, and a re-download would not fix a
                 corrupt or foreign-schema model). */
              if (props.modelMissing) return renderMissingPrompt();
              /* The error/loading body rides hikari's HkScrollContainer (the
                 theme.scss scroll policy): the container root keeps the flex
                 slot, the shared overlay track draws the scroll chrome, and
                 the inner frame fills the viewport (min-height: 100%) so a
                 fitting card centers while a tall one scrolls. */
              return (
                <HkScrollContainer class="wowsp-report-modal__body">
                  <div class="wowsp-report-modal__inner">
                    <ErrorCard
                      title={t("replay.report.title")}
                      error={props.error ?? ""}
                    />
                  </div>
                </HkScrollContainer>
              );
            }
            if (props.report) {
              return (
                <StaticReportPanel
                  ref={panelRef}
                  report={props.report}
                  sheet={props.sheet}
                  events={props.events}
                  onSeek={(t0: number) => emit("seek", t0)}
                  onPick={(entityId: number) => emit("pick", entityId)}
                />
              );
            }
            return (
              <HkScrollContainer class="wowsp-report-modal__body">
                <div class="wowsp-report-modal__inner wowsp-report-modal__loading">
                  <HkSpinner size="md" tone="current" />
                  <span>{t("replay.report.loading")}</span>
                </div>
              </HkScrollContainer>
            );
          },
        }}
      </HkModal>
    );
  },
});
