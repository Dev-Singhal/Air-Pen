//! Real glass behind the pill on Windows.
//!
//! Apple's Liquid Glass blurs and tints whatever is behind a control. A web page can't see
//! the desktop behind its own window, so the blur comes from Windows itself: the acrylic
//! backdrop (Windows 10 and 11), and the window is clipped to the pill's capsule shape so
//! the blur doesn't show as a rectangle. The pill draws the rim, highlight and tint on top.
//! If Windows can't do it, the pill falls back to a frosted look drawn in CSS.
//!
//! Turned off for now (NATIVE = false): on Windows 11 the acrylic backdrop on this
//! undecorated window drew a title bar with caption buttons, and the capsule clip didn't
//! apply. The pill uses the frosted CSS glass until this is reworked and tested.

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::WebviewWindow;

static ON: AtomicBool = AtomicBool::new(false);
/// Native acrylic behind the pill. Off until it works with the borderless window.
#[cfg(target_os = "windows")]
const NATIVE: bool = false;

pub fn is_on() -> bool {
    ON.load(Ordering::Relaxed)
}

/// Turns the native blur on or off. Returns whether it is on.
#[cfg(target_os = "windows")]
pub fn set(win: &WebviewWindow, on: bool) -> bool {
    use windows_sys::Win32::Graphics::Gdi::SetWindowRgn;
    let on = on && NATIVE;
    let Ok(hwnd) = win.hwnd() else { return false };
    let hwnd = hwnd.0 as windows_sys::Win32::Foundation::HWND;
    if !on {
        // Only undo what was done: touching DWM on a plain window can add a frame too.
        if !is_on() {
            return false;
        }
        let _ = window_vibrancy::clear_acrylic(win);
        unsafe { SetWindowRgn(hwnd, std::ptr::null_mut(), 1) };
        ON.store(false, Ordering::Relaxed);
        return false;
    }
    if let Err(e) = window_vibrancy::apply_acrylic(win, Some((0, 0, 0, 0))) {
        eprintln!("Glass: Windows acrylic unavailable ({e}); using the CSS look");
        return false;
    }
    clip(win);
    ON.store(true, Ordering::Relaxed);
    true
}

/// Clip the window to a capsule as tall as the window. Called again when the size changes.
#[cfg(target_os = "windows")]
pub fn clip(win: &WebviewWindow) {
    use windows_sys::Win32::Graphics::Gdi::{CreateRoundRectRgn, SetWindowRgn};
    let (Ok(hwnd), Ok(size)) = (win.hwnd(), win.inner_size()) else { return };
    // The pill is drawn 14 px (logical) inside the window.
    let m = (14.0 * win.scale_factor().unwrap_or(1.0)).round() as i32;
    let (w, h) = (size.width as i32, size.height as i32);
    let (x0, y0, x1, y1) = (m, m, w - m + 1, h - m + 1);
    unsafe {
        // The window owns the region from here on; Windows frees it.
        let rgn = CreateRoundRectRgn(x0, y0, x1, y1, y1 - y0, y1 - y0);
        SetWindowRgn(hwnd.0 as windows_sys::Win32::Foundation::HWND, rgn, 1);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set(_win: &WebviewWindow, _on: bool) -> bool {
    false
}

#[cfg(not(target_os = "windows"))]
pub fn clip(_win: &WebviewWindow) {}
