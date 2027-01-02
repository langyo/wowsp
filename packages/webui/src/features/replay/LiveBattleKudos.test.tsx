/** LiveBattleKudos — the /live page's post-battle review dock: what it
 *  renders for the loading face, a praise or encouragement verdict, the
 *  battle figures, the AI status/tips, the live region that reads the whole
 *  message, the pref-off / dismissed hidden states, and the × dismissal.
 *  Rendered against the REAL locale messages (initLocaleMessages), so every
 *  assertion compares with `t(...)`. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";

import type { StaticMoment } from "@/api";
import { rulerTicks, timelineFrac } from "@/features/holographic/ReportTimeline";
import { initLocaleMessages, t, type Locale } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { useBattleKudosStore } from "@/stores/battleKudos";
import { useLiveSelfStore } from "@/stores/liveSelf";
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
    expect(announcer(wrapper).text()).toBe(
      new Intl.ListFormat(uiLocale.value, { type: "conjunction" }).format([
        t("replay.kudos.title.loading"),
        t("replay.kudos.loadingHint"),
        t("replay.kudos.ai.loading"),
      ]),
    );
  });

  it("carries no mascot logo — the card is figures + review only", () => {
    settled(REVIEW, "battle-one.wowsreplay");
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__piggy").exists()).toBe(false);
    expect(wrapper.find("img").exists()).toBe(false);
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
    expect(wrapper.find(".live-kudos__tip-score").exists()).toBe(false);
    expect(announcer(wrapper).text()).toContain(
      t("replay.report.cat_missedOpportunity"),
    );
  });

  it("prints both teams' score above each situation map", () => {
    // The settled track slice carries the decoded BattleLogic score
    // timeline; the plot resolves the flag moment's own/enemy split.
    const kudos = settled(null);
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({
      tips: [momentOf("missedOpportunity", 123)],
    });
    const self = useLiveSelfStore();
    self.track = {
      trajectories: [
        { entityId: 7, samples: [{ time: 100, entityId: 7, vehicleId: 7, x: 100, y: 0, z: 200, yaw: 0 }] },
      ],
      arenaPlayers: [{ entityId: 7, teamId: 0, isSelf: true }],
      selfTeam: 0,
      recorderVehicleId: 7,
      mapName: null,
      scoreEvents: [
        { time: 40, teamId: 0, score: 985 },
        { time: 40, teamId: 1, score: 990 },
        { time: 110, teamId: 0, score: 960 },
        { time: 110, teamId: 1, score: 955 },
      ],
      teamWinScore: 1000,
    };
    const wrapper = mountCard();
    const row = wrapper.find(".live-kudos__tip-score");
    expect(row.exists()).toBe(true);
    // At t=123 the last events ≤ t are the 110 s pair (tip t=123 > 110).
    const sides = row.findAll(".live-kudos__tip-score-side");
    expect(sides[0]!.text()).toBe((960).toLocaleString(uiLocale.value));
    expect(sides[0]!.classes()).toContain("self");
    expect(sides[1]!.text()).toBe((955).toLocaleString(uiLocale.value));
    expect(sides[1]!.classes()).toContain("enemy");
    expect(row.find(".live-kudos__tip-score-win").text()).toBe("/ 1,000");
    // The hover hint and the live region read the same split.
    expect(row.attributes("data-hint")).toBe(
      t("replay.kudos.ai.tipScore", {
        self: (960).toLocaleString(uiLocale.value),
        enemy: (955).toLocaleString(uiLocale.value),
      }) + t("replay.kudos.ai.tipScoreOf", { win: (1000).toLocaleString(uiLocale.value) }),
    );
    expect(announcer(wrapper).text()).toContain(
      t("replay.kudos.ai.tipScore", {
        self: (960).toLocaleString(uiLocale.value),
        enemy: (955).toLocaleString(uiLocale.value),
      }),
    );
    // The AI-report-style chart: both teams' score lines over the horizon,
    // the own side in the success ink.
    const chart = wrapper.find(".live-kudos__axis-chart");
    expect(chart.exists()).toBe(true);
    const lines = chart.findAll(".live-kudos__axis-line");
    expect(lines).toHaveLength(2);
    expect(lines[0]!.classes()).toContain("self");
    expect(lines[1]!.classes()).toContain("enemy");
    // 40 s events at the horizon's left edge, 110 s events further right —
    // x in 0..1000 viewBox units in time order, y inverted (higher score =
    // higher line). Domination scores COUNT DOWN, so the later point sits
    // lower on both lines.
    for (const line of lines) {
      const pts = line.attributes("points")!.split(" ");
      expect(pts.length).toBe(2);
      expect(Number(pts[0]!.split(",")[0])).toBeLessThan(
        Number(pts[1]!.split(",")[0]),
      );
      expect(Number(pts[0]!.split(",")[1])).toBeLessThan(
        Number(pts[1]!.split(",")[1]),
      );
    }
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
    // The 2027-01-01 review stripped the neutral card to its numbers: no
    // 本局战报 headline chip, no explanation line, no mascot — figures only.
    settled(NEUTRAL);
    const wrapper = mountCard();

    expect(wrapper.find(".live-kudos").classes()).toContain("live-kudos--neutral");
    expect(wrapper.find(".live-kudos__title").exists()).toBe(false);
    expect(wrapper.find(".live-kudos__lead").exists()).toBe(false);
    expect(wrapper.find(".live-kudos__ratio-chip").exists()).toBe(false);
    // The figures stay visible; no encouragement wording anywhere.
    expect(wrapper.findAll(".live-kudos__stat")).toHaveLength(2);
    expect(wrapper.findAll(".live-kudos__stat-value")[0]!.text()).toContain("176,314");
    expect(wrapper.text()).not.toContain(t("replay.kudos.title.encourage"));
    const read = announcer(wrapper).text();
    expect(read).not.toContain(t("replay.kudos.title.encourage"));
    expect(read).not.toContain(t("replay.kudos.encourage.baseline"));
  });

  it("marks zone captures and notable sinkings on the events row", () => {
    const kudos = settled(null);
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({
      tips: [momentOf("missedOpportunity", 120)],
    });
    const self = useLiveSelfStore();
    self.track = {
      trajectories: [
        {
          entityId: 7,
          kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 7, shipId: 10 },
          samples: [{ time: 100, entityId: 7, vehicleId: 7, x: 100, y: 0, z: 200, yaw: 0 }],
        },
        {
          kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: 0, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 },
          entityId: 100,
          samples: [],
          capSamples: [
            { time: 90, value: 0 },
            { time: 200, value: 1 },
          ],
        },
        {
          kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 8, shipId: 3256858064 },
          entityId: 8,
          deathTime: 260,
          samples: [],
        },
      ],
      arenaPlayers: [
        { entityId: 7, teamId: 0, isSelf: true, shipParamsId: 10 },
        { entityId: 8, teamId: 1, shipParamsId: 3256858064 },
      ],
      selfTeam: 0,
      recorderVehicleId: 7,
      mapName: null,
    };
    const wrapper = mountCard();

    const dots = wrapper.findAll(".live-kudos__axis-event");
    // zone 100: capture(self)@90 + flip(enemy)@200; entity 8 = AirCarrier sunk@260.
    expect(dots).toHaveLength(3);
    expect(dots[0]!.classes()).toContain("side-self");
    expect(dots[1]!.classes()).toContain("side-enemy");
    expect(dots[2]!.classes()).toContain("side-enemy");
    expect(dots[2]!.classes()).toContain("kind-cv-sunk");
    // The hints localize per kind and side.
    expect(dots[0]!.attributes("data-hint")).toBe(
      t("replay.kudos.ai.tipEventCaptureSelf", { zone: "A" }),
    );
    expect(dots[2]!.attributes("data-hint")).toBe(
      t("replay.kudos.ai.tipEventCvSunkEnemy"),
    );
  });

  it("reads the neutral copy when neither side can be attributed", () => {
    // An unjoinable broadcast (no isSelf row, sink hulls unlisted) leaves
    // the capture and both sinkings neutral: the copy must be the NEUTRAL
    // variant — pinned against the literal en-US strings so a locale
    // missing the key (the raw-key-path echo) can never sneak back in, and
    // a side flip in the derivation can never pass unnoticed.
    const kudos = settled(null);
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({
      tips: [momentOf("missedOpportunity", 60)],
    });
    const self = useLiveSelfStore();
    self.track = {
      trajectories: [
        {
          entityId: 7,
          kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 7, shipId: 10 },
          samples: [],
        },
        {
          entityId: 8,
          kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 8, shipId: 3256858064 },
          deathTime: 260,
          samples: [],
        },
        {
          entityId: 9,
          kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 9, shipId: 3247388368 },
          deathTime: 300,
          samples: [],
        },
        {
          entityId: 100,
          kind: { creationTime: -1, entityType: 14, initialTeam: -1, controlPointIndex: undefined, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 100 },
          capSamples: [{ time: 90, value: 0 }],
          samples: [],
        },
      ],
      arenaPlayers: [{ entityId: 7, teamId: 1, shipParamsId: 10 }],
      selfTeam: null,
      recorderVehicleId: null,
      mapName: null,
    };
    uiLocale.value = "en-US";
    const wrapper = mountCard();

    const dots = wrapper.findAll(".live-kudos__axis-event");
    // Battle order: zone capture @90, carrier @260, super battleship @300.
    expect(dots).toHaveLength(3);
    expect(dots[0]!.classes()).toContain("side-neutral");
    expect(dots[1]!.classes()).toContain("side-neutral");
    expect(dots[2]!.classes()).toContain("side-neutral");
    expect(dots[0]!.attributes("data-hint")).toBe("A was captured");
    expect(dots[1]!.attributes("data-hint")).toBe("A carrier was sunk");
    expect(dots[2]!.attributes("data-hint")).toBe("A super battleship was sunk");
    expect(dots[0]!.attributes("aria-label")).toBe("A was captured");
    expect(dots[2]!.attributes("aria-label")).toBe("A super battleship was sunk");
  });

  it("raises the tip axis horizon over a late sinking", () => {
    // Battle events ride the same axis as the tips: a carrier sunk near the
    // decoded end must stretch the horizon (+15 s) instead of overflowing
    // the lane (one mutation away: dropping the events loop in tipDuration).
    const kudos = settled(null);
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({
      tips: [momentOf("missedOpportunity", 30)],
    });
    const self = useLiveSelfStore();
    self.track = {
      trajectories: [
        {
          entityId: 8,
          kind: { creationTime: -1, entityType: 2, initialX: 0, initialY: 0, initialZ: 0, vehicleId: 8, shipId: 3256858064 },
          deathTime: 275,
          samples: [],
        },
      ],
      arenaPlayers: [
        { entityId: 1, teamId: 0, isSelf: true, shipParamsId: 10 },
        { entityId: 8, teamId: 1, shipParamsId: 3256858064 },
      ],
      selfTeam: 0,
      recorderVehicleId: 1,
      mapName: null,
    };
    const wrapper = mountCard();

    // No battleTime in this harness: the sink's own bound (275 + 15 = 290)
    // is the horizon; the dot sits inside the lane and the ruler labels it.
    const dot = wrapper.findAll(".live-kudos__axis-event")[0]!;
    const frac = Number.parseFloat((dot.element as HTMLElement).style.left);
    expect(frac).toBeCloseTo(timelineFrac(275, 290), 0);
    expect(frac).toBeLessThan(100);
    expect(wrapper.findAll(".live-kudos__axis-tick").at(-1)!.text()).toBe("04:50");
  });

  it("keeps a neutral card untitled even when its self row did not join", () => {
    // A baseline exists but the results' own row failed to join: the review
    // is neutral — still untitled and lead-less, with the unjoined figures
    // carrying a tilde instead of any explanation prose.
    settled({
      ...NEUTRAL,
      settled: false,
      damage: 123_456,
      frags: 2,
    });
    const kudos = useBattleKudosStore();
    kudos.baseline = { battles: 200, avgDamage: 100_000, avgFrags: 1.2, pr: 1650, origin: "career" };
    const wrapper = mountCard();
    expect(wrapper.find(".live-kudos__title").exists()).toBe(false);
    expect(wrapper.find(".live-kudos__lead").exists()).toBe(false);
    expect(wrapper.findAll(".live-kudos__stat-value")[0]!.text()).toContain("~");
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

  it("renders AI agreement, coverage, tips, the extra count and the tip axis", () => {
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
    // The disclaimer footer is GONE (2027-01-01 review) — the AI report's
    // editor-style tip axis stands in its place.
    expect(wrapper.find(".live-kudos__ai-notice").exists()).toBe(false);
    expect(wrapper.find(".live-kudos__tipwrap").exists()).toBe(true);
    // The axis: one keyframe diamond per tip, tone-colored by category.
    const keys = wrapper.findAll(".live-kudos__axis-key");
    expect(keys).toHaveLength(3);
    expect(keys[0]!.classes()).toContain("tone-bad");
    expect(keys[1]!.classes()).toContain("tone-warn");
    expect(keys[2]!.classes()).toContain("tone-bad");
    // The ruler carries labelled ticks (the horizon floors at one minute
    // and clears the last tip: max tip 300 + 30 → ticks exist).
    expect(wrapper.findAll(".live-kudos__axis-tick").length).toBeGreaterThan(1);
    // The leader-line overlay exists and carries one line per tip
    // (jsdom reports zero sizes, so the measured list stays empty — the
    // overlay's presence is the mount contract; geometry is DOM-measured).
    expect(wrapper.find(".live-kudos__tiplines").exists()).toBe(true);
    // The live region names every tip by time and kind.
    const read = announcer(wrapper).text();
    expect(read).toContain(t("replay.kudos.ai.title"));
    expect(read).toContain("02:03");
    expect(read).toContain(t("replay.report.cat_missedOpportunity"));
    expect(read).toContain(t("replay.kudos.ai.more", { count: 2 }));
  });

  it("keeps the tip axis horizon past the last tip", () => {
    // tipDuration raises the settled model's battleTime over every tip
    // (+30 s lead) and floors at one minute: a tip flagged near the battle
    // end must land ON the lane, never past it, and the ruler must label
    // the horizon itself.
    const kudos = settled(REVIEW);
    kudos.aiStatus = "ready";
    kudos.aiSummary = aiSummaryOf({
      tips: [momentOf("missedOpportunity", 123), momentOf("weakWindow", 300)],
    });
    const wrapper = mountCard();

    const fracs = wrapper
      .findAll(".live-kudos__axis-key")
      .map((k) => Number.parseFloat((k.element as HTMLElement).style.left));
    expect(fracs).toHaveLength(2);
    // No battleTime in this harness: the tips' own bound (300 + 30) is the
    // horizon, so every diamond sits inside the lane.
    expect(fracs.every((f) => f >= 0 && f <= 100)).toBe(true);
    expect(fracs[1]).toBeCloseTo(timelineFrac(300, 330), 0);
    // The ruler carries the horizon tick (330 s = 05:30).
    const ticks = wrapper.findAll(".live-kudos__axis-tick");
    expect(ticks.at(-1)!.text()).toBe("05:30");
    expect(rulerTicks(330).at(-1)!.t).toBe(330);
    // The score chart: this harness has no track slice, so no chart — the
    // diamonds ride the bare body. (The chart case is pinned below.)
    expect(wrapper.find(".live-kudos__axis-chart").exists()).toBe(false);

    // The horizon also FLOORS at one minute: an early tip (10 s) may not
    // shrink the lane below 60 s — the diamond reads against the full
    // minute and the ruler still labels 01:00.
    const early = useBattleKudosStore();
    early.settledPath = "battle-early.wowsreplay";
    early.verdict = REVIEW;
    early.aiStatus = "ready";
    early.aiSummary = aiSummaryOf({ tips: [momentOf("forcedShot", 10)] });
    const earlyWrap = mountCard();
    const earlyFracs = earlyWrap
      .findAll(".live-kudos__axis-key")
      .map((k) => Number.parseFloat((k.element as HTMLElement).style.left));
    expect(earlyFracs[0]).toBeCloseTo(timelineFrac(10, 60), 0);
    expect(earlyWrap.findAll(".live-kudos__axis-tick").at(-1)!.text()).toBe(
      "01:00",
    );
  });

  it("measures the leader lines and re-measures on window resizes", async () => {
    // jsdom reports zero boxes, so the measured geometry needs a mock: the
    // maps sit in an auto-centered grid, the axis spans the wrap width, and
    // each line runs from its card's bottom centre to its lane diamond.
    const kudos = settled(REVIEW);
    kudos.aiStatus = "loading";
    let wrapWidth = 600;
    const rect = (x: number, y: number, w: number, h: number): DOMRect =>
      ({ x, y, left: x, top: y, right: x + w, bottom: y + h, width: w, height: h }) as DOMRect;
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const cls = String(this.className);
        if (cls.includes("live-kudos__tipwrap")) return rect(0, 0, wrapWidth, 400);
        // cards sit at 10..190 and 210..390, so the span is 10..390 (380
        // wide) — a measurement regressed to the wrap width or dropping
        // the left offset lands off-diamond → red.
        const cardW = wrapWidth / 3 - 20;
        const cardLeft = (i: number) => (wrapWidth / 3) * i + 10;
        const spanLeft = cardLeft(0);
        const spanWidth = cardLeft(1) + cardW - spanLeft;
        if (cls === "live-kudos__axis") return rect(spanLeft, 380, spanWidth, 20);
        if (cls === "live-kudos__axis-body") return rect(spanLeft, 385, spanWidth, 10);
        if (cls === "live-kudos__tip") {
          const index = Array.from(this.parentElement!.children).indexOf(this);
          return rect(cardLeft(index), 0, cardW, 120);
        }
        return rect(0, 0, 0, 0);
      });
    try {
      const wrapper = mountCard();
      // Let the mount-time measurement pass settle first: the loading face
      // has no tipwrap, so the only path that can measure the leader lines
      // from here is the post-flush watch on the AI evidence.
      await nextTick();
      await nextTick();
      // The AI evidence lands while mounted: the watch re-measures once the
      // tipwrap exists.
      kudos.aiStatus = "ready";
      kudos.aiSummary = aiSummaryOf({
        tips: [momentOf("missedOpportunity", 123), momentOf("weakWindow", 300)],
      });
      await nextTick();
      await nextTick();
      await nextTick();

      const lines = wrapper.findAll(".live-kudos__tipline");
      expect(lines).toHaveLength(2);
      expect(Number(lines[0]!.attributes("x1"))).toBeCloseTo(100, 0);
      expect(Number(lines[0]!.attributes("y1"))).toBeCloseTo(120, 0);
      // The lane diamond: timelineFrac(123, 330) across the 380 px span
      // starting at the first card's left edge (10px).
      expect(Number(lines[0]!.attributes("x2"))).toBeCloseTo(
        10 + (timelineFrac(123, 330) / 100) * 380,
        0,
      );
      // The diamond centre sits 6px below the body's top edge.
      expect(Number(lines[0]!.attributes("y2"))).toBeCloseTo(391, 0);
      expect(Number(lines[1]!.attributes("x1"))).toBeCloseTo(300, 0);

      // The axis spans exactly the situation cards' outer edges (10..390
      // at a 600px wrap).
      expect(wrapper.find(".live-kudos__axis").attributes("style")).toContain(
        "width: 380px;",
      );
      expect(wrapper.find(".live-kudos__axis").attributes("style")).toContain(
        "margin-left: 10px;",
      );

      // A window resize re-measures against the new geometry.
      wrapWidth = 300;
      window.dispatchEvent(new Event("resize"));
      await nextTick();
      // axisGeom measured: cards at 10..90 and 110..190 → span 10..190 (180).
      expect(Number(lines[0]!.attributes("x2"))).toBeCloseTo(
        10 + (timelineFrac(123, 330) / 100) * 180,
        0,
      );
      expect(Number(lines[1]!.attributes("x1"))).toBeCloseTo(150, 0);
    } finally {
      spy.mockRestore();
    }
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
