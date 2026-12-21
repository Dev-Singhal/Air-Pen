// The pill: owns the pen state, runs tracking, and sends pen frames to the overlay.

import { createEngine, boxFromCorners, DEFAULTS } from './gestures.js';
import { Tracker, cameraProblem } from './tracker.js';
import { COLORS, SIZES } from './ink.js';
import { makeHand, jitter } from './sim-hand.js';

const T = window.__TAURI__;
const invoke = (cmd, args) => T ? T.core.invoke(cmd, args).catch(e => console.warn(cmd, e)) : Promise.resolve();
const emitTo = (win, ev, payload) => T ? T.event.emitTo(win, ev, payload).catch(() => {}) : undefined;

const $ = id => document.getElementById(id);
const pill = $('pill');

// ---- saved settings ----
const KEY = 'airpen.settings.v1';
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();
const settings = {
  color: 0, size: 0, fadeInk: false, feel: 'balanced', box: DEFAULTS.box, hideFromCapture: true, onboarded: false,
  ...saved,
};
// v0.1.3 retuned the pen (four knuckles + dead zone): move everyone to the new default feel once.
if ((settings.tuning || 0) < 2) { settings.feel = 'balanced'; settings.tuning = 2; }
const save = () => localStorage.setItem(KEY, JSON.stringify(settings));
save();

let enabled = false;
let engine = createEngine({ box: settings.box, feel: settings.feel, screenAspect: screen.width / screen.height });
let tracker = new Tracker($('video'));
let setupOpen = false;
let calib = null; // { step: 1 | 2, first }
let labels = { toggle: 'Alt + P' };
let lastMode = null;

// ---- status ----
const COPY = {
  off: () => ['Air Pen is off', `${labels.toggle} to start`],
  starting: () => ['Starting camera…', 'Runs on this computer'],
  lost: () => ['Show your hand', 'Hold it up to the camera'],
  ready: () => ['Ready', 'Pinch to draw, point to aim'],
  drawing: () => ['Drawing', 'Open your fingers to lift'],
  pointing: () => ['Laser', 'Pinch to draw'],
  erasing: () => ['Duster', 'Wipe over ink to erase'],
};

function setStatus(mode, title, hint) {
  pill.dataset.mode = mode;
  const [t, h] = title !== undefined ? [title, hint] : (COPY[mode] || COPY.off)();
  for (const [el, text] of [[$('title'), t], [$('hint'), h]]) {
    if (el.textContent !== text) { el.textContent = text; el.classList.remove('swap'); void el.offsetWidth; el.classList.add('swap'); }
  }
}

function paintStyle() {
  pill.style.setProperty('--ink-color', COLORS[settings.color].hex);
  pill.style.setProperty('--size-h', settings.size ? '6px' : '2.5px');
  $('swatch').title = `Ink colour: ${COLORS[settings.color].name}`;
  $('size').title = `Pen size: ${SIZES[settings.size].name}`;
  emitTo('overlay', 'airpen:style', { color: settings.color, size: settings.size, fadeInk: settings.fadeInk });
}

// ---- tracking ----
function onFrame(lm, t, aspect) {
  const f = engine.update(lm, t, aspect);
  let events = f.events;

  if (calib) {
    // While calibrating, pinches mark corners instead of drawing.
    events = [];
    if (f.events.some(e => e.type === 'strokeStart') && f.raw) markCorner(f.raw);
  }

  emitTo('overlay', 'airpen:pen', { mode: calib ? (f.mode === 'lost' ? 'lost' : 'ready') : f.mode, x: f.x, y: f.y, eraser: calib ? null : f.eraser, events });
  if (setupOpen) emitTo('setup', 'airpen:hand', { lm, mode: f.mode, raw: f.raw || null, box: engine.config.box, calib: calib?.step || 0, fps: tracker.fps, camFps: tracker.camFps, detectMs: Math.round(tracker.detectMs), delegate: tracker.delegate });

  if (!calib && f.mode !== lastMode) { lastMode = f.mode; setStatus(f.mode); }
}

async function start() {
  if (enabled) return;
  enabled = true;
  setStatus('starting');
  await invoke('set_pen', { enabled: true });
  paintStyle();
  try {
    engine = createEngine({ box: settings.box, feel: settings.feel, screenAspect: screen.width / screen.height });
    lastMode = null;
    await tracker.start(onFrame);
    // Turned off while the camera was still starting: don't leave it running.
    if (!enabled) { tracker.stop(); return; }
    setStatus('lost');
  } catch (e) {
    console.error(e);
    enabled = false;
    tracker.stop();
    await invoke('set_pen', { enabled: false });
    const [t, h] = cameraProblem(e);
    setStatus('error', t, h);
  }
}

async function stop() {
  if (!enabled) return;
  enabled = false;
  calib = null;
  tracker.stop();
  emitTo('overlay', 'airpen:pen', { mode: 'off', x: 0.5, y: 0.5, events: [] });
  emitTo('overlay', 'airpen:ink', 'clear');
  setStatus('off');
  setTimeout(() => { if (!enabled) invoke('set_pen', { enabled: false }); }, 360); // let the ink fade first
}

const toggle = () => (enabled ? stop() : start());

// ---- calibration ----
function startCalibration() {
  calib = { step: 1, first: null };
  setStatus('calibrating', 'Calibrating', 'Pinch the top-left corner');
  emitTo('setup', 'airpen:calib', { step: 1 });
  if (!enabled) start();
}

