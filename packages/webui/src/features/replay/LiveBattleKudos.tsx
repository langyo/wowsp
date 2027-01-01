/**
 * The post-battle review card (赛后评价) — the /live page's bottom dock.
 * Rides over the bottom of the page body, centred on it and clear of its
 * edge, under BOTH tab bodies (LiveView renders it beside whichever panel
 * the 全员/我的 switch picked). For every settled battle the card appears:
 * a loading face first, then the evaluation — a praise tier when the battle
 * cleared the player's own same-mode same-ship history, a supportive
 * encouragement line when that history exists and the battle fell short, or
 * a neutral, unrated report when no usable history exists. The AI section lists the suspicious moments the local
 * decision model flagged (missed firing windows, forced shots, low-score
 * stretches), each a situation card naming the battle clock, the category
 * and the flagged position's map grid cell, over a last-minute track map.
 *
 * The AI section is rendered on the loading face too, and a base watchdog
 * ensures the card never stays loading forever: a failed/silent replay
 * parse ends with the basic review built from whatever evidence exists.
 *
 * The × closes it for this battle; the next battle's roster clears it on its
 * own. The screen-reader live region carries the whole visible message plus
 * every tip, while the visible body is hidden from assistive technology so
 * nothing is read twice (and the × sits outside the region).
 *
 * Pure display over stores/battleKudos — the card owns no lookup, no model
 * call and no judgment, and the switch in Settings hides it outright. It
 * stays out of the share shots: the copy pipeline renders the panel root,
 * and this dock is that root's sibling.
 */
import {
  Transition,
  computed,
  defineComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import {
  Award,
  Bot,
  Heart,
  Skull,
  Sparkles,
  TrendingUp,
  X,
  Zap,
} from "@lucide/vue";

import { categoryTone, formatClock } from "@/features/holographic/reportFormat";
// The AI report's own time mapping + ruler — the kudos axis is the same
// editor-style lane at card scale (the user asked for the 同款 timeline).
import { rulerTicks, timelineFrac } from "@/features/holographic/ReportTimeline";
import { t } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { useBattleKudosStore } from "@/stores/battleKudos";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import {
  kudosFiguresOf,
  kudosRatioLabel,
  type BattleReview,
  type KudosBaseline,
} from "./battleKudos";
import type { AiReviewSummary } from "./reviewAi";
import type { TipPlot } from "./tipTracks";
import LiveKudosTipMap from "./LiveKudosTipMap";
import "./LiveBattleKudos.scss";

/** Achievements named on the card before the rest fold into an ellipsis. */
const MAX_LISTED_ACHIEVEMENTS = 4;

/** The visible battle figures, localized; unjoined/estimated values carry a
 *  tilde on BOTH figures so the reader knows they are not settled results. */
function figuresOf(review: BattleReview, locale: string): { damage: string; frags: string } {
  const mark = review.settled ? "" : "~";
  return {
    damage: `${mark}${Math.round(review.damage).toLocaleString(locale)}`,
    frags: `${mark}${Math.round(review.frags).toLocaleString(locale)}`,
  };
}

/** Percent display floored so a score below a threshold can never print as
 *  the threshold (0.596 shows 59%, not 60%). */
function floorPct(v: number): number {
  // Binary floats make 0.29 * 100 = 28.999999999999996; the epsilon keeps the
  // printed percentage at the true floor (29), never one point low.
  return Math.floor(Math.min(1, Math.max(0, v)) * 100 + 1e-9);
}

/** The tip score readout's hover/announce text ("735 : 607 / 1000"). */
function scoreHint(score: NonNullable<TipPlot["score"]>, locale: string): string {
  const n = (v: number | null) => (v == null ? "—" : Math.round(v).toLocaleString(locale));
  const win = score.win == null ? "" : t("replay.kudos.ai.tipScoreOf", { win: n(score.win) });
  return t("replay.kudos.ai.tipScore", { self: n(score.self), enemy: n(score.enemy) }) + win;
}

function aiUnavailableText(
  reason: "model-missing" | "no-runtime" | "failed" | "no-data" | null,
): string {
  if (reason === "model-missing") return t("replay.kudos.ai.modelMissing");
  if (reason === "no-runtime") return t("replay.kudos.ai.noRuntime");
  return t("replay.kudos.ai.unavailable");
}

/** The history reference line: same-mode same-ship averages, plus the
 *  historical PR only when the app defines one for that mode (null is omitted
 *  rather than shown as a dash). */
function historyText(history: KudosBaseline, locale: string): string {
  const vars = {
    battles: history.battles.toLocaleString(locale),
    damage: Math.round(history.avgDamage).toLocaleString(locale),
    frags: history.avgFrags.toLocaleString(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }),
  };
  if (history.pr != null) {
    return t("replay.kudos.historyHint", {
      ...vars,
      pr: Math.round(history.pr).toLocaleString(locale),
    });
  }
  return t("replay.kudos.historyHintNoPr", vars);
}

