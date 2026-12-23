// The pill: runs tracking, owns the state, turns gestures into actions on the computer,
// and sends feedback frames to the overlay.

import { createEngine, boxFromCorners, DEFAULTS } from './gestures.js';
import { Tracker, cameraProblem } from './tracker.js';
import { makeHand, jitter } from './sim-hand.js';
import { ClapListener } from './clap-listener.js';

const T = window.__TAURI__;
const invoke = (cmd, args) => T ? T.core.invoke(cmd, args).catch(e => console.warn(cmd, e)) : Promise.resolve();
const emitTo = (win, ev, payload) => T ? T.event.emitTo(win, ev, payload).catch(() => {}) : undefined;

const $ = id => document.getElementById(id);
const pill = $('pill');

// ---- saved settings ----
// Navigation is a new app, so it has its own settings key; the calibration, feel and
// capture choice carry over from the drawing version, and setup runs again to teach the new gestures.
const KEY = 'airpen.nav.v1';
const read = k => { try { return JSON.parse(localStorage.getItem(k)) || null; } catch { return null; } };
const old = read('airpen.settings.v1') || {};
const settings = {
  feel: 'balanced', box: old.box || DEFAULTS.box, hideFromCapture: old.hideFromCapture ?? true, onboarded: false,
  clap: false, clapSensitivity: 'medium',
  ...(read(KEY) || {}),
};
const save = () => localStorage.setItem(KEY, JSON.stringify(settings));
save();

let enabled = false;
const newEngine = () => createEngine({ box: settings.box, feel: settings.feel, screenAspect: screen.width / screen.height });
let engine = newEngine();
let tracker = new Tracker($('video'));
let setupOpen = false;
const claps = new ClapListener();
let calib = null;          // { step: 1 | 2, first }
let labels = { toggle: 'Alt + P' };
let lastMode = null;
let buttonDown = false;    // so turning off never leaves the mouse button held
let steering = false;      // whether we're currently moving the real cursor

// ---- status ----
const COPY = {
  off: () => ['Air Cursor is off', `${labels.toggle} to start`],
  starting: () => ['Starting camera…', 'Runs on this computer'],
  lost: () => ['Show your hand', 'Hold it up to the camera'],
  ready: () => ['Ready', 'Point to move the cursor'],
  pointing: () => ['Moving', 'Thumb clicks · two fingers drag'],
  tapping: () => ['Clicking', 'Lift your thumb to click'],
  dragging: () => ['Dragging', 'Lower a finger to drop'],
  palm: () => ['Palm', 'Rest, then ↑↓ scroll, ← → back / forward'],
  zooming: () => ['Zooming', 'Spread or close your hands'],
  scrolling: () => ['Scrolling', 'Close your hand to stop'],
};

function setStatus(mode, title, hint) {
  pill.dataset.mode = mode;
  const [t, h] = title !== undefined ? [title, hint] : (COPY[mode] || COPY.off)();
  for (const [el, text] of [[$('title'), t], [$('hint'), h]]) {
    if (el.textContent !== text) { el.textContent = text; el.classList.remove('swap'); void el.offsetWidth; el.classList.add('swap'); }
  }
}

// ---- actions on the computer ----
async function act(cmd, args) {
  if (!T) return;
  try {
    await T.core.invoke(cmd, args);
  } catch (e) {
    const text = String(e || 'That didn\'t work');
    emitTo('overlay', 'aircursor:toast', { text, error: true });
    invoke('ui_log', { msg: `${cmd}: ${text}` });
  }
}

function perform(f) {
  if (f.move) { invoke('nav_move', { x: f.x, y: f.y }); steering = true; }
  else if (steering) { invoke('nav_release'); steering = false; }
  for (const ev of f.events) {
    if (ev.type === 'down') { buttonDown = true; act('nav_button', { down: true }); }
    if (ev.type === 'up') { buttonDown = false; act('nav_button', { down: false }); }
    if (ev.type === 'zoom') act('nav_zoom', { steps: ev.steps });
    if (ev.type === 'back') act('nav_back');
    if (ev.type === 'forward') act('nav_forward');
    if (ev.type === 'scroll') act('nav_scroll', { delta: ev.delta });
  }
}

