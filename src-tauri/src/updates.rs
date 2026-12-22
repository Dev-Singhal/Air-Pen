//! Auto-updates from GitHub Releases, the same way Parrot does it.
//!
//! Air Cursor checks shortly after it starts, then every two hours, and again when the
//! setup window opens if the last check is old. When a new version exists, the tray menu
//! offers "Install update and restart" and the setup window shows a banner.
//! Updates are signed with Air Cursor's update key; the app refuses any file that isn't.

use serde::Serialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::MenuItem;
use tauri::{AppHandle, Emitter, Wry};
use tauri_plugin_updater::{Update, UpdaterExt};

/// The newest update found, waiting for the user to install it.
static PENDING: Mutex<Option<Update>> = Mutex::new(None);
static LAST_CHECK: Mutex<Option<Instant>> = Mutex::new(None);
/// The tray item that says "Check for updates" or "Install update … and restart".
pub static TRAY_ITEM: Mutex<Option<MenuItem<Wry>>> = Mutex::new(None);

const FIRST_CHECK: Duration = Duration::from_secs(25);
const EVERY: Duration = Duration::from_secs(2 * 60 * 60);
const ON_OPEN_AFTER: Duration = Duration::from_secs(10 * 60);

pub const CHECK_LABEL: &str = "Check for updates";

#[derive(Serialize, Clone)]
pub struct UpdateInfo {
    version: String,
    notes: String,
}

fn info(u: &Update) -> UpdateInfo {
    UpdateInfo { version: u.version.clone(), notes: u.body.clone().unwrap_or_default() }
}

fn set_tray(text: &str) {
    if let Some(item) = TRAY_ITEM.lock().unwrap().as_ref() {
        let _ = item.set_text(text);
    }
}

async fn check_now(app: &AppHandle) -> Result<Option<UpdateInfo>, String> {
    *LAST_CHECK.lock().unwrap() = Some(Instant::now());
    let updater = app
        .updater_builder()
        // Let go of the mouse button before the installer closes the app.
        .on_before_exit(crate::input::release)
        .build()
        .map_err(|e| e.to_string())?;
    match updater.check().await.map_err(|e| e.to_string())? {
        Some(u) => {
            let i = info(&u);
            eprintln!("Update available: {}", i.version);
            *PENDING.lock().unwrap() = Some(u);
            set_tray(&format!("Install Air Cursor {} and restart", i.version));
            let _ = app.emit_to("setup", "aircursor:update", i.clone());
            Ok(Some(i))
        }
        None => {
            *PENDING.lock().unwrap() = None;
            set_tray(CHECK_LABEL);
            let _ = app.emit_to("setup", "aircursor:update", Option::<UpdateInfo>::None);
            Ok(None)
        }
    }
}

fn check_in_background(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(e) = tauri::async_runtime::block_on(check_now(&app)) {
            eprintln!("Update check failed: {e}");
        }
    });
}

/// Once soon after startup, then every two hours.
pub fn start_background_checks(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK);
        loop {
            if let Err(e) = tauri::async_runtime::block_on(check_now(&app)) {
                eprintln!("Update check failed: {e}");
            }
            std::thread::sleep(EVERY);
        }
    });
}

/// When the setup window opens: check again unless we checked recently.
pub fn check_if_stale(app: &AppHandle) {
    let stale = LAST_CHECK.lock().unwrap().is_none_or(|t| t.elapsed() > ON_OPEN_AFTER);
    if stale {
        check_in_background(app);
    }
}

/// The tray item: installs a waiting update, or checks and says what it found.
pub fn tray_clicked(app: &AppHandle) {
    if PENDING.lock().unwrap().is_some() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = install_update(app).await {
                eprintln!("{e}");
                set_tray("Update failed. Try again");
            }
        });
        return;
    }
    set_tray("Checking for updates…");
    let app = app.clone();
    std::thread::spawn(move || match tauri::async_runtime::block_on(check_now(&app)) {
        Ok(Some(_)) => {}
        Ok(None) => {
            set_tray(&format!("Air Cursor {} is up to date", app.package_info().version));
            std::thread::sleep(Duration::from_secs(5));
            if PENDING.lock().unwrap().is_none() {
                set_tray(CHECK_LABEL);
            }
        }
        Err(e) => {
            eprintln!("Update check failed: {e}");
            set_tray("Couldn't check. Try again");
        }
    });
}

#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    check_now(&app).await
}

#[tauri::command]
pub fn pending_update() -> Option<UpdateInfo> {
    PENDING.lock().unwrap().as_ref().map(info)
}

/// Downloads the update, installs it and restarts Air Cursor.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let Some(update) = PENDING.lock().unwrap().clone() else {
        return Err("No update to install. Check again.".into());
    };
    set_tray(&format!("Downloading Air Cursor {}…", update.version));
    let mut got: usize = 0;
    let mut last = -1i64;
    let progress = app.clone();
    update
        .download_and_install(
            move |chunk, total| {
                got += chunk;
                if let Some(t) = total.filter(|t| *t > 0) {
                    let pct = (got as u64 * 100 / t) as i64;
                    if pct != last {
                        last = pct;
                        let _ = progress.emit_to("setup", "aircursor:update-progress", pct);
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|e| format!("Couldn't install the update: {e}"))?;
    // Windows exits on its own once the installer starts. Elsewhere, restart now.
    crate::input::release();
    app.restart();
}
