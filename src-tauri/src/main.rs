// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Air Cursor: control your computer with hand gestures.
//! Point to move the cursor, pinch to click, open palm to scroll (swipe left for back),
//! two-hand pinch to zoom.
//!
//! Three windows:
//! - `pill`: the small control pill. Runs the camera and hand tracking, owns the state.
//! - `overlay`: transparent, click-through, always on top, covering the screen. Draws the
//!   gesture feedback (cursor ring, click ripple, swipe and zoom hints).
//! - `setup`: first-run guide and calibration.
//!
//! The pill and setup window can be hidden from screen capture.

mod glass;
mod input;
mod updates;

use std::str::FromStr;
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Wry,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Hotkeys and the command each sends to the pill. CommandOrControl = Cmd on Mac, Ctrl elsewhere.
const HOTKEYS: &[(&str, &str)] = &[
    ("Alt+P", "toggle"), // Option + P on Mac
];

struct AppState {
    hotkeys: Mutex<Vec<(Shortcut, &'static str)>>,
    pen_item: Mutex<Option<CheckMenuItem<Wry>>>,
}

/// Only the pill asks for devices: the camera (hand tracking) and the microphone (clap
/// control, when switched on). Nothing else is allowed.
fn camera_and_mic(_: tauri::Webview<Wry>, kind: PermissionKind) -> PermissionResponse {
    match kind {
        PermissionKind::Camera | PermissionKind::Microphone => PermissionResponse::Allow,
        _ => PermissionResponse::Deny,
    }
}

/// WebView2 settings shared by every window (they must match, or WebView2 refuses to open the
/// second window). Audio may start without a click, so clap control works in the background;
/// the rest are WebView2's defaults, kept.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

/// Cover the primary display. One pixel short in height: Windows treats a borderless window
/// that exactly covers the screen as a full-screen app (the taskbar hides, notifications pause).
fn fit_overlay(app: &AppHandle) {
    let Some(overlay) = app.get_webview_window("overlay") else { return };
    let monitor = overlay.primary_monitor().ok().flatten().or_else(|| overlay.current_monitor().ok().flatten());
    if let Some(m) = monitor {
        let p = m.position();
        let s = m.size();
        input::set_screen(p.x, p.y, s.width, s.height);
        let _ = overlay.set_position(PhysicalPosition::new(p.x, p.y));
        let _ = overlay.set_size(PhysicalSize::new(s.width, s.height.saturating_sub(1)));
    }
}

/// Pill starts near the top centre of the primary display.
fn place_pill(app: &AppHandle, pill: &WebviewWindow) {
    if let Ok(Some(m)) = app.primary_monitor() {
        let size = pill.outer_size().unwrap_or(PhysicalSize::new(368, 80));
        let x = m.position().x + (m.size().width as i32 - size.width as i32) / 2;
        let y = m.position().y + (m.size().height as f64 * 0.04) as i32;
        let _ = pill.set_position(PhysicalPosition::new(x, y));
    }
}

/// Liquid Glass for the pill: real blur of what's behind it (Windows), or off.
/// Returns whether the native blur is on, so the pill can pick its tint.
#[tauri::command]
fn set_glass(app: AppHandle, on: bool) -> bool {
    app.get_webview_window("pill").is_some_and(|w| glass::set(&w, on))
}

#[tauri::command]
fn set_pen(app: AppHandle, enabled: bool) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        if enabled {
            fit_overlay(&app);
            overlay.show().map_err(|e| e.to_string())?;
            // Showing can reset these on some systems: set them again every time.
            let _ = overlay.set_ignore_cursor_events(true);
            let _ = overlay.set_always_on_top(true);
        } else {
            input::release();
            overlay.hide().map_err(|e| e.to_string())?;
        }
    }
    if let Some(item) = app.state::<AppState>().pen_item.lock().unwrap().as_ref() {
        let _ = item.set_checked(enabled);
    }
    let _ = app.emit("aircursor:pen-state", enabled);
    Ok(())
}

