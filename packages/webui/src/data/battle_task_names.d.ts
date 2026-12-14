declare module "*/battle_task_names.json" {
  const battleTaskNames: {
    /** Task text keys (suffix after `IDS_BATTLE_TASK_TEXT_`) → locale → text. */
    tasks: Record<string, Record<string, string>>;
    /** Other `IDS_BATTLE_TASK*` UI strings (progress format, done/fail labels). */
    ui: Record<string, Record<string, string>>;
    /** Scenario id (suffix after `IDS_SCENARIO_`) → locale → display name. */
    scenarios: Record<string, Record<string, string>>;
  };
  export default battleTaskNames;
}
