/**
 * The live win-probability chip — one percentage for the recorder's side,
 * with the estimate's own history behind a hover card.
 *
 * Two faces, one component: the CHIP (what both surfaces paint in their
 * header band) and the HOVER EXPLANATION (a hikari HkTooltip bubble
 * carrying the estimated-history curve). The curve is drawn by hikari's
 * dependency-free HkTrendChart — the same component the playtime PR chart
 * rides — so the tooltip needs no bespoke SVG.
 *
 * The percentage is ONE number, so it renders from the same value the
 * tooltip's curve ends on: a hover can never show a different figure from
 * the chip under it.
 */
import { computed, defineComponent, type PropType } from "vue";
import { HkTrendChart, HkTooltip } from "@celestia-island/hikari";

import { t } from "@/i18n";
import { winrateColor } from "@/utils/winrate";
import type { WinprobPoint } from "./useLiveWinprob";

/** The chart's window: the whole battle to date. The estimate is a
 *  battle-long story (the opening minutes lean on team strength, the late
 *  ones on the state), so the curve shows the whole span instead of
 *  hikari's five-minute default. */
function spanMs(history: WinprobPoint[]): number {
  const first = history[0]?.t ?? 0;
  const last = history[history.length - 1]?.t ?? 0;
  // A floor of one minute keeps a just-started battle from stretching two
  // points across a full-width plot, which reads as a flat line at 50%.
  return Math.max((last - first) * 1000, 60_000);
}

export default defineComponent({
  name: "WinprobChip",
  props: {
    /** The current estimate for the RECORDER's side, 0..1. */
    value: { type: Number, required: true },
    /** The estimated history, oldest first. */
    history: { type: Array as () => WinprobPoint[], required: true },
    /** Which side the number speaks for — the enemy column's chip reads the
     *  same estimate mirrored. */
    side: { type: String as PropType<"ally" | "enemy">, default: "ally" },
  },
  setup(props) {
    /** The side's own probability: the model speaks for the recorder. */
    const p = computed(() => (props.side === "ally" ? props.value : 1 - props.value));

    const label = computed(() => `${Math.round(p.value * 100)}%`);

    const pens = computed(() => [
      {
        label: "winprob",
        data: props.history.map((pt) => ({
          time: pt.t * 1000,
          // Every sample is the RECORDER's side; the enemy chip mirrors it so
          // both chips read their own team's odds off one curve.
          value: props.side === "ally" ? pt.p : 1 - pt.p,
        })),
      },
    ]);

    /** The curve's right edge: the newest sample, so the chart's window ends
     *  where the estimate does (a frozen `now` keeps renders stable). */
    const now = computed(() => {
      const last = props.history[props.history.length - 1];
      return last != null ? last.t * 1000 : undefined;
    });

    const hintText = computed(() => t("replay.live.winprobHint"));

    return () => (
      <HkTooltip
        placement="bottom"
        maxWidth="340px"
        text={hintText.value}
        v-slots={{
          content: () => (
            <div class="winprob-hint__curve">
              <HkTrendChart
                pens={pens.value}
                height="72px"
                width={320}
                now={now.value}
                timeWindowMs={spanMs(props.history)}
                showThresholds={false}
                // The estimate lives in 0..1 — a fixed domain keeps the
                // curve readable instead of auto-fitting a narrow band that
                // makes every wobble look like a rout.
                yDomain={{ minSpan: 1, floorAtZero: true, padToMultiple: 0.25 }}
                yAxisFormat={(v: number) => `${Math.round(v * 100)}%`}
                xTickCount={4}
                xTickFormat={(ms: number) => {
                  const s = Math.round(ms / 1000);
                  const m = Math.floor(s / 60);
                  return `${m}:${String(s % 60).padStart(2, "0")}`;
                }}
              />
            </div>
          ),
        }}
      >
        <span
          class="winprob-chip"
          data-side={props.side}
          style={{ color: winrateColor(p.value * 100) }}
        >
          {label.value}
        </span>
      </HkTooltip>
    );
  },
});