function letGo() {
  if (buttonDown) { buttonDown = false; act('nav_button', { down: false }); }
  if (steering) { invoke('nav_release'); steering = false; }
}

// ---- tracking ----
function onFrame(hands, t, aspect) {
  if (handCheck) checkForHand(hands);
  const f = engine.update(hands, t, aspect);

  if (calib) {
    // While calibrating, pinches mark corners and nothing acts on the computer.
    const ps = f.events.find(e => e.type === 'tapStart');
    if (ps?.raw) markCorner(ps.raw);
    letGo();
    emitTo('overlay', 'aircursor:frame', { mode: f.mode === 'lost' ? 'lost' : 'ready', x: f.x, y: f.y, events: [] });
  } else {
    perform(f);
    emitTo('overlay', 'aircursor:frame', { mode: f.mode, x: f.x, y: f.y, events: f.events, palm: f.palm, zoom: f.zoom });
    lightFrom(f.x, f.y);
  }
  if (setupOpen) emitTo('setup', 'aircursor:hand', { hands, mode: f.mode, raw: f.raw || null, box: engine.config.box, calib: calib?.step || 0, fps: tracker.fps, camFps: tracker.camFps, detectMs: Math.round(tracker.detectMs), delegate: tracker.delegate });

  const shown = f.mode === 'palm' && f.palm?.scrolling ? 'scrolling' : f.mode;
  if (!calib && shown !== lastMode) { lastMode = shown; setStatus(shown); }
}

// ---- "is anyone there?" ----
// When a clap turned the camera on, a hand must show up within 4 seconds of the first camera
// picture, or it turns itself off again: a false alarm never leaves the camera running.
// Alt + P and clicking the pill are deliberate, so they skip this.
const HAND_WAIT_MS = 4000, CAMERA_WAIT_MS = 10000;
let handCheck = null;      // { timer, started, seen }
let offNote = null;

function armHandCheck(ms) {
  clearTimeout(handCheck.timer);
  handCheck.timer = setTimeout(async () => {
    if (!handCheck) return;
    invoke('ui_log', { msg: 'clap: no hand seen, turned off' });
    await stop();
    setStatus('off', 'No hand seen', 'Camera turned off');
    offNote = setTimeout(() => { if (!enabled) setStatus('off'); }, 4000);
  }, ms);
}
function endHandCheck() { if (handCheck) { clearTimeout(handCheck.timer); handCheck = null; } }
function checkForHand(hands) {
  if (!handCheck.started) { handCheck.started = true; armHandCheck(HAND_WAIT_MS); }
  // A few pictures with a hand in them, so one mistaken glimpse doesn't count.
  if (hands?.length && ++handCheck.seen >= 3) endHandCheck();
}

async function start({ byClap = false } = {}) {
  if (enabled) return;
  enabled = true;
  clearTimeout(offNote);
  endHandCheck();
  claps.setStrict(false);
  if (byClap) { handCheck = { timer: 0, started: false, seen: 0 }; }
  setStatus('starting');
  await invoke('set_pen', { enabled: true });
  try {
    engine = newEngine();
    lastMode = null;
    await tracker.start(onFrame);
    // Turned off while the camera was still starting: don't leave it running.
    if (!enabled) { tracker.stop(); return; }
    // If the camera never delivers a picture, don't wait for it forever either.
    if (handCheck && !handCheck.started) armHandCheck(CAMERA_WAIT_MS);
    setStatus('lost');
  } catch (e) {
    console.error(e);
    enabled = false;
    endHandCheck();
    claps.setStrict(true);
    tracker.stop();
    await invoke('set_pen', { enabled: false });
    const [t, h] = cameraProblem(e);
    setStatus('error', t, h);
  }
}