#[tauri::command]
fn open_setup(app: AppHandle) {
    if let Some(w) = app.get_webview_window("setup") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    updates::check_if_stale(&app);
}

#[tauri::command]
fn close_setup(app: AppHandle) {
    if let Some(w) = app.get_webview_window("setup") {
        let _ = w.hide();
    }
}

/// Show or hide the pill and setup window in screen shares. The overlay is never hidden.
#[tauri::command]
fn set_hidden_from_capture(app: AppHandle, hidden: bool) {
    for label in ["pill", "setup"] {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.set_content_protected(hidden);
        }
    }
}

#[tauri::command]
fn hotkey_labels() -> Vec<(String, String)> {
    let mac = cfg!(target_os = "macos");
    HOTKEYS
        .iter()
        .map(|(accel, name)| {
            let label = accel
                .split('+')
                .map(|part| match part {
                    "CommandOrControl" => if mac { "⌘" } else { "Ctrl" },
                    "Alt" => if mac { "⌥" } else { "Alt" },
                    key => key,
                })
                .collect::<Vec<_>>()
                .join(" + ");
            (name.to_string(), label)
        })
        .collect()
}

/// Gesture actions, sent by the pill. Positions are 0..1 of the primary display.
#[tauri::command]
fn nav_move(x: f64, y: f64) {
    input::move_to(x, y);
}

#[tauri::command]
fn nav_release() {
    input::release();
}

#[tauri::command]
fn nav_button(down: bool) -> Result<(), String> {
    input::button(down)
}

#[tauri::command]
fn nav_zoom(steps: i32) -> Result<(), String> {
    input::zoom(steps)
}

#[tauri::command]
fn nav_back() -> Result<(), String> {
    input::back()
}

#[tauri::command]
fn ms_since_input() -> u64 {
    input::ms_since_input()
}

#[tauri::command]
fn nav_forward() -> Result<(), String> {
    input::forward()
}

#[tauri::command]
fn nav_scroll(delta: i32) -> Result<(), String> {
    input::scroll(delta)
}

/// Lines from the web side, printed with the app's own output (for diagnosing problems).
#[tauri::command]
fn ui_log(window: tauri::Window, msg: String) {
    eprintln!("[{}] {msg}", window.label());
}

#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

fn register_hotkeys(app: &AppHandle) {
    let gs = app.global_shortcut();
    let mut list = Vec::new();
    for (accel, name) in HOTKEYS {
        match Shortcut::from_str(accel) {
            Ok(sc) => {
                if let Err(e) = gs.register(sc) {
                    eprintln!("Could not register {accel}: {e}");
                }
                list.push((sc, *name));
            }
            Err(e) => eprintln!("Bad hotkey {accel}: {e}"),
        }
    }
    *app.state::<AppState>().hotkeys.lock().unwrap() = list;
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let pen = CheckMenuItem::with_id(app, "pen", "Air Cursor on", true, false, None::<&str>)?;
    let hint = MenuItem::with_id(app, "hint", "Point to move · tap your thumb to click · two fingers to drag · open palm to scroll · two hands to zoom", false, None::<&str>)?;
    let version = MenuItem::with_id(app, "version", format!("Version {}", app.package_info().version), false, None::<&str>)?;
    let setup = MenuItem::with_id(app, "setup", "Setup and calibration…", true, None::<&str>)?;
    let pill = MenuItem::with_id(app, "pill", "Show the pill", true, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", updates::CHECK_LABEL, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Air Cursor", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&pen, &hint, &PredefinedMenuItem::separator(app)?, &setup, &pill, &PredefinedMenuItem::separator(app)?, &version, &update, &quit],
    )?;
    *app.state::<AppState>().pen_item.lock().unwrap() = Some(pen);
    *updates::TRAY_ITEM.lock().unwrap() = Some(update);
    let tooltip = format!("Air Cursor {}", app.package_info().version);
    let mut tray = TrayIconBuilder::with_id("aircursor").tooltip(&tooltip).menu(&menu).show_menu_on_left_click(true);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, event| match event.id.as_ref() {
        // The pill owns the pen state; it answers by calling set_pen.
        "pen" => {
            let _ = app.emit_to("pill", "aircursor:cmd", "toggle");
        }
        "setup" => open_setup(app.clone()),
        "pill" => {
            if let Some(w) = app.get_webview_window("pill") {
                let _ = w.show();
                place_pill(app, &w);
            }
        }
        "update" => updates::tray_clicked(app),
        "quit" => app.exit(0),
        _ => {}
    })
    .build(app)?;
    Ok(())
}