/** The card's hover/focus hint: the actual history numbers when there is a
 *  baseline, otherwise the rule explaining why the review is neutral. */
function hintOf(history: KudosBaseline | null, locale: string): string {
  if (!history) return t("replay.kudos.baselineHint");
  return `${historyText(history, locale)} · ${t("replay.kudos.baselineHint")}`;
}

/** Append what the live region should read for the AI block. */
function pushAiParts(
  parts: string[],
  aiStatus: "idle" | "loading" | "ready" | "unavailable",
  aiSummary: AiReviewSummary | null,
  aiUnavailable: "model-missing" | "no-runtime" | "failed" | "no-data" | null,
  locale: string,
  plots: TipPlot[] | null,
): void {
  if (aiStatus === "ready" && aiSummary) {
    parts.push(t("replay.kudos.ai.title"));
    const coverage = floorPct(aiSummary.coverage);
    if (aiSummary.wholeGame != null) {
      parts.push(
        t("replay.kudos.ai.score", {
          score: floorPct(aiSummary.wholeGame),
          coverage,
        }),
      );
    } else {
      parts.push(t("replay.kudos.ai.coverage", { coverage }));
    }
    if (aiSummary.coverage < 1) {
      parts.push(t("replay.kudos.ai.lowCoverage", { coverage }));
    }
    if (aiSummary.tips.length === 0) {
      parts.push(t("replay.kudos.ai.noIssues"));
    } else {
      // The situation maps carry the detail; the live region reads the
      // same facts as text — when, what kind, and the map grid cell.
      for (const [i, m] of aiSummary.tips.entries()) {
        const cell = plots?.[i]?.cell ?? null;
        const score = plots?.[i]?.score ?? null;
        parts.push(
          `${formatClock(m.t)} ${t(`replay.report.cat_${m.category}`)}${cell ? ` ${t("replay.kudos.ai.pos", { pos: cell })}` : ""}${score && (score.self != null || score.enemy != null) ? ` ${scoreHint(score, locale)}` : ""}`,
        );
      }
    }
    if (aiSummary.moreTips > 0) {
      parts.push(t("replay.kudos.ai.more", { count: aiSummary.moreTips }));
    }
  } else if (aiStatus === "unavailable") {
    parts.push(aiUnavailableText(aiUnavailable));
  } else {
    parts.push(t("replay.kudos.ai.loading"));
  }
}

/** The whole message as one string, in the interface locale's list grammar —
 *  what the live region reads: headline, supportive line (when present),
 *  battle figures (or the no-figures note), cleared dimensions, achievements,
 *  then every AI status/tip. */
