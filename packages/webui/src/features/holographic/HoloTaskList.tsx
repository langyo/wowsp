/**
 * Operation/scenario mission board of the holographic map — the replay's
 * take on the in-game top-left primary/secondary task list with live
 * progress. Pure rendering over the decoded task timeline
 * (`BattleTaskEvent[]` from the replay stream): `battleTasksAt` picks the
 * snapshots live at the playhead, so scrubbing rewinds progress, timers and
 * status transitions. Renders nothing outside operation replays (no tasks).
 */
import { computed, defineComponent, ref, type PropType } from "vue";
import {
  ChevronDown,
  ChevronUp,
  Circle,
  CircleCheck,
  CircleX,
  ClipboardList,
  Clock,
} from "@lucide/vue";
import { t as i18nT } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import type { BattleTaskEvent } from "@/api";
import {
  battleClockOffset,
  battleScenarioName,
  battleTaskKey,
  battleTaskProgressText,
  battleTaskStatus,
  battleTaskText,
  battleTaskValueText,
  battleTasksAt,
  formatTaskClock,
  isCountdownTask,
  taskCountdownRemaining,
} from "./battleTasks";
import "./HoloTaskList.scss";

export default defineComponent({
  name: "HoloTaskList",
  props: {
    /** Full task event timeline from the replay stream (ascending time). */
    events: { type: Array as PropType<BattleTaskEvent[]>, default: () => [] },
    /** Battle playhead (seconds). */
    time: { type: Number, default: 0 },
    /** Scenario id (ReplayMeta.scenario) — picks the localized scenario name. */
    scenario: { type: String, default: "" },
    /** Localized map name fallback for the card subtitle. */
    mapName: { type: String, default: "" },
  },
  setup(props) {
    const { dataLanguage } = useLanguage();
    // Phones open collapsed (the mission board would crowd the transient kill
    // feed and the narrow pane); one tap on the header expands it.
    const collapsed = ref(
      typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(max-width: 767px)").matches,
    );
    const tasks = computed(() => battleTasksAt(props.events, props.time));
    const clockOffset = computed(() => battleClockOffset(props.events));
    const primary = computed(() => tasks.value.filter((t) => t.category === 1));
    const secondary = computed(() => tasks.value.filter((t) => t.category !== 1));
    const subtitle = computed(
      () => battleScenarioName(props.scenario, dataLanguage.value) ?? props.mapName,
    );
    const renderRow = (task: BattleTaskEvent) => {
      const lang = dataLanguage.value;
      const kind = battleTaskStatus(task.status);
      const text = battleTaskText(task, lang);
      const countdown = kind === "active" && isCountdownTask(task.taskType);
      // DigitSingle (type 5) is a lone live reading (escort count, hull HP
      // threshold), never a "current/target" ratio; other counters format
      // through the game's progress caption.
      const singleValue =
        task.taskType === 5 && task.currentValue > 0
          ? battleTaskValueText(task.currentValue)
          : "";
      const progress =
        kind === "active" && !countdown && !singleValue && task.targetValue > 0
          ? battleTaskProgressText(task.currentValue, task.targetValue, lang)
          : "";
      const progressOrValue =
        progress ||
        (task.currentValue > 0 ? battleTaskValueText(task.currentValue) : "");
      const meta =
        kind === "done"
          ? i18nT("replay.tasks.completed")
          : kind === "failed"
            ? i18nT("replay.tasks.failed")
            : countdown
              ? formatTaskClock(taskCountdownRemaining(task, props.time, clockOffset.value))
              : singleValue || progressOrValue;
      const StatusIcon =
        kind === "done"
          ? CircleCheck
          : kind === "failed"
            ? CircleX
            : countdown
              ? Clock
              : Circle;
      return (
        <div key={battleTaskKey(task)} class={["holo-map__task", `holo-map__task--${kind}`]}>
          <span class="holo-map__task-ico">
            <StatusIcon size={12} />
          </span>
          <span class="holo-map__task-text" title={text}>
            {text}
          </span>
          {meta ? <span class="holo-map__task-meta">{meta}</span> : null}
        </div>
      );
    };
    return () => {
      if (tasks.value.length === 0) return null;
      const sections = [
        { label: i18nT("replay.tasks.primary"), rows: primary.value },
        { label: i18nT("replay.tasks.secondary"), rows: secondary.value },
      ].filter((s) => s.rows.length > 0);
      return (
        <div class="holo-map__tasks" aria-live="off">
          <button
            type="button"
            class="holo-map__tasks-head"
            aria-expanded={!collapsed.value}
            aria-label={i18nT(collapsed.value ? "replay.tasks.expand" : "replay.tasks.collapse")}
            onClick={(e) => {
              e.stopPropagation();
              collapsed.value = !collapsed.value;
            }}
          >
            <ClipboardList size={14} class="holo-map__tasks-ico" />
            <span class="holo-map__tasks-title">
              {i18nT("replay.tasks.title")}
              {subtitle.value ? (
                <span class="holo-map__tasks-sub">{subtitle.value}</span>
              ) : null}
            </span>
            {collapsed.value ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </button>
          {collapsed.value ? null : (
            <div class="holo-map__tasks-body">
              {sections.map((sec) => (
                <div key={sec.label} class="holo-map__tasks-section">
                  <div class="holo-map__tasks-label">{sec.label}</div>
                  {sec.rows.map(renderRow)}
                </div>
              ))}
            </div>
          )}
        </div>
      );
    };
  },
});
