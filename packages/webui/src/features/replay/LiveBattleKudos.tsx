/**
 * The post-battle review card (赛后评价) — the /live page's bottom dock.
 * Rides over the bottom of the page body, centred on it and clear of its
 * edge, under BOTH tab bodies (LiveView renders it beside whichever panel
 * the 全员/我的 switch picked). For every settled battle the card appears:
 * a loading face first, then the evaluation — a praise tier when the battle
 * cleared the player's own pre-battle average (or the AI decision bar in
 * modes without a baseline), otherwise a supportive encouragement line with
 * the battle figures. The AI section lists the suspicious moments the local
 * decision model flagged (missed firing windows, forced shots, low-score
 * stretches), each with a timestamp, the evidence and one concrete tip.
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
  Heart,
  Skull,
  Sparkles,
  TrendingUp,
  X,
  Zap,
} from "@lucide/vue";

import type { StaticMoment } from "@/api";
import { formatClock, sectorLabel } from "@/features/holographic/reportFormat";
import { t } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { useBattleKudosStore } from "@/stores/battleKudos";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import {
  kudosFiguresOf,
  kudosRatioLabel,
  type BattleReview,
} from "./battleKudos";
import type { AiReviewSummary } from "./reviewAi";
import { piggyFor, type PiggySlot } from "./reviewPiggy";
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

/** The one concrete suggestion attached to a suspicious AI moment. All
 *  numbers come from the model's static report — nothing is invented. */
function tipAdvice(m: StaticMoment, locale: string): string {
  const dist = m.nearestEnemy
    ? `${(m.nearestEnemy.distM / 1000).toLocaleString(locale, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      })} km`
    : "—";
  switch (m.category) {
    case "missedOpportunity":
      return t("replay.kudos.ai.tip.missed", {
        dist,
        prob: floorPct(m.fireProb ?? 0),
      });
    case "forcedShot":
      return t("replay.kudos.ai.tip.forced", {
        dist,
        prob: floorPct(m.fireProb ?? 0),
      });
    case "weakWindow":
      return t("replay.kudos.ai.tip.weak", {
        inst: floorPct(m.inst),
        actual: sectorLabel(m.moveSector),
        advised: sectorLabel(m.advisedSector),
        advisedProb: floorPct(m.advisedProb),
      });
    default:
      return "";
  }
}

function aiUnavailableText(
  reason: "model-missing" | "no-runtime" | "failed" | "no-data" | null,
): string {
  if (reason === "model-missing") return t("replay.kudos.ai.modelMissing");
  if (reason === "no-runtime") return t("replay.kudos.ai.noRuntime");
  return t("replay.kudos.ai.unavailable");
}

/** Append what the live region should read for the AI block. */
function pushAiParts(
  parts: string[],
  aiStatus: "idle" | "loading" | "ready" | "unavailable",
  aiSummary: AiReviewSummary | null,
  aiUnavailable: "model-missing" | "no-runtime" | "failed" | "no-data" | null,
  locale: string,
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
      for (const m of aiSummary.tips) {
        parts.push(
          `${formatClock(m.t)} ${t(`replay.report.cat_${m.category}`)} ${tipAdvice(m, locale)}`,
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
  aiStatus: "idle" | "loading" | "ready" | "unavailable",
  aiSummary: AiReviewSummary | null,
  aiUnavailable: "model-missing" | "no-runtime" | "failed" | "no-data" | null,
  locale: string,
): string {
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  const parts: string[] = [
    t(`replay.kudos.title.${review.tier}`),
    ...(review.tone === "encourage"
      ? [t(`replay.kudos.encourage.${review.source}`)]
      : []),
  ];
  if (review.statsAvailable === false) {
    parts.push(t("replay.kudos.dataUnavailable"));
  } else {
    const figures = figuresOf(review, locale);
    parts.push(t("replay.kudos.summary", { damage: figures.damage, frags: figures.frags }));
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
  pushAiParts(parts, aiStatus, aiSummary, aiUnavailable, locale);
  return list.format(parts);
}

/** Loading-face announcement: the card title/hint plus Ai status already
 *  available (the AI section is visible during loading too). */
function announceLoading(
  aiStatus: "idle" | "loading" | "ready" | "unavailable",
  aiSummary: AiReviewSummary | null,
  aiUnavailable: "model-missing" | "no-runtime" | "failed" | "no-data" | null,
  locale: string,
): string {
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  const parts = [t("replay.kudos.title.loading"), t("replay.kudos.loadingHint")];
  pushAiParts(parts, aiStatus, aiSummary, aiUnavailable, locale);
  return list.format(parts);
}

export default defineComponent({
  name: "LiveBattleKudos",
  setup() {
    const kudos = useBattleKudosStore();
    const prefs = useStatsPrefsStore();
    const { uiLocale } = useLanguage();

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
      const locale = uiLocale.value;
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
                {summary.tips.map((m) => (
                  <li class="live-kudos__tip" key={`${m.t}-${m.category}`}>
                    <div class="live-kudos__tip-head">
                      <span class="live-kudos__tip-time">{formatClock(m.t)}</span>
                      <span class="live-kudos__tip-cat">
                         {t(`replay.report.cat_${m.category}`)}
                      </span>
                    </div>
                    <span class="live-kudos__tip-text">{tipAdvice(m, locale)}</span>
                  </li>
                ))}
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
          ? announceOf(v, kudos.aiStatus, kudos.aiSummary, kudos.aiUnavailable, uiLocale.value)
          : announceLoading(kudos.aiStatus, kudos.aiSummary, kudos.aiUnavailable, uiLocale.value);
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
                  data-hint={t("replay.kudos.baselineHint")}
                  aria-hidden="true"
                >
                  {v && figures ? (
                    <>
                      <p class="live-kudos__title">
                        {v.tone === "encourage" ? (
                          <Heart size={20} class="live-kudos__title-icon" aria-hidden="true" />
                        ) : (
                          <Sparkles size={20} class="live-kudos__title-icon" aria-hidden="true" />
                        )}
                        <span>{t(`replay.kudos.title.${v.tier}`)}</span>
                      </p>
                      {v.tone === "encourage" ? (
                        <p class="live-kudos__lead">
                          {t(`replay.kudos.encourage.${v.source}`)}
                        </p>
                      ) : null}
                      {hasFigures ? (
                        <>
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
                          {v.highlights.length > 0 ? (
                            <ul class="live-kudos__lines">
                              {v.highlights.map((h) => {
                                const hf = kudosFiguresOf(h, uiLocale.value);
                                return (
                                  <li class="live-kudos__line" key={h.dim}>
                                    <TrendingUp
                                      size={14}
                                      class="live-kudos__line-icon"
                                      aria-hidden="true"
                                    />
                                    <span class="live-kudos__dim">
                                      {t(`replay.kudos.dim.${h.dim}`)}
                                    </span>
                                    <span class="live-kudos__value">{hf.value}</span>
                                    <span class="live-kudos__avg">
                                      {t("replay.kudos.avg", { avg: hf.avg })}
                                    </span>
                                    <span class="live-kudos__ratio">
                                      {kudosRatioLabel(h.ratio)}
                                    </span>
                                  </li>
                                );
                              })}
                            </ul>
                          ) : null}
                          {achievements.length > 0 ? (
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
                        </>
                      ) : (
                        <p class="live-kudos__summary">
                          {t("replay.kudos.dataUnavailable")}
                        </p>
                      )}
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