function announceOf(
  review: BattleReview,
  history: KudosBaseline | null,
  aiStatus: "idle" | "loading" | "ready" | "unavailable",
  aiSummary: AiReviewSummary | null,
  aiUnavailable: "model-missing" | "no-runtime" | "failed" | "no-data" | null,
  locale: string,
  plots: TipPlot[] | null,
): string {
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  // The neutral report is deliberately UNTITLED (the 2027-01-01 screenshot
  // review dropped the 本局战报 chip and the explanation line): figures only.
  const parts: string[] = [];
  if (review.tone !== "neutral") {
    parts.push(t(`replay.kudos.title.${review.tier}`));
  }
  if (review.tone === "encourage") {
    parts.push(t("replay.kudos.encourage.baseline"));
  }
  if (review.statsAvailable === false) {
    parts.push(t("replay.kudos.dataUnavailable"));
  } else {
    const figures = figuresOf(review, locale);
    parts.push(t("replay.kudos.summary", { damage: figures.damage, frags: figures.frags }));
    if (history) parts.push(historyText(history, locale));
    for (const h of review.highlights) {
      const hf = kudosFiguresOf(h, locale);
      parts.push(
        `${t(`replay.kudos.dim.${h.dim}`)} ${hf.value} (${t("replay.kudos.avg", { avg: hf.avg })}, ${kudosRatioLabel(h.ratio)})`,
      );
    }
    if (review.achievements.length > 0) {
      const named = review.achievements.map((a) =>
        a.count > 1 ? `${a.name} ×${a.count}` : a.name,
      );
      parts.push(`${t("replay.kudos.achievements")} ${list.format(named)}`);
    }
  }
  pushAiParts(parts, aiStatus, aiSummary, aiUnavailable, locale, plots);
  return list.format(parts);
}

/** Loading-face announcement: the card title/hint plus Ai status already
 *  available (the AI section is visible during loading too). */
function announceLoading(
  aiStatus: "idle" | "loading" | "ready" | "unavailable",
  aiSummary: AiReviewSummary | null,
  aiUnavailable: "model-missing" | "no-runtime" | "failed" | "no-data" | null,
  locale: string,
  plots: TipPlot[] | null,
): string {
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  const parts = [t("replay.kudos.title.loading"), t("replay.kudos.loadingHint")];
  pushAiParts(parts, aiStatus, aiSummary, aiUnavailable, locale, plots);
  return list.format(parts);
}

