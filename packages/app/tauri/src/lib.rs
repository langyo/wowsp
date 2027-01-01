//! WoWSP Tauri shell bootstrap.
//!
//! The shell owns no business logic of its own — every capability the webui
//! needs is exposed as a `#[tauri::command]` in `commands/`, and the webui
//! reaches it through its transport layer (see
//! `packages/webui/src/transport/`). This mirrors the shittim-chest pattern:
//! Rust holds the privileged operations (registry reads, screen capture, file
//! polling), the webview holds presentation.
//!
//! The bootstrap lives in a lib (not the bin) so the desktop binary
//! (`src/main.rs`) and the Android entry point (`#[tauri::mobile_entry_point]`,
//! which requires a cdylib/staticlib) share one code path — the standard
//! Tauri v2 mobile layout.
//!
//! Lifecycle: a `malkuth::DrainController` coordinates graceful shutdown.
//! Ctrl-C (via `malkuth::SignalExitSource`) and the main window's close
//! button both begin a graceful drain, so background tasks (arena watcher,
//! overlay capture) get a chance to wind down before the process exits.

// Desktop-only helpers (overlay capture stack, registry scans, pickers,
// portable-mode marker, …) compile on mobile as intentionally-dead code —
// their call sites are cfg-gated. Keep the mobile check output honest but
// quiet; the desktop build still enforces dead_code.
#![cfg_attr(mobile, allow(dead_code))]

mod atomic_file;
mod commands;
/// The replay-clip export directory (`export-config.toml`): the persistent
/// destination folder the export modal writes into without a per-file dialog.
mod export_config;
mod logging;
mod os_prefs;
mod paths;
// Installer-shipped resource-pack publication (see the module docs).
mod resource_pack;
mod settings_store;
#[cfg(feature = "test-harness")]
mod test_harness;
mod time_fmt;
/// WebView2 browser-argument policy: static args are gone; the conditional
/// GPU switch rides an env var set before any webview exists (module docs).
mod webview_args;

use tauri::Manager;
#[cfg(desktop)]
use tauri::WindowEvent;

/// Error strings every desktop-only command returns on mobile. The frontend
/// transport surfaces command errors as rejected promises; the mobile UI
/// phases key off these markers to swap in platform-native flows instead.
pub mod mobile_unsupported {
    /// Overlay / game-capture surface (no second window, no game window on a
    /// phone).
    pub const OVERLAY: &str = "overlay is not supported on mobile";
    /// Native file/folder pickers (rfd has no Android backend).
    pub const PICKER: &str = "native file picker is not supported on mobile";
    /// Image clipboard write (arboard has no Android backend; the phone app's
    /// share flow falls back to the webview clipboard API or a save dialog).
    pub const CLIPBOARD_IMAGE: &str = "image clipboard is not supported on mobile";
    /// File clipboard write (the saved replay clip's paste-into-chat
    /// hand-off is a Windows shell convention; a phone never even reaches
    /// the native save that would produce the file).
    pub const CLIPBOARD_FILE: &str = "file clipboard is not supported on mobile";
}

