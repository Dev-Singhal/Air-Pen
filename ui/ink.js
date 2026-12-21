// Air Pen ink renderer: strokes, laser pointer and pen cursor on a full-screen canvas.
// Positions arrive in 0..1 of the screen; strokes are stored that way so resizing never breaks them.

import { getStroke } from './vendor/perfect-freehand.mjs';

// Chosen to read on both dark and light boards, and on a compressed video call.
export const COLORS = [
  { name: 'White', hex: '#FFFFFF' },
  { name: 'Yellow', hex: '#FFD23F' },
  { name: 'Red', hex: '#FF4D5E' },
  { name: 'Blue', hex: '#4DA3FF' },
  { name: 'Green', hex: '#3DDC97' },
];
export const SIZES = [{ name: 'Fine', px: 6 }, { name: 'Bold', px: 12 }];

const LASER_MS = 520;     // trail length in time
const FADE_INK_MS = 2600; // "fading ink" mode: strokes vanish after this
const CLEAR_MS = 320;

const lerp = (a, b, t) => a + (b - a) * t;

function strokePath(points, w, h, size, done) {
  const px = points.map(([x, y]) => [x * w, y * h]);
  let len = 0;
  for (let i = 1; i < px.length; i++) len += Math.hypot(px[i][0] - px[i - 1][0], px[i][1] - px[i - 1][1]);
  // Tapers scale with the stroke, so a short tick or arrowhead stays a line, not a blob.
  const taper = (k) => Math.min(size * k, len * 0.22);
  const outline = getStroke(px, {
    size,
    thinning: 0.45,
    smoothing: 0.6,
    streamline: done ? 0.3 : 0.12, // light while drawing so the tip keeps up; the engine already smooths
    simulatePressure: true,
    start: { taper: taper(1.5), cap: true },
    end: { taper: done ? taper(2.5) : 0, cap: true },
    last: done,
  });
  const p = new Path2D();
  if (!outline.length) return p;
  p.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < outline.length; i++) {
    const [x0, y0] = outline[i], [x1, y1] = outline[(i + 1) % outline.length];
    p.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  p.closePath();
  return p;
}

function fillInk(ctx, path, color, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = alpha;
  // A soft dark edge keeps light ink readable on white slides, and dark ink on dark boards.
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1;
  ctx.fillStyle = color;
  ctx.fill(path);
  ctx.restore();
}