async function stop() {
  if (!enabled) return;
  enabled = false;
  endHandCheck();
  claps.setStrict(true);
  calib = null;
  tracker.stop();
  letGo();
  emitTo('overlay', 'aircursor:frame', { mode: 'off', x: 0.5, y: 0.5, events: [] });
  setStatus('off');
  setTimeout(() => { if (!enabled) invoke('set_pen', { enabled: false }); }, 250); // let the ring fade
}

const toggle = (how) => (enabled ? stop() : start(how));

// ---- calibration ----
function startCalibration() {
  endHandCheck();
  calib = { step: 1, first: null };
  setStatus('calibrating', 'Calibrating', 'Point, thumb-tap the top-left');
  emitTo('setup', 'aircursor:calib', { step: 1 });
  if (!enabled) start();
}

function markCorner(raw) {
  if (calib.step === 1) {
    calib = { step: 2, first: raw };
    setStatus('calibrating', 'Calibrating', 'Now thumb-tap the bottom-right');
    emitTo('setup', 'aircursor:calib', { step: 2 });
    return;
  }
  const box = boxFromCorners(calib.first, raw);
  if (!box) {
    calib = { step: 1, first: null };
    setStatus('calibrating', 'Too small, try again', 'Thumb-tap the top-left');
    emitTo('setup', 'aircursor:calib', { step: 1, error: 'Those two points were too close. Spread them wider.' });
    return;
  }
  settings.box = box; save();
  engine.setBox(box);
  calib = null;
  lastMode = null;
  emitTo('setup', 'aircursor:calib', { step: 'done', box });
}

function resetCalibration() {
  settings.box = DEFAULTS.box; save();
  engine.setBox(DEFAULTS.box);
  calib = null;
  emitTo('setup', 'aircursor:calib', { step: 'done', box: DEFAULTS.box });
}

// ---- simulated hand (no camera): for testing builds ----
async function simulate() {
  if (enabled) await stop();
  enabled = true;
  await invoke('set_pen', { enabled: true });
  engine = newEngine();
  lastMode = null;
  const b = settings.box, wait = ms => new Promise(r => setTimeout(r, ms));
  let t = performance.now(), seed = 1;
  const hand = (x, y, pose) => jitter(makeHand({ pose, cx: 1 - (b.x0 + x * (b.x1 - b.x0)), cy: b.y0 + y * (b.y1 - b.y0) }), 0.002, seed++);
  const go = async (frames) => { for (const f of frames) { if (!enabled) return; onFrame(f, (t += 45), 16 / 9); await wait(45); } };
  const path = (x0, y0, x1, y1, pose, n = 12) => Array.from({ length: n + 1 }, (_, i) => [hand(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n, pose)]);
  const hold = (x, y, pose, n) => Array.from({ length: n }, () => [hand(x, y, pose)]);
  const gun = (x, y, n) => Array.from({ length: n }, () => [jitter(makeHand({ pose: 'point', thumb: 'up', cx: 1 - (b.x0 + x * (b.x1 - b.x0)), cy: b.y0 + y * (b.y1 - b.y0) }), 0.002, seed++)]);
  await go(path(0.5, 0.5, 0.3, 0.35, 'point', 14));              // move
  await go([...gun(0.3, 0.35, 4), ...hold(0.3, 0.35, 'point', 3), ...gun(0.3, 0.35, 4)]); // thumb tap = click
  await go(path(0.3, 0.35, 0.6, 0.5, 'point', 12));
  await go([...hold(0.6, 0.5, 'two', 6), ...path(0.6, 0.5, 0.75, 0.6, 'two', 10), ...hold(0.75, 0.6, 'point', 5)]); // two fingers: drag and drop
  await go(hold(0.6, 0.5, 'palm', 8));                             // rest the palm: arms
  await go(path(0.6, 0.5, 0.6, 0.25, 'palm', 12));                 // move up: scrolls down
  await go(hold(0.6, 0.25, 'fist', 6));
  await go(hold(0.6, 0.5, 'palm', 8));
  await go(path(0.6, 0.5, 0.4, 0.5, 'palm', 5));                   // swipe left: back
  await go(hold(0.4, 0.5, 'palm', 24));                            // cooldown, rest again
  await go(path(0.4, 0.5, 0.6, 0.5, 'palm', 5));                   // swipe right: forward
  await go(hold(0.4, 0.5, 'fist', 6));
  const two = (d, n) => Array.from({ length: n }, (_, i) => [hand(0.5 - d(i), 0.5, 'pinch'), hand(0.5 + d(i), 0.5, 'pinch')]);
  await go(two(i => 0.1 + i * 0.012, 14));                         // zoom in
  await go(hold(0.5, 0.5, 'fist', 6));
  setStatus(pill.dataset.mode, 'Simulation done', `${labels.toggle} to stop`);
}