/// App bootstrap shared by the desktop bin and the Android entry point.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Initialize structured logging with a compact, readable format:
    //   wowsp 00:05:32 INFO module_name  message
    // RUST_LOG overrides the default level. The target (module path) is
    // shown so you can tell wowsp's own logs apart from Tauri/reqwest/etc.
    // On desktop this also attaches the daily-rolling UTF-8 file sink the
    // settings' 问题反馈 section ships (see src/logging.rs).
    logging::init();

    // Conditional WebView2 arguments (webview_args): composes
    // WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS once — the high-performance GPU
    // switch on switchable-graphics machines, and the manual-proxy mirror
    // (Settings → Network manual mode) — BEFORE any webview, and therefore
    // any WebView2 environment, exists. Must stay this early; see
    // webview_args.rs for the 156 frozen-animations incident and the
    // accepted degradations.
    webview_args::apply_webview_args();
    // Dev-only: the docs screenshot rig drives a headless CDP session instead
    // of PrintWindow-capturing the native window, so it can pin the viewport
    // and DPR explicitly and never touch (or be polluted by) the window
    // surface. `WOWSP_CDP_PORT` opts in; release builds never see this code.
    #[cfg(feature = "test-harness")]
    webview_args::enable_cdp_port();

    // Elevated hardware-snapshot helper (commands::hardware_info): when the
    // feedback export needs administrator-only rows, the app relaunches
    // ITSELF with the `runas` verb plus `--wowsp-collect-hardware <json>`.
    // The interception MUST run before the single-instance plugin below —
    // the helper is the same exe, and the guard would otherwise refocus the
    // main instance and exit this child before it collects anything.
    if let Some(out_path) = commands::hardware_info::elevated_request_from_args() {
        let code = commands::hardware_info::run_elevated_child(&out_path);
        std::process::exit(code);
    }

    // Android AND iOS swap reqwest onto rustls (see the manifest's android
    // and ios target tables): `rustls-no-provider` compiles no default
    // crypto provider, so install ring as the process default before any
    // HTTPS client is built. Desktop keeps native-tls (SChannel) and never
    // runs this. The gateway's wss client installs the same provider lazily
    // (commands/gateway/ws.rs), so both phone targets converge on ring.
    //
    // ORDER IS LOAD-BEARING on both phone targets: this block sits in the
    // shared `run()` body, ABOVE `tauri::Builder::default()`, and the
    // mobile_entry_point macro's `_start_app()` calls that whole body — so
    // it runs before any plugin setup or command can build a client.
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        // install_default returns the previously-installed provider (if any)
        // — it carries no Display, so log the plain fact.
        if rustls::crypto::ring::default_provider()
            .install_default()
            .is_err()
        {
            tracing::warn!("rustls ring provider already installed");
        }
    }

    // ── Graceful-shutdown coordinator (malkuth) ──────────────────────────
    //
    // Same usage as shittim-chest: a DrainController fans out a single drain
    // signal to every background task. Ctrl-C arrives through malkuth's
    // SignalExitSource; the window close button triggers drain from the
    // WindowEvent handler below.
    let drain = malkuth::DrainController::new();
    {
        let drain_for_signals = drain.clone();
        // SignalExitSource is Unix-only in full (SIGHUP/SIGQUIT), but ships a
        // Ctrl-C fallback on Windows. Run it on a side thread so it never
        // blocks the Tauri event loop.
        std::thread::Builder::new()
            .name("wowsp-signals".into())
            .spawn(move || {
                use malkuth::ExitSource;
                let rt = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(e) => {
                        tracing::warn!(error = %e, "failed to build signal runtime; Ctrl-C will use default handler");
                        return;
                    }
                };
                rt.block_on(malkuth::signals::SignalExitSource.wait(drain_for_signals));
            })
            .expect("spawn signal thread");
    }

    // Corner preference last pushed to DWM for the main window (true =
    // system default / rounded): the window starts windowed, i.e. rounded.
    // Lets the resize handler below skip redundant DWM calls during the
    // per-frame Resized storm of an interactive drag.
    #[cfg(target_os = "windows")]
    let corner_rounded = std::sync::atomic::AtomicBool::new(true);

    let builder = tauri::Builder::default();
    // Single-instance guard: the plugin must be registered first so a
    // duplicate exits during plugin init, before any other plugin or setup
    // work runs (desktop only — mobile platforms have no such concept).
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        commands::tray_panel::hide_panel(app);
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }));
    // hikari-host (window state): the main window's geometry memory — remember
    // where the player left it, restore validated against the desktop this
    // launch greets (a gone monitor or a closed off-screen window relocates
    // fully visible; 800×600 floor, combined-desktop ceiling). This shell's
    // local window_state module (retired by this migration) was the in-app
    // copy the 0.5.0 crate generalized; the plugin restores in its
    // window-ready hook (before this shell's setup), records through the
    // event forward in on_window_event below, and flushes on every deliberate
    // exit path through its own RunEvent::Exit hook. Desktop only: the path
    // resolve needs no app handle there, and mobile has no window positioning.
    // A failed path resolve logs and skips the feature for the session — a
    // read-only data dir must not take the app down with it.
    #[cfg(desktop)]
    let builder = match paths::data_dir() {
        Ok(dir) => builder.plugin(hikari_host::window_state::tauri_shell::init(
            hikari_host::window_state::tauri_shell::WindowStateConfig::new(
                dir.join("window-state.json"),
            ),
        )),
        Err(err) => {
            tracing::warn!(error = %err, "window-state persistence unavailable this session");
            builder
        },
    };
    builder
        // Default-browser hand-off for http(s) URLs (open_external) —
        // mobile-supported, replaces the Windows-only ShellExecuteW path.
        .plugin(tauri_plugin_opener::init())
        // hikari-host: the shared close-request ack / force-close watchdog this
        // shell used to carry as its own local module (retired by this
        // migration). The plugin owns the `plugin:hikari-host|ack_close` IPC
        // command; the
        // window-event handler below forwards close requests into its helper.
        // The force-exit hook is WoWSP's OWN graceful drain — playtime flush +
        // malkuth drain — exactly like the close dialog's Quit path.
        .plugin(hikari_host::tauri_shell::init_with(
            hikari_host::tauri_shell::CloseGuardConfig::new()
                .with_force_exit(crate::commands::graceful_exit),
        ))
        // Clipboard reads (the manual-locate picker's paste-image button
        // rides `navigator.clipboard.read()`) otherwise fall into WebView2's
        // default permission flow: the Edge "let this site see your
        // clipboard?" flyout pops up AND the very first read rejects, which
        // the picker surfaces as a load-failed toast — an awkward one-two
        // for a paste the user just deliberately clicked. Clipboard READ is
        // the only permission the webui ever requests and it only ever
        // fires from that button, so grant it up front on every window
        // (config-declared main/tray included); anything else keeps the
        // platform's default flow.
        .on_permission_request(|_webview, kind| match kind {
            tauri::webview::PermissionKind::ClipboardRead => {
                tauri::webview::PermissionResponse::Allow
            },
            _ => tauri::webview::PermissionResponse::Default,
        })
        // Remote ship portraits ride the proxy-aware, disk-cached `media`
        // scheme instead of the webview hitting the WG CDN directly (see
        // commands::media + webui utils/media.ts).
        .register_asynchronous_uri_scheme_protocol("media", commands::media::handler)
        .manage(drain)
        .on_window_event(move |window, event| {
            // Close button → minimize to tray (the tray panel's "Quit" is the
            // real exit). The arena watcher / overlay capture wind down on the
            // real drain triggered by that quit. Desktop only: mobile has no
            // tray, so the system back gesture simply closes the app.
            #[cfg(desktop)]
            {
                // Window-geometry memory (main window only; every other
                // label is a no-op inside): move/resize events feed the
                // debounced tracker, a close request flushes it.
                hikari_host::window_state::tauri_shell::handle_window_event(
                    window.app_handle(),
                    window,
                    event,
                );
                // The tray panel hides — never closes — on blur and on
                // programmatic close requests: it is a persistent popup
                // anchored to the tray icon, and destroying it would give
                // every toggle the first-show webview load cost back. The
                // stamped hide (tray_panel::hide_panel) is what lets a tray
                // click right after the blur read as the toggle-OFF half.
                if window.label() == commands::tray_panel::TRAY_PANEL_LABEL {
                    match event {
                        WindowEvent::Focused(false) => {
                            commands::tray_panel::hide_panel(window.app_handle());
                        },
                        WindowEvent::CloseRequested { api, .. } => {
                            api.prevent_close();
                            commands::tray_panel::hide_panel(window.app_handle());
                        },
                        _ => {},
                    }
                    return;
                }
                if let WindowEvent::CloseRequested { .. } = event {
                    // Only the main window routes to the quit-confirm dialog.
                    // Tauri raises CloseRequested for programmatic close() too
                    // (same path as a user-initiated close), so without this
                    // label check the overlay teardown that runs a few seconds
                    // after startup (realm resolved → destroy + recreate) would
                    // pop the quit dialog in the main webview.
                    if window.label() != "main" {
                        return;
                    }
                    // hikari-host arms the force-close watchdog BEFORE emitting
                    // its close-request event, prevents the default close and
                    // emits it; the webview acks
                    // `plugin:hikari-host|ack_close` as its listener's FIRST
                    // action, which stands the watchdog down. An unanswered
                    // request (dead/hung renderer) trips the force-exit hook —
                    // WoWSP's graceful drain, passed at plugin registration.
                    hikari_host::tauri_shell::handle_close_requested(
                        window.app_handle(),
                        window,
                        event,
                    );
                }
            }
            // Maximized borderless windows keep DWM's rounded corners on
            // Windows 11 (DWM only squares them for windows with a real
            // caption), leaving a notch in each corner of the maximized
            // frame. Only the main window is a resizable frameless surface —
            // the overlay pins DONOTROUND for good in overlay/window.rs.
            #[cfg(target_os = "windows")]
            {
                if let WindowEvent::Resized(_) = event {
                    if window.label() == "main" {
                        sync_window_corner_rounding(window, &corner_rounded);
                    }
                }
            }
            // On mobile both blocks above compile out; touch the params so the
            // closure stays warning-free.
            #[cfg(mobile)]
            {
                let _ = (window, event);
            }
        })
        .setup(|app| {
            // Path resolution needs the Tauri PathResolver on Android (see
            // paths.rs); capture the AppHandle globally before anything asks
            // for a data/cache dir.
            paths::init(app.handle().clone());

            // Restore the replay-export folder's write grant (see
            // export_config::grant_persisted_dir: the folder is the app's
            // Downloads default or a native-picker choice, never an IPC-set
            // path — so this is consent restoration, not a new grant path).
            match export_config::grant_persisted_dir() {
                Ok(dir) => tracing::debug!(dir = %dir, "export folder grant restored"),
                Err(err) => {
                    tracing::warn!(error = %err, "export folder grant restore failed")
                }
            }

            // ── Installer-shipped resource-pack publication (desktop) ─────
            //
            // The shun-built installer delivers the model/dog-tag pack as
            // plain payload files inside the install directory; publish
            // them into the cache root BEFORE the window opens (pack-aware
            // views would otherwise race a background relocation and
            // re-download). Runs after the single-instance plugin has
            // registered, so a near-simultaneous duplicate launch exits
            // before reaching this. First launch after a full install pays
            // the copy; lite installs and every later launch no-op on one
            // metadata probe. A failure logs and retries next launch — the
            // pack staying beside the executable is never a broken state.
            #[cfg(desktop)]
            if let Err(err) = resource_pack::relocate_shipped() {
                tracing::warn!(error = %err, "shipped resource-pack publication failed (retries next launch)");
            }

            // The in-game plugin's telemetry poller (commands/ingame_plugin):
            // broadcasts wowsp://ingame-telemetry to both surfaces — the
            // authoritative sink/order source when the roster mode is
            // "plugin" (see docs/en/designs/ingame-stats-plugin.md).
            commands::ingame_plugin::spawn_telemetry_poller(app.handle().clone());
            // The probe-strand watchdog (mod_hub/stale_migration): a client
            // update rotates bin/<build> and strands the in-game probe in the
            // old tree — on Lesta every live-roster surface dies silently with
            // it. Reinstalls the probe into the build the client now loads
            // whenever it is missing there but stranded in an older one, with
            // the game closed and outside safe mode.
            commands::mod_hub::spawn_probe_repair_watcher();
            // The live chat-translation source (commands/chat_translate/live):
            // tails the running client's in-progress temp replay and broadcasts
            // the chat overlay panel's wowsp://chat-translate snapshots.
            commands::chat_translate::spawn_live_chat_source(app.handle().clone());
            // The live win-probability state source (commands/live_winprob):
            // tails the in-progress replay container once per growth step and
            // broadcasts the compact per-side battle state on
            // wowsp://winprob-state to every window that renders the estimate.
            // Spawned ONCE here and idle by default: the loop reads its
            // session switch (live_winprob_set_enabled, default OFF) inside
            // the loop, so nothing is statted, decoded or broadcast until
            // the webui opts in — and enabling never spawns a second loop.
            commands::live_winprob::spawn(app.handle().clone());
            // Opt-in post-battle summaries: one consent-gated 45 s poller, never
            // started per window and idle when no current consent is recorded.
            commands::match_summary::spawn();
            // The session hub's process poller (commands/session): the
            // Rust-side source of truth for "what is running / who is
            // playing", broadcast to every window as wowsp://session-changed.
            // Desktop only — mobile has no tray panel, no game process and
            // no arena watcher to feed it.
            #[cfg(desktop)]
            if let Err(err) = commands::session::spawn_session_poller(app.handle().clone()) {
                tracing::error!(
                    %err,
                    "session process poller did not start; live session state stays offline",
                );
            }
            // The game-crash watchdog (commands/game_crash): tracks every
            // client pid and, when one vanishes with Windows crash evidence
            // (Event Log / WER / LocalDumps), persists a record and
            // broadcasts wowsp://game-crash for the safe-mode + restart
            // prompt. Detection only — it never launches or kills the
            // client; restart is an explicit user-invoked command.
            #[cfg(windows)]
            if let Err(err) = commands::game_crash::spawn_crash_watchdog(app.handle().clone()) {
                tracing::error!(
                    %err,
                    "game-crash watchdog did not start; crashes stay undetected",
                );
            }
            // The screen-scheme registry poller (commands/overlay/
            // screen_schemes): remembers every monitor layout the machine
            // has been seen under so the anchor calibration keeps one
            // geometry per layout. Independent of the overlay Tab watcher —
            // it must run even when the game is closed. Windows only (the
            // fingerprint is empty elsewhere; there is nothing to remember).
            #[cfg(windows)]
            commands::overlay::spawn_screen_scheme_poller(app.handle().clone());
            {
                let (data_dir, cache_dir) = (paths::data_dir(), paths::cache_dir());
                tracing::debug!(?data_dir, ?cache_dir, "writable roots resolved");
            }
            // The one-shot update-handoff marker: consumed (and logged)
            // whether or not the handed-off update landed, so the support
            // log answers "did the auto-update install?" on the very next
            // line after startup.
            #[cfg(windows)]
            commands::update::reconcile_pending_marker();
            // One line of network truth for the support bundles: every CN
            // stats complaint of the "rosters spin forever" class ends up
            // being either a degraded vortex or a system proxy black-holing
            // wowsgame.cn, and this log is what tells the two apart. The
            // proxy URL itself never lands here — manual proxies may embed
            // credentials, so only its presence is recorded.
            {
                let config = commands::network::load_config();
                tracing::info!(
                    mode = ?config.mode,
                    proxy_active = commands::network::effective_proxy(&config).is_some(),
                    "network config loaded"
                );
            }

            // The frontend loads 3D models through the asset protocol from
            // the model-pack cache (paths.rs conventions: %LOCALAPPDATA%\WoWSP
            // for local installs, <exe_dir>/data/cache for portable). The
            // static scope in tauri.conf.json only covers the local layout,
            // so allow the resolved cache dir here too — otherwise portable
            // installs render every convertFileSrc URL as a scope denial
            // and the holographic map silently loses all its models.
            match paths::cache_dir() {
                Ok(dir) => {
                    if let Err(e) = app.asset_protocol_scope().allow_directory(&dir, true) {
                        tracing::warn!(error = %e, ?dir, "asset scope: allow cache dir failed");
                    }
                },
                Err(e) => tracing::warn!(error = %e, "asset scope: cache dir unresolved"),
            }
            // Same deal for the custom wallpaper library (<data_dir>/wallpapers
            // — Roaming AppData locally, exe-relative in portable mode): the
            // static scope only covers the local layout, so allow the resolved
            // dir here or portable installs can't render imported backgrounds.
            match paths::data_dir().map(|d| d.join("wallpapers")) {
                Ok(dir) => {
                    if let Err(e) = app.asset_protocol_scope().allow_directory(&dir, true) {
                        tracing::warn!(error = %e, ?dir, "asset scope: allow wallpapers dir failed");
                    }
                },
                Err(e) => tracing::warn!(error = %e, "asset scope: data dir unresolved"),
            }
            // …and for the custom seal library (<data_dir>/stamps): the static
            // scope never covered it, so every custom stamp image rendered as
            // a scope denial — the kind-keyed pictures the seal customizer
            // imports must resolve through convertFileSrc like wallpapers do.
            match paths::data_dir().map(|d| d.join("stamps")) {
                Ok(dir) => {
                    if let Err(e) = app.asset_protocol_scope().allow_directory(&dir, true) {
                        tracing::warn!(error = %e, ?dir, "asset scope: allow stamps dir failed");
                    }
                },
                Err(e) => tracing::warn!(error = %e, "asset scope: data dir unresolved"),
            }
            // Seed OS preferences (locale + color scheme) into the webview
            // BEFORE any page JS runs, so the first paint matches the OS theme.
            let prefs = os_prefs::detect();
            let js = os_prefs::initialization_script(&prefs);
            if let Some(w) = app.handle().webview_windows().values().next() {
                // ── Taskbar + program icon (desktop) ─────────────────────
                // Set the window icon FIRST, before eval/center — both of
                // those may trigger a paint, and we want the correct icon
                // visible from the very first frame.
                //
                // The .ico embedded at build time (resource 32512) carries
                // all 7 standard sizes, but Windows caches by exe path;
                // in dev mode repeated rebuilds produce a stale low-res
                // entry.  `set_icon` at runtime overrides the live HICON
                // with a freshly‑decoded 256×256 image (ICON_BIG for
                // Alt-Tab / title bar, ICON_SMALL for the taskbar).
                // Runs in both dev & release (harmless no-op in release).
                // Requires tauri's image-png feature, which rides the
                // desktop-only target table — mobile skips the icon dance.
                #[cfg(desktop)]
                {
                    let icon_path = app
                        .path()
                        .resource_dir()
                        .ok()
                        .map(|d| d.join("icons/128x128@2x.png"))
                        .filter(|p| p.exists());
                    let dev_path = std::env::current_dir()
                        .map(|d| d.join("icons/128x128@2x.png"))
                        .ok()
                        .filter(|p| p.exists());
                    if let Some(p) = icon_path.as_ref().or(dev_path.as_ref()) {
                        if let Ok(img) = tauri::image::Image::from_path(p) {
                            if let Err(e) = w.set_icon(img) {
                                tracing::warn!(error = %e, "runtime set_icon failed");
                            }
                        }
                    }
                }

                let _ = w.eval(&js);
            }

            // ── Main-window geometry memory (desktop) ─────────────────
            //
            // The config's `center: true` is the universal pre-restore
            // default: it positions the still-hidden window at creation,
            // and the hikari-host window-state plugin's window-ready hook —
            // which runs BEFORE this setup (plugins initialize before the
            // event loop creates the config-declared windows) — overrides
            // it with the remembered geometry whenever a valid state file
            // exists. First launch and a corrupt/legacy file both surface
            // the centered default; only then lift the config's
            // `visible: false` so the window never paints at one spot and
            // jumps to the other.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
            }

            // ── Dev-only test control server ──────────────────────────────
            // When built with `--features test-harness`, spawn a localhost
            // HTTP server that external Python scripts use to drive eval_js +
            // capture_main_window for visual regression testing. The entire
            // module is feature-gated and is NEVER compiled into release
            // builds (cargo tauri build does not pass the feature).
            #[cfg(feature = "test-harness")]
            {
                let app_handle = app.handle().clone();
                std::thread::Builder::new()
                    .name("wowsp-test-harness".into())
                    .spawn(move || test_harness::run(app_handle))
                    .expect("spawn test-harness thread");
            }

            // ── System tray (desktop) ────────────────────────────────────
            // The hikari-rendered tray panel (commands/tray_panel.rs) IS the
            // tray menu: ANY click (left or right — right is the habitual
            // "open tray menu" button on Windows) toggles it, and the panel
            // carries the old menu's actions (show / hide / quit, quit with
            // the graceful drain). No native menu is attached: one can't
            // have the native popup AND a custom panel on the same button,
            // and a mixed left/right split read as "half of it is still the
            // old UI" (user-reported). Escape hatch if the panel webview
            // ever fails to create: double-click still restores the main
            // window, and its close dialog offers quit. The close button
            // (above) triggers that frontend confirm dialog.
            #[cfg(desktop)]
            {
                let is_zh = prefs.locale.starts_with("zh");
                let tooltip = if is_zh {
                    "WoWSP — 战舰世界战况面板"
                } else {
                    "WoWSP — World of WarShip Panel"
                };

                // ── Tray icon (small, for notification area) ──────────
                // Windows tray icons are tiny: 16×16 at 100% DPI, 20×20 at
                // 125%, 24×24 at 150%, 32×32 at 200%. Using the default window
                // icon (256×256) forces a brutal downscale → blur. Provide a
                // purpose-sized tray source, compiled in and PNG-decoded up
                // front — never read from CWD-relative paths that don't exist
                // when installed.
                let tray_icon = tauri::image::Image::from_bytes(include_bytes!(
                    "../icons/32x32.png"
                ))
                .expect("embedded tray icon decodes");

                let _tray = tauri::tray::TrayIconBuilder::new()
                    .icon(tray_icon)
                    .tooltip(tooltip)
                    .on_tray_icon_event(|tray, event| {
                        use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
                        match event {
                            // Left OR right click → the hikari tray panel
                            // (session status + actions), anchored to the
                            // icon.
                            TrayIconEvent::Click {
                                button: MouseButton::Left | MouseButton::Right,
                                button_state: MouseButtonState::Up,
                                position,
                                rect,
                                ..
                            } => commands::tray_panel::toggle_from_tray(
                                tray.app_handle(),
                                &position,
                                &rect,
                            ),
                            // Double click keeps its legacy meaning: restore
                            // the main window. The panel (which the first
                            // click of the pair may have opened) closes so
                            // the two surfaces never overlap.
                            TrayIconEvent::DoubleClick { .. } => {
                                let app = tray.app_handle();
                                commands::tray_panel::hide_panel(app);
                                if let Some(w) = app.get_webview_window("main") {
                                    let _ = w.show();
                                    let _ = w.unminimize();
                                    let _ = w.set_focus();
                                }
                            },
                            _ => {},
                        }
                    })
                    .build(app)?;
            }

            // Debug-only helper: open the tray panel at launch (anchored to
            // the primary work area's bottom-right) so manual/visual checks
            // don't need a real tray click. Deferred + retried: startup focus
            // churn (the main webview finishing its load) blur-hides an
            // instantly-shown panel, so the show is re-asserted for a few
            // seconds until it sticks — debug_show is a no-op while visible.
            #[cfg(all(debug_assertions, desktop))]
            if std::env::var("WOWSP_AUTOSTART_TRAY_PANEL").is_ok() {
                let handle = app.handle().clone();
                std::thread::Builder::new()
                    .name("wowsp-traypanel-autopen".into())
                    .spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(1200));
                        for _ in 0..8 {
                            let opened = handle.clone();
                            let _ = handle.run_on_main_thread(move || {
                                commands::tray_panel::debug_show(&opened);
                            });
                            std::thread::sleep(std::time::Duration::from_millis(700));
                        }
                    })
                    .expect("spawn tray panel autopen thread");
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_os_preferences,
            // Debug-build git identity stamp for the title bar's version
            // subtitle ("" in release builds).
            commands::get_build_identity,
            // Compile-time capabilities (AI feature + DirectML runtime
            // probe) — the portable build answers `aiInference: false`.
            commands::get_runtime_capabilities,
            paths::is_portable,
            // App-version one-time migrations (commands/app_migrations.rs):
            // the hifumi-ledger gate + the webui's delegated action reports.
            commands::app_migrations::app_migrations_pending,
            commands::app_migrations::app_migration_completed,
            commands::appdata::appdata_read,
            commands::appdata::appdata_write,
            commands::appdata::appdata_delete,
            commands::appdata::is_game_running,
            commands::appdata::get_game_process,
            commands::appdata::get_game_processes,
            // Session hub (commands/session.rs): snapshot + the main window's
            // active-account mirror push.
            commands::session::get_session_state,
            commands::session::sync_active_account,
            // Playtime ledger (游玩时间 view, commands/playtime.rs) —
            // cross-platform: mobile answers the fresh local ledger, and
            // the battle ledger scans the managed replays dir only.
            commands::playtime::playtime_overview,
            commands::playtime::playtime_battles,
            commands::playtime::playtime_battles_reset,
            commands::playtime::replay_player_candidates,
            // Local replay battle log (water-table 1d/7d/custom ranges,
            // commands/local_battles.rs) — decodes the BattleResults (0x22)
            // payload of the local replay corpus behind a persistent cache.
            commands::local_battles::read_local_battle_log,
            // Same ledger, scoped to ONE recorder ship across every mode —
            // the post-battle review's per-mode × per-ship history model
            // (asymmetric & other PvE modes have no upstream career bucket).
            commands::local_battles::read_local_ship_battles,
            // Replay-share contribution (录像共享计划, commands/contribution/)
            // — cross-platform: identity/consent/anon credentials, the
            // wanted-ruleset cache, the share planner and the single-flight
            // background pack+upload pipeline (progress on
            // wowsp://contribution-progress).
            commands::contribution::contribution_state,
            commands::contribution::contribution_set_identity,
            commands::contribution::contribution_save_consent,
            commands::contribution::contribution_fetch_wanted,
            commands::contribution::contribution_sync_mine,
            commands::contribution::contribution_plan,
            commands::contribution::contribution_start,
            commands::contribution::contribution_cancel,
            commands::contribution::contribution_queue,
            // The tray panel's action buttons (desktop only — the panel
            // window itself is tray-bound).
            #[cfg(desktop)]
            commands::tray_panel::tray_panel_action,
            commands::game_detect::detect_game_install,
            commands::game_detect::set_game_path,
            commands::game_detect::pick_game_folder,
            commands::game_detect::pick_replay_dir,
            // Game-crash watchdog (commands/game_crash.rs): crash records,
            // analysis, redacted report export, single-mod quarantine and
            // the user-invoked client restart. Registered on every target —
            // mobile answers empty lists / errors like is_game_running.
            commands::game_crash::game_crash_safeguard_enabled,
            commands::game_crash::game_crash_set_safeguard,
            commands::game_crash::game_crash_scan_recent,
            commands::game_crash::game_crash_list,
            commands::game_crash::game_crash_dismiss,
            commands::game_crash::game_crash_mark_viewed,
            commands::game_crash::game_crash_dismiss_all,
            commands::game_crash::game_crash_analyze,
            commands::game_crash::game_crash_export,
            commands::game_crash::game_crash_ignored_suspects,
            commands::game_crash::game_crash_ignore_suspect,
            commands::game_crash::game_crash_restore_suspect,
            commands::game_crash::game_crash_delete_entry,
            commands::game_crash::game_crash_quarantined_mods,
            commands::game_crash::game_crash_quarantine_mod,
            commands::game_crash::game_crash_restore_mod,
            commands::game_crash::game_crash_restart,
            // Pre-launch mod-conflict scan (commands/mod_integrity.rs).
            commands::mod_integrity::mod_integrity_scan,
            commands::res_mods::ribbon_skin_dir,
            commands::replay::read_replay_header,
            // Streaming SHA-256 of one replay file (commands/replay/hash.rs)
            // — the report sheet's short replay fingerprint.
            commands::replay::replay_content_hash,
            commands::replay::read_replay_positions,
            commands::replay::read_replay_smoke_screens,
            // E27 squadron-state streams (health / boost / consumables /
            // plane deaths) — the plane-follow card's data source.
            commands::replay::read_replay_squadron_states,
            // E11 minimap vision-info stream (the explicit spot/unspot
            // timeline) — the replay view's 点亮 badge.
            commands::replay::read_replay_vision_events,
            // Per-(map, scenario) cap layouts learned from local replays
            // (commands/replay/cap_layouts.rs) — the map-setup wizard's
            // "measured" layouts.
            commands::replay::get_map_cap_layouts,
            commands::replay::get_replay_cap_layout,
            commands::replay::read_live_replay_snapshot,
            commands::replay::live_temp_replay,
            commands::replay::list_replays,
            commands::replay::list_replays_meta,
            // Per-replay battle outcomes (win / loss / draw + how the
            // battle was decided) for the replay list, resolved behind the
            // persistent outcome cache under a per-call decode budget.
            commands::replay::resolve_replay_outcomes,
            commands::replay::pick_replay_files,
            commands::replay::replays_reveal,
            commands::arena_info::read_temp_arena_info,
            commands::arena_info::start_arena_watcher,
            commands::arena_info::stop_arena_watcher,
            // The live win-probability source's session switch
            // (commands/live_winprob.rs): the poll loop starts at setup and
            // stays idle until the webui switches it on.
            commands::live_winprob::live_winprob_set_enabled,
            commands::overlay::capture_game_window,
            // No overlay WINDOW on mobile at all — the whole feature assumes
            // a second always-on-top surface over a live game window.
            #[cfg(desktop)]
            commands::overlay::create_overlay_window,
            commands::overlay::destroy_overlay_window,
            commands::overlay::set_overlay_visible,
            // Diagnostics of the overlay WINDOW itself — no window, no
            // stand-in: these exist only where the desktop module does.
            #[cfg(desktop)]
            commands::overlay::report_overlay_paint,
            #[cfg(desktop)]
            commands::overlay::report_overlay_page_error,
            #[cfg(desktop)]
            commands::overlay::get_overlay_diag,
            commands::overlay::start_overlay_tab_watch,
            commands::overlay::stop_overlay_tab_watch,
            commands::overlay::start_manual_locate,
            commands::overlay::cancel_manual_locate,
            commands::overlay::set_manual_roster_rect,
            commands::overlay::clear_manual_roster_rect,
            // Desktop only (the main window's manual-locate picker layer
            // never renders on mobile, so no stand-in is mirrored).
            #[cfg(desktop)]
            commands::overlay::manual_locate_context,
            commands::overlay::manual_locate_context_for,
            commands::overlay::manual_locate_gallery,
            commands::overlay::start_calibration_locate,
            commands::overlay::overlay_calibration_list,
            commands::overlay::set_calibration_anchor,
            // Screen-scheme registry (设置 → 游戏内显示校准 的布局记忆): the
            // known monitor layouts with their calibrations, plus the
            // management delete. Cross-platform commands — the desktop
            // module answers the real registry, mobile mirrors the
            // unsupported marker like its overlay siblings.
            commands::overlay::overlay_screen_scheme_list,
            commands::overlay::overlay_screen_scheme_delete,
            commands::network::get_network_config,
            commands::network::network_probe,
            // GitHub mirror ladder (Settings → Network mirror list): the
            // display model + its reachability probe.
            commands::github_mirror::github_mirror_ladder,
            commands::github_mirror::github_mirror_probe,
            commands::installer::installer_language,
            commands::overlay_config::get_overlay_config,
            commands::overlay_config::set_overlay_config,
            // Chat translation (设置 → 聊天翻译): settings, the provider
            // connectivity probe and the settings page's end-to-end
            // try-translation probe. Cross-platform; the webui keeps the
            // section desktop-only on its own.
            commands::chat_translate::get_chat_translate_config,
            commands::chat_translate::set_chat_translate_config,
            commands::chat_translate::test_chat_translate_provider,
            commands::chat_translate::debug_translate_text,
            commands::game_config::get_game_config,
            commands::game_config::set_game_config,
            commands::game_config::add_replay_dir,
            commands::game_config::remove_replay_dir,
            commands::open_external::open_external,
            commands::network::set_network_config,
            // Player markers (设置-玩家标记): the LOCAL, user-built colored
            // marker list — no login, no sync, no upload. State-changing
            // commands gate on the main window like every settings write.
            commands::markers::markers_list,
            commands::markers::markers_add,
            commands::markers::markers_remove,
            commands::markers::markers_import,
            // ApeRadar (海猴雷达) watch-list migration: default-location
            // scan, manual-file read/pick (the wizard's source picker).
            commands::markers::aperadar_watchlist_scan,
            commands::markers::aperadar_watchlist_read,
            commands::markers::aperadar_watchlist_pick,
            // Cloud ban-list matches (云端封禁名单, CN-only, yuyuko community
            // service): the battle-roster background check, the settings
            // list/details and the local dismiss/undo. Read paths stay
            // open to every window; the writes are main-window gated.
            commands::markers::cloud_ban_check,
            commands::markers::cloud_ban_list,
            commands::markers::cloud_ban_dismiss,
            commands::markers::cloud_ban_get_config,
            commands::markers::cloud_ban_set_config,
            // Mobile replay import (all targets — the phone picks files;
            // the PIN-pairing command family was retired on 2026-11-13).
            commands::pairing::import_replay_file,
            // Gateway push (docs/en/designs/gateway-push.md): route-entry
            // config + health/session handshake run everywhere (the phone
            // settings carry the route entry too); the publisher and the
            // self-host wizard are desktop-only (the phone is a
            // subscriber, never a host).
            commands::gateway::gateway_get_config,
            commands::gateway::gateway_set_config,
            commands::gateway::gateway_get_health,
            commands::gateway::gateway_open_session,
            commands::gateway::gateway_subscribe_start,
            commands::gateway::gateway_subscribe_stop,
            #[cfg(desktop)]
            commands::gateway::gateway_publish_start,
            #[cfg(desktop)]
            commands::gateway::gateway_publish_status,
            #[cfg(desktop)]
            commands::gateway::gateway_publish_stop,
            #[cfg(desktop)]
            commands::gateway::gateway_selfhost_probe,
            #[cfg(desktop)]
            commands::gateway::gateway_selfhost_step,
            // Match-summary sharing consent (commands/match_sharing.rs):
            // the versioned opt-in record that gates the cache mesh below
            // (the later summary upload re-checks it too). Cross-platform:
            // appdata only.
            commands::match_sharing::match_sharing_get,
            commands::match_sharing::match_sharing_set_consent,
            commands::match_summary::match_summary_nudge,
            // Stats-cache mesh client (docs/en/designs/cache-mesh.md §6):
            // the 缓存服务器 pane's per-server probe + community-node
            // autodiscover. All targets — the phone's Rust commands run
            // the same transport hook the desktop rides.
            commands::stats_cache::stats_cache_probe,
            commands::stats_cache::stats_cache_autodiscover,
            commands::wg_api::lookup_player_stats,
            commands::wg_api::lookup_players_stats_batch,
            commands::wg_api::clear_roster_stats_cache,
            commands::wg_composition::lookup_players_composition,
            commands::wg_api::suggest_players,
            commands::wg_api::suggest_clans,
            commands::wg_api::lookup_clan_info,
            // Account-list online probes (账号列表「疑似在线」标记): the
            // batched WG account/info + CN vortex poll. Read-only, every
            // window; the frontend store paces the ~90s poll.
            commands::account_online::account_online_check,
            commands::encyclopedia::get_game_version,
            commands::encyclopedia::get_ship_encyclopedia,
            commands::ship_stats::lookup_player_ship_mode_stats,
            commands::ship_stats::lookup_player_ship_stats,
            commands::ship_stats::read_ship_stats_history,
            commands::ship_stats::snapshot_player_stats,
            commands::upstream_health::upstream_health,
            commands::gameparams::get_ship_gameparams,
    commands::gameparams::warm_ship_gameparams_cache,
            commands::gameparams::get_upgrade_prices,
            commands::game_maps::list_game_maps,
            commands::data_pack::data_pack_info,
            commands::data_pack::get_ship_kit,
            commands::data_pack::refresh_data_pack,
            commands::resources::resources_status,
            commands::resources::refresh_resources,
            commands::model_pack::ensure_res_pack,
            commands::model_pack::res_cache_root,
            commands::model_pack::res_report_bundled,
            commands::model_pack::get_res_status,
            commands::model_pack::check_res_update,
            commands::model_pack::res_verify_integrity,
            commands::model_pack::res_download,
            commands::model_pack::res_cancel,
            commands::model_pack::clear_res,
            commands::model_pack::aux_cache_overview,
            commands::model_pack::clear_aux_cache,
            commands::wallpaper::wallpaper_list,
            commands::wallpaper::wallpaper_import,
            commands::wallpaper::wallpaper_import_bytes,
            commands::wallpaper::wallpaper_remove,
            commands::stamps::stamp_list,
            commands::stamps::stamp_import_bytes,
            commands::stamps::stamp_reset,
            commands::supporters::get_supporter_avatars,
            commands::supporters::get_sponsor_list,
            commands::trends::get_player_trend,
            commands::trends::get_patches,
            commands::trends::get_community_ship_trend,
            commands::trends::get_ship_server_stats,
            commands::trends::get_expected_pr_table,
            // Screenshot capture grabs the desktop main window's surface —
            // the module is desktop-only, so is its command.
            #[cfg(desktop)]
            commands::screenshot::capture_main_window,
            commands::exports::pick_export_path,
            // The export modal's persistent destination folder: typed config
            // (src/export_config.rs) + the native folder picker that both
            // persists the choice and registers the directory grant.
            export_config::export_config_get,
            commands::exports::pick_export_dir,
            // Tactics plan-profile archives (commands/tactics_profile.rs):
            // the tactics page's save/share 档案 (profile.toml + plan JSONs).
            commands::tactics_profile::tactics_profile_save,
            commands::tactics_profile::tactics_profile_open,
            commands::exports::write_export_bytes,
            commands::exports::copy_image_to_clipboard,
            commands::exports::copy_file_to_clipboard,
            commands::mod_hub::mod_hub_foreign_units,
            commands::mod_tags::mod_tags,
            commands::mod_hub::mod_hub_list_assets,
            commands::mod_hub::mod_hub_asset_file_path,
            commands::mod_hub::mod_hub_read_asset,
            commands::mod_hub::mod_hub_layer_list_assets,
            commands::mod_hub::mod_hub_layer_read_asset,
            commands::mod_hub::mod_hub_layer_asset_file_path,
            commands::mod_hub::mod_hub_read_model,
                commands::mod_hub::mod_hub_client_usage,
            commands::mod_hub::mod_hub_scan_installed,
            commands::mod_hub::mod_hub_boot_installer,
            commands::mod_hub::mod_hub_disarm_boot_installer,
            commands::mod_hub::mod_hub_classify_path,
            commands::mod_hub::mod_hub_pick_source,
            commands::mod_hub::mod_hub_install,
            commands::mod_hub::mod_hub_pick_custom_file,
            commands::mod_hub::mod_hub_probe_custom_import,
            commands::mod_hub::mod_hub_import_custom,
            commands::mod_hub::mod_hub_clean_unit_junk,
            commands::mod_hub::mod_hub_set_unit_enabled,
            commands::mod_hub::mod_hub_uninstall_unit,
            commands::mod_hub::mod_hub_uninstall_modstation_unit,
            commands::mod_hub::mod_hub_stale_versions,
            commands::mod_hub::mod_hub_tree_version,
            commands::mod_hub::mod_hub_version_baseline,
            commands::mod_hub::mod_hub_set_version_baseline,
            commands::mod_hub::mod_hub_migrate_stale_bin,
            commands::mod_hub::mod_hub_pnf_loader_status,
            commands::mod_hub::mod_hub_loader_health,
            commands::mod_hub::mod_hub_restore_pnf_loader_marker,
            commands::mod_hub::mod_hub_migration_plan,
            commands::mod_hub::mod_hub_migration_execute,
            commands::mod_hub::purge::mod_hub_purge_reinstall,
            commands::mod_hub::purge::mod_hub_purge_backup_resume,
            commands::mod_hub::purge_backups::mod_hub_purge_backups,
            commands::mod_hub::purge_backups::mod_hub_purge_backup_delete,
            commands::mod_hub::purge_backups::mod_hub_purge_backup_dismiss,
            commands::mod_hub::purge_backups::mod_hub_purge_backup_restore,
            commands::mod_hub::mod_hub_safe_mode,
            commands::mod_hub::mod_hub_set_safe_mode,
            commands::mod_hub::layer::mod_hub_layer_stack,
            commands::mod_hub::layer::mod_hub_layer_set_order,
            commands::mod_hub::layer::mod_hub_layer_set_enabled,
            commands::mod_hub::layer::mod_hub_layer_render,
            commands::mod_hub::layer::mod_hub_layer_paths,
            commands::mod_catalog::mod_hub_reconcile,
            commands::mod_catalog::mod_catalog_refresh,
            commands::mod_catalog::mod_catalog_install,
            commands::mod_catalog::mod_catalog_preview_files,
            commands::mod_catalog::mod_catalog_stage_assets,
            commands::mod_catalog::mod_catalog_list_assets,
            commands::mod_catalog::mod_catalog_read_asset,
            commands::mod_catalog::mod_hub_reveal_path,
            commands::mod_catalog::mod_catalog_uninstall,
            commands::mod_catalog::mod_hub_records,
            commands::mod_install::install_overlay_mod,
            commands::mod_install::uninstall_overlay_mod,
            commands::mod_install::is_overlay_mod_installed,
            commands::ingame_plugin::ingame_plugin_status,
            commands::ingame_plugin::ingame_plugin_install,
            commands::ingame_plugin::ingame_plugin_uninstall,
            commands::ingame_plugin::ingame_builds_snapshot,
            commands::ranked::get_ranked_stats,
            commands::ranked::get_ranked_ship_stats,
            // Changelog feed for the settings' 更新日志 section — GitHub
            // Releases via the mirror ladder; platform-neutral (the phone
            // app serves the same feed).
            commands::changelog::changelog_list,
            // Per-release translation asset (release-notes-i18n-<tag>.json):
            // the changelog fetches ONE release on demand when the user's locale
            // needs a translated section (AGENTS.md section 10).
            commands::changelog::changelog_i18n,
            // Diagnostics-log surface for the settings' 问题反馈 section:
            // folder overview, explorer reveal of the newest log, tail
            // read, and the feedback zip bundle. Platform-neutral commands
            // (on mobile the file sink never attaches, so they answer
            // empty/`no log files yet` and the section hides anyway).
            commands::logs::log_ui_error,
            commands::logs::logs_overview,
            commands::logs::logs_reveal_latest,
            commands::logs::logs_read_tail,
            commands::logs::logs_export_bundle,
            // Self-update ships a Windows NSIS installer artifact; mobile has
            // no installer flow (store updates instead) — the frontend hides
            // the updater on mobile.
            // Duplicate-install cleanup (see commands/duplicate_install.rs)
            #[cfg(windows)]
            commands::duplicate_install::duplicate_install_check,
            #[cfg(windows)]
            commands::duplicate_install::duplicate_install_uninstall,
            #[cfg(windows)]
            commands::duplicate_install::get_duplicate_install_config,
            #[cfg(windows)]
            commands::duplicate_install::set_duplicate_install_config,
            #[cfg(windows)]
            commands::update::update_check,
            #[cfg(windows)]
            commands::update::update_download,
            #[cfg(windows)]
            commands::update::update_cancel,
            #[cfg(windows)]
            commands::update::update_stranded_info,
            #[cfg(windows)]
            commands::update::update_reinstall_from_cache,
            #[cfg(feature = "ai")]
            commands::decision_ai::decision_ai_status,
            #[cfg(feature = "ai")]
            commands::decision_ai::decision_ai_suggest,
            #[cfg(feature = "ai")]
            commands::decision_serve::decision_fire_suggestions,
            #[cfg(feature = "ai")]
            commands::decision_serve::decision_debug_report,
            #[cfg(feature = "ai")]
            commands::decision_report::decision_static_report,
            #[cfg(feature = "ai")]
            commands::ai_pack::ai_pack_status,
            #[cfg(feature = "ai")]
            commands::ai_pack::ai_pack_check,
            #[cfg(feature = "ai")]
            commands::ai_pack::ai_pack_download,
            #[cfg(feature = "ai")]
            commands::ai_pack::ai_pack_cancel,
            commands::decision_pack::decisions_pack_status,
            commands::decision_pack::clear_decisions_pack,
            commands::decision_tick::decision_scale_calibration,
            commands::decision_tick::decision_tick_state,
            commands::replay_probe::replay_visibility_probe,
            commands::quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running WoWSP tauri application");
}

