/**
 * Operation / scenario battle-task helpers (replay BattleLogic task stream).
 *
 * The Rust decoder emits one FULL snapshot per task add/field change
 * (`BattleTaskEvent` in the ReplayStream wire payload, ascending `time`).
 * The task board overlay reconstructs the live board at any playhead with
 * `battleTasksAt(events, t)`; the game's own `BattleResults` carries the same
 * field schema in `commonList[14].tasks` as the final snapshot.
 *
 * Localized words come from the game's gettext catalogs, extracted into
 * `data/battle_task_names.json` by
 * scripts/model_convert/extract_battle_task_names.py: `tasks[id|name]` is the
 * description, `scenarios[id]` the scenario display name and `ui[...]` the
 * game's own captions (progress format, ...). The exact data language is
 * tried first, then en-US; never cross zh-CN/zh-SG (regional translations
 * differ — see utils/mapNames.ts for the same rule).
 */
import { t } from "@/i18n";
import battleTaskNamesRaw from "@/data/battle_task_names.json";
import type { BattleTaskEvent } from "@/api/modules/replay";

export interface BattleTaskNamesDb {
  tasks: Record<string, Record<string, string>>;
  ui: Record<string, Record<string, string>>;
  scenarios: Record<string, Record<string, string>>;
}

const DB = battleTaskNamesRaw as BattleTaskNamesDb;

/** Stable identity of a task snapshot: the array index when the decoder
 *  stamped one (a task can arrive with an empty id first), else its id/name. */
export function battleTaskKey(ev: Pick<BattleTaskEvent, "index" | "id" | "name">): string {
  if (typeof ev.index === "number" && Number.isFinite(ev.index)) return `#${ev.index}`;
  return ev.id || ev.name || "?";
}

/** The task board at `time`: latest snapshot per task among events at or
 *  before `time`, in first-seen (insertion) order. Pure; never mutates the
 *  timeline. Events normally arrive sorted, but a defensive stable sort keeps
 *  this correct if a stream is appended out of order. */
export function battleTasksAt(
  events: readonly BattleTaskEvent[],
  time: number,
): BattleTaskEvent[] {
  if (events.length === 0) return [];
  const sorted = [...events].sort((a, b) => a.time - b.time);
  const order: string[] = [];
  const latest = new Map<string, BattleTaskEvent>();
  for (const ev of sorted) {
    if (!Number.isFinite(ev.time)) continue;
    if (ev.time > time) break;
    const key = battleTaskKey(ev);
    if (!latest.has(key)) order.push(key);
    latest.set(key, ev);
  }
  return order.map((k) => latest.get(k)!);
}

function pickLocale(entry: Record<string, string> | undefined, lang: string): string | null {
  if (!entry) return null;
  return entry[lang] || entry["en-US"] || null;
}

/** Localized task description: text key by task id, then by fallback name;
 *  missing translations fall back to en-US, then to a de-slugged key. */
export function battleTaskText(task: Pick<BattleTaskEvent, "id" | "name">, lang: string): string {
  for (const key of [task.id, task.name]) {
    if (!key) continue;
    const text = pickLocale(DB.tasks[key], lang);
    if (text) return text;
  }
  const raw = (task.name || task.id || "").trim();
  if (!raw) return t("replay.tasks.untitled");
  return raw.replace(/^IDS_/, "").replace(/_/g, " ");
}

/** Localized scenario display name (from IDS_SCENARIO_<id>), null if unknown. */
export function battleScenarioName(
  scenario: string | null | undefined,
  lang: string,
): string | null {
  if (!scenario) return null;
  return pickLocale(DB.scenarios[scenario], lang);
}

/** Localized game caption from the IDS_BATTLE_TASK* UI set (null if absent). */
export function battleTaskUi(key: string, lang: string): string | null {
  return pickLocale(DB.ui[key], lang);
}

/** Task status bucket: 2 = success, 3 = failed, anything else = active. */
export function battleTaskStatus(status: number): "active" | "done" | "failed" {
  return status === 2 ? "done" : status === 3 ? "failed" : "active";
}

/** Countdown-timer task (TaskType ReversedTimer): currentValue carries the
 *  task's total duration (the live stream sends no per-second ticks), shown as
 *  a countdown derived from startTime + currentValue against the battle clock
 *  (see battleClockOffset / taskCountdownRemaining). */
export function isCountdownTask(taskType: number): boolean {
  return taskType === 3;
}

