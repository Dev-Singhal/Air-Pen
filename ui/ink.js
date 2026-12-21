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

const LASER_MS = 520;     // laser trail length in time
const GLOW_MS = 2400;     // fading ink: each part of a stroke glows this long, then fades (oldest part first)
const GLOW_HOLD = 0.35;   // ...at full brightness for this share of its life
const GLOW_COLOR = '#FF3B4E';
const CLEAR_MS = 320;
const HISTORY = 60;       // undo steps

const lerp = (a, b, t) => a + (b - a) * t;

function strokePath(points, w, h, size, done, cut = {}) {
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
    // Ends cut by the duster stay blunt, like real wiped chalk; drawn ends taper.
    start: { taper: cut.start ? 0 : taper(1.5), cap: true },
    end: { taper: done && !cut.end ? taper(2.5) : 0, cap: true },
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
    this.strokes = [];      // finished ink: { points: [[x, y]], color, size }
    this.glows = [];        // fading ink: { points: [[x, y, t]], size }, vanishing like a comet trail
    this.active = null;     // stroke being drawn (glow strokes keep a time per point)
    this.history = [];      // snapshots of `strokes`, for undo
    this.laser = [];        // { x, y, t }
    this.eraser = null;     // { x, y, r } while the palm is open
    this.eraseSaved = false;// one undo step per wipe
    this.dust = [];         // little chalk-dust bits from wiped ink
    this.color = 0;
    this.size = 0;
    this.fadeInk = false;
    this.clearing = null;   // { start, strokes }
    this.pen = { mode: 'off', x: 0.5, y: 0.5 };
    this.cursor = { x: 0.5, y: 0.5, r: 0, alpha: 0, fill: 0, laser: 0 };
    this.eraserLook = { x: 0.5, y: 0.5, r: 0, alpha: 0 };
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

  get busy() {
    return this.active || this.laser.length || this.glows.length || this.dust.length || this.clearing ||
      this.eraserLook.alpha > 0.02 || this.cursor.alpha > 0.02 || this.dirty;
  }

  /** One frame from the gesture engine. */
  setPen(frame, now = performance.now()) {
    this.pen = { mode: frame.mode, x: frame.x, y: frame.y };
    this.lead = frame.mode === 'drawing' && frame.lead ? frame.lead : null;
    for (const ev of frame.events || []) this.handle(ev, now);
    if (frame.mode === 'pointing') this.laser.push({ x: frame.x, y: frame.y, t: now });
    if (frame.mode === 'erasing' && frame.eraser) {
      this.wipe(this.eraser || frame.eraser, frame.eraser, now);
      this.eraser = frame.eraser;
    } else {
      this.eraser = null;
      this.eraseSaved = false;
    }
  }

  handle(ev, now = performance.now()) {
    if (ev.type === 'strokeStart') {
      this.active = this.fadeInk
        ? { glow: true, points: [[ev.x, ev.y, now]], size: SIZES[this.size].px }
        : { points: [[ev.x, ev.y]], color: COLORS[this.color].hex, size: SIZES[this.size].px };
    } else if (ev.type === 'strokePoint' && this.active) {
      this.active.points.push(this.active.glow ? [ev.x, ev.y, now] : [ev.x, ev.y]);
    } else if (ev.type === 'strokeEnd' && this.active) {
      const a = this.active;
      // The engine trims the end of the stroke; its points are a prefix of ours, one for one.
      if (ev.points && ev.points.length) a.points = a.glow ? a.points.slice(0, ev.points.length) : ev.points;
      if (a.glow) this.glows.push(a);
      else { this.save(); this.strokes.push(a); this.dirty = true; }
      this.active = null;
    } else if (ev.type === 'undo') {
      this.undo();
    }
  }

  save() {
    this.history.push(this.strokes.slice());
    if (this.history.length > HISTORY) this.history.shift();
  }

  undo() {
    if (this.active) { this.active = null; return; }
    if (!this.history.length) return;
    this.strokes = this.history.pop();
    this.dirty = true;
  }

  clear(animated = true, now = performance.now()) {
    if (this.strokes.length) this.save();
    if (animated && (this.strokes.length || this.glows.length)) this.clearing = { start: now, strokes: this.strokes };
    this.strokes = [];
    this.glows = [];
    this.active = null;
    this.dirty = true;
  }

  /** The duster: removes every bit of ink within the palm's circle along its path since last frame. */
  wipe(from, to, now) {
    const { w, h } = this;
    const r = to.r * w;
    const dist = Math.hypot((to.x - from.x) * w, (to.y - from.y) * h);
    const steps = Math.max(1, Math.ceil(dist / (r * 0.5)));
    const centres = Array.from({ length: steps + 1 }, (_, i) => [
      (from.x + (to.x - from.x) * i / steps) * w, (from.y + (to.y - from.y) * i / steps) * h]);
    const minX = Math.min(from.x, to.x) * w - r, maxX = Math.max(from.x, to.x) * w + r;
    const minY = Math.min(from.y, to.y) * h - r, maxY = Math.max(from.y, to.y) * h + r;
    const r2 = r * r;
    const hit = (x, y) => {
      const px = x * w, py = y * h;
      if (px < minX || px > maxX || py < minY || py > maxY) return false;
      for (const [cx, cy] of centres) if ((px - cx) ** 2 + (py - cy) ** 2 < r2) return true;
      return false;
    };
    const wipeList = (list, color) => {
      let changed = false;
      const out = [];
      for (const s of list) {
        // Split the stroke into the runs of points outside the duster. Ends made by the
        // duster are marked as cut; ends the stroke already had keep their look.
        let run = [], runStart = 0, pieces = [], removed = 0;
        s.points.forEach((p, i) => {
          if (hit(p[0], p[1])) {
            removed++;
            if (removed % 3 === 1) this.puff(p[0] * w, p[1] * h, color(s), now);
            if (run.length) { pieces.push({ pts: run, from: runStart, to: i - 1 }); run = []; }
          } else { if (!run.length) runStart = i; run.push(p); }
        });
        if (run.length) pieces.push({ pts: run, from: runStart, to: s.points.length - 1 });
        if (!removed) { out.push(s); continue; }
        changed = true;
        const last = s.points.length - 1, cut = s.cut || {};
        for (const pc of pieces) {
          if (pc.pts.length < 2) continue;
          out.push({ ...s, points: pc.pts, cut: { start: pc.from > 0 || !!cut.start, end: pc.to < last || !!cut.end } });
        }
      }
      return changed ? out : null;
    };
    const strokes = wipeList(this.strokes, s => s.color);
    if (strokes) {
      if (!this.eraseSaved) { this.save(); this.eraseSaved = true; }
      this.strokes = strokes;
      this.dirty = true;
    }
    const glows = wipeList(this.glows, () => GLOW_COLOR);
    if (glows) this.glows = glows;
  }

  puff(x, y, color, now) {
    if (this.dust.length > 260) return;
    const n = 2;
    for (let i = 0; i < n; i++) {
      this.dust.push({ x, y, vx: (Math.random() - 0.5) * 70, vy: 20 + Math.random() * 90, t: now, life: 380 + Math.random() * 320,
        size: 1.2 + Math.random() * 2.2, color });
    }
  }

  redrawLayer() {
    const { lctx: c, w, h } = this;
    c.clearRect(0, 0, w, h);
    for (const s of this.strokes) fillInk(c, strokePath(s.points, w, h, s.size, true, s.cut), s.color);
    this.dirty = false;
  }

  /** Fading ink: a glowing red line whose oldest part fades first, like a comet trail. */
  drawGlow(ctx, pts, size, now) {
    if (pts.length < 2) return;
    const life = p => {
      const age = (now - p[2]) / GLOW_MS;
      return age < GLOW_HOLD ? 1 : Math.max(0, 1 - (age - GLOW_HOLD) / (1 - GLOW_HOLD));
    };
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // Segments are grouped into runs of equal brightness and each run is drawn as one path,
    // so overlapping segment ends don't show as beads while the line fades.
    const LEVELS = 8;
    const runs = [];
    for (let i = 1; i < pts.length; i++) {
      const lvl = Math.round(life(pts[i]) * LEVELS);
      if (lvl <= 0) continue;
      const r = runs[runs.length - 1];
      if (r && r.lvl === lvl && r.end === i - 1) { r.pts.push(pts[i]); r.end = i; }
      else runs.push({ lvl, end: i, pts: [pts[i - 1], pts[i]] });
    }
    for (const pass of ['glow', 'core']) {
      ctx.shadowColor = GLOW_COLOR;
      ctx.shadowBlur = pass === 'glow' ? 18 : 0;
      ctx.strokeStyle = pass === 'glow' ? GLOW_COLOR : '#FFE3E6';
      for (const r of runs) {
        const a = r.lvl / LEVELS;
        ctx.globalAlpha = pass === 'glow' ? a : a * 0.9;
        ctx.lineWidth = (pass === 'glow' ? size * 1.1 : size * 0.38) * (0.55 + 0.45 * a);
        ctx.beginPath();
        ctx.moveTo(r.pts[0][0] * this.w, r.pts[0][1] * this.h);
        for (let j = 1; j < r.pts.length; j++) ctx.lineTo(r.pts[j][0] * this.w, r.pts[j][1] * this.h);
        ctx.stroke();
      }
    }
    ctx.restore();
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
      erasing: { r: 4, alpha: 0, fill: 0, laser: 0 },
      lost: { r: 16, alpha: 0, fill: 0, laser: 0 },
      off: { r: 16, alpha: 0, fill: 0, laser: 0 },
    }[m] || { r: 11, alpha: 1, fill: 0, laser: 0 };
    for (const key of ['r', 'alpha', 'fill', 'laser']) c[key] = lerp(c[key], target[key], kl);

    // The duster grows in when the palm opens and shrinks away when it closes.
    const e = this.eraserLook;
    if (this.eraser) {
      const ke = e.alpha < 0.05 ? 1 : 1 - Math.exp(-dt / 0.03);
      e.x = lerp(e.x, this.eraser.x, ke); e.y = lerp(e.y, this.eraser.y, ke);
      e.r = lerp(e.r, this.eraser.r, kl); e.alpha = lerp(e.alpha, 1, kl);
    } else {
      e.alpha = lerp(e.alpha, 0, kl); e.r = lerp(e.r, e.r * 0.85, kl);
    }
  }

  drawEraser(ctx, now) {
    const e = this.eraserLook;
    if (e.alpha < 0.02) return;
    const x = e.x * this.w, y = e.y * this.h, r = Math.max(2, e.r * this.w);
    ctx.save();
    ctx.globalAlpha = e.alpha;
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = 6;
    ctx.fillStyle = 'rgba(255,255,255,0.07)';
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.stroke();
    // A slowly turning dashed inner ring, so it reads as a tool, not a hole.
    ctx.shadowBlur = 0;
    ctx.setLineDash([5, 7]);
    ctx.lineDashOffset = -now / 40;
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.beginPath(); ctx.arc(x, y, r * 0.72, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();
  }

  drawDust(ctx, now, dt) {
    if (!this.dust.length) return;
    ctx.save();
    this.dust = this.dust.filter(d => now - d.t < d.life);
    for (const d of this.dust) {
      d.x += d.vx * dt; d.y += d.vy * dt; d.vy += 220 * dt;
      ctx.globalAlpha = 0.8 * (1 - (now - d.t) / d.life);
      ctx.fillStyle = d.color;
      ctx.fillRect(d.x, d.y, d.size, d.size);
    }
    ctx.restore();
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
    const color = this.fadeInk ? GLOW_COLOR : COLORS[this.color].hex;
    ctx.save();
    ctx.globalAlpha = c.alpha;
    // Glow grows with the laser look (and always in fading-ink mode).
    const glow = Math.max(c.laser, this.fadeInk ? 0.7 : 0);
    ctx.shadowColor = glow > 0.5 ? color : 'rgba(0,0,0,0.5)';
    ctx.shadowBlur = 4 + 16 * glow;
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
    // Breathing ring while ready, so you can find the pen at a glance.
    if (this.pen.mode === 'ready') {
      const b = (Math.sin(now / 520) + 1) / 2;
      ctx.shadowBlur = 0;
      ctx.globalAlpha = c.alpha * 0.25 * (1 - b);
      ctx.beginPath(); ctx.arc(x, y, c.r + 4 + 6 * b, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
  }

  /** The stroke being drawn, with its tip reaching toward the newest hand position
   *  (at most a short reach, so a tracking glitch can't fling it). */
  activePoints(now) {
    const pts = this.active.points;
    if (!this.lead || !pts.length) return pts;
    const last = pts[pts.length - 1];
    const dx = this.lead.x - last[0], dy = this.lead.y - last[1], d = Math.hypot(dx, dy), max = 0.06;
    const k = d > max ? max / d : 1;
    return [...pts, [last[0] + dx * k, last[1] + dy * k, now]];
  }

  frame(now = performance.now()) {
    const dt = Math.min(0.05, ((now - (this.lastFrame ?? now)) / 1000) || 1 / 60);
    this.lastFrame = now;
    const { ctx, w, h } = this;

    // Fading ink: drop points (and strokes) whose glow has run out.
    if (this.glows.length) {
      this.glows = this.glows
        .map(g => ({ ...g, points: g.points.filter(p => now - p[2] < GLOW_MS) }))
        .filter(g => g.points.length >= 2);
    }
    if (this.dirty) this.redrawLayer();

    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(this.layer, 0, 0, w, h);
    if (this.clearing) {
      const t = (now - this.clearing.start) / CLEAR_MS;
      if (t >= 1) this.clearing = null;
      else for (const s of this.clearing.strokes) fillInk(ctx, strokePath(s.points, w, h, s.size, true, s.cut), s.color, 1 - t);
    }
    for (const g of this.glows) this.drawGlow(ctx, g.points, g.size, now);
    if (this.active) {
      const pts = this.activePoints(now);
      if (this.active.glow) this.drawGlow(ctx, pts, this.active.size, now);
      else fillInk(ctx, strokePath(pts, w, h, this.active.size, false), this.active.color);
    }
    this.drawLaser(ctx, now);
    this.drawDust(ctx, now, dt);
    this.updateCursor(dt);
    this.drawEraser(ctx, now);
    this.drawCursor(ctx, now);
  }
}
