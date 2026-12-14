/**
 * Battle-task timeline helpers (operation/scenario mission board): snapshot
 * reconstruction at a playhead, localized task/scenario text lookup, status
 * buckets, and timer/progress formatting.
 */
import { describe, expect, it } from "vitest";
import type { BattleTaskEvent } from "@/api/modules/replay";
import {
  battleClockOffset,
  battleScenarioName,
  battleTaskKey,
  battleTaskProgressText,
  battleTaskStatus,
  battleTaskText,
  battleTaskValueText,
  battleTasksAt,
  battleTasksFromResults,
  formatTaskClock,
  isCountdownTask,
  taskCountdownRemaining,
} from "./battleTasks";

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

describe("battleTasksAt", () => {
  const events = [
    ev({ time: 32, index: 0, id: "OP_12_WW2_MAIN_TASK_1", category: 1, taskType: 0, startTime: 2 }),
    ev({ time: 36, index: 1, id: "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME", category: 2, taskType: 3, startTime: 6, currentValue: 620, targetValue: 620 }),
    ev({ time: 106, index: 0, id: "OP_12_WW2_MAIN_TASK_1", category: 1, taskType: 0, startTime: 2, status: 2 }),
    ev({ time: 120, index: 1, id: "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME", category: 2, taskType: 3, startTime: 6, currentValue: 620, targetValue: 620, status: 2 }),
  ];

  it("returns nothing before the first task spawns", () => {
    expect(battleTasksAt(events, 0)).toEqual([]);
    expect(battleTasksAt(events, 31.9)).toEqual([]);
    expect(battleTasksAt([], 50)).toEqual([]);
  });

  it("keeps the latest snapshot per task in insertion order and rewinds with the playhead", () => {
    expect(battleTasksAt(events, 32).map(battleTaskKey)).toEqual(["#0"]);
    const mid = battleTasksAt(events, 50);
    expect(mid.map(battleTaskKey)).toEqual(["#0", "#1"]);
    expect(mid[0].status).toBe(1);
    expect(mid[1].currentValue).toBe(620);
    const late = battleTasksAt(events, 130);
    expect(late.map((t) => t.status)).toEqual([2, 2]);
    expect(late[1].time).toBe(120);
    // Rewinding restores the in-progress primary task.
    expect(battleTasksAt(events, 50)[0].status).toBe(1);
  });

  it("keys index-less snapshots by id/name and tolerates unsorted input", () => {
    const unsorted = [
      ev({ time: 30, id: "B", name: "FALLBACK_B", status: 2 }),
      ev({ time: 10, id: "A", name: "FALLBACK_A", status: 1 }),
      ev({ time: 20, id: "B", name: "FALLBACK_B", status: 1 }),
      ev({ time: 40, id: "", name: "ONLY_NAME", status: 1 }),
    ];
    const at = battleTasksAt(unsorted, 25);
    expect(at.map(battleTaskKey)).toEqual(["A", "B"]);
    expect(at[1].status).toBe(1);
    expect(battleTasksAt(unsorted, 45).map(battleTaskKey)).toEqual(["A", "B", "ONLY_NAME"]);
  });
});

describe("battle task localization", () => {
  it("resolves task text by id first, then by fallback name, with en-US fallback", () => {
    const t = { id: "OP_12_WW2_MAIN_TASK_1", name: "unused" };
    expect(battleTaskText(t, "zh-CN")).toBe("抵达运输舰位置并开始护航");
    expect(battleTaskText(t, "en-US")).toBe("Reach the transports and begin escorting them");
    // Unknown locale falls back to en-US, never to another Chinese variant.
    expect(battleTaskText(t, "xx-XX")).toBe("Reach the transports and begin escorting them");
    // Missing id falls back to the task name key.
    const byName = { id: "NOT_A_REAL_ID", name: "SECONDARY_TASK_1_ESCORT_IN_TIME" };
    expect(battleTaskText(byName, "zh-CN")).toBe("所有运输舰在时间耗尽前抵达会合点");
    // Unknown key falls back to a de-slugged key, never an empty string.
    expect(battleTaskText({ id: "SOME_NEW_TASK", name: "" }, "en-US")).toBe("SOME NEW TASK");
  });

  it("resolves the localized scenario display name", () => {
    expect(battleScenarioName("WW2_OPERATION_1_1011LVL", "zh-CN")).toBe("北极船团");
    expect(battleScenarioName("WW2_OPERATION_1_1011LVL", "en-US")).toBe("Arctic Convoy");
    expect(battleScenarioName("NOT_A_SCENARIO", "en-US")).toBeNull();
    expect(battleScenarioName(null, "en-US")).toBeNull();
  });
});