function numText(v: number): string {
  if (!Number.isFinite(v)) return "0";
  const r = Math.round(v * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** Plain readout for a single-value task (DigitSingle: live count, HP
 *  threshold, …) — integer when whole, one decimal otherwise. */
export function battleTaskValueText(value: number): string {
  return numText(value);
}

/** `(current/target)` localized through the game's own format string
 *  (IDS_BATTLE_TASK_PROGRESS), or the raw pattern when the catalog lacks it. */
export function battleTaskProgressText(current: number, target: number, lang: string): string {
  const fmt = battleTaskUi("IDS_BATTLE_TASK_PROGRESS", lang) ?? "(%(current)s/%(target)s)";
  return fmt.replace("%(current)s", numText(current)).replace("%(target)s", numText(target));
}

/** m:ss clock for a countdown (ceil so 0.2 s still reads 0:01). */
export function formatTaskClock(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Raw packet-clock minus battle-clock offset of a replay's task timeline
 *  (the pre-battle countdown — ~30 s on the verified operation replays).
 *  Snapshots carry `time` on the packet clock but `startTime` on the battle
 *  clock, so the earliest add event (time - startTime) is the offset; task
 *  updates land later than their start and never lower the minimum. */
export function battleClockOffset(events: readonly BattleTaskEvent[]): number {
  let min = Infinity;
  for (const ev of events) {
    if (!Number.isFinite(ev.time) || !Number.isFinite(ev.startTime)) continue;
    const delta = ev.time - ev.startTime;
    if (delta >= 0 && delta < min) min = delta;
  }
  return Number.isFinite(min) ? min : 0;
}

/** Remaining seconds of an active countdown task at the playhead: the task's
 *  duration (currentValue, falling back to targetValue) counts down from
 *  startTime on the battle clock (playhead - offset). Clamped at zero. */
export function taskCountdownRemaining(
  task: BattleTaskEvent,
  playhead: number,
  clockOffset: number,
): number {
  const base = task.currentValue > 0 ? task.currentValue : task.targetValue;
  const battleElapsed = playhead - clockOffset - task.startTime;
  return Math.max(0, base - Math.max(0, battleElapsed));
}

interface RawResultTask {
  status?: unknown;
  category?: unknown;
  currentValue?: unknown;
  name?: unknown;
  targetValueAchieved?: unknown;
  closeTime?: unknown;
  startTime?: unknown;
  targetValue?: unknown;
  type?: unknown;
  id?: unknown;
  icon?: unknown;
}

/** Fallback final-snapshot timeline from the BattleResults payload
 *  (`commonList[<n>].tasks`): the same task schema with `type`, float
 *  `startTime`/`closeTime` and NO index, carried by replays whose client
 *  version has no pinned BattleLogic nested layout (older operations). We
 *  synthesize an approximate add snapshot at `startTime + 30` (the observed
 *  pre-battle countdown) and the real final snapshot at `closeTime + 30`, so
 *  the same playhead reconstruction works; tasks still open at battle end
 *  only carry their final in-progress snapshot. Returns [] when the payload
 *  has no task block. */
export function battleTasksFromResults(raw: string | null | undefined): BattleTaskEvent[] {
  if (!raw) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return [];
  }
  const common = (doc as { commonList?: unknown } | null)?.commonList;
  if (!Array.isArray(common)) return [];
  let rawTasks: unknown[] | null = null;
  for (const entry of common) {
    if (entry && typeof entry === "object") {
      const tasks = (entry as { tasks?: unknown }).tasks;
      if (Array.isArray(tasks)) {
        rawTasks = tasks;
        break;
      }
    }
  }
  if (!rawTasks) return [];
  const num = (v: unknown, d = 0): number =>
    typeof v === "number" && Number.isFinite(v) ? v : d;
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  // The settled payload's task clock is the battle clock (after the ~30 s
  // pre-battle countdown); the playback timeline is the raw packet clock.
  const PRE_BATTLE = 30;
  const events: BattleTaskEvent[] = [];
  rawTasks.forEach((entry, i) => {
    if (!entry || typeof entry !== "object") return;
    const t = entry as RawResultTask;
    const taskType = num(t.type);
    const startTime = Math.max(0, num(t.startTime));
    const status = num(t.status, 1) || 1;
    const closeTime = num(t.closeTime);
    const finalValue = num(t.currentValue);
    const base: BattleTaskEvent = {
      time: startTime + PRE_BATTLE,
      index: i,
      category: num(t.category, 2),
      id: str(t.id),
      name: str(t.name),
      icon: str(t.icon),
      status,
      taskType,
      startTime,
      currentValue: finalValue,
      targetValue: num(t.targetValue),
      targetValueAchieved: num(t.targetValueAchieved),
      closeTime,
    };
    if (status === 1) {
      // Still open when the battle ended: the only snapshot is the final one.
      events.push(base);
      return;
    }
    // Closed task: approximate the in-progress add snapshot (timers carry
    // their duration in currentValue), then the real final snapshot.
    events.push({
      ...base,
      time: base.time,
      status: 1,
      currentValue: taskType === 3 ? finalValue : 0,
    });
    const closeAt = closeTime > startTime ? closeTime + PRE_BATTLE : base.time + 0.001;
    events.push({ ...base, time: Math.max(closeAt, base.time) });
  });
  events.sort((a, b) => a.time - b.time);
  return events;
}
