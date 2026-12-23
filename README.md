# Air Cursor

Control your computer with your hands, through your webcam. Point to move the cursor, tap your thumb to click, move an open palm to scroll, swipe it left or right to go back or forward, pinch with both hands to zoom.

- Windows (Mac later). Hand tracking runs on your computer (Google MediaPipe); no video is saved or sent anywhere
- Your mouse and trackpad keep working the whole time
- **Alt + P** turns it on and off, or **double clap** (optional, switch it on in setup)

## Gestures

| Gesture | Does |
|---|---|
| **Point, thumb up** (like a finger gun) | Moves the cursor. Relax your hand and the cursor stays where it is |
| **Tap your thumb** down against your hand and lift it | Click. Two quick taps = double-click |
| **Raise two fingers** (index and middle), move, lower one | Drag or select. Aim with one finger first: the press lands exactly there |
| **Open palm, rest, move up or down** | Scroll. The page follows your hand, like dragging a touch screen. For long pages, close your hand, move back, open and go again |
| **Open palm, rest, swipe left** | Back (Alt + Left: browsers, File Explorer, most apps with history) |
| **Open palm, rest, swipe right** | Forward (Alt + Right) |
| **Pinch with both hands**, spread or close | Zoom in or out (Ctrl + mouse wheel) |

**Double clap** (opt-in): two quick claps turn Air Cursor on or off, even when your hands aren't in view.

The open palm waits until it has rested still for a moment; the arrows around the cursor turn blue when it's ready. That way raising or lowering your hand never scrolls or swipes by accident.

## How it works

```
webcam ─▶ MediaPipe hand tracker (21 points per hand, up to 2 hands, on this computer)
       ─▶ gesture engine: point / thumb tap / palm / two-hand zoom, smoothing   ui/gestures.js
       ─▶ actions on Windows: cursor, clicks, scrolling, keys               src-tauri/src/input.rs
       ─▶ feedback on screen: cursor ring, click ripple, scroll, zoom       ui/feedback.js
microphone (optional) ─▶ double-clap detector on the audio thread       ui/clap.js, clap-worklet.js
```

Three windows:

| Window | What it does |
|---|---|
| `pill` | Small control pill. Runs the camera and tracking, owns the settings, sends actions. |
| `overlay` | Covers the screen, click-through. Draws the gesture feedback. |
| `setup` | First-run guide: gestures, camera check, calibration, tips. |

Design choices worth knowing:

