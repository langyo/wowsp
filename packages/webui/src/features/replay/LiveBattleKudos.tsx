/**
 * The post-battle kudos card (赛后鼓励) — the /live page's bottom dock.
 * Rides over the bottom of the page body, centred on it and clear of its
 * edge, under BOTH tab bodies (LiveView mounts it beside whichever panel
 * the 全员/我的 switch picked). Shows for one settled battle at a time: a
 * headline tier, one line per dimension that cleared the player's OWN
 * pre-battle average (the battle figure, the average and the ratio side by
 * side) and the battle's notable achievements. The × closes it for this
 * battle; the next battle's roster clears it on its own.
 *
 * Screen readers get the message from the dock's OWN live region — a slot
 * mounted before any verdict exists (the titlebar's loading / saved slots
 * work the same way), because a region that only appears together with its
 * content is one many readers never announce. The slot carries the whole
 * message with every achievement named; the visible text is hidden from
 * assistive technology so nothing is read twice, and the × stays outside
 * the region (a control inside a live region is re-announced with it).
 *
 * Pure display over stores/battleKudos — the card owns no lookup and no
 * judgment, and the switch in Settings hides it outright. It stays out of
 * the share shots: the copy pipeline renders the panel root, and this dock
 * is that root's sibling.
 */
import { Transition, computed, defineComponent } from "vue";
import { Sparkles, X } from "@lucide/vue";

import { t } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { useBattleKudosStore } from "@/stores/battleKudos";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import { kudosFiguresOf, kudosRatioLabel, type KudosVerdict } from "./battleKudos";
import "./LiveBattleKudos.scss";

/** Achievements named on the card before the rest fold into an ellipsis. */
const MAX_LISTED_ACHIEVEMENTS = 4;

/** The whole message as one string, in the interface locale's list
 *  grammar — what the live region reads: the headline, then each cleared
 *  dimension with its figures, then the achievements, none folded. */
function announceOf(v: KudosVerdict, locale: string): string {
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  const parts = v.highlights.map((h) => {
    const figures = kudosFiguresOf(h, locale);
    return `${t(`replay.kudos.dim.${h.dim}`)} ${figures.value} (${t("replay.kudos.avg", { avg: figures.avg })}, ${kudosRatioLabel(h.ratio)})`;
  });
  parts.unshift(t(`replay.kudos.title.${v.tier}`));
  if (v.achievements.length > 0) {
    const named = v.achievements.map((a) => (a.count > 1 ? `${a.name} ×${a.count}` : a.name));
    parts.push(`${t("replay.kudos.achievements")} ${list.format(named)}`);
  }
  return list.format(parts);
}

export default defineComponent({
  name: "LiveBattleKudos",
  setup() {
    const kudos = useBattleKudosStore();
    const prefs = useStatsPrefsStore();
    const { uiLocale } = useLanguage();

    const shown = computed(() =>
      prefs.prefs.kudosEnabled && !kudos.dismissed ? kudos.verdict : null,
    );

    return () => {
      const v = shown.value;
      const achievements = v?.achievements ?? [];
      const listed = achievements.slice(0, MAX_LISTED_ACHIEVEMENTS);
      return (
        <div class={["live-kudos", v ? `live-kudos--${v.tier}` : null]}>
          <p class="live-kudos__sr" role="status" aria-live="polite" aria-atomic="true">
            {v ? announceOf(v, uiLocale.value) : ""}
          </p>
          <Transition name="s-fade-slide">
            {v ? (
              <div class="live-kudos__card">
                <Sparkles size={16} class="live-kudos__icon" aria-hidden="true" />
                <div
                  class="live-kudos__main"
                  data-hint={t("replay.kudos.baselineHint")}
                  aria-hidden="true"
                >
                  <p class="live-kudos__title">{t(`replay.kudos.title.${v.tier}`)}</p>
                  <ul class="live-kudos__lines">
                    {v.highlights.map((h) => {
                      const figures = kudosFiguresOf(h, uiLocale.value);
                      return (
                        <li class="live-kudos__line" key={h.dim}>
                          <span class="live-kudos__dim">{t(`replay.kudos.dim.${h.dim}`)}</span>
                          <b class="live-kudos__value">{figures.value}</b>
                          <span class="live-kudos__avg">
                            {t("replay.kudos.avg", { avg: figures.avg })}
                          </span>
                          <span class="live-kudos__ratio">{kudosRatioLabel(h.ratio)}</span>
                        </li>
                      );
                    })}
                  </ul>
                  {achievements.length > 0 ? (
                    <p class="live-kudos__ach">
                      <span class="live-kudos__ach-label">{t("replay.kudos.achievements")}</span>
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
