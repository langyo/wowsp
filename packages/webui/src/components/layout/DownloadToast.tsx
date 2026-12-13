import { defineComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";

import { HkTransitionContainer } from "@celestia-island/hikari";
import { Download } from "@lucide/vue";

import ToastCardBase, { type ToastCardBaseInstance } from "./ToastCardBase";
import {
  DOWNLOAD_CARD_GRACE_MS,
  isPassAbortable,
  passLive,
  passPercent,
  phaseLabel,
  useDownloadsStore,
} from "@/stores/downloads";
import { t } from "@/i18n";
import { formatEta, formatSpeed } from "@/utils/format";
import "./DownloadToast.scss";

/** Frozen pass state served while the leave transition runs. */
interface HeldPass {
  label: string;
  step: string;
  meta: string;
  determinate: boolean;
  progress: number;
  cancellable: boolean;
}

/**
 * DownloadToast — the ONE top-right pass card for EVERY resource download.
 *
 * The app installer, the resource pack, the decision-model pack, the plugin
 * batch and any future context of the unified download registry render here,
 * and nowhere else: no settings pane draws a progress bar, and no download
 * kind keeps a bespoke card. A download therefore looks identical wherever it
 * was started from, follows the user to any page and survives closing the
 * settings modal.
 *
 * The card is data-driven off the pass ledger, so it needs no per-context
 * branches: the HEADLINE is the resource (or the batch item a pass is on), the
 * step line is the phase verb (or the owner's step text), and one fraction
 * drives the bar. That is everything the retired UpdateToast and
 * ModUpdateToast cards showed.
 *
 * Layout: the headline takes the whole ellipsis, the step line sits under
 * it as the body, and the foot row carries the split — the never-shrinking
 * live "42% · 1.5 MB/s · 00:12 left" on its left, the icon × cancel on its
 * right — so a long localized resource name can never eat the numbers.
 * The bar runs last, the shared indeterminate slide whenever the phase has
 * no fraction (queued, racing mirrors, applying, an owner batch between
 * items).
 *
 * The mount grace keeps a pass that lands instantly (already current, refused
 * before any byte) from flashing a card — the store turns those into a toast
 * instead. The leave transition serves a frozen snapshot, so the folding card
 * keeps real text and progress rather than blanking.
 *
 * Renders nothing while every card context is idle, so it mounts
 * unconditionally at the shell level.
 */
export default defineComponent({
  name: "DownloadToast",
  setup() {
    const downloads = useDownloadsStore();
    const card = ref<ToastCardBaseInstance | null>(null);
    /** The trailing layer's target: the value the solid fill just LEFT.
     *  The ghost renders translucent under the solid fill and eases on a
     *  slower curve, so a burst of ticks reads as one smooth motion (a
     *  comet trail) instead of a jump, and a rare backward correction
     *  shrinks the composite gently instead of snapping. Retargeting to
     *  the previous value on every percent change keeps it exactly one
     *  beat behind; at the pass start it stays at 0 (invisible), and a
     *  pass without a fraction hides it entirely. */
    const ghost = ref(0);
    watch(
      () => [downloads.cardPass?.runId ?? 0, passPercent(downloads.cardPass)] as const,
      ([runId], [prevRunId, prevPct]) => {
        if (runId !== prevRunId) {
          ghost.value = 0;
        } else if (prevPct != null) {
          ghost.value = prevPct;
        }
      },
    );
    const held = ref<HeldPass>({
      label: "",
      step: "",
      meta: "",
      determinate: false,
      progress: 0,
      cancellable: false,
    });
    let lastLive: HeldPass | null = null;
    let mountTimer: number | undefined;

    /** The card's second line: the owner's step text when it supplied one
     *  (a batch naming its item), else the phase verb, else nothing for a
     *  terminal pass (the headline + the finished verb already say it). */
    function stepText(pass: { phase: string; step: string }): string {
      if (pass.step) return pass.step;
      if (pass.phase === "done" || pass.phase === "error") return "";
      return phaseLabel(pass.phase);
    }

    /** The never-shrinking readout: percent, transfer rate and ETA, each only
     *  once it is real (no em-dash placeholders — a missing sample simply
     *  drops its part). */
    function metaText(pass: Parameters<typeof passPercent>[0]): string {
      if (!pass) return "";
      const percent = passPercent(pass);
      const parts: string[] = [];
      if (percent != null) parts.push(`${percent}%`);
      if (pass.speedBps > 0) parts.push(formatSpeed(pass.speedBps));
      if (percent != null && pass.total > pass.received && pass.speedBps > 0) {
        const eta = formatEta((pass.total - pass.received) / pass.speedBps);
        if (eta) parts.push(t("settings.resEta", { time: eta }));
      }
      if (pass.segments > 1) {
        parts.push(t("settings.resSegment", { current: pass.segment, total: pass.segments }));
      }
      return parts.join(" · ");
    }

    /** One raise/fold evaluation — the sync watcher, the mount replay and the
     *  unmount path share it, so the grace clock is armed exactly once. */
    function applyRunning(run: boolean) {
      if (run) {
        if (mountTimer === undefined && !card.value?.shown) {
          // The mount grace: only a pass still running past the window earns
          // the card. A pass that lands inside it never flashes.
          mountTimer = window.setTimeout(() => {
            mountTimer = undefined;
            if (downloads.running) card.value?.show();
          }, DOWNLOAD_CARD_GRACE_MS);
        } else if (card.value?.leaving) {
          // A restart mid-leave cancels the pending unmount.
          card.value.show();
        }
        return;
      }
      if (mountTimer !== undefined) {
        // The pass died inside the grace — the card never mounted, and no
        // leave snapshot is taken (the frozen text of a dead pass is exactly
        // the flash this guard removes).
        window.clearTimeout(mountTimer);
        mountTimer = undefined;
      }
      if (card.value?.shown && !card.value.leaving) {
        const pass = downloads.cardPass;
        // Prefer the pre-settle live snapshot so a determinate bar folds out
        // cleanly at its finished width instead of flipping back to the
        // indeterminate slide when settle() switches phase to "done"/"error".
        held.value = lastLive ?? {
          label: pass?.label ?? "",
          step: pass ? stepText(pass) : "",
          meta: pass ? metaText(pass) : "",
          determinate: passPercent(pass) != null,
          progress: passPercent(pass) ?? 0,
          cancellable: false,
        };
        card.value.dismiss();
      }
      lastLive = null;
    }

    watch(
      () => [downloads.running, downloads.cardPass] as const,
      ([live, pass]) => {
        if (live && pass && passLive(pass)) {
          const pct = passPercent(pass);
          lastLive = {
            label: pass.label,
            step: stepText(pass),
            meta: metaText(pass),
            determinate: pct != null,
            progress: pct ?? 0,
            cancellable: false,
          };
        }
      },
      { immediate: true, flush: "sync" },
    );

    watch(
      () => downloads.running,
      applyRunning,
      // Sync so the fold snapshot captures the live pass state at the exact
      // running flip (the store settles in the same block).
      { immediate: true, flush: "sync" },
    );

    // Replay the live state once the base ref exists — a pass already running
    // at mount earns the card on the grace clock the setup watcher armed.
    onMounted(() => applyRunning(downloads.running));

    onBeforeUnmount(() => {
      if (mountTimer !== undefined) window.clearTimeout(mountTimer);
    });

    return () => {
      const live = downloads.running;
      const pass = downloads.cardPass;
      const label = live && pass ? pass.label : held.value.label;
      const step = live && pass ? stepText(pass) : held.value.step;
      const meta = live && pass ? metaText(pass) : held.value.meta;
      const determinate = live && pass ? passPercent(pass) != null : held.value.determinate;
      const progress = live && pass ? (passPercent(pass) ?? 0) : held.value.progress;
      const showCancel = live && pass ? isPassAbortable(pass) : held.value.cancellable;
      const cancelDisabled = Boolean(live && pass && pass.cancelling);
      return (
        <ToastCardBase
          ref={card}
          tone="info"
          rootClass="download-toast"
          message={label}
          hint={live && step ? step : label}
          meta={meta}
          // A live pass legitimately carries no readout between two
          // phases (a batch between items, the mirror race, the install
          // hand-off). Reserving the band keeps the card's height fixed
          // across those transitions — without it every boundary collapsed
          // the card and popped it back, one frame of the shorter card.
          metaBand
          actions={
            showCancel && pass
              ? [
                  {
                    // The × icon action — stays visible in a disabled state
                    // while cancellation is flushing instead of vanishing
                    // silently, and hides once the pass enters non-abortable
                    // commit/apply phases.
                    label: t("settings.cacheCancel"),
                    kind: "close",
                    disabled: cancelDisabled,
                    onClick: () => void downloads.cancel(pass.kind),
                  },
                ]
              : []
          }
        >
          {{
            icon: () => <Download size={14} />,
            // The step line is the card's ONE line that keeps changing
            // while a pass runs (every batch boundary names a new item,
            // every phase flip its verb). It swaps through hikari's
            // state-keyed morph container — the library's own answer to
            // exactly this: the outgoing line fades out, the box morphs to
            // the incoming line's height, and the incoming line fades in
            // (HkCrossfade's dissolve underneath, so neither generation
            // ever stacks semi-transparent over the other).
            //
            // Two things here are load-bearing. The OUTER div owns the
            // reserved band (min-height), so a pass whose step is
            // momentarily empty — a terminal pass drops the verb, a batch
            // has none between items — empties the band instead of
            // collapsing the card. And the INNER span is the measured
            // generation: HkTransitionContainer sizes the morph from its
            // children, and a block child reports the line box (a stable
            // full width, the wrapped text's height) rather than a bare
            // text node, which it cannot measure at all.
            body: () => (
              <div class="download-toast__step">
                <HkTransitionContainer swapKey={step}>
                  {{ default: () => <span class="download-toast__step-text">{step}</span> }}
                </HkTransitionContainer>
              </div>
            ),
            progress: () => (
              <div class="toast-card__track">
                {/* The trailing layer (see `ghost`): translucent, one beat
                    behind the solid fill, on a slower ease. Rendered only
                    while the fraction is live — the indeterminate slide has
                    no position to trail. */}
                <div
                  class={["toast-card__fill", "toast-card__fill--ghost", !determinate && "toast-card__fill--hidden"]}
                  style={determinate ? { width: `${ghost.value}%` } : undefined}
                />
                <div
                  class={["toast-card__fill", !determinate && "toast-card__fill--indeterminate"]}
                  style={determinate ? { width: `${progress}%` } : undefined}
                />
              </div>
            ),
          }}
        </ToastCardBase>
      );
    };
  },
});