export default defineComponent({
  name: "LiveBattleKudos",
  setup() {
    const kudos = useBattleKudosStore();
    const prefs = useStatsPrefsStore();
    const { uiLocale } = useLanguage();
    const plots = computed(() => kudos.tipPlots);

    /** The dock is visible for the whole settled-battle window (loading
     *  face included), unless the pref is off or this battle was dismissed. */
    const visible = computed(
      () => prefs.prefs.kudosEnabled && !kudos.dismissed && kudos.settledPath != null,
    );
    const shown = computed(() => (visible.value ? kudos.verdict : null));

    /** The tip axis + leader lines. The AI report's editor-style timeline,
     *  at card scale: each situation map ties to its keyframe on the shared
     *  lane. Geometry is MEASURED (the maps sit in an auto-centered grid, so
     *  nothing is derivable from percentages alone) and recomputed whenever
     *  tips land, plots upgrade, the dock resizes or the window resizes. */
    const tipwrapRef = ref<HTMLElement | null>(null);
    const tipItems = ref<HTMLElement[]>([]);
    const axisRef = ref<HTMLElement | null>(null);
    const laneRef = ref<HTMLElement | null>(null);
    const leaders = ref<{ x1: number; y1: number; x2: number; y2: number; tone: string }[]>([]);
    const wrapSize = ref({ w: 0, h: 0 });

    function measureLines(): void {
      const wrap = tipwrapRef.value;
      const axis = axisRef.value;
      const lane = laneRef.value;
      if (!wrap || !axis || !lane) {
        leaders.value = [];
        wrapSize.value = { w: 0, h: 0 };
        return;
      }
      const wrapBox = wrap.getBoundingClientRect();
      const laneBox = lane.getBoundingClientRect();
      const duration = kudos.tipDuration;
      const tips = kudos.aiSummary?.tips ?? [];
      const next: typeof leaders.value = [];
      tipItems.value.forEach((li, i) => {
        const tip = tips[i];
        if (!li || !tip) return;
        const box = li.getBoundingClientRect();
        next.push({
          x1: box.left - wrapBox.left + box.width / 2,
          y1: box.bottom - wrapBox.top,
          // The diamonds position against the LANE box (the axis pads
          // itself, so the axis box's width would skew the ends by the
          // padding).
          x2:
            (timelineFrac(tip.t, duration) / 100) * laneBox.width +
            laneBox.left -
            wrapBox.left,
          y2: laneBox.top - wrapBox.top + laneBox.height / 2,
          tone: categoryTone(tip.category),
        });
      });
      leaders.value = next;
      wrapSize.value = { w: wrapBox.width, h: wrapBox.height };
    }

    watch(
      [() => kudos.aiSummary, () => kudos.tipPlots, () => kudos.tipDuration, visible],
      () => {
        void nextTick(measureLines);
      },
      { flush: "post" },
    );
    onMounted(() => {
      void nextTick(measureLines);
      window.addEventListener("resize", measureLines);
    });
    onBeforeUnmount(() => {
      window.removeEventListener("resize", measureLines);
    });

    function renderAi() {
      const summary = kudos.aiStatus === "ready" ? kudos.aiSummary : null;
      if (kudos.aiStatus === "ready" && summary) {
        const coverage = floorPct(summary.coverage);
        return (
          <div class="live-kudos__ai">
            <div class="live-kudos__ai-head">
              <span class="live-kudos__ai-title">
                <Bot size={16} class="live-kudos__ai-icon" aria-hidden="true" />
                {t("replay.kudos.ai.title")}
              </span>
              <span class="live-kudos__ai-meta">
                {summary.wholeGame != null
                  ? t("replay.kudos.ai.score", {
                      score: floorPct(summary.wholeGame),
                      coverage,
                    })
                  : t("replay.kudos.ai.coverage", { coverage })}
              </span>
            </div>
            {summary.coverage < 1 ? (
              <p class="live-kudos__ai-low">
                {t("replay.kudos.ai.lowCoverage", { coverage })}
              </p>
            ) : null}
            {summary.tips.length > 0 ? (
              <div class="live-kudos__tipwrap" ref={tipwrapRef}>
                <ul class="live-kudos__tips">
                  {summary.tips.map((m, i) => {
                    const plot = plots.value?.[i] ?? null;
                    return (
                      <li
                        class="live-kudos__tip"
                        key={`${m.t}-${m.category}`}
                        ref={(el) => {
                          if (el) tipItems.value[i] = el as HTMLElement;
                        }}
                      >
                        {plot?.score && (plot.score.self != null || plot.score.enemy != null) ? (
                          <div
                            class="live-kudos__tip-score"
                            data-hint={scoreHint(plot.score, uiLocale.value)}
                          >
                            <span class="live-kudos__tip-score-side self">
                              {plot.score.self == null
                                ? "—"
                                : plot.score.self.toLocaleString(uiLocale.value)}
                            </span>
                            <span class="live-kudos__tip-score-sep">:</span>
                            <span class="live-kudos__tip-score-side enemy">
                              {plot.score.enemy == null
                                ? "—"
                                : plot.score.enemy.toLocaleString(uiLocale.value)}
                            </span>
                            {plot.score.win != null ? (
                              <span class="live-kudos__tip-score-win">
                                / {plot.score.win.toLocaleString(uiLocale.value)}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        <LiveKudosTipMap plot={plot} art={kudos.mapArt} />
                        <div class="live-kudos__tip-head">
                          <span class="live-kudos__tip-time">{formatClock(m.t)}</span>
                          <span class="live-kudos__tip-cat">
                            {t(`replay.report.cat_${m.category}`)}
                          </span>
                          {plot?.cell ? (
                            <span class="live-kudos__tip-pos">{plot.cell}</span>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {/* Leader lines: each map down to its keyframe on the shared
                    lane (the 同款 AI-report timeline, compact). */}
                <svg
                  class="live-kudos__tiplines"
                  width={wrapSize.value.w}
                  height={wrapSize.value.h}
                  viewBox={`0 0 ${wrapSize.value.w} ${wrapSize.value.h}`}
                  aria-hidden="true"
                >
                  {leaders.value.map((l, i) => (
                    <line
                      key={i}
                      x1={l.x1}
                      y1={l.y1}
                      x2={l.x2}
                      y2={l.y2}
                      class={["live-kudos__tipline", `tone-${l.tone}`]}
                    />
                  ))}
                </svg>
                <div class="live-kudos__axis" ref={axisRef}>
                  <div class="live-kudos__axis-ruler">
                    {rulerTicks(kudos.tipDuration).map((tk) => (
                      <span
                        key={tk.t}
                        class="live-kudos__axis-tick"
                        style={{ left: `${timelineFrac(tk.t, kudos.tipDuration)}%` }}
                      >
                        {tk.label}
                      </span>
                    ))}
                  </div>
                  <div class="live-kudos__axis-lane" ref={laneRef}>
                    {summary.tips.map((m) => (
                      <span
                        key={`${m.t}-${m.category}`}
                        class={[
                          "live-kudos__axis-key",
                          `tone-${categoryTone(m.category)}`,
                        ]}
                        style={{ left: `${timelineFrac(m.t, kudos.tipDuration)}%` }}
                      />
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <p class="live-kudos__ai-empty">{t("replay.kudos.ai.noIssues")}</p>
            )}
            {summary.moreTips > 0 ? (
              <p class="live-kudos__ai-more">
                {t("replay.kudos.ai.more", { count: summary.moreTips })}
              </p>
            ) : null}
          </div>
        );
      }
      if (kudos.aiStatus === "unavailable") {
        return (
          <p class="live-kudos__ai live-kudos__ai--unavailable">
            {aiUnavailableText(kudos.aiUnavailable)}
          </p>
        );
      }
      return (
        <p class="live-kudos__ai live-kudos__ai--pending">
          {t("replay.kudos.ai.loading")}
        </p>
      );
    }

    return () => {
      const v = shown.value;
      const achievements = v?.achievements ?? [];
      const listed = achievements.slice(0, MAX_LISTED_ACHIEVEMENTS);
      const figures = v ? figuresOf(v, uiLocale.value) : null;
      const hasFigures = v != null && v.statsAvailable !== false && figures != null;
      const announcement = !visible.value
        ? ""
        : v
          ? announceOf(v, kudos.baseline, kudos.aiStatus, kudos.aiSummary, kudos.aiUnavailable, uiLocale.value, plots.value)
          : announceLoading(kudos.aiStatus, kudos.aiSummary, kudos.aiUnavailable, uiLocale.value, plots.value);
      return (
        <div class={["live-kudos", v ? `live-kudos--${v.tier}` : null]}>
          <p class="live-kudos__sr" role="status" aria-live="polite" aria-atomic="true">
            {announcement}
          </p>
          <Transition name="s-fade-slide">
            {visible.value ? (
              <div class="live-kudos__card">
                <div
                  class="live-kudos__main"
                  data-hint={hintOf(kudos.baseline, uiLocale.value)}
                  aria-hidden="true"
                >
                  {v && figures ? (
                    <>
                    {/* ROW 1 — title + metric tiles + (ratio chips | lead |
                        the no-figures note). One scan line, no sparse rows. */}
                    <div class="live-kudos__head">
                      {/* The neutral report is UNTITLED: no headline chip, no
                          explanation line — figures only (2027-01-01 review). */}
                      {v.tone !== "neutral" ? (
                        <p class="live-kudos__title">
                          {v.tone === "encourage" ? (
                            <Heart size={20} class="live-kudos__title-icon" aria-hidden="true" />
                          ) : (
                            <Sparkles size={20} class="live-kudos__title-icon" aria-hidden="true" />
                          )}
                          <span>{t(`replay.kudos.title.${v.tier}`)}</span>
                        </p>
                      ) : null}
                      {hasFigures ? (
                        <div class="live-kudos__stats">
                          <span class="live-kudos__stat">
                            <Zap size={16} class="live-kudos__stat-icon" aria-hidden="true" />
                            <b class="live-kudos__stat-value">{figures.damage}</b>
                            <span class="live-kudos__stat-label">
                              {t("replay.kudos.dim.damage")}
                            </span>
                          </span>
                          <span class="live-kudos__stat">
                            <Skull size={16} class="live-kudos__stat-icon" aria-hidden="true" />
                            <b class="live-kudos__stat-value">{figures.frags}</b>
                            <span class="live-kudos__stat-label">
                              {t("replay.kudos.dim.frags")}
                            </span>
                          </span>
                        </div>
                      ) : null}
                      {v.tone === "encourage" ? (
                        <p class="live-kudos__lead">
                          {t("replay.kudos.encourage.baseline")}
                        </p>
                      ) : null}
                      {hasFigures
                        ? v.highlights.map((h) => {
                            // The cleared dimension folds into one accent
                            // chip — the avg detail rides the tooltip and
                            // the live region, the headline reads 3.5×.
                            const hf = kudosFiguresOf(h, uiLocale.value);
                            return (
                              <span
                                class="live-kudos__ratio-chip"
                                key={h.dim}
                                data-hint={`${t(`replay.kudos.dim.${h.dim}`)} ${hf.value} · ${t("replay.kudos.avg", { avg: hf.avg })}`}
                              >
                                <TrendingUp
                                  size={12}
                                  class="live-kudos__ratio-icon"
                                  aria-hidden="true"
                                />
                                <span class="live-kudos__dim">
                                  {t(`replay.kudos.dim.${h.dim}`)}
                                </span>
                                <span class="live-kudos__ratio">
                                  {kudosRatioLabel(h.ratio)}
                                </span>
                              </span>
                            );
                          })
                        : null}
                      {hasFigures ? null : (
                        <p class="live-kudos__summary">
                          {t("replay.kudos.dataUnavailable")}
                        </p>
                      )}
                    </div>
                    {/* ROW 2 — achievements (only when the battle earned any). */}
                    {hasFigures && achievements.length > 0 ? (
                      <p class="live-kudos__ach">
                        <span class="live-kudos__ach-label">
                          <Award size={14} class="live-kudos__ach-icon" aria-hidden="true" />
                          {t("replay.kudos.achievements")}
                        </span>
                        {listed.map((a) => (
                          <span class="live-kudos__ach-chip" key={a.name}>
                            {a.name}
                            {a.count > 1 ? <em>×{a.count}</em> : null}
                          </span>
                        ))}
                        {achievements.length > listed.length ? (
                          <span class="live-kudos__ach-more">…</span>
                        ) : null}
                      </p>
                    ) : null}
                      {renderAi()}
                    </>
                  ) : (
                    <>
                      <p class="live-kudos__title">
                        <Sparkles size={20} class="live-kudos__title-icon" aria-hidden="true" />
                        <span>{t("replay.kudos.title.loading")}</span>
                      </p>
                      <p class="live-kudos__lead">{t("replay.kudos.loadingHint")}</p>
                      {renderAi()}
                    </>
                  )}
                </div>
                <button
                  type="button"
                  class="live-kudos__close"
                  aria-label={t("common.close")}
                  onClick={kudos.dismiss}
                >
                  <X size={14} />
                </button>
              </div>
            ) : null}
          </Transition>
        </div>
      );
    };
  },
});
