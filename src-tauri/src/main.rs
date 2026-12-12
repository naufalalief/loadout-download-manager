// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod settings;
mod tray;

use std::path::PathBuf;
use std::sync::Arc;

use loadout::download::queue::QueueManager;
use loadout::extract::binaries::BinaryManager;
use loadout::extract::jobs::ExtractJobManager;
use loadout::history::DownloadHistory;
use loadout::server::{self, PairingState};
use tauri::Manager;
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

/// Command-line flag passed to the app only when the OS launches it via the
/// autostart-at-login entry (see the `tauri_plugin_autostart::init` call
/// below). Its presence is how `main` tells "started silently at login"
/// (stay hidden in the tray) apart from "the user explicitly launched it"
/// (show the window).
const AUTOSTART_FLAG: &str = "--autostart";

/// Shows, unminimizes, and focuses the main window. Shared by the
/// single-instance callback (a second launch while already running), the
/// manual-first-launch path in `setup`, and a new extract job's window-
/// opener callback, so the app surfaces itself when the extension starts
/// an extraction while it was in the background or tray.
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn main() {
    let settings_store = settings::SettingsStore::load(settings::settings_file_path());
    let initial_settings = settings_store.get();

    let download_dir = PathBuf::from(&initial_settings.download_dir);
    let _ = std::fs::create_dir_all(&download_dir);

    // `QueueManager::new` needs a Tokio runtime to be "current" on this
    // thread (it calls `tokio::runtime::Handle::try_current()` internally
    // to remember a handle for later scheduling); entering Tauri's own
    // global async runtime for the duration of construction satisfies
    // that without starting a second runtime.
    let queue_manager = {
        let runtime_handle = tauri::async_runtime::handle();
        let _guard = runtime_handle.inner().enter();
        Arc::new(QueueManager::new(
            download_dir,
            settings::queue_state_file_path(),
            initial_settings.max_concurrent,
        ))
    };
    // Applies to every download added from now on -- via the UI *and* via
    // the handoff server -- since it lives inside `QueueManager` itself.
    queue_manager.set_default_speed_limit(initial_settings.default_speed_limit_bytes_per_sec);

    let settings_store = Arc::new(settings_store);

    // Local handoff HTTP server (pairing + `/downloads` + `/extract`):
    // shares the same `QueueManager` instance managed below, and persists
    // its paired-profile list alongside the other app-data files.
    let handoff_queue = Arc::clone(&queue_manager);
    let pairing_state = Arc::new(PairingState::new(
        settings::app_data_dir().join("paired_profiles.json"),
    ));

    // `ExtractJobManager` for the handoff server's `/extract` route. Built
    // here, alongside `queue_manager`, so `server::serve` has something
    // real to drive `/extract` with; its placeholder `on_new_job` callback
    // below is replaced with the real window-opener inside `.setup()`,
    // once an `AppHandle` actually exists.
    let binaries = Arc::new(BinaryManager::new(settings::app_data_dir().join("bin")));
    let extract_jobs = {
        let runtime_handle = tauri::async_runtime::handle();
        let _guard = runtime_handle.inner().enter();
        Arc::new(ExtractJobManager::new(
            PathBuf::from(&initial_settings.download_dir),
            Arc::clone(&binaries),
            Arc::new(|| {}),
            initial_settings.max_concurrent,
            settings::app_data_dir().join("extract_jobs.json"),
        ))
    };

    // Independent of every other manager above: never constructed with a
    // dependency on `queue_manager`/`extract_jobs`, and never read by
    // them either -- it's written to and read from only via the two
    // Tauri commands the frontend's own status-polling loop calls.
    let history = Arc::new(DownloadHistory::load(
        settings::app_data_dir().join("download_history.json"),
    ));

    let launched_by_autostart = std::env::args().any(|arg| arg == AUTOSTART_FLAG);
    let start_at_login = initial_settings.start_at_login;

    tauri::Builder::default()
        // Must be the first plugin registered (per the plugin's own docs):
        // a second launch (e.g. from the Start menu while the app is
        // already running in the tray) must hand off to this instance and
        // exit before anything else -- in particular before a second
        // `QueueManager`/handoff server could touch the same state file,
        // staging files, or port. The second process never gets past this
        // plugin's init; this callback runs in the *first* process.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .manage(queue_manager)
        .manage(settings_store)
        .manage(Arc::clone(&binaries))
        .manage(Arc::clone(&extract_jobs))
        .manage(Arc::clone(&pairing_state))
        .manage(Arc::clone(&history))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_FLAG]),
        ))
        // Back the Browser Companion Setup Guide's "OPEN PAGE"/"OPEN FOLDER"
        // buttons (`commands::open_extensions_page`/`open_extension_folder`).
        // Neither has the single-instance plugin's "must be first" ordering
        // constraint, so registration order relative to the other plugins
        // here doesn't matter.
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Backs the Settings panel's download-folder "Change" button
        // (`commands::pick_download_folder`).
        .plugin(tauri_plugin_dialog::init())
        // Backs the frontend's `new Notification(...)` calls (overridden by
        // this plugin's injected script to show a real Windows toast
        // instead of a webview-only notification) in `handleStatusTransition`.
        .plugin(tauri_plugin_notification::init())
        .setup(move |app| {
            tray::build_tray(app.handle())?;

            // Desktop app, not a browser page -- disable the WebView2
            // engine's own right-click menu (Back/Reload/Inspect Element/...)
            // at the native layer, same as the devtools/zoomHotkeysEnabled/
            // dragDropEnabled window settings in tauri.conf.json. The app's
            // own per-row and dropdown-dismiss handlers (src/app.js) react to
            // the same `contextmenu` event for unrelated custom UI, not this
            // native menu, so they're unaffected by it being gone.
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.with_webview(|webview| {
                    unsafe {
                        if let Ok(core) = webview.controller().CoreWebView2() {
                            if let Ok(settings) = core.Settings() {
                                let _ = settings.SetAreDefaultContextMenusEnabled(false);
                            }
                        }
                    }
                });
            }

            // Replaces the placeholder `on_new_job` callback `extract_jobs`
            // was constructed with above (no `AppHandle` existed yet at
            // that point) with the real one, now that it does.
            let opener_handle = app.handle().clone();
            extract_jobs.set_window_opener(Arc::new(move || {
                show_main_window(&opener_handle);
            }));

            // The window starts hidden (`"visible": false` in
            // tauri.conf.json) so autostart-at-login never pops it up.
            // An explicit, manual launch (Start menu, desktop shortcut,
            // installer's "run now") is an on-demand open, so show it.
            if !launched_by_autostart {
                show_main_window(app.handle());
            }

            // Applies whatever "start at login" was last set to (default
            // true on a fresh install -- see `SettingsDto::default`);
            // every later change goes through `commands::set_autostart`
            // instead, live.
            let autolaunch = app.autolaunch();
            let _ = if start_at_login {
                autolaunch.enable()
            } else {
                autolaunch.disable()
            };

            tauri::async_runtime::spawn(server::serve(handoff_queue, pairing_state, extract_jobs));

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::add_download,
            commands::smart_add,
            commands::list_downloads,
            commands::pause_download,
            commands::resume_download,
            commands::cancel_download,
            commands::remove_download,
            commands::remove_download_and_delete_file,
            commands::retry_download,
            commands::set_download_speed_limit,
            commands::get_settings,
            commands::set_settings,
            commands::set_autostart,
            commands::pick_download_folder,
            commands::open_path_in_default_app,
            commands::reveal_path_in_file_manager,
            commands::open_extensions_page,
            commands::open_extension_folder,
            commands::list_paired_profiles,
            commands::allow_new_pairing,
            commands::pairing_mode_remaining_seconds,
            commands::forget_paired_profile,
            commands::rename_paired_profile,
            commands::list_extract_jobs,
            commands::choose_extract_format,
            commands::choose_playlist_selection,
            commands::list_playlist_groups,
            commands::cancel_extract_job,
            commands::retry_extract_job,
            commands::remove_extract_job,
            commands::remove_extract_job_and_delete_file,
            commands::cancel_playlist_group,
            commands::remove_playlist_group,
            commands::remove_playlist_group_and_delete_files,
            commands::check_ytdlp_update,
            commands::record_download_history,
            commands::check_download_history,
            commands::check_for_update,
            commands::open_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
