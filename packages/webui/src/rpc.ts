/**
 * Tauri IPC command names. The webui calls these via `transport.invoke(cmd)`,
 * which routes to `window.__TAURI__.core.invoke(cmd, args)` in the desktop
 * shell and to a fetch-based shim against the mock backend in the browser.
 *
 * Keep these strings in lock-step with the `#[tauri::command]` functions in
 * `packages/app/tauri/src/commands/` — CI enforces it via
 * `scripts/check_rpc_parity.py`.
 */
export const RPC = {
  get_os_preferences: "get_os_preferences",
  // Debug-build git identity stamp (`branch:hash7`) for the title bar's
  // version subtitle — "" in release builds.
  get_build_identity: "get_build_identity",
  is_portable: "is_portable",
  // Compile-time capabilities (AI feature + DirectML runtime presence) —
  // the portable single-exe build answers `aiInference: false`.
  get_runtime_capabilities: "get_runtime_capabilities",
  app_migrations_pending: "app_migrations_pending",
  app_migration_completed: "app_migration_completed",
  quit_app: "quit_app",
  open_external: "open_external",
  appdata_read: "appdata_read",
  appdata_write: "appdata_write",
  appdata_delete: "appdata_delete",
  is_game_running: "is_game_running",
  get_game_process: "get_game_process",
  get_game_processes: "get_game_processes",
  // Playtime ledger (commands/playtime.rs) — the 游玩时间 view's data.
  playtime_overview: "playtime_overview",
  // Lists replay-derived battles (one row per .wowsreplay, across every
  // detected install) for the 游玩时间 view's battle ledger.
  playtime_battles: "playtime_battles",
  // Drop the battle ledger's disk cache and rescan from whatever is on
  // disk right now (the replay-sources manager's rebuild action).
  playtime_battles_reset: "playtime_battles_reset",
  // Players the local replays testify logged in on this machine, folded
  // from the same battle scan (the onboarding wizard's player list).
  replay_player_candidates: "replay_player_candidates",
  // One row per LOCAL replay file whose BattleResults decoded, recorded by
  // the requested account inside [from_sec, to_sec] (commands/
  // local_battles.rs) — the dashboard range views' replay source.
  read_local_battle_log: "read_local_battle_log",
  // Same ledger, scoped to ONE recorder ship across every mode — the
  // post-battle review's mode × ship history (asymmetric & other PvE
  // families have no upstream career bucket).
  read_local_ship_battles: "read_local_ship_battles",
  // Rust session hub (commands/session.rs) + the tray panel actions.
  get_session_state: "get_session_state",
  sync_active_account: "sync_active_account",
  tray_panel_action: "tray_panel_action",
  detect_game_install: "detect_game_install",
  set_game_path: "set_game_path",
  pick_game_folder: "pick_game_folder",
  // Extra replay folders pinned by the 游玩时间 view's replay-sources
  // manager (commands/game_config.rs) — scanned alongside each client's.
  pick_replay_dir: "pick_replay_dir",
  add_replay_dir: "add_replay_dir",
  remove_replay_dir: "remove_replay_dir",
  ribbon_skin_dir: "ribbon_skin_dir",
  read_replay_header: "read_replay_header",
  // Streaming SHA-256 of one replay file (commands/replay/hash.rs) — the
  // report sheet's short replay fingerprint (last six hex chars).
  replay_content_hash: "replay_content_hash",
  read_replay_positions: "read_replay_positions",
  read_live_replay_snapshot: "read_live_replay_snapshot",
  live_temp_replay: "live_temp_replay",
  // The live win-probability ESTIMATE's poller gate (commands/
  // live_winprob.rs): the Rust live-state source tails the in-progress
  // container only while the opt-in statsPrefs flag (`liveWinprobEnabled`)
  // is on. The main window (AppShell) and the overlay push it at boot and
  // on every flip — see api/modules/replay.ts and overlay/main.ts.
  live_winprob_set_enabled: "live_winprob_set_enabled",
  list_replays: "list_replays",
  list_replays_meta: "list_replays_meta",
  // Budgeted battle-outcome resolution for the replay list (commands/
  // replay/ — see api/modules/replay.ts): at most `budget` FRESH decodes
  // per call, cache hits free, the unreached paths handed back pending.
  resolve_replay_outcomes: "resolve_replay_outcomes",
  replays_reveal: "replays_reveal",
  list_game_maps: "list_game_maps",
  pick_replay_files: "pick_replay_files",
  pick_export_path: "pick_export_path",
  // Persistent replay-clip export folder (commands/exports.rs +
  // src/export_config.rs): the modal picks a directory once — persisted in
  // `export-config.toml` — and every clip writes straight into it, no
  // per-file save dialog.
  pick_export_dir: "pick_export_dir",
  export_config_get: "export_config_get",
  write_export_bytes: "write_export_bytes",
  // Plan-profile archive (commands/tactics_profile.rs): the tactics page's
  // shareable 档案 — a zip of profile.toml + per-branch plan JSON.
  tactics_profile_save: "tactics_profile_save",
  tactics_profile_open: "tactics_profile_open",
  // Per-(map, scenario) capture layouts learned from the local replay
  // history (commands/replay/cap_layouts.rs) — the map wizard's measured
  // layouts.
  get_map_cap_layouts: "get_map_cap_layouts",
  // One explicitly picked replay's capture layout (the cap editor's manual
  // import path).
  get_replay_cap_layout: "get_replay_cap_layout",
  copy_image_to_clipboard: "copy_image_to_clipboard",
  // Saved replay clip → clipboard as a FILE (CF_HDROP): the recorded
  // MP4/WebM/GIF pastes straight into a chat as an attachment.
  copy_file_to_clipboard: "copy_file_to_clipboard",
  read_temp_arena_info: "read_temp_arena_info",
  report_overlay_paint: "report_overlay_paint",
  report_overlay_page_error: "report_overlay_page_error",
  get_overlay_diag: "get_overlay_diag",
  start_arena_watcher: "start_arena_watcher",
  stop_arena_watcher: "stop_arena_watcher",
  capture_game_window: "capture_game_window",
  create_overlay_window: "create_overlay_window",
  destroy_overlay_window: "destroy_overlay_window",
  set_overlay_visible: "set_overlay_visible",
  start_overlay_tab_watch: "start_overlay_tab_watch",
  stop_overlay_tab_watch: "stop_overlay_tab_watch",
  start_manual_locate: "start_manual_locate",
  cancel_manual_locate: "cancel_manual_locate",
  set_manual_roster_rect: "set_manual_roster_rect",
  clear_manual_roster_rect: "clear_manual_roster_rect",
  manual_locate_context: "manual_locate_context",
  // The picker's image-selector row + the settings calibration editor
  // (commands/overlay/{manual,calibration}.rs) — see api/modules/replay.ts.
  manual_locate_gallery: "manual_locate_gallery",
  manual_locate_context_for: "manual_locate_context_for",
  start_calibration_locate: "start_calibration_locate",
  overlay_calibration_list: "overlay_calibration_list",
  set_calibration_anchor: "set_calibration_anchor",
  // The monitor-layout scheme registry the anchor store keys its
  // per-layout caches by (commands/overlay — see api/modules/replay.ts).
  overlay_screen_scheme_list: "overlay_screen_scheme_list",
  overlay_screen_scheme_delete: "overlay_screen_scheme_delete",
  lookup_player_stats: "lookup_player_stats",
  lookup_players_stats_batch: "lookup_players_stats_batch",
  clear_roster_stats_cache: "clear_roster_stats_cache",
  lookup_players_composition: "lookup_players_composition",
  suggest_players: "suggest_players",
  suggest_clans: "suggest_clans",
  lookup_clan_info: "lookup_clan_info",
  get_game_version: "get_game_version",
  get_ship_encyclopedia: "get_ship_encyclopedia",
  lookup_player_ship_mode_stats: "lookup_player_ship_mode_stats",
  lookup_player_ship_stats: "lookup_player_ship_stats",
  read_ship_stats_history: "read_ship_stats_history",
  upstream_health: "upstream_health",
  snapshot_player_stats: "snapshot_player_stats",
  get_ship_gameparams: "get_ship_gameparams",
  // Background warm: one GameParams decode bulk-fills every ship's slice
  // into the per-ship cache (desktop only; a no-op on the phone).
  warm_ship_gameparams_cache: "warm_ship_gameparams_cache",
  get_upgrade_prices: "get_upgrade_prices",
  get_player_trend: "get_player_trend",
  get_patches: "get_patches",
  get_community_ship_trend: "get_community_ship_trend",
  get_ship_server_stats: "get_ship_server_stats",
  get_expected_pr_table: "get_expected_pr_table",
  capture_main_window: "capture_main_window",
  install_overlay_mod: "install_overlay_mod",
  uninstall_overlay_mod: "uninstall_overlay_mod",
  is_overlay_mod_installed: "is_overlay_mod_installed",
  get_ranked_stats: "get_ranked_stats",
  get_ranked_ship_stats: "get_ranked_ship_stats",
  data_pack_info: "data_pack_info",
  get_ship_kit: "get_ship_kit",
  refresh_data_pack: "refresh_data_pack",
  resources_status: "resources_status",
  refresh_resources: "refresh_resources",
  ensure_res_pack: "ensure_res_pack",
  res_cache_root: "res_cache_root",
  res_report_bundled: "res_report_bundled",
  get_res_status: "get_res_status",
  check_res_update: "check_res_update",
  res_verify_integrity: "res_verify_integrity",
  res_download: "res_download",
  res_cancel: "res_cancel",
  clear_res: "clear_res",
  aux_cache_overview: "aux_cache_overview",
  clear_aux_cache: "clear_aux_cache",
  get_network_config: "get_network_config",
  set_network_config: "set_network_config",
  network_probe: "network_probe",
  // GitHub mirror ladder (commands/github_mirror.rs): the direct endpoint,
  // the built-in ghproxy fallbacks and the user's saved custom prefixes,
  // plus the one-shot reachability probe the settings list shows per row —
  // see api/modules/shell.ts.
  github_mirror_ladder: "github_mirror_ladder",
  github_mirror_probe: "github_mirror_probe",
  // Stats-cache mesh client (commands/stats_cache.rs, docs/en/designs/
  // cache-mesh.md §6.3): the 缓存服务器 pane's per-server reachability
  // probe and the community-node autodiscover — see api/modules/statsCache.ts.
  stats_cache_probe: "stats_cache_probe",
  stats_cache_autodiscover: "stats_cache_autodiscover",
  get_overlay_config: "get_overlay_config",
  set_overlay_config: "set_overlay_config",
  // Chat translation (commands/chat_translate/): provider config storage,
  // the OpenAI-compatible endpoint's connectivity test, and the dedicated
  // translation-test window's end-to-end probe (trace included).
  get_chat_translate_config: "get_chat_translate_config",
  set_chat_translate_config: "set_chat_translate_config",
  test_chat_translate_provider: "test_chat_translate_provider",
  debug_translate_text: "debug_translate_text",
  ingame_plugin_status: "ingame_plugin_status",
  // Probe-sourced ally ship builds (commands/ingame_plugin.rs): the cross-root
  // latest frame, pulled by /live when it mounts after the event fired.
  ingame_builds_snapshot: "ingame_builds_snapshot",
  ingame_plugin_install: "ingame_plugin_install",
  ingame_plugin_uninstall: "ingame_plugin_uninstall",
  get_game_config: "get_game_config",
  set_game_config: "set_game_config",
  // Game-crash watchdog (commands/game_crash.rs): retained crash records
  // (the wowsp://game-crash push), the analysis pass, the redacted report
  // export, per-install res_mods quarantine and the guarded client
  // relaunch — see api/modules/gamecrash.ts.
  game_crash_safeguard_enabled: "game_crash_safeguard_enabled",
  game_crash_restore_suspect: "game_crash_restore_suspect",
  game_crash_scan_recent: "game_crash_scan_recent",
  game_crash_set_safeguard: "game_crash_set_safeguard",
  game_crash_delete_entry: "game_crash_delete_entry",
  game_crash_ignore_suspect: "game_crash_ignore_suspect",
  game_crash_ignored_suspects: "game_crash_ignored_suspects",
  game_crash_list: "game_crash_list",
  game_crash_dismiss: "game_crash_dismiss",
  game_crash_mark_viewed: "game_crash_mark_viewed",
  game_crash_dismiss_all: "game_crash_dismiss_all",
  game_crash_analyze: "game_crash_analyze",
  game_crash_export: "game_crash_export",
  game_crash_quarantined_mods: "game_crash_quarantined_mods",
  game_crash_quarantine_mod: "game_crash_quarantine_mod",
  game_crash_restore_mod: "game_crash_restore_mod",
  game_crash_restart: "game_crash_restart",
  // Pre-launch mod-conflict scan (commands/mod_integrity.rs): the static
  // "would this mod tree break the game UI?" pass over an install's mod
  // trees, pushed unprompted as wowsp://mod-conflict — see
  // api/modules/modintegrity.ts.
  mod_integrity_scan: "mod_integrity_scan",
  update_check: "update_check",
  update_download: "update_download",
  update_cancel: "update_cancel",
  update_stranded_info: "update_stranded_info",
  update_reinstall_from_cache: "update_reinstall_from_cache",
  duplicate_install_check: "duplicate_install_check",
  duplicate_install_uninstall: "duplicate_install_uninstall",
  get_duplicate_install_config: "get_duplicate_install_config",
  set_duplicate_install_config: "set_duplicate_install_config",
  changelog_list: "changelog_list",
  changelog_i18n: "changelog_i18n",
  log_ui_error: "log_ui_error",
  logs_overview: "logs_overview",
  logs_reveal_latest: "logs_reveal_latest",
  logs_read_tail: "logs_read_tail",
  logs_export_bundle: "logs_export_bundle",
  mod_hub_client_usage: "mod_hub_client_usage",
  mod_hub_scan_installed: "mod_hub_scan_installed",
  mod_hub_boot_installer: "mod_hub_boot_installer",
  mod_hub_disarm_boot_installer: "mod_hub_disarm_boot_installer",
  mod_hub_foreign_units: "mod_hub_foreign_units",
  mod_hub_list_assets: "mod_hub_list_assets",
  mod_hub_asset_file_path: "mod_hub_asset_file_path",
  mod_hub_read_asset: "mod_hub_read_asset",
  mod_hub_read_model: "mod_hub_read_model",
  mod_hub_classify_path: "mod_hub_classify_path",
  mod_hub_pick_source: "mod_hub_pick_source",
  mod_hub_install: "mod_hub_install",
  // Custom import (自定义导入安装): the single-file picker, the step-2 probe
  // and the staging/install action behind the wizard — see
  // views/resources/ImportWizard.tsx + useImportWizard.ts.
  mod_hub_pick_custom_file: "mod_hub_pick_custom_file",
  mod_hub_probe_custom_import: "mod_hub_probe_custom_import",
  mod_hub_import_custom: "mod_hub_import_custom",
  mod_hub_set_unit_enabled: "mod_hub_set_unit_enabled",
  mod_hub_uninstall_unit: "mod_hub_uninstall_unit",
  mod_hub_clean_unit_junk: "mod_hub_clean_unit_junk",
  mod_hub_uninstall_modstation_unit: "mod_hub_uninstall_modstation_unit",
  mod_hub_stale_versions: "mod_hub_stale_versions",
  mod_hub_tree_version: "mod_hub_tree_version",
  mod_hub_version_baseline: "mod_hub_version_baseline",
  mod_hub_set_version_baseline: "mod_hub_set_version_baseline",
  mod_hub_pnf_loader_status: "mod_hub_pnf_loader_status",
  mod_hub_loader_health: "mod_hub_loader_health",
  mod_hub_restore_pnf_loader_marker: "mod_hub_restore_pnf_loader_marker",
  mod_hub_migrate_stale_bin: "mod_hub_migrate_stale_bin",
  mod_hub_migration_plan: "mod_hub_migration_plan",
  mod_hub_migration_execute: "mod_hub_migration_execute",
  mod_hub_purge_reinstall: "mod_hub_purge_reinstall",
  mod_hub_purge_backups: "mod_hub_purge_backups",
  mod_hub_purge_backup_delete: "mod_hub_purge_backup_delete",
  mod_hub_purge_backup_dismiss: "mod_hub_purge_backup_dismiss",
  mod_hub_purge_backup_restore: "mod_hub_purge_backup_restore",
  mod_hub_purge_backup_resume: "mod_hub_purge_backup_resume",
  mod_hub_safe_mode: "mod_hub_safe_mode",
  mod_hub_set_safe_mode: "mod_hub_set_safe_mode",
  mod_hub_reconcile: "mod_hub_reconcile",
  mod_tags: "mod_tags",
  mod_catalog_refresh: "mod_catalog_refresh",
  mod_catalog_install: "mod_catalog_install",
  mod_catalog_preview_files: "mod_catalog_preview_files",
  // Catalog PAYLOAD previews: stage an entry's packages into a per-entry
  // cache dir (mod-preview/<id>/merged), then list/read assets from it with
  // the SAME classification and payloads the installed/layer panes use.
  mod_catalog_stage_assets: "mod_catalog_stage_assets",
  mod_catalog_list_assets: "mod_catalog_list_assets",
  mod_catalog_read_asset: "mod_catalog_read_asset",
  mod_hub_reveal_path: "mod_hub_reveal_path",
  mod_catalog_uninstall: "mod_catalog_uninstall",
  mod_hub_records: "mod_hub_records",
  // Layered resource packs (美化定制分层): the ordered stack, its
  // persistence/toggle commands, the render pass and the per-path
  // winner map the render report reads. See api/modules/modhub.ts.
  mod_hub_layer_stack: "mod_hub_layer_stack",
  mod_hub_layer_set_order: "mod_hub_layer_set_order",
  mod_hub_layer_set_enabled: "mod_hub_layer_set_enabled",
  mod_hub_layer_render: "mod_hub_layer_render",
  mod_hub_layer_paths: "mod_hub_layer_paths",
  // A layer's preview payload straight from its store (managed layers keep
  // the authoritative copy under <data>/mods/layers/<pack>/<version>/files) —
  // the detail pane previews a layer whether or not it has been rendered.
  mod_hub_layer_list_assets: "mod_hub_layer_list_assets",
  mod_hub_layer_read_asset: "mod_hub_layer_read_asset",
  mod_hub_layer_asset_file_path: "mod_hub_layer_asset_file_path",

  wallpaper_list: "wallpaper_list",
  wallpaper_import: "wallpaper_import",
  wallpaper_import_bytes: "wallpaper_import_bytes",
  wallpaper_remove: "wallpaper_remove",
  stamp_list: "stamp_list",
  get_supporter_avatars: "get_supporter_avatars",
  get_sponsor_list: "get_sponsor_list",
  stamp_import_bytes: "stamp_import_bytes",
  stamp_reset: "stamp_reset",
  installer_language: "installer_language",
  // ── Mobile replay import (Rust handler in commands/pairing/store.rs;
  //    the web transport mocks it for browser dev). The PIN-pairing
  //    command family was retired on 2026-11-13. ──
  import_replay_file: "import_replay_file",
  // ── Gateway push (account-routed live battles — see
  //    docs/en/designs/gateway-push.md §9, Rust handlers in
  //    commands/gateway_push/): route-entry config, health/session
  //    exchange, the desktop publish socket and the phone subscribe
  //    socket, plus the self-host wizard's probe/step surface. ──
  gateway_get_config: "gateway_get_config",
  gateway_set_config: "gateway_set_config",
  gateway_get_health: "gateway_get_health",
  gateway_open_session: "gateway_open_session",
  gateway_publish_start: "gateway_publish_start",
  gateway_publish_status: "gateway_publish_status",
  gateway_publish_stop: "gateway_publish_stop",
  gateway_subscribe_start: "gateway_subscribe_start",
  gateway_subscribe_stop: "gateway_subscribe_stop",
  gateway_selfhost_probe: "gateway_selfhost_probe",
  gateway_selfhost_step: "gateway_selfhost_step",
  // ── Replay share (录像共享计划) — commands/contribution/ (see
  //    CONTRACT-replay-share.md §9): local identity/consent state, the
  //    wanted-ruleset cache, the wizard planner and the single-flight
  //    upload pipeline. ──
  contribution_state: "contribution_state",
  contribution_set_identity: "contribution_set_identity",
  contribution_save_consent: "contribution_save_consent",
  contribution_fetch_wanted: "contribution_fetch_wanted",
  contribution_sync_mine: "contribution_sync_mine",
  contribution_plan: "contribution_plan",
  contribution_start: "contribution_start",
  contribution_cancel: "contribution_cancel",
  contribution_queue: "contribution_queue",
  // ── Match-summary sharing consent (对局信息共享) — the versioned
  //    onboarding item's local consent state: the current state and the
  //    versioned accept / revoke write (typed in api/modules/matchSharing.ts
  //    and mirrored in the browser mock, transport/webMock.ts).
  match_sharing_get: "match_sharing_get",
  match_sharing_set_consent: "match_sharing_set_consent",
  // The uploader's wake-up (commands/match_summary.rs): a consent
  // change nudges the background poller so a grant scans (and a revoke
  // clears the pending queue) without waiting a full tick. Argument-less;
  // the webui has no surface that calls it today — the Rust consent
  // command wakes the poller itself — so it is pinned for parity only.
  match_summary_nudge: "match_summary_nudge",
  // ── Decision-AI experiment commands (G4; the webui surface starts with
  //    the fire-suggestion layer — the rest serve scripts/tests for now). ──
  decision_fire_suggestions: "decision_fire_suggestions",
  // E18 · G6 step 3: movement advice + the E17 score timeline in one call.
  decision_debug_report: "decision_debug_report",
  decision_static_report: "decision_static_report",
  decision_ai_status: "decision_ai_status",
  decision_ai_suggest: "decision_ai_suggest",
  // Decisions model-pack inventory + clear (settings → resources page).
  decisions_pack_status: "decisions_pack_status",
  clear_decisions_pack: "clear_decisions_pack",
  // AI model channel (commands/ai_pack.rs): signed Hugging Face manifest
  // check + per-file install into the decisions pack.
  ai_pack_status: "ai_pack_status",
  ai_pack_check: "ai_pack_check",
  ai_pack_download: "ai_pack_download",
  ai_pack_cancel: "ai_pack_cancel",
  decision_scale_calibration: "decision_scale_calibration",
  decision_tick_state: "decision_tick_state",
  replay_visibility_probe: "replay_visibility_probe",
  read_replay_smoke_screens: "read_replay_smoke_screens",
  // E27 squadron-state streams — the plane-follow card's HP/boost/
  // consumable/death timelines.
  read_replay_squadron_states: "read_replay_squadron_states",
  // E11 minimap vision-info stream — the server's explicit spot/unspot
  // timeline behind the replay view's 点亮 badge.
  read_replay_vision_events: "read_replay_vision_events",
  // ── Player markers (玩家标记) — commands/markers/: the LOCAL, user-
  //    built colored marker list (red / yellow / purple). No login, no
  //    sync, no upload. ──
  markers_list: "markers_list",
  markers_add: "markers_add",
  markers_remove: "markers_remove",
  markers_import: "markers_import",
  // ApeRadar (海猴雷达) watch-list migration — the import wizard's
  // source: default-location scan, explicit-file read, native picker.
  aperadar_watchlist_scan: "aperadar_watchlist_scan",
  aperadar_watchlist_read: "aperadar_watchlist_read",
  aperadar_watchlist_pick: "aperadar_watchlist_pick",
  // Cloud ban-list matches (云端封禁名单, CN-only yuyuko service): the
  // battle-roster background check, the settings list/details, the local
  // dismiss/undo and the feature toggle.
  cloud_ban_check: "cloud_ban_check",
  cloud_ban_list: "cloud_ban_list",
  cloud_ban_dismiss: "cloud_ban_dismiss",
  cloud_ban_get_config: "cloud_ban_get_config",
  cloud_ban_set_config: "cloud_ban_set_config",
  // ── Account online probes (账号列表「疑似在线」标记) — commands/
  //    account_online.rs: one batched WG account/info + CN vortex poll
  //    over the bound accounts. Read-only; the store owns the pacing. ──
  account_online_check: "account_online_check",
} as const;

export type RpcCommand = (typeof RPC)[keyof typeof RPC];
