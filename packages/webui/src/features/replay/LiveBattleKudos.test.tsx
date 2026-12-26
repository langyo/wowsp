/** LiveBattleKudos — the /live page's post-battle kudos dock: what it
 *  renders for a verdict (tier headline, one line per cleared dimension
 *  with the battle figure, the player's average and the ratio, the
 *  achievement chips), the live region that reads the whole message, the
 *  pre-verdict / pref-off / dismissed hidden states, and the × dismissal.
 *  Rendered against the REAL locale messages (initLocaleMessages), so
 *  every assertion compares with `t(...)`. */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";

import { initLocaleMessages, t, type Locale } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { useBattleKudosStore } from "@/stores/battleKudos";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import { kudosFiguresOf, kudosRatioLabel, type KudosVerdict } from "./battleKudos";
import LiveBattleKudos from "./LiveBattleKudos";

enableAutoUnmount(afterEach);
beforeAll(async () => {
  await initLocaleMessages();
});

/** The interface locale is module-level state: a case that switches it
 *  restores it, so the other cases keep comparing under one language. */
const { uiLocale } = useLanguage();
let localeBefore: Locale = uiLocale.value;
beforeEach(() => {
  localeBefore = uiLocale.value;
});
afterEach(() => {
  uiLocale.value = localeBefore;
});

const VERDICT: KudosVerdict = {
  tier: "great",
  highlights: [
    { dim: "damage", value: 180_000, avg: 100_000, ratio: 1.8 },
    { dim: "frags", value: 3, avg: 1.2, ratio: 2.5 },
  ],
  achievements: [
    { name: "重创", count: 2 },
    { name: "第一滴血", count: 1 },
  ],
};

function mountCard() {
  return mount(LiveBattleKudos);
}

const announcer = (wrapper: ReturnType<typeof mountCard>) => wrapper.find(".live-kudos__sr");

/** The message the live region reads for `VERDICT`, spelled out piece by
 *  piece in the given locale's list grammar — the oracle for the
 *  announcer's text. */
function announcedText(locale: string, v: KudosVerdict = VERDICT): string {
  const lines = v.highlights.map((h) => {
    const figures = kudosFiguresOf(h, locale);
    return `${t(`replay.kudos.dim.${h.dim}`)} ${figures.value} (${t("replay.kudos.avg", { avg: figures.avg })}, ${kudosRatioLabel(h.ratio)})`;
  });
  const named = v.achievements.map((a) => (a.count > 1 ? `${a.name} ×${a.count}` : a.name));
  return new Intl.ListFormat(locale, { type: "conjunction" }).format([
    t(`replay.kudos.title.${v.tier}`),
    ...lines,
    `${t("replay.kudos.achievements")} ${new Intl.ListFormat(locale, { type: "conjunction" }).format(named)}`,
  ]);
}

