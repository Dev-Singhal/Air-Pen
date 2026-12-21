# Air Pen

Draw on your screen with your hand, for teaching on video calls. Pinch in the air to write over slides, PDFs or a whiteboard. Students see the ink in any screen share or recording.

- **Pinch** to draw · **point** for a laser pointer · **open palm** is a duster that wipes away ink it passes over
- Works with Zoom, Google Meet, Teams, OBS, Loom: anything that shares or records your **entire screen**
- Windows and Mac. Hand tracking runs on your computer (Google MediaPipe); no video is saved or sent anywhere
- The Air Pen controls are hidden from screen shares by default; only your ink shows

## Shortcuts

| | Windows | Mac |
|---|---|---|
| Turn Air Pen on or off | Alt + P | ⌥ + P |
| Undo (also brings back wiped ink) | Ctrl + Alt + Z | ⌘ + ⌥ + Z |
| Clear everything | Ctrl + Alt + X | ⌘ + ⌥ + X |
| Ink colour (white, yellow, red, blue, green) | Ctrl + Alt + 1 … 5 | ⌘ + ⌥ + 1 … 5 |
| Fine or bold pen | Ctrl + Alt + T | ⌘ + ⌥ + T |
| Glowing ink (red strokes that fade away like a trail) | Ctrl + Alt + L | ⌘ + ⌥ + L |

## How it works

```
webcam ─▶ MediaPipe hand tracker (21 points per hand, on this computer)
       ─▶ gesture engine: pinch / point / palm, smoothing, drawing-area mapping   ui/gestures.js
       ─▶ overlay: transparent, click-through, always on top, draws the ink       ui/ink.js
```

Three windows:

| Window | What it does | In screen shares |
|---|---|---|
| `pill` | Small control pill. Runs the camera and tracking, owns the settings. | Hidden (optional) |
| `overlay` | Covers the screen, click-through. Draws ink, laser and pen cursor. | **Visible** (that's the point) |
| `setup` | First-run guide: gestures, camera check, calibration, classroom tips. | Hidden (optional) |

Design choices worth knowing:

- **Pen point = the middle of your four knuckles**, not a fingertip. Fingertips jump a few centimetres when you pinch, which put a hook at the start of every stroke. Knuckles move with your hand but stay still when your fingers change shape, and averaging four of them halves the tracker's jitter.
- **Pinch hysteresis**: a pinch starts below a thumb-index gap of 0.30 hand sizes and ends above 0.45, each held 2 frames, so ink never flickers on and off.
- **A fist is never a pinch**: a curled index finger with the thumb resting on it also brings the tips together. Pinches need the index finger reaching out.
- **Release trim**: opening your fingers drags the pen slightly. Points recorded after the fingers started opening are dropped, so strokes end where you meant.
- **Steady pen**: a One Euro filter (strong smoothing when your hand is still, light when it moves) plus a small dead zone: the pen doesn't move until your hand moves about 8 px' worth, then follows it like a pen on a short string. A still hand gives a still pen, so handwriting doesn't get blobs and kinks. *Pen feel* in setup picks the amount: Responsive, Balanced (default) or Steady.
- **Duster**: an open palm erases inside a circle the width of your palm, sweeping between frames so fast wipes leave no gaps. Wiped strokes split into pieces with blunt ends. Each wipe is one undo step.
- **Drawing area**: a comfortable box in front of you (set in calibration) maps to the whole screen, so small movements cover it without stretching.

## Build

Needs [Rust](https://rustup.rs), Node.js 20+, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```bash
npm ci                         # MediaPipe hand tracker
node scripts/fetch-vendor.mjs  # copies it into ui/vendor and downloads the hand model (~8 MB)
cd src-tauri
cargo install tauri-cli --version "^2.13" --locked
cargo tauri build              # installer in src-tauri/target/release/bundle/
```

Pushing to GitHub builds the Windows installer and Mac app automatically (`.github/workflows/build.yml`). Tag a version (`git tag v0.1.0 && git push --tags`) to publish a release with fixed download links:
`releases/latest/download/AirPen-Setup.exe` and `releases/latest/download/AirPen-Mac.dmg`.

## Test without a camera

- `npm test` runs the gesture engine tests (pinch, point, duster, pen feel, smoothing, fist rejection, stroke trimming) with simulated hands.
- `ui/demo.html` (serve the `ui` folder, e.g. `npx serve ui`) draws with a simulated hand driven by your mouse: hold click to pinch, hold P to point, hold H for an open palm.
- `AIRPEN_SIM=1` when launching the app draws a short scripted sketch a few seconds after start, through the real overlay.

## First real test (checklist)

1. **Camera sharing**: open the Windows Camera app, then join a test Google Meet with your camera on. If both show video, your camera can be shared; otherwise turn your camera off in calls while drawing.
2. Install, open Air Pen, go through setup. In *Check your camera*, the skeleton should follow your hand at 25–30 frames a second.
3. Calibrate: pinch top-left, then bottom-right of a comfortable box in front of your chest.
4. Open a slide, press Alt + P, write a few words, circle something, point with the laser, wipe part of it with an open palm, undo.
5. Start a Meet with yourself on a second device (or record with OBS) and **share your entire screen**: the ink should appear; the pill should not.
6. Things to tune if they feel off: pinch thresholds and smoothing in `ui/gestures.js` (`DEFAULTS`), stroke look in `ui/ink.js`.

## Not done yet

- Shapes that straighten themselves (circles, lines, arrows), ruler, saving a session as an image or PDF
- Choosing which display to draw on (uses the main display)
- Code signing (Windows SmartScreen and macOS Gatekeeper will warn on first open)
- Mac: tested only through the build so far; camera permission comes from `Info.plist`

## Licences

Air Pen is MIT licensed. It includes [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache 2.0, fetched at build time) and [perfect-freehand](https://github.com/steveruizok/perfect-freehand) (MIT, `ui/vendor`).