function markCorner(raw) {
  if (calib.step === 1) {
    calib = { step: 2, first: raw };
    setStatus('calibrating', 'Calibrating', 'Now pinch the bottom-right');
    emitTo('setup', 'airpen:calib', { step: 2 });
    return;
  }
  const box = boxFromCorners(calib.first, raw);
  if (!box) {
    calib = { step: 1, first: null };
    setStatus('calibrating', 'Too small, try again', 'Pinch the top-left corner');
    emitTo('setup', 'airpen:calib', { step: 1, error: 'Those two points were too close. Spread them wider.' });
    return;
  }
  settings.box = box; save();
  engine.setBox(box);
  calib = null;
  lastMode = null;
  emitTo('setup', 'airpen:calib', { step: 'done', box });
}

function resetCalibration() {
  settings.box = DEFAULTS.box; save();
  engine.setBox(DEFAULTS.box);
  calib = null;
  emitTo('setup', 'airpen:calib', { step: 'done', box: DEFAULTS.box });
}

// ---- simulated hand (no camera): for testing builds and recording demos ----
async function simulate() {
  if (enabled) await stop();
  enabled = true;
  await invoke('set_pen', { enabled: true });
  paintStyle();
  engine = createEngine({ box: settings.box, feel: settings.feel, screenAspect: screen.width / screen.height });
  lastMode = null;
  const b = settings.box, wait = ms => new Promise(r => setTimeout(r, ms));
  let t = performance.now(), seed = 1;
  const at = (x, y, pose) => {
    const cx = 1 - (b.x0 + x * (b.x1 - b.x0)), cy = b.y0 + y * (b.y1 - b.y0);
    onFrame(jitter(makeHand({ pose, cx, cy }), 0.002, seed++), (t += 33), 16 / 9);
  };
  const go = async (pts, pose) => { for (const [x, y] of pts) { if (!enabled) return; at(x, y, pose); await wait(33); } };
  const line = (x0, y0, x1, y1, n = 20) => Array.from({ length: n + 1 }, (_, i) => [x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n]);
  const circle = (cx, cy, r, n = 48) => Array.from({ length: n + 1 }, (_, i) => [cx + Math.cos(i / n * 7) * r, cy + Math.sin(i / n * 7) * r * 1.6]);
  await go(line(0.5, 0.5, 0.3, 0.3, 15), 'fist');
  await go(circle(0.3, 0.3, 0.06), 'pinch');
  await go(line(0.36, 0.3, 0.4, 0.6, 10), 'fist');
  command('color:2');
  await go(line(0.4, 0.6, 0.7, 0.6, 24), 'pinch');
  await go(line(0.7, 0.6, 0.55, 0.45, 10), 'fist');
  await go(line(0.55, 0.45, 0.55, 0.75, 14), 'palm'); // wipe through the red line
  await go(line(0.55, 0.75, 0.6, 0.4, 10), 'fist');
  await go(line(0.6, 0.4, 0.85, 0.35, 30), 'point');
  setStatus(pill.dataset.mode, 'Simulation done', `${labels.toggle} to stop`);
}

// ---- commands (hotkeys, tray, setup window) ----
function command(cmd) {
  invoke('ui_log', { msg: `command ${cmd}` });
  if (cmd === 'toggle') return toggle();
  if (cmd === 'sim') return simulate();
  if (cmd === 'undo') return emitTo('overlay', 'airpen:ink', 'undo');
  if (cmd === 'clear') return emitTo('overlay', 'airpen:ink', 'clear');
  if (cmd === 'size') { settings.size = (settings.size + 1) % SIZES.length; save(); return paintStyle(); }
  if (cmd === 'fade') {
    settings.fadeInk = !settings.fadeInk; save(); paintStyle();
    return setStatus(pill.dataset.mode, settings.fadeInk ? 'Glowing ink on' : 'Glowing ink off', settings.fadeInk ? 'Red strokes that fade away' : 'Strokes stay until cleared');
  }
  if (cmd.startsWith('color:')) {
    settings.color = Number(cmd.slice(6)) % COLORS.length; save(); paintStyle();
    $('swatch').classList.remove('bump'); void $('swatch').offsetWidth; $('swatch').classList.add('bump');
  }
}

$('power').addEventListener('click', toggle);
$('swatch').addEventListener('click', () => command(`color:${(settings.color + 1) % COLORS.length}`));
$('size').addEventListener('click', () => command('size'));
$('more').addEventListener('click', () => invoke('open_setup'));

if (T) {
  T.event.listen('airpen:cmd', e => command(e.payload));
  T.event.listen('airpen:overlay-ready', () => paintStyle());
  T.event.listen('airpen:setup', e => {
    const m = e.payload || {};
    if (m.open !== undefined) setupOpen = m.open;
    if (m.calibrate === 'start') startCalibration();
    if (m.calibrate === 'cancel') { calib = null; lastMode = null; }
    if (m.calibrate === 'reset') resetCalibration();
    if (m.pen === 'on') start();
    if (m.pen === 'off') stop();
    if (m.hideFromCapture !== undefined) { settings.hideFromCapture = m.hideFromCapture; save(); invoke('set_hidden_from_capture', { hidden: m.hideFromCapture }); }
    if (m.onboarded) { settings.onboarded = true; save(); }
    if (m.feel) {
      settings.feel = m.feel; save();
      engine.setFeel(m.feel);
    }
    if (m.hello) emitTo('setup', 'airpen:settings', { ...settings, enabled, labels });
  });
  invoke('hotkey_labels').then(list => {
    if (Array.isArray(list)) for (const [name, label] of list) labels[name] = label;
    if (!enabled) setStatus('off');
  });
  invoke('set_hidden_from_capture', { hidden: settings.hideFromCapture });
  if (!settings.onboarded) invoke('open_setup');
}

paintStyle();
setStatus('off');
window.airpen = { command, start, stop, settings }; // for debugging
