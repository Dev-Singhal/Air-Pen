// Setup window: gesture guide, camera check, calibration, classroom tips.

import { makeHand } from './sim-hand.js';

const T = window.__TAURI__;
const toPill = (msg) => T ? T.event.emitTo('pill', 'airpen:setup', msg).catch(() => {}) : undefined;
const invoke = (cmd, args) => T ? T.core.invoke(cmd, args).catch(() => {}) : Promise.resolve();
const $ = id => document.getElementById(id);

const BONES = [[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],
  [9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];
const MODE_WORDS = { lost: 'No hand in view', ready: 'Hand found', drawing: 'Pinch: drawing', pointing: 'Pointing: laser', erasing: 'Open palm: duster', off: 'Camera off' };

let step = 0, last = null, enabled = false;

function fit(canvas) {
  const dpr = window.devicePixelRatio || 1, r = canvas.getBoundingClientRect();
  if (canvas.width !== Math.round(r.width * dpr)) { canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr); }
  const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: r.width, h: r.height };
}

/** Draws a hand skeleton, mirrored like a selfie. `map` turns camera coords into canvas px. */
function drawHand(ctx, lm, map, { color = '#f3f1ea', pen = null, penColor = '#ffd23f' } = {}) {
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = color; ctx.globalAlpha = 0.85; ctx.lineWidth = 2.2;
  ctx.beginPath();
  for (const [a, b] of BONES) { const p = map(lm[a]), q = map(lm[b]); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); }
  ctx.stroke();
  ctx.globalAlpha = 1; ctx.fillStyle = color;
  for (const p of lm) { const m = map(p); ctx.beginPath(); ctx.arc(m.x, m.y, 2, 0, Math.PI * 2); ctx.fill(); }
  if (pen) {
    ctx.fillStyle = penColor; ctx.shadowColor = penColor; ctx.shadowBlur = 10;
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
    if (pose === 'pinch') lm = makeHand({ ...H, pose: 'pinch', cx: 0.42, gap: 0.04 + 0.3 * (Math.sin(s * 2.4) + 1) / 2 });
    else if (pose === 'point') lm = makeHand({ ...H, pose: 'point', cx: 0.44 + 0.05 * Math.sin(s * 1.6) });
    else if (pose === 'wipe') lm = makeHand({ ...H, pose: 'palm', cx: 0.5 + 0.12 * Math.sin(s * 3.2) });
    else lm = makeHand({ ...H, pose: 'fist', cx: 0.46 + 0.04 * Math.sin(s * 1.2), cy: 0.5 });
    const map = p => ({ x: (1 - p.x) * w, y: p.y * h });
    let pen = null;
    if (pose === 'pinch') { const a = map(lm[4]), b = map(lm[8]); pen = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    if (pose === 'point') pen = map(lm[8]);
    if (pose === 'wipe') { // the duster circle under the palm
      const c = map(lm[9]);
      ctx.strokeStyle = 'rgba(255,255,255,0.55)'; ctx.lineWidth = 1.5; ctx.setLineDash([4, 5]);
      ctx.beginPath(); ctx.arc(c.x, c.y + 8, w * 0.2, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
    }
    drawHand(ctx, lm, map, { pen, penColor: pose === 'point' ? '#ff4d5e' : '#ffd23f', color: pose === 'rest' ? 'rgba(243,241,234,0.6)' : '#f3f1ea' });
  }
}

// ---- steps 2 and 3: live view ----
function drawLive(canvasId, showBox) {
  const c = $(canvasId);
  if (!c.offsetParent) return;
  const { ctx, w, h } = fit(c);
  ctx.clearRect(0, 0, w, h);
  // faint grid so an empty stage still reads as a camera view
  ctx.strokeStyle = 'rgba(255,255,255,0.04)'; ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 32) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 0; y < h; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
  if (!last) return;
  if (showBox && last.box) {
    const b = last.box;
    ctx.strokeStyle = '#ffd23f'; ctx.setLineDash([6, 6]); ctx.lineWidth = 1.5;
    ctx.strokeRect(b.x0 * w, b.y0 * h, (b.x1 - b.x0) * w, (b.y1 - b.y0) * h);
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(255,210,63,0.06)';
    ctx.fillRect(b.x0 * w, b.y0 * h, (b.x1 - b.x0) * w, (b.y1 - b.y0) * h);
  }
  if (last.lm) {
    const map = p => ({ x: (1 - p.x) * w, y: p.y * h });
    const pen = last.raw ? { x: last.raw.x * w, y: last.raw.y * h } : null;
    drawHand(ctx, last.lm, map, { pen, penColor: last.mode === 'pointing' ? '#ff4d5e' : '#ffd23f' });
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
  responsive: 'Least delay. The pen may tremble a little when your hand is still.',
  balanced: 'Recommended: the pen rests still, and follows quickly when you move.',
  steady: 'Steadiest, for small handwriting. A touch more delay.',
};
function paintFeel(feel) {
  for (const b of document.querySelectorAll('#feel button')) b.classList.toggle('on', b.dataset.feel === feel);
  $('feelTip').textContent = FEEL_TIPS[feel] || '';
}
for (const b of document.querySelectorAll('#feel button')) b.onclick = () => { paintFeel(b.dataset.feel); toPill({ feel: b.dataset.feel }); };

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
  sections.forEach((s, i) => { s.hidden = i !== step; });
  [...$('steps').children].forEach((li, i) => { li.className = i === step ? 'on' : i < step ? 'done' : ''; });
  $('back').disabled = step === 0;
  $('next').textContent = step === sections.length - 1 ? 'Done' : 'Next';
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
  const rows = [
    ['Turn Air Pen on or off', labels.toggle], ['Undo the last stroke', labels.undo], ['Clear everything', labels.clear],
    ['Ink colours', labels['color:0'] ? labels['color:0'].replace(/1$/, '1 … 5') : ''], ['Fine or bold pen', labels.size],
    ['Glowing ink (red strokes that fade away)', labels.fade],
  ];
  if (labels.toggle) $('toggleKey').textContent = labels.toggle;
  $('keys').innerHTML = rows.filter(r => r[1]).map(([a, k]) => `<tr><td>${a}</td><td><kbd>${k}</kbd></td></tr>`).join('');
}