/// Square the main window's corners while it is maximized, restore the system
/// default when it is not.
///
/// Windows 11 rounds the corners of every top-level window through DWM, but it
/// only squares them back on its own for windows it tracks as maximized — the
/// decorated ones. `decorations: false` windows keep the rounding through a
/// maximize, so the maximized frame ends up with a notch in each corner where
/// the desktop bleeds through. Push the corner preference explicitly instead:
/// `DONOTROUND` while maximized, `DEFAULT` (honors the user's OS-wide corner
/// setting) once restored. Overlay windows never pass through here — they pin
/// `DONOTROUND` permanently in overlay/window.rs.
#[cfg(target_os = "windows")]
fn sync_window_corner_rounding(win: &tauri::Window, rounded: &std::sync::atomic::AtomicBool) {
    use std::sync::atomic::Ordering;
    use windows::Win32::Graphics::Dwm::{
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DEFAULT, DWMWCP_DONOTROUND, DwmSetWindowAttribute,
    };

    let should_round = !win.is_maximized().unwrap_or(false);
    if rounded.load(Ordering::Relaxed) == should_round {
        return;
    }
    let preference = if should_round {
        DWMWCP_DEFAULT
    } else {
        DWMWCP_DONOTROUND
    };
    if let Ok(hwnd) = win.hwnd() {
        let pushed = unsafe {
            DwmSetWindowAttribute(
                windows::Win32::Foundation::HWND(hwnd.0),
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &(preference.0) as *const _ as *const core::ffi::c_void,
                4,
            )
        };
        // Commit the cache only after a successful push: a failure (e.g. the
        // attribute is unsupported pre-Win11) leaves the cache stale so the
        // next Resized retries instead of desyncing.
        if pushed.is_ok() {
            rounded.store(should_round, Ordering::Relaxed);
        }
    }
}