// ---- clap control: a double clap turns Air Cursor on or off ----
let clapMeter = false;

async function onDoubleClap() {
  // When Air Cursor is off, a "double clap" right after typing or using the mouse was probably
  // two keystrokes (the keyboard sits next to the mic): ignore it.
  if (!enabled && T) {
    const ms = await T.core.invoke('ms_since_input').catch(() => Infinity);
    if (ms < 1000) {
      invoke('ui_log', { msg: `double clap ignored: keyboard or mouse used ${ms} ms ago` });
      emitTo('setup', 'aircursor:clap', { type: 'ignored', reason: 'typing' });
      return;
    }
  }
  emitTo('setup', 'aircursor:clap', { type: 'double' });
  await toggle({ byClap: true });
  claps.chime(enabled);
}

// Clap control stays switched on until you switch it off. If the microphone isn't available
// right now (still starting up, unplugged, in use), keep trying quietly instead of giving up.
let clapRetry = null, clapDelay = 0, clapStarting = false;
const clapState = extra => emitTo('setup', 'aircursor:clap', { type: 'state', on: settings.clap, ...extra });

async function setClap(on) {
  settings.clap = on; save();
  clearTimeout(clapRetry); clapDelay = 0;
  if (!on) { claps.stop(); clapState(); return; }
  await startClaps();
}

async function startClaps() {
  if (clapStarting || !settings.clap) return;
  clapStarting = true;
  clearTimeout(clapRetry);
  try {
    await claps.start({
      double: onDoubleClap,
      clap: () => emitTo('setup', 'aircursor:clap', { type: 'clap' }),
      other: () => emitTo('setup', 'aircursor:clap', { type: 'other' }),
      burst: () => emitTo('setup', 'aircursor:clap', { type: 'burst' }),
      level: e => emitTo('setup', 'aircursor:clap', { type: 'level', db: e.db, bg: e.bg }),
      lost: () => { invoke('ui_log', { msg: 'clap: microphone lost' }); retryClaps(); },
    }, settings.clapSensitivity);
    if (!settings.clap) { claps.stop(); return; }   // switched off while it was starting
    clapMic = await defaultMic();
    claps.setMeter(clapMeter);
    clapDelay = 0;
    clapState();
  } catch (e) {
    console.error(e);
    claps.stop();
    const n = e?.name || '';
    const why = n === 'NotAllowedError' ? 'Microphone blocked. Allow it in Windows microphone settings.'
      : n === 'NotFoundError' ? 'No microphone found. It will start when one is connected.'
      : `Microphone unavailable (${e?.message || n || 'unknown error'}). Trying again.`;
    invoke('ui_log', { msg: `clap: ${why}` });
    clapState({ error: why });
    retryClaps();
  } finally { clapStarting = false; }
}
function retryClaps() {
  if (!settings.clap) return;
  clearTimeout(clapRetry);
  clapDelay = Math.min(30000, clapDelay ? clapDelay * 2 : 1500);
  clapRetry = setTimeout(startClaps, clapDelay);
}
// Sleep and unplugging can leave a microphone that looks open but hears nothing.
async function checkClaps() {
  if (!settings.clap || clapStarting || !claps.running) return;
  if (!(await claps.healthy()) && settings.clap && !clapStarting) {
    invoke('ui_log', { msg: 'clap: microphone went quiet, reopening' });
    claps.stop();
    startClaps();
  }
}
setInterval(checkClaps, 15000);
// Follow Windows to a new default microphone. Only when it really changed: opening the mic of a
// Bluetooth headset announces a device change too, and reopening then would go round in circles.
const defaultMic = async () => (await navigator.mediaDevices.enumerateDevices().catch(() => []))
  .find(d => d.kind === 'audioinput' && d.deviceId === 'default')?.groupId ?? null;
