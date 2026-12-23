// Setup window: gesture guide, camera check, calibration, classroom tips.

import { makeHand } from './sim-hand.js';
import { ClapDetector } from './clap.js';

const T = window.__TAURI__;
const toPill = (msg) => T ? T.event.emitTo('pill', 'aircursor:setup', msg).catch(() => {}) : undefined;
const invoke = (cmd, args) => T ? T.core.invoke(cmd, args).catch(() => {}) : Promise.resolve();
const $ = id => document.getElementById(id);

const BONES = [[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],
  [9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];
const MODE_WORDS = { lost: 'No hand in view', ready: 'Hand found: relaxed', pointing: 'Pointing: moving the cursor', tapping: 'Thumb down: lift to click', dragging: 'Two fingers: dragging', palm: 'Open palm: scroll or swipe', zooming: 'Both hands: zooming', off: 'Camera off' };

let step = 0, last = null, enabled = false;

// Colours come from theme.css, so they follow light/dark and increased contrast.
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
let C = {};
function readColors() { C = { label: css('--label'), accent: css('--accent') }; }
readColors();
for (const q of ['(prefers-color-scheme: dark)', '(prefers-contrast: more)']) matchMedia(q).addEventListener('change', readColors);

function fit(canvas) {
  const dpr = window.devicePixelRatio || 1, r = canvas.getBoundingClientRect();
  if (canvas.width !== Math.round(r.width * dpr)) { canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr); }
  const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: r.width, h: r.height };
}

/** Draws a hand skeleton, mirrored like a selfie. `map` turns camera coords into canvas px. */
function drawHand(ctx, lm, map, { color = '#fff', pen = null, penColor = C.accent } = {}) {
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = color; ctx.globalAlpha = 0.85; ctx.lineWidth = 2.2;
  ctx.beginPath();
  for (const [a, b] of BONES) { const p = map(lm[a]), q = map(lm[b]); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); }
  ctx.stroke();
  ctx.globalAlpha = 1; ctx.fillStyle = color;
  for (const p of lm) { const m = map(p); ctx.beginPath(); ctx.arc(m.x, m.y, 2, 0, Math.PI * 2); ctx.fill(); }
  if (pen) {
    ctx.fillStyle = penColor; ctx.shadowColor = penColor; ctx.shadowBlur = 6;
    ctx.beginPath(); ctx.arc(pen.x, pen.y, 5, 0, Math.PI * 2); ctx.fill(); ctx.shadowBlur = 0;
  }
}

// ---- step 1: animated gesture pictograms ----
function drawPictograms(now) {
  for (const c of document.querySelectorAll('canvas[data-pose]')) {
    if (!c.offsetParent) continue;
    const { ctx, w, h } = fit(c);
    ctx.clearRect(0, 0, w, h);
    const pose = c.dataset.pose, s = now / 1000;
    let lm, cx = 0.5;
    const H = { size: 0.36, aspect: 1, cy: 0.54 };
    const extra = [];
    let extraPen = 0;
    if (pose === 'tap') lm = makeHand({ ...H, pose: 'point', cx: 0.5, thumb: (s % 1.4) < 0.35 ? 'down' : 'up' });
    else if (pose === 'drag') { // point, raise the second finger, carry sideways, lower it
      const k = (s % 2.8) / 2.8, held = k > 0.18 && k < 0.8;
      const x = k < 0.26 ? 0.58 : k < 0.74 ? 0.58 - 0.16 * (k - 0.26) / 0.48 : 0.42;
      lm = makeHand({ ...H, pose: held ? 'two' : 'point', thumb: 'up', cx: k > 0.92 ? 0.58 : x });
      if (held) extraPen = 12;
    }
    else if (pose === 'point') lm = makeHand({ ...H, pose: 'point', thumb: 'up', cx: 0.5 + 0.07 * Math.sin(s * 1.6) });
    else if (pose === 'swipe') { // rest, then move up and down (scrolling)
      const k = (s % 2.4) / 2.4, y = k < 0.3 ? 0.54 : 0.54 - 0.16 * Math.sin((k - 0.3) / 0.7 * Math.PI * 2);
      lm = makeHand({ ...H, pose: 'palm', cx: 0.5, cy: y });
    } else { // two hands pinching, spreading apart and back
      const sp = 0.17 + 0.07 * Math.sin(s * 1.8), Z = { size: 0.22, aspect: 1, cy: 0.56, pose: 'pinch' };
      lm = makeHand({ ...Z, cx: 0.5 - sp }); extra.push(makeHand({ ...Z, cx: 0.5 + sp }));
    }
    const map = p => ({ x: (1 - p.x) * w, y: p.y * h });
    let pen = null;
    if (pose === 'zoom') { const a = map(lm[4]), b = map(lm[8]); pen = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    if (pose === 'point') pen = map(lm[8]);
    if (pose === 'drag') { // both fingertips light up while holding
      const a = map(lm[8]), b = map(lm[12]);
      pen = extraPen ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : a;
    }
    if (pose === 'tap') pen = map(lm[4]); // highlight the thumb
    for (const other of extra) {
      const a = map(other[4]), b = map(other[8]);
      drawHand(ctx, other, map, { color: C.label, pen: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } });
    }
    drawHand(ctx, lm, map, { color: C.label, pen });
  }
}

