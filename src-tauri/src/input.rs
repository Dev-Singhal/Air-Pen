//! Controls the computer from gestures: cursor, clicks, scrolling, zoom and back.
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

pub fn set_screen(x: i32, y: i32, w: u32, h: u32) {
    *SCREEN.lock().unwrap() = (x, y, w as i32, h as i32);
}

fn to_pixels(nx: f64, ny: f64) -> (f64, f64) {
    let (x, y, w, h) = *SCREEN.lock().unwrap();
    (x as f64 + nx.clamp(0.0, 1.0) * (w - 1) as f64, y as f64 + ny.clamp(0.0, 1.0) * (h - 1) as f64)
}

/// Whether Air Cursor is holding the left button (a drag or a selection).
static HELD: AtomicBool = AtomicBool::new(false);

/// Point the cursor at (nx, ny), in 0..1 of the primary display. The glider moves it there.
pub fn move_to(nx: f64, ny: f64) {
    *TARGET.lock().unwrap() = Some((to_pixels(nx, ny), Instant::now()));
    if !GLIDER.swap(true, Ordering::SeqCst) {
        std::thread::spawn(glide);
    }
}

/// Stop steering the cursor (hand lost, gesture changed, or Air Cursor turned off).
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
            go(nx.round() as i32, ny.round() as i32);
        }
    }
}

/// Move the cursor. While the button is held, as real mouse input: some apps ignore a cursor
/// that is simply placed somewhere else in the middle of a drag or a text selection.
fn go(x: i32, y: i32) {
    if HELD.load(Ordering::SeqCst) {
        platform::drag_to(x, y);
    } else {
        platform::set_cursor(x, y);
    }
}

/// Press or release the left mouse button. The cursor first lands exactly on target, so the
/// click or drop happens where the ring is drawn.
pub fn button(down: bool) -> Result<(), String> {
    let target = *TARGET.lock().unwrap();
    if let Some(((tx, ty), _)) = target {
        go(tx.round() as i32, ty.round() as i32);
    }
    let sent = platform::mouse_button(down);
    HELD.store(down && sent.is_ok(), Ordering::SeqCst);
    sent
}

/// Zoom in (positive) or out (negative) by notches: Ctrl + mouse wheel, which browsers,
/// documents, image viewers and design tools all understand.
pub fn zoom(steps: i32) -> Result<(), String> {
    platform::ctrl_wheel(steps)
}

/// Back: Alt + Left, understood by browsers, File Explorer and most apps with history.
pub fn back() -> Result<(), String> {
    platform::alt_arrow(false)
}

/// Forward: Alt + Right.
pub fn forward() -> Result<(), String> {
    platform::alt_arrow(true)
}

/// Milliseconds since the last keyboard or mouse input on this computer (any app). Used to
/// ignore "claps" that were really keystrokes: laptop keyboards sit right next to the mic.
pub fn ms_since_input() -> u64 {
    platform::ms_since_input()
}

/// Scroll by `delta` wheel units (120 = one notch; positive = up). Smaller pieces give smooth
/// scrolling in apps that support it (browsers, Office, most modern apps).
pub fn scroll(delta: i32) -> Result<(), String> {
    platform::wheel(delta)
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetLastInputInfo, LASTINPUTINFO, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
        MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_MOVE, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_CONTROL, VK_LEFT, VK_MENU,
        VK_RIGHT,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetSystemMetrics, SetCursorPos, SM_CXSCREEN, SM_CYSCREEN, WHEEL_DELTA};

    pub fn ms_since_input() -> u64 {
        let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return u64::MAX;
        }
        unsafe { GetTickCount() }.wrapping_sub(info.dwTime) as u64
    }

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

    /// A real mouse move to a pixel on the main display (0..65535 across it, pixel centres).
    pub fn drag_to(x: i32, y: i32) {
        let (w, h) = unsafe { (GetSystemMetrics(SM_CXSCREEN).max(1) as i64, GetSystemMetrics(SM_CYSCREEN).max(1) as i64) };
        let abs = |v: i32, size: i64| ((v as i64 * 65536 + 32768) / size) as i32;
        let mut m = mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, 0);
        m.Anonymous.mi.dx = abs(x, w);
        m.Anonymous.mi.dy = abs(y, h);
        let _ = send(&[m]);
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

    pub fn wheel(delta: i32) -> Result<(), String> {
        if delta == 0 {
            return Ok(());
        }
        send(&[mouse(MOUSEEVENTF_WHEEL, delta as u32)]) // negative values wrap, as the API expects
    }

    pub fn ctrl_wheel(steps: i32) -> Result<(), String> {
        if steps == 0 {
            return Ok(());
        }
        let wheel = (steps * WHEEL_DELTA as i32) as u32; // negative values wrap, as the API expects
        send(&[key(VK_CONTROL, false, false), mouse(MOUSEEVENTF_WHEEL, wheel), key(VK_CONTROL, true, false)])
    }

    pub fn alt_arrow(right: bool) -> Result<(), String> {
        let arrow = if right { VK_RIGHT } else { VK_LEFT };
        send(&[key(VK_MENU, false, false), key(arrow, false, true), key(arrow, true, true), key(VK_MENU, true, false)])
    }
}

#[cfg(not(windows))]
mod platform {
    const NOT_YET: &str = "Gesture control works on Windows for now";
    pub fn ms_since_input() -> u64 {
        u64::MAX
    }
    pub fn cursor() -> Option<(i32, i32)> {
        None
    }
    pub fn set_cursor(_x: i32, _y: i32) {}
    pub fn drag_to(_x: i32, _y: i32) {}
    pub fn mouse_button(_down: bool) -> Result<(), String> {
        Err(NOT_YET.into())
    }
    pub fn ctrl_wheel(_steps: i32) -> Result<(), String> {
        Err(NOT_YET.into())
    }
    pub fn alt_arrow(_right: bool) -> Result<(), String> {
        Err(NOT_YET.into())
    }
    pub fn wheel(_delta: i32) -> Result<(), String> {
        Err(NOT_YET.into())
    }
}
