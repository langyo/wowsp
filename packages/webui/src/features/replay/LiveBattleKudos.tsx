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
import { battleEventHint } from "./battleEventHints";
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
    const laneRef = ref<HTMLElement | null>(null);
    const leaders = ref<{ x1: number; y1: number; x2: number; y2: number; tone: string }[]>([]);
    const wrapSize = ref({ w: 0, h: 0 });
    /** The axis spans exactly the maps' outer edges: measured off the first
     *  and last situation card, never assumed from the grid. */
    const axisGeom = ref({ left: 0, width: 0 });
    /** The diamond's vertical centre inside the axis body — the leader
     *  lines' landing height. */
    const AXIS_KEY_CENTER_Y = 6;

    /** The AI-report-style SCORE LINE CHART: both teams' running score over
     *  the battle horizon (from the decoded BattleLogic timeline), own side
     *  in the success ink, enemy in the error ink. The diamonds sit on top
     *  of it, so the tip moments read against how the score was evolving. */
    const scoreChart = computed(() => {
      const { events, selfTeam, winScore } = kudos.tipScoreSeries;
      if (!events || events.length === 0) return null;
      const dur = Math.max(1, kudos.tipDuration);
      const cap =
        winScore && winScore > 0
          ? winScore
          : Math.max(1, ...events.map((e) => e.score));
      const sorted = [...events].sort((a, b) => a.time - b.time);
      // Team split follows scoreAt's rule: the recorder's slot is "self",
      // EVERY other slot is "enemy" — an unexpected teamId folds into the
      // enemy line rather than being dropped.
      const segOf = (team: number | "enemy"): { x: number; y: number }[] =>
        sorted
          .filter((e) =>
            team === "enemy" ? e.teamId !== selfTeam : e.teamId === team,
          )
          .map((e) => ({
            x: Math.min(1000, Math.max(0, (timelineFrac(e.time, dur) / 100) * 1000)),
            y: 100 - (Math.min(e.score, cap) / cap) * 100,
          }));
      const toPoints = (pts: { x: number; y: number }[]): string | null =>
        pts.length === 0
          ? null
          : pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
      if (selfTeam == null) {
        // No attribution: both lines stay muted rather than guessing which
        // side is "ours".
        const a = segOf(0);
        const b = segOf(1);
        return {
          lines: [
            ...(a.length > 1 ? [{ points: toPoints(a)!, cls: "muted" }] : []),
            ...(b.length > 1 ? [{ points: toPoints(b)!, cls: "muted" }] : []),
          ],
          dots: [
            ...(a.length === 1 ? [{ x: a[0]!.x, y: a[0]!.y, cls: "muted" }] : []),
            ...(b.length === 1 ? [{ x: b[0]!.x, y: b[0]!.y, cls: "muted" }] : []),
          ],
        };
      }
      const selfPts = segOf(selfTeam);
      const enemyPts = segOf("enemy");
      return {
        lines: [
          ...(selfPts.length > 1
            ? [{ points: toPoints(selfPts)!, cls: "self" }]
            : []),
          ...(enemyPts.length > 1
            ? [{ points: toPoints(enemyPts)!, cls: "enemy" }]
            : []),
        ],
        dots: [
          ...(selfPts.length === 1
            ? [{ x: selfPts[0]!.x, y: selfPts[0]!.y, cls: "self" }]
            : []),
          ...(enemyPts.length === 1
            ? [{ x: enemyPts[0]!.x, y: enemyPts[0]!.y, cls: "enemy" }]
            : []),
        ],
      };
    });

    function measureLines(): void {
      const wrap = tipwrapRef.value;
      const lane = laneRef.value;
      if (!wrap || !lane) {
        leaders.value = [];
        wrapSize.value = { w: 0, h: 0 };
        axisGeom.value = { left: 0, width: 0 };
        return;
      }
      const wrapBox = wrap.getBoundingClientRect();
      const laneBox = lane.getBoundingClientRect();
      // The axis spans exactly the situation cards' outer edges — measured
      // off the LIVE DOM (never stored refs: a previous battle's detached
      // cards would poison the span after a new battle settles with fewer
      // tips). One card spans that card alone.
      const cards = Array.from(
        wrap.querySelectorAll<HTMLElement>(".live-kudos__tip"),
      );
      if (cards.length >= 1) {
        const first = cards[0]!.getBoundingClientRect();
        const last = cards[cards.length - 1]!.getBoundingClientRect();
        axisGeom.value = {
          left: first.left - wrapBox.left,
          width: Math.max(0, last.right - first.left),
        };
      } else {
        axisGeom.value = { left: 0, width: 0 };
      }
      const duration = kudos.tipDuration;
      const tips = kudos.aiSummary?.tips ?? [];
      const next: typeof leaders.value = [];
      // The diamonds position against the MEASURED axis geometry (set just
      // above), so the lines land on the diamonds on the first pass.
      tips.forEach((tip, i) => {
        const card = cards[i];
        if (!card) return;
        const box = card.getBoundingClientRect();
        next.push({
          x1: box.left - wrapBox.left + box.width / 2,
          y1: box.bottom - wrapBox.top,
          x2:
            axisGeom.value.left +
            (timelineFrac(tip.t, duration) / 100) * axisGeom.value.width,
          y2: laneBox.top - wrapBox.top + AXIS_KEY_CENTER_Y,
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
                      <li class="live-kudos__tip" key={`${m.t}-${m.category}`}>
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
                <div
                  class="live-kudos__axis"
                  style={{
                    marginLeft: `${axisGeom.value.left}px`,
                    width: `${axisGeom.value.width}px`,
                  }}
                >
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
                  {/* The AI-report-style score line chart: both teams'
                      running score over the horizon, diamonds on top. */}
                  <div class="live-kudos__axis-body" ref={laneRef}>
                    {scoreChart.value ? (
                      <svg
                        class="live-kudos__axis-chart"
                        viewBox="0 0 1000 100"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        {scoreChart.value.lines.map((l) => (
                          <polyline
                            points={l.points}
                            class={["live-kudos__axis-line", l.cls]}
                            vector-effect="non-scaling-stroke"
                          />
                        ))}
                      </svg>
                    ) : null}
                    {/* Single-event teams draw a dot, not a line — as a
                        plain span so it stays circular under the chart's
                        non-uniform stretch. */}
                    {(scoreChart.value?.dots ?? []).map((d, i) => (
                      <span
                        key={`dot-${i}`}
                        class={["live-kudos__axis-dot", d.cls]}
                        style={{
                          left: `${(d.x / 10).toFixed(2)}%`,
                          top: `${d.y.toFixed(2)}%`,
                        }}
                      />
                    ))}
                    {summary.tips.map((m) => (
                      <span
                        key={`${m.t}-${m.category}`}
                        class={[
                          "live-kudos__axis-key",
                          `tone-${categoryTone(m.category)}`,
                        ]}
                        style={{
                          left: `${timelineFrac(m.t, kudos.tipDuration)}%`,
                          top: `${AXIS_KEY_CENTER_Y}px`,
                        }}
                      />
                    ))}
                  </div>
                  {/* Notable battle events (zone captures, notable sinkings):
                      dots on their own row, data-hint carries the story. */}
                  {kudos.battleEvents.length > 0 ? (
                    <div class="live-kudos__axis-events">
                      {kudos.battleEvents.map((e, i) => (
                        <span
                          key={`ev-${i}-${e.t}-${e.kind}`}
                          class={[
                            "live-kudos__axis-event",
                            `side-${e.side}`,
                            `kind-${e.kind}`,
                          ]}
                          style={{
                            left: `${timelineFrac(e.t, kudos.tipDuration)}%`,
                          }}
                          data-hint={battleEventHint(e)}
                          aria-label={battleEventHint(e)}
                        />
                      ))}
                    </div>
                  ) : null}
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