// ---- steps 2 and 3: live view ----
function drawLive(canvasId, showBox) {
  const c = $(canvasId);
  if (!c.offsetParent) return;
  const { ctx, w, h } = fit(c);
  ctx.clearRect(0, 0, w, h);
  // faint grid so an empty stage still reads as a camera view
  ctx.strokeStyle = 'rgba(255,255,255,0.05)'; ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 32) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 0; y < h; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
  if (!last) return;
  if (showBox && last.box) {
    const b = last.box;
    ctx.strokeStyle = C.accent; ctx.setLineDash([6, 6]); ctx.lineWidth = 1.5;
    ctx.strokeRect(b.x0 * w, b.y0 * h, (b.x1 - b.x0) * w, (b.y1 - b.y0) * h);
    ctx.setLineDash([]);
    ctx.fillStyle = C.accent; ctx.globalAlpha = 0.1;
    ctx.fillRect(b.x0 * w, b.y0 * h, (b.x1 - b.x0) * w, (b.y1 - b.y0) * h);
    ctx.globalAlpha = 1;
  }
  if (last.hands?.length) {
    const map = p => ({ x: (1 - p.x) * w, y: p.y * h });
    last.hands.forEach((lm, i) => drawHand(ctx, lm, map, { pen: i === 0 && last.raw ? { x: last.raw.x * w, y: last.raw.y * h } : null }));
  }
}

/** Tracking speed, in words: what the camera delivers, what tracking keeps up with, and what to try. */
function paintSpeed(s) {
  if (!s || !s.fps) { $('fps').textContent = ''; $('speedTip').textContent = ''; return; }
  const parts = [`${s.fps} frames a second`];
  if (s.detectMs) parts.push(`${s.detectMs} ms per frame`);
  if (s.delegate) parts.push(s.delegate === 'GPU' ? 'graphics chip' : 'processor');
  $('fps').textContent = parts.join(' · ');
  let tip = '', warn = false;
  if (s.fps < 20 && s.camFps && s.camFps < 24) { tip = `Your camera is only sending ${s.camFps} frames a second. Webcams slow down in dim light: more light on your face and hand usually fixes this.`; warn = true; }
  else if (s.fps < 20 && s.detectMs > 30) { tip = 'Tracking is taking a while per frame. Closing heavy apps or plugging in the charger helps.'; warn = true; }
  else if (s.fps < 20) { tip = 'Tracking is running slowly. More light and plugging in the charger usually help.'; warn = true; }
  else tip = 'Tracking speed looks good.';
  $('speedTip').textContent = tip;
  $('speedTip').classList.toggle('warn', warn);
}