export class InkRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.layer = document.createElement('canvas'); // finished strokes, redrawn only when they change
    this.lctx = this.layer.getContext('2d');
    this.strokes = [];      // { points, color, size, born }
    this.active = null;
    this.laser = [];        // { x, y, t }
    this.color = 0;
    this.size = 0;
    this.fadeInk = false;
    this.clearing = null;   // { start, strokes }
    this.pen = { mode: 'off', x: 0.5, y: 0.5 };
    this.cursor = { x: 0.5, y: 0.5, r: 0, alpha: 0, fill: 0, laser: 0 };
    this.dirty = true;
    this.resize();
  }

  get w() { return this.canvas.clientWidth; }
  get h() { return this.canvas.clientHeight; }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    for (const c of [this.canvas, this.layer]) {
      c.width = Math.round(this.w * dpr);
      c.height = Math.round(this.h * dpr);
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.dirty = true;
  }

  setStyle({ color, size, fadeInk }) {
    if (color !== undefined) this.color = color;
    if (size !== undefined) this.size = size;
    if (fadeInk !== undefined) this.fadeInk = fadeInk;
  }

  /** One frame from the gesture engine. */
  setPen(frame, now = performance.now()) {
    this.pen = { mode: frame.mode, x: frame.x, y: frame.y };
    this.lead = frame.mode === 'drawing' && frame.lead ? frame.lead : null;
    for (const ev of frame.events || []) this.handle(ev, now);
    if (frame.mode === 'pointing') this.laser.push({ x: frame.x, y: frame.y, t: now });
  }

  handle(ev, now = performance.now()) {
    if (ev.type === 'strokeStart') {
      this.active = { points: [[ev.x, ev.y]], color: COLORS[this.color].hex, size: SIZES[this.size].px, born: now };
    } else if (ev.type === 'strokePoint' && this.active) {
      this.active.points.push([ev.x, ev.y]);
    } else if (ev.type === 'strokeEnd' && this.active) {
      if (ev.points && ev.points.length) this.active.points = ev.points;
      this.active.born = now;
      this.strokes.push(this.active);
      this.active = null;
      this.dirty = true;
    } else if (ev.type === 'undo') {
      this.undo();
    }
  }

  undo() {
    if (this.active) { this.active = null; return; }
    this.strokes.pop();
    this.dirty = true;
  }

  clear(animated = true, now = performance.now()) {
    if (animated && this.strokes.length) this.clearing = { start: now, strokes: this.strokes };
    this.strokes = [];
    this.active = null;
    this.dirty = true;
  }

  redrawLayer() {
    const { lctx: c, w, h } = this;
    c.clearRect(0, 0, w, h);
    for (const s of this.strokes) fillInk(c, strokePath(s.points, w, h, s.size, true), s.color);
    this.dirty = false;
  }

  /** Spring the cursor toward the pen, and its look toward the current mode. */
  updateCursor(dt) {
    const m = this.pen.mode;
    const k = 1 - Math.exp(-dt / 0.025);  // position: near-instant, no overshoot
    const kl = 1 - Math.exp(-dt / 0.09);  // look: a touch softer
    const c = this.cursor;
    const tx = this.lead ? this.lead.x : this.pen.x, ty = this.lead ? this.lead.y : this.pen.y;
    if (m !== 'lost' && m !== 'off') { c.x = lerp(c.x, tx, c.alpha < 0.05 ? 1 : k); c.y = lerp(c.y, ty, c.alpha < 0.05 ? 1 : k); }
    const target = {
      ready: { r: 11, alpha: 1, fill: 0, laser: 0 },
      drawing: { r: 4, alpha: 1, fill: 1, laser: 0 },
      pointing: { r: 7, alpha: 1, fill: 1, laser: 1 },
      paused: { r: 13, alpha: 0.45, fill: 0, laser: 0 },
      lost: { r: 16, alpha: 0, fill: 0, laser: 0 },
      off: { r: 16, alpha: 0, fill: 0, laser: 0 },
    }[m] || { r: 11, alpha: 1, fill: 0, laser: 0 };
    for (const key of ['r', 'alpha', 'fill', 'laser']) c[key] = lerp(c[key], target[key], kl);
  }

  drawLaser(ctx, now) {
    this.laser = this.laser.filter(p => now - p.t < LASER_MS);
    const pts = this.laser;
    if (pts.length < 2) return;
    const color = COLORS[this.color].hex;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;
    for (let i = 1; i < pts.length; i++) {
      const age = (now - pts[i].t) / LASER_MS; // 0 = newest
      ctx.globalAlpha = 0.85 * (1 - age);
      ctx.strokeStyle = color;
      ctx.lineWidth = 7 * (1 - age) + 1;
      ctx.beginPath();
      ctx.moveTo(pts[i - 1].x * this.w, pts[i - 1].y * this.h);
      ctx.lineTo(pts[i].x * this.w, pts[i].y * this.h);
      ctx.stroke();
    }
    ctx.restore();
  }

  drawCursor(ctx, now) {
    const c = this.cursor;
    if (c.alpha < 0.02) return;
    const x = c.x * this.w, y = c.y * this.h;
    const color = COLORS[this.color].hex;
    ctx.save();
    ctx.globalAlpha = c.alpha;
    // Glow grows with the laser look.
    ctx.shadowColor = c.laser > 0.5 ? color : 'rgba(0,0,0,0.5)';
    ctx.shadowBlur = 4 + 16 * c.laser;
    ctx.beginPath();
    ctx.arc(x, y, Math.max(1, c.r), 0, Math.PI * 2);
    if (c.fill > 0.02) { ctx.globalAlpha = c.alpha * c.fill; ctx.fillStyle = color; ctx.fill(); ctx.globalAlpha = c.alpha; }
    ctx.lineWidth = 2;
    ctx.strokeStyle = c.laser > 0.5 ? 'rgba(255,255,255,0.95)' : color;
    ctx.stroke();
    if (c.laser > 0.3) { // hot white core
      ctx.shadowBlur = 0;
      ctx.globalAlpha = c.alpha * c.laser;
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(x, y, 2.2, 0, Math.PI * 2); ctx.fill();
    }
    if (this.pen.mode === 'paused') { // pause bars
      ctx.shadowBlur = 0;
      ctx.fillStyle = color;
      ctx.fillRect(x - 4, y - 5, 2.6, 10);
      ctx.fillRect(x + 1.4, y - 5, 2.6, 10);
    }
    // Breathing ring while ready, so you can find the pen at a glance.
    if (this.pen.mode === 'ready') {
      const b = (Math.sin(now / 520) + 1) / 2;
      ctx.shadowBlur = 0;
      ctx.globalAlpha = c.alpha * 0.25 * (1 - b);
      ctx.beginPath(); ctx.arc(x, y, c.r + 4 + 6 * b, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
  }

  frame(now = performance.now()) {
    const dt = Math.min(0.05, ((now - (this.lastFrame ?? now)) / 1000) || 1 / 60);
    this.lastFrame = now;
    const { ctx, w, h } = this;

    if (this.fadeInk) {
      const before = this.strokes.length;
      this.strokes = this.strokes.filter(s => now - s.born < FADE_INK_MS + 400);
      if (this.strokes.length !== before) this.dirty = true;
    }
    if (this.dirty) this.redrawLayer();

    ctx.clearRect(0, 0, w, h);
    if (this.fadeInk) {
      // Fading strokes draw individually (their alpha changes every frame).
      for (const s of this.strokes) {
        const age = now - s.born;
        const a = age < FADE_INK_MS ? 1 : Math.max(0, 1 - (age - FADE_INK_MS) / 400);
        fillInk(ctx, strokePath(s.points, w, h, s.size, true), s.color, a);
      }
    } else {
      ctx.drawImage(this.layer, 0, 0, w, h);
    }
    if (this.clearing) {
      const t = (now - this.clearing.start) / CLEAR_MS;
      if (t >= 1) this.clearing = null;
      else for (const s of this.clearing.strokes) fillInk(ctx, strokePath(s.points, w, h, s.size, true), s.color, 1 - t);
    }
    if (this.active) {
      // Extend the tip toward the newest hand position (at most a short reach, so a tracking glitch can't fling it).
      let pts = this.active.points;
      if (this.lead && pts.length) {
        const [lx, ly] = pts[pts.length - 1];
        const dx = this.lead.x - lx, dy = this.lead.y - ly, d = Math.hypot(dx, dy), max = 0.06;
        const k = d > max ? max / d : 1;
        pts = [...pts, [lx + dx * k, ly + dy * k]];
      }
      fillInk(ctx, strokePath(pts, w, h, this.active.size, false), this.active.color);
    }
    this.drawLaser(ctx, now);
    this.updateCursor(dt);
    this.drawCursor(ctx, now);
  }
}
