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
 * The battle's representative piggy (a background-removed community sticker
 * picked per card state, see reviewPiggy) anchors the card's left edge; the
 * card itself spans the body's full content width with metric tiles (icon +
 * figure) so the numbers read at a glance.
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
import { Transition, computed, defineComponent } from "vue";
import {
  Award,
  Bot,
  FileText,
  Heart,
  Skull,
  Sparkles,
  TrendingUp,
  X,
  Zap,
} from "@lucide/vue";

import { formatClock } from "@/features/holographic/reportFormat";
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
import { piggyFor, type PiggySlot } from "./reviewPiggy";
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
        parts.push(
          `${formatClock(m.t)} ${t(`replay.report.cat_${m.category}`)}${cell ? ` ${t("replay.kudos.ai.pos", { pos: cell })}` : ""}`,
        );
      }
    }
    if (aiSummary.moreTips > 0) {
      parts.push(t("replay.kudos.ai.more", { count: aiSummary.moreTips }));
    }
    parts.push(t("replay.kudos.ai.notice"));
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
  const parts: string[] = [
    t(`replay.kudos.title.${review.tier}`),
    ...(review.tone === "encourage"
      ? [t("replay.kudos.encourage.baseline")]
      : review.tone === "neutral" && review.statsAvailable !== false
        ? [t("replay.kudos.neutral.lead")]
        : []),
  ];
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
  pushAiParts(parts, aiStatus, aiSummary, aiUnavailable, plots);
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
  pushAiParts(parts, aiStatus, aiSummary, aiUnavailable, plots);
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

    /** The battle's representative piggy: a stable per-battle pick from the
     *  card state's pool (loading face included). */
    const piggyUrl = computed(() =>
      piggyFor(
        shown.value
          ? ({ kind: "review", review: shown.value } as PiggySlot)
          : { kind: "loading" },
        kudos.settledPath,
      ),
    );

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
              <ul class="live-kudos__tips">
                {summary.tips.map((m, i) => {
                  const plot = plots.value?.[i] ?? null;
                  return (
                    <li class="live-kudos__tip" key={`${m.t}-${m.category}`}>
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
            ) : (
              <p class="live-kudos__ai-empty">{t("replay.kudos.ai.noIssues")}</p>
            )}
            {summary.moreTips > 0 ? (
              <p class="live-kudos__ai-more">
                {t("replay.kudos.ai.more", { count: summary.moreTips })}
              </p>
            ) : null}
            <p class="live-kudos__ai-notice">{t("replay.kudos.ai.notice")}</p>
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
                <img
                  class="live-kudos__piggy"
                  src={piggyUrl.value}
                  alt={t("replay.kudos.piggyAlt")}
                  draggable={false}
                />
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
                      <p class="live-kudos__title">
                        {v.tone === "encourage" ? (
                          <Heart size={20} class="live-kudos__title-icon" aria-hidden="true" />
                        ) : v.tone === "neutral" ? (
                          <FileText size={20} class="live-kudos__title-icon" aria-hidden="true" />
                        ) : (
                          <Sparkles size={20} class="live-kudos__title-icon" aria-hidden="true" />
                        )}
                        <span>{t(`replay.kudos.title.${v.tier}`)}</span>
                      </p>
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
                      ) : v.tone === "neutral" && hasFigures ? (
                        <p class="live-kudos__lead">
                          {t("replay.kudos.neutral.lead")}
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
