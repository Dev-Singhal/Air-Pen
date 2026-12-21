//! Controls the computer from gestures: cursor, clicks, zoom, back, minimise and restore.
//!
//! Windows only for now. On other systems every action reports that it isn't supported,
//! so the rest of the app still runs (useful for testing the interface).
//!
//! The cursor is not jumped to each camera frame (about 22 a second, which looks jerky).
//! A small thread glides the real cursor toward the latest target about 120 times a second.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Primary display in physical pixels: x, y, width, height.
static SCREEN: Mutex<(i32, i32, i32, i32)> = Mutex::new((0, 0, 1920, 1080));
/// Where the cursor should go, and when that was last updated.
static TARGET: Mutex<Option<((f64, f64), Instant)>> = Mutex::new(None);
static GLIDER: AtomicBool = AtomicBool::new(false);
/// Windows we minimised, newest last (stored as raw handles).
static MINIMISED: Mutex<Vec<isize>> = Mutex::new(Vec::new());

pub fn set_screen(x: i32, y: i32, w: u32, h: u32) {
    *SCREEN.lock().unwrap() = (x, y, w as i32, h as i32);
}

fn to_pixels(nx: f64, ny: f64) -> (f64, f64) {
    let (x, y, w, h) = *SCREEN.lock().unwrap();
    (x as f64 + nx.clamp(0.0, 1.0) * (w - 1) as f64, y as f64 + ny.clamp(0.0, 1.0) * (h - 1) as f64)
}

/// Point the cursor at (nx, ny), in 0..1 of the primary display. The glider moves it there.
pub fn move_to(nx: f64, ny: f64) {
    *TARGET.lock().unwrap() = Some((to_pixels(nx, ny), Instant::now()));
    if !GLIDER.swap(true, Ordering::SeqCst) {
        std::thread::spawn(glide);
    }
}

/// Stop steering the cursor (hand lost, gesture changed, or Air Pen turned off).
pub fn release() {
    *TARGET.lock().unwrap() = None;
}

fn glide() {
    let mut last = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(8));
        let now = Instant::now();
        let dt = now.duration_since(last).as_secs_f64();
        last = now;
        let target = *TARGET.lock().unwrap();
        let Some(((tx, ty), updated)) = target else { continue };
        // Stop steering soon after the gestures stop, so a real mouse is never fought.
        if now.duration_since(updated) > Duration::from_millis(250) {
            continue;
        }
        if let Some((cx, cy)) = platform::cursor() {
            let k = 1.0 - (-dt / 0.035).exp();
            let (nx, ny) = (cx as f64 + (tx - cx as f64) * k, cy as f64 + (ty - cy as f64) * k);
            platform::set_cursor(nx.round() as i32, ny.round() as i32);
        }
    }
}

/// Press or release the left mouse button. Pressing first lands the cursor exactly on target,
/// so the click happens where the ring is drawn.
pub fn button(down: bool) -> Result<(), String> {
    if down {
        if let Some(((tx, ty), _)) = *TARGET.lock().unwrap() {
            platform::set_cursor(tx.round() as i32, ty.round() as i32);
        }
    }
    platform::mouse_button(down)
}

/// Zoom in (positive) or out (negative) by notches: Ctrl + mouse wheel, which browsers,
/// documents, image viewers and design tools all understand.
pub fn zoom(steps: i32) -> Result<(), String> {
    platform::ctrl_wheel(steps)
}

/// Back: Alt + Left, understood by browsers, File Explorer and most apps with history.
pub fn back() -> Result<(), String> {
    platform::alt_left()
}

/// Minimise the window in front. Returns its handle so it can be restored later.
pub fn minimise() -> Result<(), String> {
    let hwnd = platform::minimise_foreground()?;
    let mut list = MINIMISED.lock().unwrap();
    list.retain(|h| *h != hwnd);
    list.push(hwnd);
    if list.len() > 20 {
        list.remove(0);
    }
    Ok(())
}