let clapMic = null;
navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
  if (!settings.clap || clapStarting) return;
  const mic = await defaultMic();
  if (claps.running && mic === clapMic) return;
  claps.stop();
  startClaps();
});

// ---- commands (hotkeys, tray, setup window) ----
function command(cmd) {
  invoke('ui_log', { msg: `command ${cmd}` });
  if (cmd === 'toggle') return toggle();
  if (cmd === 'sim') return simulate();
}

$('power').addEventListener('click', () => toggle());
$('more').addEventListener('click', () => invoke('open_setup'));

if (T) {
  T.event.listen('aircursor:cmd', e => command(e.payload));
  T.event.listen('aircursor:setup', e => {
    const m = e.payload || {};
    if (m.open !== undefined) setupOpen = m.open;
    if (m.calibrate === 'start') startCalibration();
    if (m.calibrate === 'cancel') { calib = null; lastMode = null; }
    if (m.calibrate === 'reset') resetCalibration();
    if (m.pen === 'on') start();
    if (m.pen === 'off') stop();
    if (m.glass !== undefined) { settings.glass = m.glass; save(); applyGlass(); }
    if (m.hideFromCapture !== undefined) { settings.hideFromCapture = m.hideFromCapture; save(); invoke('set_hidden_from_capture', { hidden: m.hideFromCapture }); }
    if (m.onboarded) { settings.onboarded = true; save(); }
    if (m.feel) { settings.feel = m.feel; save(); engine.setFeel(m.feel); }
    if (m.clap !== undefined) setClap(m.clap);
    if (m.clapSensitivity) { settings.clapSensitivity = m.clapSensitivity; save(); claps.setSensitivity(m.clapSensitivity); }
    if (m.clapMeter !== undefined) { clapMeter = m.clapMeter; claps.setMeter(clapMeter); }
    if (m.hello) emitTo('setup', 'aircursor:settings', { ...settings, enabled, labels, clapRunning: claps.running });
  });
  invoke('hotkey_labels').then(list => {
    if (Array.isArray(list)) for (const [name, label] of list) labels[name] = label;
    if (!enabled) setStatus('off');
  });
  invoke('set_hidden_from_capture', { hidden: settings.hideFromCapture });
  applyGlass();
  if (!settings.onboarded) invoke('open_setup');
  if (settings.clap) setClap(true);
}

// ---- Liquid Glass ----
// Windows blurs the desktop behind the pill (see glass.rs); the pill only adds a light tint,
// so the glass takes on the colour of what's behind it. Without it, a frosted CSS look.
function applyGlass() {
  const want = settings.glass ?? true;
  invoke('set_glass', { on: want }).then(ok => document.documentElement.classList.toggle('native-glass', ok === true));
}
// The rim's highlight turns toward your hand, like light catching the edge of real glass.
let lightAt = 0;
function lightFrom(x, y) {
  const now = performance.now();
  if (now - lightAt < 50 || x == null) return;
  lightAt = now;
  const ang = Math.atan2(y - 0.04, x - 0.5) * 180 / Math.PI + 90;
  document.documentElement.style.setProperty('--light', ang.toFixed(0) + 'deg');
}

window.addEventListener('beforeunload', letGo);
setStatus('off');
window.aircursor = { command, start, stop, settings }; // for debugging