// ---- pen feel ----
const FEEL_TIPS = {
  responsive: 'Least delay. The cursor may tremble a little when your hand is still.',
  balanced: 'Recommended: the cursor rests still, and follows quickly when you move.',
  steady: 'Steadiest, for small buttons. A touch more delay.',
};
function paintFeel(feel) {
  for (const b of document.querySelectorAll('#feel button')) { const on = b.dataset.feel === feel; b.classList.toggle('on', on); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', on); }
  $('feelTip').textContent = FEEL_TIPS[feel] || '';
}
for (const b of document.querySelectorAll('#feel button')) b.onclick = () => { paintFeel(b.dataset.feel); toPill({ feel: b.dataset.feel }); };

// ---- clap control ----
const CLAP_TIPS = {
  low: 'Only loud, close claps. Best if you type a lot or the room is noisy.',
  medium: 'Recommended for most rooms.',
  high: 'Softer claps count too. Best for a quiet room or a quiet microphone.',
};
let clapFlashTimer = null;
function clapStatus(text, kind = '') {
  const el = $('clapStatus');
  el.textContent = text;
  el.className = `clapStatus flash ${kind}`;
  clearTimeout(clapFlashTimer);
  clapFlashTimer = setTimeout(() => { el.className = 'clapStatus'; el.textContent = 'Clap twice to try it'; }, 2600);
}
function paintClap(on, sens) {
  $('clapOn').checked = !!on;
  $('clapPanel').classList.toggle('off', !on);
  for (const b of document.querySelectorAll('#clapSens button')) { const on = b.dataset.s === sens; b.classList.toggle('on', on); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', on); }
  $('clapSensTip').textContent = CLAP_TIPS[sens] || '';
}
let clapSens = 'medium';
$('clapOn').onchange = e => { $('clapErr').textContent = ''; paintClap(e.target.checked, clapSens); toPill({ clap: e.target.checked }); };
for (const b of document.querySelectorAll('#clapSens button')) b.onclick = () => { clapSens = b.dataset.s; paintClap($('clapOn').checked, clapSens); toPill({ clapSensitivity: clapSens }); };
const dbToPct = d => Math.max(0, Math.min(100, (d + 70) / 70 * 100)); // -70 dB .. 0 dB

/** Measures what the clap detector costs on this computer: checks 10 s of sound and times it. */
function measureClapCost() {
  const sr = 48000, n = sr * 10, buf = new Float32Array(n);
  let s = 7;
  for (let i = 0; i < n; i++) { s = (s * 16807) % 2147483647; buf[i] = (s / 2147483647 - 0.5) * 0.02; }
  const d = new ClapDetector(sr);
  const t0 = performance.now();
  for (let i = 0; i + 128 <= n; i += 128) d.process(buf.subarray(i, i + 128));
  const share = (performance.now() - t0) / 10000 * 100;
  const shown = share < 0.01 ? 'less than 0.01 %' : `about ${share.toFixed(share < 0.1 ? 3 : 2)} %`;
  $('clapCost').textContent = `On this laptop, checking for claps uses ${shown} of one processor core (measured just now).`;
}
setTimeout(measureClapCost, 300);

function setBadge(id, text, live) { const b = $(id); b.textContent = text; b.classList.toggle('live', !!live); }

function loop(now) {
  drawPictograms(now);
  drawLive('live', false);
  drawLive('calib', true);
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// ---- navigation ----
const sections = [...document.querySelectorAll('section')];
function show(n) {
  step = Math.max(0, Math.min(sections.length - 1, n));
  toPill({ clapMeter: step === 3 }); // the live meter only while the clap step is showing
  sections.forEach((s, i) => { s.hidden = i !== step; });
  [...$('steps').children].forEach((li, i) => { li.className = i === step ? 'on' : i < step ? 'done' : ''; });
  $('back').disabled = step === 0;
  $('next').textContent = step === sections.length - 1 ? 'Done' : 'Continue';
}
$('back').onclick = () => show(step - 1);
$('next').onclick = () => {
  if (step < sections.length - 1) return show(step + 1);
  toPill({ onboarded: true, calibrate: 'cancel' });
  invoke('close_setup');
};

// ---- camera + calibration controls ----
function paintCam() {
  $('camOn').textContent = enabled ? 'Turn off the camera' : 'Turn on the camera';
  if (!enabled) { last = null; setBadge('liveMode', 'Camera off'); $('fps').textContent = ''; }
}
$('camOn').onclick = () => toPill({ pen: enabled ? 'off' : 'on' });
$('calibStart').onclick = () => { $('calibErr').textContent = ''; toPill({ calibrate: 'start' }); };
$('calibReset').onclick = () => { $('calibErr').textContent = ''; toPill({ calibrate: 'reset' }); };
$('hide').onchange = e => toPill({ hideFromCapture: e.target.checked });

function paintKeys(labels = {}) {
  if (labels.toggle) for (const id of ['toggleKey', 'toggleKey2']) if ($(id)) $(id).textContent = labels.toggle;
}

// ---------- Updates ----------
function showUpdate(u) {
  if (!u) { $('update').hidden = true; return; }
  $('update').hidden = false;
  $('updTitle').textContent = `Air Cursor ${u.version} is ready to install`;
  $('updMsg').textContent = 'It installs in a few seconds, then Air Cursor opens again.';
  $('updBtn').disabled = false; $('updBarWrap').hidden = true;
}
$('updBtn').onclick = async () => {
  $('updBtn').disabled = true; $('updBarWrap').hidden = false; $('updBar').style.width = '0%';
  $('updMsg').textContent = 'Downloading…';
  try { await T.core.invoke('install_update'); }
  catch (e) { $('updMsg').textContent = String(e); $('updBtn').disabled = false; $('updBtn').textContent = 'Try again'; $('updBarWrap').hidden = true; }
};
$('checkBtn').onclick = async () => {
  const b = $('checkBtn');
  b.textContent = 'Checking…';
  try {
    const u = await T.core.invoke('check_for_update');
    showUpdate(u);
    b.textContent = u ? `Version ${u.version} is available` : 'You have the latest version';
  } catch { b.textContent = "Couldn't check. Try again later"; }
  setTimeout(() => { b.textContent = 'Check for updates'; }, 4000);
};

if (T) {
  T.core.invoke('pending_update').then(showUpdate).catch(() => {});
  T.event.listen('aircursor:update', e => { if (e.payload || $('updBtn').disabled === false) showUpdate(e.payload); });
  T.event.listen('aircursor:update-progress', e => {
    $('updBar').style.width = e.payload + '%';
    $('updMsg').textContent = e.payload >= 100 ? 'Installing…' : `Downloading… ${e.payload}%`;
  });
  T.app?.getVersion?.().then(v => { $('ver').textContent = v; }).catch(() => {});
  T.event.listen('aircursor:hand', e => {
    last = e.payload;
    setBadge('liveMode', MODE_WORDS[last.mode] || last.mode, last.mode !== 'lost');
    paintSpeed(last);
  });
  T.event.listen('aircursor:pen-state', e => { enabled = !!e.payload; paintCam(); });
  T.event.listen('aircursor:clap', e => {
    const m = e.payload || {};
    if (m.type === 'level') { $('clapBar').style.width = dbToPct(m.db) + '%'; $('clapBg').style.left = dbToPct(m.bg) + '%'; }
    if (m.type === 'clap') clapStatus('Clap heard');
    if (m.type === 'other') clapStatus('Heard a sound, but not a clap');
    if (m.type === 'double') clapStatus(`Double clap! Air Cursor turned ${enabled ? 'off' : 'on'}`, 'good');
    if (m.type === 'burst') clapStatus('Too many claps in a row: that sounds like applause', 'warn');
    if (m.type === 'ignored') clapStatus('Ignored: you used the keyboard or mouse just before', 'warn');
    if (m.type === 'state') { paintClap(m.on, clapSens); if (m.error) $('clapErr').textContent = m.error; }
  });
  T.event.listen('aircursor:calib', e => {
    const m = e.payload;
    if (m.error) $('calibErr').textContent = m.error;
    if (m.step === 1) setBadge('calibMsg', 'Point at the top-left corner of your area and tap your thumb', true);
    if (m.step === 2) setBadge('calibMsg', 'Now point at the bottom-right corner and tap', true);
    if (m.step === 'done') { last = last ? { ...last, box: m.box } : last; setBadge('calibMsg', 'Saved. Your area is shown in blue', true); }
  });
  T.event.listen('aircursor:settings', e => {
    const s = e.payload;
    enabled = s.enabled; paintCam();
    $('hide').checked = s.hideFromCapture;
    paintFeel(s.feel || 'balanced');
    clapSens = s.clapSensitivity || 'medium';
    paintClap(s.clap, clapSens);
    paintKeys(s.labels);
    if (s.onboarded) show(0);
  });
  document.addEventListener('visibilitychange', () => toPill({ open: !document.hidden, hello: !document.hidden }));
  toPill({ open: true, hello: true });
}

paintFeel('balanced');
paintClap(false, 'medium');
paintKeys({ toggle: 'Alt + P' });
show(0);