/// Bring back the window minimised most recently (skipping any that were closed or restored).
pub fn restore() -> Result<(), String> {
    loop {
        let Some(hwnd) = MINIMISED.lock().unwrap().pop() else {
            return Err("No minimised window to bring back".into());
        };
        if platform::restore(hwnd)? {
            return Ok(());
        }
    }
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{HWND, POINT};
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_CONTROL, VK_LEFT, VK_MENU,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetCursorPos, GetForegroundWindow, GetShellWindow, GetWindowThreadProcessId, IsIconic, IsWindow,
        IsWindowVisible, SetCursorPos, SetForegroundWindow, ShowWindow, GA_ROOT, SW_MINIMIZE, SW_RESTORE, WHEEL_DELTA,
    };

    pub fn cursor() -> Option<(i32, i32)> {
        let mut p = POINT { x: 0, y: 0 };
        (unsafe { GetCursorPos(&mut p) } != 0).then_some((p.x, p.y))
    }

    pub fn set_cursor(x: i32, y: i32) {
        unsafe { SetCursorPos(x, y) };
    }

    fn mouse(flags: u32, data: u32) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: data, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
        }
    }

    fn key(vk: VIRTUAL_KEY, up: bool, extended: bool) -> INPUT {
        let mut flags = if up { KEYEVENTF_KEYUP } else { 0 };
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
        }
    }

    fn send(inputs: &[INPUT]) -> Result<(), String> {
        let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32) };
        if sent as usize == inputs.len() {
            Ok(())
        } else {
            // Windows blocks input into apps running as administrator from a normal app.
            Err("Windows blocked the input (the app in front may be running as administrator)".into())
        }
    }

    pub fn mouse_button(down: bool) -> Result<(), String> {
        send(&[mouse(if down { MOUSEEVENTF_LEFTDOWN } else { MOUSEEVENTF_LEFTUP }, 0)])
    }

    pub fn ctrl_wheel(steps: i32) -> Result<(), String> {
        if steps == 0 {
            return Ok(());
        }
        let wheel = (steps * WHEEL_DELTA as i32) as u32; // negative values wrap, as the API expects
        send(&[key(VK_CONTROL, false, false), mouse(MOUSEEVENTF_WHEEL, wheel), key(VK_CONTROL, true, false)])
    }

    pub fn alt_left() -> Result<(), String> {
        send(&[key(VK_MENU, false, false), key(VK_LEFT, false, true), key(VK_LEFT, true, true), key(VK_MENU, true, false)])
    }

    /// The top-level window in front, unless it's the desktop, the taskbar's shell or one of ours.
    fn foreground() -> Option<HWND> {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.is_null() {
                return None;
            }
            let root = GetAncestor(fg, GA_ROOT);
            let hwnd = if root.is_null() { fg } else { root };
            if hwnd == GetShellWindow() || IsWindowVisible(hwnd) == 0 {
                return None;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == GetCurrentProcessId() {
                return None;
            }
            Some(hwnd)
        }
    }

    pub fn minimise_foreground() -> Result<isize, String> {
        let hwnd = foreground().ok_or("No window in front to minimise")?;
        unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
        Ok(hwnd as isize)
    }

    /// Restores the window. Ok(false) if it no longer exists or isn't minimised any more.
    pub fn restore(raw: isize) -> Result<bool, String> {
        let hwnd = raw as HWND;
        unsafe {
            if IsWindow(hwnd) == 0 || IsIconic(hwnd) == 0 {
                return Ok(false);
            }
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
        }
        Ok(true)
    }
}

#[cfg(not(windows))]
mod platform {
    const NOT_YET: &str = "Gesture control works on Windows for now";
    pub fn cursor() -> Option<(i32, i32)> {
        None
    }
    pub fn set_cursor(_x: i32, _y: i32) {}
    pub fn mouse_button(_down: bool) -> Result<(), String> {
        Err(NOT_YET.into())
    }
    pub fn ctrl_wheel(_steps: i32) -> Result<(), String> {
        Err(NOT_YET.into())
    }
    pub fn alt_left() -> Result<(), String> {
        Err(NOT_YET.into())
    }
    pub fn minimise_foreground() -> Result<isize, String> {
        Err(NOT_YET.into())
    }
    pub fn restore(_raw: isize) -> Result<bool, String> {
        Err(NOT_YET.into())
    }
}
