# Air Pen

Control your computer with your hands, through your webcam. Point to move the cursor, pinch to click, move an open palm to scroll, swipe it left to go back, pinch with both hands to zoom.

- Windows (Mac later). Hand tracking runs on your computer (Google MediaPipe); no video is saved or sent anywhere
- Your mouse and trackpad keep working the whole time
- **Alt + P** turns it on and off

## Gestures

| Gesture | Does |
|---|---|
| **Point** (index finger out) | Moves the cursor. Relax your hand and the cursor stays where it is |
| **Pinch** (thumb to index) | Click. Pinch and hold, then move, to drag |
| **Open palm, rest, move up or down** | Scroll. The page follows your hand, like dragging a touch screen. For long pages, close your hand, move back, open and go again |
| **Open palm, rest, swipe left** | Back (Alt + Left: browsers, File Explorer, most apps with history) |
| **Pinch with both hands**, spread or close | Zoom in or out (Ctrl + mouse wheel) |

The open palm waits until it has rested still for a moment; the arrows around the cursor light up yellow when it's ready. That way raising or lowering your hand never scrolls or swipes by accident.

## How it works

```
webcam ─▶ MediaPipe hand tracker (21 points per hand, up to 2 hands, on this computer)
       ─▶ gesture engine: point / pinch / palm / two-hand zoom, smoothing   ui/gestures.js
       ─▶ actions on Windows: cursor, clicks, scrolling, keys               src-tauri/src/input.rs
       ─▶ feedback on screen: cursor ring, click ripple, scroll, zoom       ui/feedback.js
```

Three windows:

| Window | What it does |
|---|---|
| `pill` | Small control pill. Runs the camera and tracking, owns the settings, sends actions. |
| `overlay` | Covers the screen, click-through. Draws the gesture feedback. |
| `setup` | First-run guide: gestures, camera check, calibration, tips. |

Design choices worth knowing:

- **Cursor point = the middle of your four knuckles**, not a fingertip. Fingertips jump a few centimetres when you pinch, which would drag the cursor off what you aimed at. Knuckles move with your hand but stay still when your fingers change shape, and averaging four of them halves the tracker's jitter.
- **Steady cursor**: a One Euro filter (strong smoothing when your hand is still, light when it moves) plus a small dead zone, so a still hand gives a still cursor. *Cursor feel* in setup: Responsive, Balanced (default) or Steady.
- **Smooth movement between camera frames**: the camera gives about 22–30 positions a second; a small thread glides the real cursor toward the latest one about 120 times a second.
- **Clicks land where you aimed**: the cursor freezes at the pinch point for a moment unless your hand clearly moves. A quick pinch is a click; holding the pinch for over 0.1 s presses the button, so moving then drags.
- **Pinch hysteresis**: a pinch starts below a thumb-index gap of 0.30 hand sizes and ends above 0.45, so it never flickers. A fist is never a pinch.
- **Scrolling** is sent in small wheel steps (smooth in browsers, Office and most modern apps), about two screens of page per full-height hand movement.
- **Zoom**: one Ctrl + wheel notch per 12 % change in the distance between your hands. A hand still pinching when the zoom ends has to let go before it can click.
- **Control area**: a comfortable box in front of you (set in calibration) maps to the whole screen.
- Windows doesn't let normal apps send input to apps running as administrator; gestures can't control those.

## Build

Needs [Rust](https://rustup.rs), Node.js 20+, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```bash
npm ci                         # MediaPipe hand tracker
node scripts/fetch-vendor.mjs  # copies it into ui/vendor and downloads the hand model (~8 MB)
cd src-tauri
cargo install tauri-cli --version "^2.13" --locked
cargo tauri build              # installer in src-tauri/target/release/bundle/
```

Pushing to GitHub builds the Windows installer automatically (`.github/workflows/build.yml`). Tag a version (`git tag v0.2.0 && git push --tags`) to publish a release with a fixed download link: `releases/latest/download/AirPen-Setup.exe`.

## Test without a camera

- `npm test` runs the gesture engine tests (point, click, drag, click freeze, scrolling, swipe back, accidental-gesture guards, two-hand zoom, dead zone) with simulated hands.
- `ui/demo.html` (serve the `ui` folder, e.g. `npx serve ui`) shows the feedback with a simulated hand driven by your mouse.
- `AIRPEN_SIM=1` when launching the app runs a short scripted sequence a few seconds after start.

## Not done yet

- Mac (needs its own input code and the Accessibility permission)
- Right-click, swipe right for forward
- Choosing which display to control (uses the main display)
- Code signing (Windows SmartScreen warns on first open)

## Licence

Air Pen is MIT licensed. It includes [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache 2.0, fetched at build time).