describe("task status, progress and timer", () => {
  it("buckets statuses", () => {
    expect(battleTaskStatus(1)).toBe("active");
    expect(battleTaskStatus(2)).toBe("done");
    expect(battleTaskStatus(3)).toBe("failed");
    expect(battleTaskStatus(99)).toBe("active");
  });

  it("formats progress through the game's own caption", () => {
    expect(battleTaskProgressText(3, 5, "en-US")).toBe("(3/5)");
    expect(battleTaskProgressText(3, 5, "zh-CN")).toBe("(3/5)");
    expect(battleTaskProgressText(110, 250, "en-US")).toBe("(110/250)");
  });

  it("counts countdown tasks down on the battle clock and clamps at zero", () => {
    expect(isCountdownTask(3)).toBe(true);
    expect(isCountdownTask(1)).toBe(false);
    const timeline = [
      ev({ time: 32, startTime: 2, taskType: 0 }),
      ev({ time: 36, startTime: 6, taskType: 3, currentValue: 620, targetValue: 620 }),
    ];
    // Pre-battle countdown offset = min(time - startTime) = 30.
    expect(battleClockOffset(timeline)).toBe(30);
    expect(battleClockOffset([])).toBe(0);
    const snap = timeline[1];
    expect(taskCountdownRemaining(snap, 36, 30)).toBe(620);
    expect(taskCountdownRemaining(snap, 46, 30)).toBe(610);
    expect(taskCountdownRemaining(snap, 36 + 620 + 30, 30)).toBe(0);
    expect(taskCountdownRemaining(snap, 9999, 30)).toBe(0);
    expect(formatTaskClock(620)).toBe("10:20");
    expect(formatTaskClock(0.2)).toBe("0:01");
    expect(formatTaskClock(-5)).toBe("0:00");
    expect(formatTaskClock(60)).toBe("1:00");
  });
});
describe("BattleResults task fallback", () => {
  const makeResults = (tasks: unknown[]) => {
    const common: unknown[] = new Array(14).fill(0);
    common[14] = { tasks };
    // Covers the documented commonList slot scan plus a non-14 index.
    return JSON.stringify({ commonList: common });
  };
  const sample = [
    {
      status: 2, category: 1, currentValue: 60, name: "", targetValueAchieved: 2,
      closeTime: 768.1428471428517, startTime: 762.1428471428517, targetValue: 0,
      type: 3, id: "OP_12_WW2_MAIN_TASK_4", icon: "icon_task_clear_minefield",
    },
    {
      status: 3, category: 2, currentValue: 620, name: "SECONDARY_TASK_1_ESCORT_IN_TIME",
      targetValueAchieved: 3, closeTime: 626.1428471428517, startTime: 6.142847142851679,
      targetValue: 0, type: 3, id: "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME", icon: "icon_task_move_to",
    },
    {
      status: 1, category: 2, currentValue: 4, name: "", targetValueAchieved: 2,
      closeTime: 0, startTime: 100, targetValue: 7, type: 1,
      id: "OP_12_WW2_SECONDARY_TASK_KILL_ALL", icon: "icon_task_kill",
    },
  ];

  it("returns nothing for malformed or task-less payloads", () => {
    expect(battleTasksFromResults(null)).toEqual([]);
    expect(battleTasksFromResults("not json")).toEqual([]);
    expect(battleTasksFromResults(JSON.stringify({ commonList: [1, 2] }))).toEqual([]);
    expect(battleTasksFromResults(JSON.stringify({}))).toEqual([]);
  });

  it("synthesizes add + final snapshots with the 30 s pre-battle offset", () => {
    const events = battleTasksFromResults(makeResults(sample));
    // MAIN_TASK_4: add at 792.14 (status 1, timer duration), close at 798.14.
    const main4 = events.filter((e) => e.id === "OP_12_WW2_MAIN_TASK_4");
    expect(main4).toHaveLength(2);
    expect(main4[0].time).toBeCloseTo(792.142847, 3);
    expect(main4[0].status).toBe(1);
    expect(main4[0].currentValue).toBe(60);
    expect(main4[0].taskType).toBe(3);
    expect(main4[1].time).toBeCloseTo(798.142847, 3);
    expect(main4[1].status).toBe(2);
    // GUARD timer: added open, closes failed.
    const guard = events.filter((e) => e.id === "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME");
    expect(guard.map((e) => e.status)).toEqual([1, 3]);
    expect(guard[0].time).toBeCloseTo(36.142847, 3);
    expect(guard[1].time).toBeCloseTo(656.142847, 3);
    // KILL_ALL still open at battle end: one in-progress snapshot with its final value.
    const killAll = events.filter((e) => e.id === "OP_12_WW2_SECONDARY_TASK_KILL_ALL");
    expect(killAll).toHaveLength(1);
    expect(killAll[0].status).toBe(1);
    expect(killAll[0].currentValue).toBe(4);
    // The synthesized timeline reconstructs through the same playhead helper.
    const at60 = battleTasksAt(events, 60);
    expect(at60.find((t) => t.id === "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME")?.status).toBe(1);
    const atEnd = battleTasksAt(events, 2000);
    expect(atEnd.find((t) => t.id === "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME")?.status).toBe(3);
    expect(battleClockOffset(events)).toBeCloseTo(30, 5);
    // The guard timer counts down from its synthesized add.
    const guardNow = at60.find((t) => t.id === "OP_12_WW2_SECONDARY_TASK_GUARD_IN_TIME")!;
    expect(taskCountdownRemaining(guardNow, 60, battleClockOffset(events))).toBeCloseTo(596.142847, 3);
  });

  it("formats single-value readouts", () => {
    expect(battleTaskValueText(3)).toBe("3");
    expect(battleTaskValueText(25)).toBe("25");
    expect(battleTaskValueText(25.5)).toBe("25.5");
  });
});

