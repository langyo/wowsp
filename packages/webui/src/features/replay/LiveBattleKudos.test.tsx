/** LiveBattleKudos — the /live page's post-battle review dock: what it
 *  renders for the loading face, a praise or encouragement verdict, the
 *  battle figures, the AI status/tips, the live region that reads the whole
 *  message, the pref-off / dismissed hidden states, and the × dismissal.
 *  Rendered against the REAL locale messages (initLocaleMessages), so every
 *  assertion compares with `t(...)`. */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";

import type { StaticMoment } from "@/api";
import { initLocaleMessages, t, type Locale } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { useBattleKudosStore } from "@/stores/battleKudos";
import { useStatsPrefsStore } from "@/stores/statsPrefs";
import {
  fallbackBattleReview,
  kudosFiguresOf,
  kudosRatioLabel,
  type BattleReview,
} from "./battleKudos";
import type { AiReviewSummary } from "./reviewAi";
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
  // The prefs blob is module-level state across store instances; clearing
  // this card prevents stale stores from reacting to later pref changes.
  useBattleKudosStore().reset();
});

const REVIEW: BattleReview = {
  tone: "praise",
  tier: "great",
  source: "baseline",
  highlights: [
    { dim: "damage", value: 180_000, avg: 100_000, ratio: 1.8 },
    { dim: "frags", value: 3, avg: 1.2, ratio: 2.5 },
  ],
  achievements: [
    { name: "重创", count: 2 },
    { name: "第一滴血", count: 1 },
  ],
  damage: 180_000,
  frags: 3,
  sunk: false,
  settled: true,
};

const ENCOURAGE: BattleReview = {
  tone: "encourage",
  tier: "encourage",
  source: "baseline",
  highlights: [],
  achievements: [],
  damage: 100_000,
  frags: 1,
  sunk: false,
  settled: true,
};

/** The neutral report: figures only, no same-mode same-ship history exists. */
const NEUTRAL: BattleReview = {
  tone: "neutral",
  tier: "neutral",
  source: "default",
  highlights: [],
  achievements: [],
  damage: 176_314,
  frags: 7,
  sunk: false,
  settled: true,
};

function momentOf(
  category: StaticMoment["category"],
  tSec: number,
  extra: Partial<StaticMoment> = {},
): StaticMoment {
  return {
    t: tSec,
    category,
    weight: 2,
    hpFrac: 0.7,
    speedKt: 25,
    enemiesObserved: 2,
    nearestEnemy: { entityId: 20, distM: 11_200, bearingRelRad: 0, inRange: true },
    fired: category === "forcedShot",
    fireProb: category === "missedOpportunity" ? 0.7 : 0.2,
    moveSector: 2,
    advisedSector: 1,
    advisedProb: 0.58,
    inst: 0.32,
    fireAlignment: 0.5,
    moveAlignment: 0.5,
    confidence: 0.7,
    hpLostWindow: null,
    hpFracAfter: 0.6,
    ...extra,
  };
}

function aiSummaryOf(over: Partial<AiReviewSummary> = {}): AiReviewSummary {
  return {
    wholeGame: 0.78,
    wholeFire: 0.8,
    wholeMove: 0.74,
    coverage: 0.8,
    fireApplicable: true,
    tips: [],
    moreTips: 0,
    ...over,
  };
}

function mountCard() {
  return mount(LiveBattleKudos);
}

const announcer = (wrapper: ReturnType<typeof mountCard>) => wrapper.find(".live-kudos__sr");

/** Put the store into the settled state where the card is visible. */
function settled(verdict: BattleReview | null, path = "battle.wowsreplay") {
  const kudos = useBattleKudosStore();
  kudos.settledPath = path;
  kudos.verdict = verdict;
  return kudos;
}

/** The message the live region reads for REVIEW, spelled out piece by piece
 *  in the given locale's list grammar — the oracle for the announcer text. */