fn build_windows(app: &AppHandle) -> tauri::Result<()> {
    // Overlay first, so the pill sits above it.
    let overlay = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("Air Cursor feedback")
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .focusable(false)
        .visible(false)
        .visible_on_all_workspaces(true)
        .content_protected(false)
        .additional_browser_args(BROWSER_ARGS)
        .build()?;
    // Click-through is set again every time the overlay is shown (see set_pen). GTK can only
    // apply it to a window that has been shown, so on Linux it waits until then.
    #[cfg(not(target_os = "linux"))]
    let _ = overlay.set_ignore_cursor_events(true);
    #[cfg(target_os = "linux")]
    let _ = &overlay;

    let pill = WebviewWindowBuilder::new(app, "pill", WebviewUrl::App("index.html".into()))
        .title("Air Cursor")
        .inner_size(368.0, 80.0)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible_on_all_workspaces(true)
        .content_protected(true)
        .on_permission_request(camera_and_mic)
        .additional_browser_args(BROWSER_ARGS)
        .build()?;
    place_pill(app, &pill);

    WebviewWindowBuilder::new(app, "setup", WebviewUrl::App("setup.html".into()))
        .title("Air Cursor setup")
        .inner_size(560.0, 660.0)
        .min_inner_size(480.0, 560.0)
        .center()
        .visible(false)
        .content_protected(true)
        .additional_browser_args(BROWSER_ARGS)
        .build()?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("pill") {
                let _ = w.show();
            }
            open_setup(app.clone());
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    let cmd = app
                        .state::<AppState>()
                        .hotkeys
                        .lock()
                        .unwrap()
                        .iter()
                        .find(|(sc, _)| sc == shortcut)
                        .map(|(_, c)| *c);
                    if let Some(cmd) = cmd {
                        let _ = app.emit_to("pill", "aircursor:cmd", cmd);
                    }
                })
                .build(),
        )
        .on_window_event(|window, event| {
            // Keep the pill's glass clipped to its capsule when Windows rescales it.
            if window.label() == "pill" && glass::is_on() {
                if let tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. } = event {
                    if let Some(w) = window.app_handle().get_webview_window("pill") {
                        glass::clip(&w);
                    }
                }
            }
            // Closing the setup window only hides it; Air Cursor keeps running in the tray.
            if window.label() == "setup" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            if window.label() == "overlay" {
                if let tauri::WindowEvent::ScaleFactorChanged { .. } = event {
                    fit_overlay(window.app_handle());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            set_pen,
            open_setup,
            close_setup,
            set_hidden_from_capture,
            hotkey_labels,
            ui_log,
            nav_move,
            nav_release,
            nav_button,
            nav_zoom,
            nav_back,
            nav_forward,
            ms_since_input,
            nav_scroll,
            quit,
            set_glass,
            updates::check_for_update,
            updates::pending_update,
            updates::install_update
        ])
        .setup(|app| {
            app.manage(AppState { hotkeys: Mutex::new(Vec::new()), pen_item: Mutex::new(None) });
            let handle = app.handle().clone();
            build_windows(&handle)?;
            fit_overlay(&handle); // also tells the input layer the screen size
            build_tray(&handle)?;
            register_hotkeys(&handle);
            updates::start_background_checks(handle.clone());
            // AIRPEN_SIM=1 runs a simulated hand a few seconds after launch (no camera needed).
            if std::env::var_os("AIRPEN_SIM").is_some() {
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(4));
                    let _ = h.emit_to("pill", "aircursor:cmd", "sim");
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Air Cursor");
}