#[cfg(test)]
mod tests {
    /// The preview-audio player loads every track as a `data:` URL (mod-hub
    /// voice lines and .wem transcodes come back from the backend that way),
    /// and Tauri injects this CSP only in production builds — dev mode runs
    /// without one, so a missing `media-src` directive (whose fallback,
    /// `default-src`, carries no `data:`) ships unnoticed until release
    /// WebView2 rejects every track with `MEDIA_ELEMENT_ERROR: Media load
    /// rejected by URL safety check`. Keep the directive the player depends
    /// on in place.
    #[test]
    fn csp_permits_data_media_sources() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = conf["app"]["security"]["csp"]
            .as_str()
            .expect("app.security.csp stays a string");
        let media_src = csp
            .split(';')
            .map(str::trim)
            .find(|d| d.starts_with("media-src "))
            .unwrap_or_else(|| panic!("csp lost its media-src directive: {csp}"));
        assert!(
            media_src.split_whitespace().any(|t| t == "data:"),
            "media-src must allow data: URLs (preview audio): {media_src}"
        );
    }

    /// The pack's GLBs are meshopt-compressed, and three.js' MeshoptDecoder
    /// instantiates its embedded WASM on the main thread — WebView2 gates
    /// WebAssembly compile on script-src carrying the CSP3 keyword. Like
    /// the media-src case above, Tauri injects this CSP only in production
    /// (dev runs without one), so dropping the keyword ships unnoticed
    /// until every release WebView refuses the instantiate and ALL 3D
    /// models die (replay terrain, ship hulls, the default fallback hull
    /// included — user report 2026-10-21). Keep the keyword in place.
    #[test]
    fn csp_permits_wasm_unsafe_eval() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = conf["app"]["security"]["csp"]
            .as_str()
            .expect("app.security.csp stays a string");
        let script_src = csp
            .split(';')
            .map(str::trim)
            .find(|d| d.starts_with("script-src "))
            .unwrap_or_else(|| panic!("csp lost its script-src directive: {csp}"));
        assert!(
            script_src
                .split_whitespace()
                .any(|t| t == "'wasm-unsafe-eval'"),
            "script-src must allow WebAssembly (meshopt GLB decoder): {script_src}"
        );
    }
}