describe("LiveBattleKudos", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // The prefs blob is module-level state: every case starts with the
    // card switched on.
    useStatsPrefsStore().setKudosEnabled(true);
  });

  it("keeps only an empty live region before a verdict", () => {
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos__card").exists()).toBe(false);
    // The region is mounted BEFORE any message: a region that first appears
    // together with its content is one many screen readers can miss.
    expect(announcer(wrapper).attributes("role")).toBe("status");
    expect(announcer(wrapper).attributes("aria-live")).toBe("polite");
    expect(announcer(wrapper).attributes("aria-atomic")).toBe("true");
    expect(announcer(wrapper).text()).toBe("");
  });

  it("renders the tier headline and one line per cleared dimension", () => {
    useBattleKudosStore().verdict = VERDICT;
    const wrapper = mountCard();

    const root = wrapper.find(".live-kudos");
    expect(root.exists()).toBe(true);
    expect(root.classes()).toContain("live-kudos--great");
    expect(wrapper.find(".live-kudos__title").text()).toBe(t("replay.kudos.title.great"));

    const lines = wrapper.findAll(".live-kudos__line");
    expect(lines).toHaveLength(2);
    const damage = kudosFiguresOf(VERDICT.highlights[0]!, uiLocale.value);
    expect(lines[0]!.find(".live-kudos__dim").text()).toBe(t("replay.kudos.dim.damage"));
    expect(lines[0]!.find(".live-kudos__value").text()).toBe(damage.value);
    expect(lines[0]!.find(".live-kudos__avg").text()).toBe(
      t("replay.kudos.avg", { avg: damage.avg }),
    );
    expect(lines[0]!.find(".live-kudos__ratio").text()).toBe("1.8×");

    const frags = kudosFiguresOf(VERDICT.highlights[1]!, uiLocale.value);
    expect(lines[1]!.find(".live-kudos__dim").text()).toBe(t("replay.kudos.dim.frags"));
    expect(lines[1]!.find(".live-kudos__value").text()).toBe(frags.value);
    expect(lines[1]!.find(".live-kudos__avg").text()).toBe(
      t("replay.kudos.avg", { avg: frags.avg }),
    );
    expect(lines[1]!.find(".live-kudos__ratio").text()).toBe("2.5×");
  });

  it("reads the whole message from a live region of its own", () => {
    uiLocale.value = "en-US";
    useBattleKudosStore().verdict = VERDICT;
    const wrapper = mountCard();

    // Headline, every line with its figures and the achievements, in the
    // interface locale's list grammar — and nothing read twice: the visible
    // text is hidden from assistive technology, and the × sits outside the
    // region (a control inside a live region is re-announced with it).
    // MUT:announcer — an announcer built from the title alone fails the
    // text match below.
    expect(announcer(wrapper).text()).toBe(announcedText("en-US"));
    expect(announcer(wrapper).text()).toContain(t("replay.kudos.dim.damage"));
    expect(announcer(wrapper).text()).toContain("×2");
    expect(announcer(wrapper).text()).not.toContain("…");
    expect(wrapper.find(".live-kudos__main").attributes("aria-hidden")).toBe("true");
    expect(wrapper.find(".live-kudos__sr .live-kudos__close").exists()).toBe(false);
  });

  it("follows the interface locale's list grammar in what it reads", async () => {
    uiLocale.value = "en-US";
    useBattleKudosStore().verdict = VERDICT;
    const wrapper = mountCard();
    expect(announcer(wrapper).text()).toBe(announcedText("en-US"));
    expect(announcer(wrapper).text()).toContain(", and ");

    uiLocale.value = "zh-CN";
    await nextTick();

    expect(announcer(wrapper).text()).toBe(announcedText("zh-CN"));
    expect(announcer(wrapper).text()).toContain("、");
    expect(announcer(wrapper).text()).not.toContain(", and ");
  });

  it("prints the figures in the interface locale's number format", () => {
    uiLocale.value = "fr-FR";
    useBattleKudosStore().verdict = VERDICT;
    const wrapper = mountCard();

    const damage = kudosFiguresOf(VERDICT.highlights[0]!, "fr-FR");
    // A localized grouping separator in place of the en-US comma.
    expect(damage.value).not.toBe("180,000");
    expect(wrapper.findAll(".live-kudos__value")[0]!.text()).toBe(damage.value);
    expect(wrapper.findAll(".live-kudos__avg")[0]!.text()).toBe(
      t("replay.kudos.avg", { avg: damage.avg }),
    );
  });

  it("lists achievements as chips with duplicates folded", () => {
    useBattleKudosStore().verdict = VERDICT;
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos__ach-label").text()).toBe(t("replay.kudos.achievements"));
    const chips = wrapper.findAll(".live-kudos__ach-chip");
    expect(chips.map((c) => c.text())).toEqual(["重创×2", "第一滴血"]);
    expect(wrapper.find(".live-kudos__ach-more").exists()).toBe(false);
  });

  it("folds achievements past the fourth into an ellipsis", () => {
    useBattleKudosStore().verdict = {
      ...VERDICT,
      achievements: ["A", "B", "C", "D", "E", "F"].map((name) => ({ name, count: 1 })),
    };
    const wrapper = mountCard();

    const chips = wrapper.findAll(".live-kudos__ach-chip");
    expect(chips.map((c) => c.text())).toEqual(["A", "B", "C", "D"]);
    expect(wrapper.find(".live-kudos__ach-more").text()).toBe("…");
    // The fold is visual alone: the live region names all six.
    const read = announcer(wrapper).text();
    for (const name of ["A", "B", "C", "D", "E", "F"]) expect(read).toContain(name);
    expect(read).not.toContain("…");
  });

  it("omits the achievements row when none were earned", () => {
    useBattleKudosStore().verdict = { ...VERDICT, achievements: [] };
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos__ach").exists()).toBe(false);
    expect(wrapper.findAll(".live-kudos__line")).toHaveLength(2);
  });

  it("carries the baseline explanation as its hint", () => {
    useBattleKudosStore().verdict = VERDICT;
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos__main").attributes("data-hint")).toBe(
      t("replay.kudos.baselineHint"),
    );
  });

  it("follows a newer verdict in place", async () => {
    const kudos = useBattleKudosStore();
    kudos.verdict = VERDICT;
    const wrapper = mountCard();

    kudos.verdict = {
      ...VERDICT,
      tier: "stellar",
      highlights: [{ dim: "damage", value: 260_000, avg: 100_000, ratio: 2.6 }],
    };
    await nextTick();

    expect(wrapper.find(".live-kudos").classes()).toContain("live-kudos--stellar");
    expect(wrapper.find(".live-kudos__title").text()).toBe(t("replay.kudos.title.stellar"));
    expect(wrapper.findAll(".live-kudos__line")).toHaveLength(1);
  });

  it("the × closes the card for this battle", async () => {
    // The × never clears the verdict: the next settled replay re-arms the
    // card from it. MUT:dismiss-latch — a reset() in place of dismiss()
    // empties the verdict and the last assertion below goes red.
    const kudos = useBattleKudosStore();
    kudos.verdict = VERDICT;
    const wrapper = mountCard();

    const close = wrapper.find(".live-kudos__close");
    expect(close.attributes("aria-label")).toBe(t("common.close"));
    await close.trigger("click");

    expect(kudos.dismissed).toBe(true);
    expect(wrapper.find(".live-kudos__card").exists()).toBe(false);
    expect(announcer(wrapper).text()).toBe("");
    // The verdict itself stays: the next settled replay re-arms the card.
    expect(kudos.verdict).toEqual(VERDICT);
  });

  it("stays hidden while the pref is off", async () => {
    // The card is never shown while the pref is off, and the flip
    // re-renders it in place. MUT:pref-gate — dropping the pref from the
    // computed keeps the card up through the first assertion.
    useBattleKudosStore().verdict = VERDICT;
    const prefs = useStatsPrefsStore();
    prefs.setKudosEnabled(false);
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__card").exists()).toBe(false);
    expect(announcer(wrapper).text()).toBe("");

    prefs.setKudosEnabled(true);
    await nextTick();
    expect(wrapper.find(".live-kudos__card").exists()).toBe(true);
  });
});
