/**
 * Mission-board overlay: renders the primary/secondary task board at the
 * playhead with localized text, live progress / countdown timers, status
 * transitions, and renders nothing when the replay carries no tasks.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import type { BattleTaskEvent } from "@/api";
import { initLocaleMessages, t as i18nT } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import HoloTaskList from "./HoloTaskList";

beforeAll(async () => {
  await initLocaleMessages();
  useLanguage().dataLanguage.value = "zh-CN";
});

function ev(over: Partial<BattleTaskEvent>): BattleTaskEvent {
  return {
    time: 0,
    category: 1,
    id: "",
    name: "",
    icon: "",
    status: 1,
    taskType: 1,
    startTime: 0,
    currentValue: 0,
    targetValue: 0,
    ...over,
  };
}

const TIMELINE: BattleTaskEvent[] = [
  ev({ time: 32, index: 0, id: "OP_12_WW2_MAIN_TASK_1", category: 1, taskType: 0, startTime: 2, status: 1 }),
  ev({ time: 36, index: 1, id: "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME", category: 2, taskType: 3, startTime: 6, currentValue: 620, targetValue: 620, status: 1 }),
  ev({ time: 40, index: 2, name: "ALL_GUARD", category: 2, taskType: 1, startTime: 10, currentValue: 2, targetValue: 5, status: 1 }),
  ev({ time: 41, index: 3, id: "OP_12_WW2_SECONDARY_TASK_SAVE_AT_LEAST_TWO", category: 2, taskType: 5, startTime: 11, currentValue: 3, targetValue: 1, status: 1 }),
  ev({ time: 105, index: 0, id: "OP_12_WW2_MAIN_TASK_1", category: 1, taskType: 0, startTime: 2, status: 2 }),
];

describe("HoloTaskList", () => {
  it("renders nothing without tasks", () => {
    const w = mount(HoloTaskList, { props: { events: [], time: 100 } });
    expect(w.find(".holo-map__tasks").exists()).toBe(false);
    const early = mount(HoloTaskList, { props: { events: TIMELINE, time: 10 } });
    expect(early.find(".holo-map__tasks").exists()).toBe(false);
  });

  it("renders the localized mission board with progress, timer and status", () => {
    const w = mount(HoloTaskList, {
      props: { events: TIMELINE, time: 60, scenario: "WW2_OPERATION_1_1011LVL" },
    });
    const root = w.find(".holo-map__tasks");
    expect(root.exists()).toBe(true);
    expect(w.find(".holo-map__tasks-title").text()).toContain(i18nT("replay.tasks.title"));
    expect(w.find(".holo-map__tasks-title").text()).toContain("北极船团");
    const text = w.text();
    expect(text).toContain("抵达运输舰位置并开始护航");
    expect(text).toContain("所有运输舰在时间耗尽前抵达会合点");
    // Fallback-by-name task text (ALL_GUARD is not a text key -> de-slugged).
    expect(text).toContain("ALL GUARD");
    // Labels: primary + secondary sections.
    expect(text).toContain(i18nT("replay.tasks.primary"));
    expect(text).toContain(i18nT("replay.tasks.secondary"));
    // Countdown timer (offset 30 -> 620 - (60 - 30 - 6) = 596 s = 9:56) and
    // counter (2/5).
    expect(text).toContain("9:56");
    expect(text).toContain("(2/5)");
    // DigitSingle task shows its lone reading, never the (3/1) ratio.
    expect(text).toContain("3");
    expect(text).not.toContain("(3/1)");
    // The primary task is still in progress at t=60.
    expect(w.findAll(".holo-map__task--done")).toHaveLength(0);
  });

  it("advances status and rewinds with the playhead", () => {
    const done = mount(HoloTaskList, { props: { events: TIMELINE, time: 110 } });
    expect(done.findAll(".holo-map__task--done")).toHaveLength(1);
    expect(done.find(".holo-map__task--done").text()).toContain("抵达运输舰位置并开始护航");
    expect(done.find(".holo-map__task--done").text()).toContain(i18nT("replay.tasks.completed"));
    const rewound = mount(HoloTaskList, { props: { events: TIMELINE, time: 60 } });
    expect(rewound.findAll(".holo-map__task--done")).toHaveLength(0);
  });

  it("collapses to the header and expands again", async () => {
    const w = mount(HoloTaskList, { props: { events: TIMELINE, time: 60 } });
    const head = w.find(".holo-map__tasks-head");
    expect(head.attributes("aria-expanded")).toBe("true");
    await head.trigger("click");
    expect(head.attributes("aria-expanded")).toBe("false");
    expect(w.find(".holo-map__tasks-body").exists()).toBe(false);
    expect(w.find(".holo-map__tasks").exists()).toBe(true);
    await head.trigger("click");
    expect(w.find(".holo-map__tasks-body").exists()).toBe(true);
  });
});