if (T) {
  T.app?.getVersion?.().then(v => { $('ver').textContent = v; }).catch(() => {});
  T.event.listen('airpen:hand', e => {
    last = e.payload;
    setBadge('liveMode', MODE_WORDS[last.mode] || last.mode, last.mode !== 'lost');
    paintSpeed(last);
  });
  T.event.listen('airpen:pen-state', e => { enabled = !!e.payload; paintCam(); });
  T.event.listen('airpen:calib', e => {
    const m = e.payload;
    if (m.error) $('calibErr').textContent = m.error;
    if (m.step === 1) setBadge('calibMsg', 'Pinch at the top-left corner of your drawing area', true);
    if (m.step === 2) setBadge('calibMsg', 'Now pinch at the bottom-right corner', true);
    if (m.step === 'done') { last = last ? { ...last, box: m.box } : last; setBadge('calibMsg', 'Saved. Your area is shown in yellow', true); }
  });
  T.event.listen('airpen:settings', e => {
    const s = e.payload;
    enabled = s.enabled; paintCam();
    $('hide').checked = s.hideFromCapture;
    paintFeel(s.feel || 'balanced');
    paintKeys(s.labels);
    if (s.onboarded) show(0);
  });
  document.addEventListener('visibilitychange', () => toPill({ open: !document.hidden, hello: !document.hidden }));
  toPill({ open: true, hello: true });
}

paintFeel('balanced');
paintKeys({ toggle: 'Alt + P', undo: 'Ctrl + Alt + Z', clear: 'Ctrl + Alt + X', 'color:0': 'Ctrl + Alt + 1', size: 'Ctrl + Alt + T', fade: 'Ctrl + Alt + L' });
show(0);