- **Cursor point = the middle of your four knuckles**, not a fingertip. Fingertips and the thumb move when you click, which would drag the cursor off what you aimed at. Knuckles move with your hand but stay still when your fingers change shape, and averaging four of them halves the tracker's jitter.
- **Steady cursor**: a One Euro filter (strong smoothing when your hand is still, light when it moves) plus a small dead zone, so a still hand gives a still cursor. *Cursor feel* in setup: Responsive, Balanced (default) or Steady.
- **Smooth movement between camera frames**: the camera gives about 22–30 positions a second; a small thread glides the real cursor toward the latest one about 120 times a second.
- **Thumb tap click**: the thumb counts as down when its tip is within 0.17 hand sizes of the side of the index or middle finger, and up again above 0.24 (the gap stops flicker; a raised "finger gun" thumb sits around 0.3–0.45). The cursor holds still while the thumb is down, so the click lands where you aimed. The click fires when the thumb lifts, only if it was up before and came back up within 0.7 s, so pointing with your thumb resting tucked in never clicks or holds the button.
- **Two-finger drag**: the mouse button goes down once index and middle finger have been out, with the others folded, for 0.13 s (0.35 s if you weren't pointing first), so opening the whole hand doesn't grab things. The cursor stays on the press point until your hand really moves. It drops where it was when a finger has been down for 0.12 s, so a brief tracking slip doesn't let go; opening or closing the hand, or losing it, always drops. While the button is held the cursor moves with real mouse input rather than being placed, which some apps need for drags and selections.
- **Scrolling** is sent in small wheel steps (smooth in browsers, Office and most modern apps), about two screens of page per full-height hand movement.
- **Zoom**: both hands pinching; one Ctrl + wheel notch per 12 % change in the distance between your hands. A fist is never a pinch.
- **Control area**: a comfortable box in front of you (set in calibration) maps to the whole screen.
- Windows doesn't let normal apps send input to apps running as administrator; gestures can't control those.
- **Two hands in view pause swipes and scrolling**, so clapping in front of the camera never also goes back, forward or scrolls.

### Double clap (`ui/clap.js`)

The microphone sound is checked in 128-sample blocks (about 3 ms) on the audio thread. Only the last fraction of a second is held in memory, constantly overwritten: nothing is saved or sent, and no speech is recognised. A clap is:

1. **sudden and loud**: 17 dB above the room's background level (13 / 22 dB on high / low sensitivity; the background keeps adapting, so a fan or a video that never stops doesn't block claps) and 9 dB above the block before (speech and music swell up; claps don't);
2. **short**: faded by 9 dB within 90 ms (speech and music hold their level);
3. **finished**: still down 100 ms after it began (a consonant like "t" is short too, but a vowel follows straight away);
4. **the right tone**: much of its energy is at 700–3000 Hz and it is noise-like. Knocks and footsteps are lower and hollow, mouse clicks and many keys are higher, drips are a single note. Cupped, deeper claps are allowed for separately.

A **double clap** is two claps 0.12–0.7 s apart, of similar loudness, followed by no other sudden sound for 0.35 s, so applause and drum beats don't count. After a double clap, claps are ignored for a second. When Air Cursor is off, a double clap is also ignored if the keyboard or mouse was used in the second before (laptop keyboards sit next to the mic). 

**Turning on is stricter than turning off**, because a false alarm switches the camera on. While Air Cursor is off, a double clap must also stand alone (no other sudden sound for 0.8 s before or 0.5 s after) where sounds much quieter than the clap don't count. And when a clap turns the camera on, a hand has to show up within 4 seconds of the first picture, or it turns itself off again. Alt + P and clicking the pill skip that check.

Checked on real recordings from [ESC-50](https://github.com/karolpiczak/ESC-50) (used for testing only, not included here), medium sensitivity, turning on. The clap rows replay real claps as a double clap, through simulated microphones and rooms:

| | 0.8.0 | 0.8.1 | Now |
| --- | --- | --- | --- |
| False alarms: 17 kinds of everyday sound used for tuning (680 clips) | 93 | 6 | 15 |
| False alarms: 32 other kinds, not used for tuning (1280 clips) | 15 | 0 | 1 |
| Double clap heard: good microphone | 82% | 72% | 82% |
| ...dull microphone | 68% | 30% | 75% |
| ...echoey room | 35% | 30% | 68% |
| ...quiet microphone | 20% | 15% | 80% |

The limits are wide on purpose: microphones colour sound a lot, and the 4-second hand check cleans up the few false alarms. If the microphone isn't available (starting up, unplugged, after sleep), clap control keeps trying instead of switching itself off.

Setup shows a live meter, what it heard, and what checking costs on your computer (measured: a tiny fraction of one processor core).

## Look and feel

The interface follows Apple's [Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines) for macOS. All colours and type live in `ui/theme.css`:

- HIG system colours (2025 values), with light, dark and increased-contrast versions. The app follows the Windows light/dark setting. System blue marks anything active.
- macOS text styles: 13 px body, 26 px bold titles. SF Pro is licensed for Apple platforms only, so on Windows the font stack uses Segoe UI Variable.
- The pill is Liquid Glass, drawn in CSS: a frosted tint, a rim that catches the light on the side facing your hand, and an inner glow. A real blur of the desktop behind it (Windows acrylic, `src-tauri/src/glass.rs`) is switched off for now: on Windows 11 it added a title bar to the borderless pill. On-screen hints and setup controls use the same glass rim and capsule shapes. The setup window uses grouped rows with switches and segmented controls, like System Settings.
- Respects Reduce Motion and shows a visible focus ring for keyboard use.

## Download and updates

Website: https://air-cursor-app.vercel.app (the `website/` folder, deployed by Vercel on every push).

Tagged versions (`v0.6.0` and so on) publish a GitHub release with fixed names, so these links always give the newest version:

- https://github.com/Dev-Singhal/Air-Pen/releases/latest/download/AirCursor-Setup.exe

Installed copies check `latest.json` on the newest release shortly after starting and every two hours, then offer "Install update and restart" in the tray menu and the setup window. Updates are signed with Air Cursor's update key: the public half is in `tauri.conf.json`, and the private key and its password are the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Without them a release still builds, just without `latest.json`.

To ship a new version: bump `version` in `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`, then publish a GitHub release with a new tag such as `v0.7.1`. Releases are Windows-only for now; the Mac build runs only when started by hand (Actions → Run workflow).

## Build

Needs [Rust](https://rustup.rs), Node.js 20+, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```bash
npm ci                         # MediaPipe hand tracker
node scripts/fetch-vendor.mjs  # copies it into ui/vendor and downloads the hand model (~8 MB)
cd src-tauri
cargo install tauri-cli --version "^2.13" --locked
cargo tauri build              # installer in src-tauri/target/release/bundle/
```

Pushing to GitHub builds the Windows installer automatically (`.github/workflows/build.yml`). Tag a version (`git tag v0.2.0 && git push --tags`) to publish a release with a fixed download link: `releases/latest/download/AirCursor-Setup.exe`.

## Test without a camera

- `npm test` also runs the clap detector tests: double claps at different speeds and over background noise, and no trigger from single claps, slow claps, applause, speech with sharp consonants, typing or music with a beat.
- `npm test` runs the gesture engine tests (point, thumb-tap click, double-click, cursor hold, scrolling, back/forward, accidental-gesture guards, two-hand zoom, dead zone) with simulated hands.
- `ui/demo.html` (serve the `ui` folder, e.g. `npx serve ui`) shows the feedback with a simulated hand driven by your mouse.
- `AIRPEN_SIM=1` when launching the app runs a short scripted sequence a few seconds after start.

## Not done yet

- Mac (needs its own input code and the Accessibility permission)
- Right-click
- Choosing which display to control (uses the main display)
- Code signing (Windows SmartScreen warns on first open)

## Licence

Air Cursor is MIT licensed. It includes [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache 2.0, fetched at build time).