function announcedPraise(locale: string, v: BattleReview = REVIEW): string {
  const lines = v.highlights.map((h) => {
    const figures = kudosFiguresOf(h, locale);
    return `${t(`replay.kudos.dim.${h.dim}`)} ${figures.value} (${t("replay.kudos.avg", { avg: figures.avg })}, ${kudosRatioLabel(h.ratio)})`;
  });
  const named = v.achievements.map((a) => (a.count > 1 ? `${a.name} ×${a.count}` : a.name));
  return new Intl.ListFormat(locale, { type: "conjunction" }).format([
    t(`replay.kudos.title.${v.tier}`),
    t("replay.kudos.summary", {
      damage: Math.round(v.damage).toLocaleString(locale),
      frags: Math.round(v.frags).toLocaleString(locale),
    }),
    ...lines,
    `${t("replay.kudos.achievements")} ${new Intl.ListFormat(locale, { type: "conjunction" }).format(named)}`,
    t("replay.kudos.ai.loading"),
  ]);
}

describe("LiveBattleKudos", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // The prefs blob is module-level state: every case starts with the
    // card switched on.
    useStatsPrefsStore().setKudosEnabled(true);
  });

  it("keeps only an empty live region before a battle settles", () => {
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos__card").exists()).toBe(false);
    // The region is mounted BEFORE any message: a region that first appears
    // together with its content is one many screen readers can miss.
    expect(announcer(wrapper).attributes("role")).toBe("status");
    expect(announcer(wrapper).attributes("aria-live")).toBe("polite");
    expect(announcer(wrapper).attributes("aria-atomic")).toBe("true");
    expect(announcer(wrapper).text()).toBe("");
  });

  it("shows the loading card as soon as a settled replay exists", () => {
    settled(null);
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos__card").exists()).toBe(true);
    expect(wrapper.find(".live-kudos__title").text()).toContain(t("replay.kudos.title.loading"));
    expect(wrapper.find(".live-kudos__lead").text()).toBe(t("replay.kudos.loadingHint"));
    expect(wrapper.find(".live-kudos__close").exists()).toBe(true);
    expect(wrapper.find(".live-kudos__piggy").attributes("alt")).toBe(
      t("replay.kudos.piggyAlt"),
    );
    expect(announcer(wrapper).text()).toBe(
      new Intl.ListFormat(uiLocale.value, { type: "conjunction" }).format([
        t("replay.kudos.title.loading"),
        t("replay.kudos.loadingHint"),
        t("replay.kudos.ai.loading"),
      ]),
    );
  });

  it("renders the battle's representative piggy with a bundled URL", () => {
    const kudos = settled(REVIEW, "battle-one.wowsreplay");
    const wrapper = mountCard();
    const piggy = wrapper.find(".live-kudos__piggy");
    expect(piggy.exists()).toBe(true);
    expect(piggy.attributes("src")).toMatch(/^\/piggy\/[a-z-]+\.webp$/);
    expect(piggy.attributes("alt")).toBe(t("replay.kudos.piggyAlt"));

    // A different battle may rotate the pool but stays within it.
    kudos.settledPath = "battle-two.wowsreplay";
    const second = mountCard();
    expect(second.find(".live-kudos__piggy").attributes("src")).toMatch(
      /^\/piggy\/[a-z-]+\.webp$/,
    );
  });

  it("renders the praise tier, battle figures, cleared dimensions and achievements", () => {
    settled(REVIEW);
    const wrapper = mountCard();

    const root = wrapper.find(".live-kudos");
    expect(root.exists()).toBe(true);
    expect(root.classes()).toContain("live-kudos--great");
    expect(wrapper.find(".live-kudos__title").text()).toBe(t("replay.kudos.title.great"));
    expect(wrapper.find(".live-kudos__lead").exists()).toBe(false);
    // The stat tiles: one icon + figure + label per metric.
    const stats = wrapper.findAll(".live-kudos__stat");
    expect(stats).toHaveLength(2);
    expect(stats[0]!.find(".live-kudos__stat-value").text()).toBe(
      Math.round(REVIEW.damage).toLocaleString(uiLocale.value),
    );
    expect(stats[0]!.find(".live-kudos__stat-label").text()).toBe(t("replay.kudos.dim.damage"));
    expect(stats[1]!.find(".live-kudos__stat-value").text()).toBe(
      Math.round(REVIEW.frags).toLocaleString(uiLocale.value),
    );
    expect(stats[1]!.find(".live-kudos__stat-label").text()).toBe(t("replay.kudos.dim.frags"));

    const chips = wrapper.findAll(".live-kudos__ratio-chip");
    expect(chips).toHaveLength(2);
    const damage = kudosFiguresOf(REVIEW.highlights[0]!, uiLocale.value);
    expect(chips[0]!.find(".live-kudos__dim").text()).toBe(t("replay.kudos.dim.damage"));
    // The avg detail rides the chip's tooltip, never the visible text.
    expect(chips[0]!.attributes("data-hint")).toBe(
      `${t("replay.kudos.dim.damage")} ${damage.value} · ${t("replay.kudos.avg", { avg: damage.avg })}`,
    );
    expect(chips[0]!.find(".live-kudos__ratio").text()).toBe("1.8×");
    expect(chips[1]!.find(".live-kudos__ratio").text()).toBe("2.5×");

    expect(wrapper.find(".live-kudos__ach-label").text()).toBe(t("replay.kudos.achievements"));
    expect(wrapper.findAll(".live-kudos__ach-chip").map((c) => c.text())).toEqual([
      "重创×2",
      "第一滴血",
    ]);
  });

  it("marks both unjoined battle figures with a tilde", () => {
    settled({ ...ENCOURAGE, settled: false, damage: 123_456, frags: 2 });
    const wrapper = mountCard();
    const values = wrapper.findAll(".live-kudos__stat-value").map((v) => v.text());
    expect(values[0]).toBe(`~${(123_456).toLocaleString(uiLocale.value)}`);
    expect(values[1]).toBe("~2");
  });

  it("shows ready AI evidence while the base review is still loading", () => {
    const kudos = settled(null);
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({
      tips: [momentOf("missedOpportunity", 123)],
    });
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__title").text()).toBe(t("replay.kudos.title.loading"));
    expect(wrapper.find(".live-kudos__ai-title").text()).toContain(t("replay.kudos.ai.title"));
    expect(wrapper.findAll(".live-kudos__tip")).toHaveLength(1);
    // No track data in this harness: the tips render HEAD-ONLY (no map,
    // no reserved blank square), and the live region reads when + what
    // kind (the grid cell needs real bounds).
    expect(wrapper.find(".live-kudos__tipmap").exists()).toBe(false);
    expect(announcer(wrapper).text()).toContain(
      t("replay.report.cat_missedOpportunity"),
    );
  });

  it("shows the stats-unavailable note without inventing figures and keeps the AI block", () => {
    // The REAL watchdog fallback card (settled:false, statsAvailable:false,
    // zero placeholders) — the exact shape a failed/silent replay parse
    // produces, not a hand-made approximation of it.
    const kudos = settled({ ...fallbackBattleReview(), source: "default" });
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({ wholeGame: null, coverage: 1 });
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__summary").text()).toBe(
      t("replay.kudos.dataUnavailable"),
    );
    expect(wrapper.find(".live-kudos__ratio-chip").exists()).toBe(false);
    // No invented figures: no stat tiles at all, not even ~0 placeholders.
    expect(wrapper.find(".live-kudos__stats").exists()).toBe(false);
    expect(wrapper.find(".live-kudos__ai-title").text()).toContain(t("replay.kudos.ai.title"));
    expect(announcer(wrapper).text()).toContain(t("replay.kudos.dataUnavailable"));
    expect(wrapper.text()).not.toContain("~0");
  });

  it("floors AI percentages with decimal semantics", async () => {
    const kudos = settled({ ...ENCOURAGE, source: "default" });
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({
      wholeGame: 0.29,
      coverage: 0.58,
      tips: [momentOf("forcedShot", 123)],
    });
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__ai-meta").text()).toBe(
      t("replay.kudos.ai.score", { score: 29, coverage: 58 }),
    );
    expect(wrapper.find(".live-kudos__ai-low").text()).toBe(
      t("replay.kudos.ai.lowCoverage", { coverage: 58 }),
    );
    // No track data here, so no plot → no grid-cell badge.
    expect(wrapper.find(".live-kudos__tip-pos").exists()).toBe(false);

    kudos.aiSummary = aiSummaryOf({ wholeGame: 0.57, coverage: 0.59 });
    await nextTick();
    expect(wrapper.find(".live-kudos__ai-meta").text()).toBe(
      t("replay.kudos.ai.score", { score: 57, coverage: 59 }),
    );
  });

  it("renders an encouragement card with the supportive line and figures", () => {
    settled(ENCOURAGE);
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos").classes()).toContain("live-kudos--encourage");
    expect(wrapper.find(".live-kudos__title").text()).toBe(t("replay.kudos.title.encourage"));
    expect(wrapper.find(".live-kudos__lead").text()).toBe(
      t("replay.kudos.encourage.baseline"),
    );
    expect(wrapper.find(".live-kudos__ratio-chip").exists()).toBe(false);
    expect(wrapper.find(".live-kudos__ach").exists()).toBe(false);
    expect(wrapper.findAll(".live-kudos__stat")).toHaveLength(2);
    expect(wrapper.findAll(".live-kudos__stat-value")[0]!.text()).toContain("100,000");
  });

  it("renders a neutral unrated report when no same-mode same-ship history exists", () => {
    settled(NEUTRAL);
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos").classes()).toContain("live-kudos--neutral");
    expect(wrapper.find(".live-kudos__title").text()).toBe(t("replay.kudos.title.neutral"));
    expect(wrapper.find(".live-kudos__lead").text()).toBe(t("replay.kudos.neutral.lead"));
    expect(wrapper.find(".live-kudos__ratio-chip").exists()).toBe(false);
    // The figures stay visible; no encouragement wording anywhere.
    expect(wrapper.findAll(".live-kudos__stat")).toHaveLength(2);
    expect(wrapper.findAll(".live-kudos__stat-value")[0]!.text()).toContain("176,314");
    expect(wrapper.text()).not.toContain(t("replay.kudos.title.encourage"));
    const read = announcer(wrapper).text();
    expect(read).toContain(t("replay.kudos.title.neutral"));
    expect(read).toContain(t("replay.kudos.neutral.lead"));
    expect(read).not.toContain(t("replay.kudos.title.encourage"));
  });

  it("keeps the unrated explanation on a neutral card whose self row did not join", () => {
    // A baseline exists but the results' own row failed to join: the review
    // is neutral and MUST still explain why nothing was rated — not print a
    // bare "battle report" headline, and not misreport "not enough history".
    settled({
      ...NEUTRAL,
      settled: false,
      damage: 123_456,
      frags: 2,
    });
    const kudos = useBattleKudosStore();
    kudos.baseline = { battles: 200, avgDamage: 100_000, avgFrags: 1.2, pr: 1650, origin: "career" };
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__title").text()).toBe(t("replay.kudos.title.neutral"));
    expect(wrapper.find(".live-kudos__lead").text()).toBe(t("replay.kudos.neutral.lead"));
    expect(announcer(wrapper).text()).toContain(t("replay.kudos.neutral.lead"));
  });

  it("prints the historical PR reference in the hint and live region", () => {
    const kudos = settled(NEUTRAL);
    kudos.baseline = { battles: 200, avgDamage: 100_000, avgFrags: 1.2, pr: 1710, origin: "career" };
    const wrapper = mountCard();
    const history = t("replay.kudos.historyHint", {
      battles: (200).toLocaleString(uiLocale.value),
      damage: (100_000).toLocaleString(uiLocale.value),
      frags: (1.2).toLocaleString(uiLocale.value, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
      pr: (1710).toLocaleString(uiLocale.value),
    });
    expect(wrapper.find(".live-kudos__main").attributes("data-hint")).toContain(history);
    expect(announcer(wrapper).text()).toContain(history);
  });

  it("omits PR from the history reference when the mode has no PR caliber", () => {
    const kudos = settled(NEUTRAL);
    kudos.baseline = { battles: 20, avgDamage: 80_000, avgFrags: 2, pr: null, origin: "local" };
    const wrapper = mountCard();
    const history = t("replay.kudos.historyHintNoPr", {
      battles: (20).toLocaleString(uiLocale.value),
      damage: (80_000).toLocaleString(uiLocale.value),
      frags: (2).toLocaleString(uiLocale.value, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
    });
    expect(wrapper.find(".live-kudos__main").attributes("data-hint")).toContain(history);
    expect(announcer(wrapper).text()).toContain(history);
  });

  it("reads the whole praise message from a live region of its own", () => {
    uiLocale.value = "en-US";
    settled(REVIEW);
    const wrapper = mountCard();

    // Headline, supportive line (when present), battle figures, cleared
    // dimensions, achievements, then the AI status — nothing read twice:
    // visible text is hidden from assistive technology and × sits outside.
    expect(announcer(wrapper).text()).toBe(announcedPraise("en-US"));
    expect(announcer(wrapper).text()).toContain("×2");
    expect(wrapper.find(".live-kudos__main").attributes("aria-hidden")).toBe("true");
    expect(wrapper.find(".live-kudos__sr .live-kudos__close").exists()).toBe(false);
  });

  it("follows the interface locale's list grammar in what it reads", async () => {
    uiLocale.value = "en-US";
    settled(REVIEW);
    const wrapper = mountCard();
    expect(announcer(wrapper).text()).toContain(", and ");

    uiLocale.value = "zh-CN";
    await nextTick();

    expect(announcer(wrapper).text()).toBe(announcedPraise("zh-CN"));
    expect(announcer(wrapper).text()).toContain("、");
    expect(announcer(wrapper).text()).not.toContain(", and ");
  });

  it("prints the figures in the interface locale's number format", () => {
    uiLocale.value = "fr-FR";
    settled(REVIEW);
    const wrapper = mountCard();

    const damage = kudosFiguresOf(REVIEW.highlights[0]!, "fr-FR");
    expect(damage.value).not.toBe("180,000");
    // The raw value lives in the chip's tooltip (the visible headline is
    // the ratio); the live region also carries it via the announcement.
    expect(
      wrapper.findAll(".live-kudos__ratio-chip")[0]!.attributes("data-hint"),
    ).toContain(damage.value);
  });

  it("folds achievements past the fourth into an ellipsis", () => {
    const kudos = settled({
      ...REVIEW,
      achievements: ["A", "B", "C", "D", "E", "F"].map((name) => ({ name, count: 1 })),
    });
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf();
    const wrapper = mountCard();

    expect(wrapper.findAll(".live-kudos__ach-chip").map((c) => c.text())).toEqual([
      "A",
      "B",
      "C",
      "D",
    ]);
    expect(wrapper.find(".live-kudos__ach-more").text()).toBe("…");
    const read = announcer(wrapper).text();
    for (const name of ["A", "B", "C", "D", "E", "F"]) expect(read).toContain(name);
    expect(read).not.toContain("…");
  });

  it("carries the evaluation explanation as its hint", () => {
    settled(REVIEW);
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__main").attributes("data-hint")).toBe(
      t("replay.kudos.baselineHint"),
    );
  });

  it("shows the AI loading state while the review runs", () => {
    const kudos = settled(REVIEW);
    kudos.aiStatus = "loading";
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__ai--pending").text()).toBe(
      t("replay.kudos.ai.loading"),
    );
  });

  it.each([
    ["model-missing", "replay.kudos.ai.modelMissing"],
    ["no-runtime", "replay.kudos.ai.noRuntime"],
    ["failed", "replay.kudos.ai.unavailable"],
    ["no-data", "replay.kudos.ai.unavailable"],
] as const)("shows the %s AI unavailable line", (reason, key) => {
    const kudos = settled(ENCOURAGE);
    kudos.aiStatus = "unavailable";
    kudos.aiUnavailable = reason;
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__ai--unavailable").text()).toBe(t(key));
    // The base evaluation stays visible above the unavailable AI line.
    expect(wrapper.find(".live-kudos__title").text()).toBe(
      t("replay.kudos.title.encourage"),
    );
  });

  it("renders AI agreement, coverage, tips, extra count and the notice", () => {
    const kudos = settled(REVIEW);
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({
      coverage: 0.5,
      moreTips: 2,
      tips: [
        momentOf("missedOpportunity", 123),
        momentOf("forcedShot", 200),
        momentOf("weakWindow", 300),
      ],
    });
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos__ai-title").text()).toContain(t("replay.kudos.ai.title"));
    expect(wrapper.find(".live-kudos__ai-meta").text()).toBe(
      t("replay.kudos.ai.score", { score: 78, coverage: 50 }),
    );
    expect(wrapper.find(".live-kudos__ai-low").text()).toBe(
      t("replay.kudos.ai.lowCoverage", { coverage: 50 }),
    );
    const tips = wrapper.findAll(".live-kudos__tip");
    expect(tips).toHaveLength(3);
    expect(tips.map((tip) => tip.find(".live-kudos__tip-time").text())).toEqual([
      "02:03",
      "03:20",
      "05:00",
    ]);
    expect(tips[0]!.find(".live-kudos__tip-cat").text()).toBe(
      t("replay.report.cat_missedOpportunity"),
    );
    // Without track data the three canvases stay blank and no grid cell
    // is claimed — the painter never receives a fabricated geometry.
    expect(wrapper.find(".live-kudos__tip-pos").exists()).toBe(false);
    expect(wrapper.find(".live-kudos__ai-more").text()).toBe(
      t("replay.kudos.ai.more", { count: 2 }),
    );
    expect(wrapper.find(".live-kudos__ai-notice").text()).toBe(
      t("replay.kudos.ai.notice"),
    );
    // The live region names every tip by time and kind.
    const read = announcer(wrapper).text();
    expect(read).toContain(t("replay.kudos.ai.title"));
    expect(read).toContain("02:03");
    expect(read).toContain(t("replay.report.cat_missedOpportunity"));
    expect(read).toContain(t("replay.kudos.ai.more", { count: 2 }));
  });

  it("shows only coverage when no whole-game AI score applies", () => {
    const kudos = settled(ENCOURAGE);
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({ wholeGame: null, coverage: 0.4 });
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__ai-meta").text()).toBe(
      t("replay.kudos.ai.coverage", { coverage: 40 }),
    );
    expect(wrapper.find(".live-kudos__ai-empty").text()).toBe(
      t("replay.kudos.ai.noIssues"),
    );
    expect(wrapper.find(".live-kudos__tip").exists()).toBe(false);
  });

  it("the × closes the card for this battle", async () => {
    // The × never clears the verdict: the next settled replay re-arms it.
    const kudos = settled(REVIEW);
    const wrapper = mountCard();

    const close = wrapper.find(".live-kudos__close");
    expect(close.attributes("aria-label")).toBe(t("common.close"));
    await close.trigger("click");

    expect(kudos.dismissed).toBe(true);
    expect(wrapper.find(".live-kudos__card").exists()).toBe(false);
    expect(announcer(wrapper).text()).toBe("");
    // The verdict itself stays: the next settled replay re-arms the card.
    expect(kudos.verdict).toEqual(REVIEW);
  });

  it("stays hidden while the pref is off and re-renders when enabled", async () => {
    settled(REVIEW);
    const prefs = useStatsPrefsStore();
    prefs.setKudosEnabled(false);
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__card").exists()).toBe(false);
    expect(announcer(wrapper).text()).toBe("");

    prefs.setKudosEnabled(true);
    await nextTick();
    expect(wrapper.find(".live-kudos__card").exists()).toBe(true);
  });

  it("follows a newer verdict in place", async () => {
    const kudos = settled(REVIEW);
    const wrapper = mountCard();

    kudos.verdict = {
      ...REVIEW,
      tier: "stellar",
      highlights: [{ dim: "damage", value: 260_000, avg: 100_000, ratio: 2.6 }],
      damage: 260_000,
    };
    await nextTick();

    expect(wrapper.find(".live-kudos").classes()).toContain("live-kudos--stellar");
    expect(wrapper.find(".live-kudos__title").text()).toBe(t("replay.kudos.title.stellar"));
    // The stellar tier keeps its cleared-dimension chips on row 1.
    expect(wrapper.findAll(".live-kudos__ratio-chip")).toHaveLength(1);
  });
});
