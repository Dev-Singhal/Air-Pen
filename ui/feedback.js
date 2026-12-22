// On-screen feedback for gestures, drawn on the transparent, click-through overlay:
// a ring around the cursor that shows what your hand is doing, a ripple on click,
// a short hint for each swipe, and the two hands while zooming.
// Positions arrive in 0..1 of the screen.

// Colours follow Apple's HIG system colours and the Windows light/dark setting:
// system blue for anything active, a HUD material for labels. The cursor ring itself
// stays white with a dark shadow, like the system pointer, so it shows on any content.
const SCHEMES = {
  dark:  { accent: '#0091FF', red: '#FF4245', hud: 'rgba(40,40,42,0.80)', rimHi: 'rgba(255,255,255,0.50)', rimLo: 'rgba(255,255,255,0.05)', sheen: 'rgba(255,255,255,0.10)', label: 'rgba(255,255,255,0.90)', errLabel: '#FF6165' },
  light: { accent: '#0088FF', red: '#FF383C', hud: 'rgba(248,248,250,0.82)', rimHi: 'rgba(255,255,255,0.95)', rimLo: 'rgba(0,0,0,0.10)', sheen: 'rgba(255,255,255,0.55)', label: 'rgba(0,0,0,0.85)', errLabel: '#E9152D' },
};
const darkQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
const motionQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
// Liquid Glass edge for the current path: a rim lit from above and a sheen on the top half.
function glassEdge(ctx, S, top, bottom, error = false) {
  const g = ctx.createLinearGradient(0, top, 0, bottom);
  g.addColorStop(0, S.rimHi); g.addColorStop(0.45, S.rimLo); g.addColorStop(1, S.rimLo);
  ctx.save();
  ctx.clip();
  const sh = ctx.createLinearGradient(0, top, 0, (top + bottom) / 2);
  sh.addColorStop(0, S.sheen); sh.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = sh; ctx.fillRect(-1e4, top, 2e4, (bottom - top) / 2);
  ctx.restore();
  ctx.strokeStyle = error ? S.red : g; ctx.lineWidth = error ? 1.2 : 1; ctx.stroke();
}
const scheme = () => SCHEMES[!darkQuery || darkQuery.matches ? 'dark' : 'light'];
const FONT = '600 13px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';
const lerp = (a, b, t) => a + (b - a) * t;

const LOOK = {
  ready:    { r: 10, alpha: 0.55, fill: 0, palm: 0 },
  pointing: { r: 13, alpha: 1, fill: 0, palm: 0 },
  tapping:  { r: 8, alpha: 1, fill: 1, palm: 0 },
  dragging: { r: 11, alpha: 1, fill: 1, palm: 0 },
  palm:     { r: 24, alpha: 0.9, fill: 0, palm: 1 },
  zooming:  { r: 6, alpha: 0, fill: 0, palm: 0 },
  lost:     { r: 18, alpha: 0, fill: 0, palm: 0 },
  off:      { r: 18, alpha: 0, fill: 0, palm: 0 },
};

const TOASTS = {
  back: { glyph: 'left', text: 'Back' },
  forward: { glyph: 'right', text: 'Forward' },
};

export class Feedback {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.state = { mode: 'off', x: 0.5, y: 0.5, palm: null, zoom: null };
    this.ring = { x: 0.5, y: 0.5, r: 18, alpha: 0, fill: 0, palm: 0, armed: 0 };
    this.ripples = [];   // { x, y, t }
    this.toasts = [];    // { x, y, t, glyph, text, error }
    this.zoomPulse = []; // { t, dir }
    this.scrollFlow = 0; // moves the scroll indicator's arrows with the page
    this.scrollDir = -1; // sign of the last scroll (negative = page moving up)
    this.resize();
  }

  get w() { return this.canvas.clientWidth; }
  get h() { return this.canvas.clientHeight; }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(this.w * dpr);
    this.canvas.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  get busy() {
    return this.ring.alpha > 0.02 || this.ripples.length || this.toasts.length || this.zoomPulse.length || this.state.zoom;
  }

  /** One frame from the gesture engine (via the pill). */
  update(frame, now = performance.now()) {
    this.state = { mode: frame.mode, x: frame.x, y: frame.y, palm: frame.palm, zoom: frame.zoom };
    for (const ev of frame.events || []) {
      if (ev.type === 'down') this.ripples.push({ x: frame.x, y: frame.y, t: now }); // a click
      if (TOASTS[ev.type]) this.toast({ ...TOASTS[ev.type] }, now);
      if (ev.type === 'zoom') this.zoomPulse.push({ t: now, dir: Math.sign(ev.steps) });
      if (ev.type === 'scroll') { this.scrollFlow += ev.delta / 40; this.scrollDir = Math.sign(ev.delta); }
    }
  }

  /** A short message near the cursor: an action that happened, or why it couldn't. */
  toast({ glyph = null, text, error = false }, now = performance.now()) {
    this.toasts = this.toasts.filter(t => now - t.t < 200); // a new one replaces older ones
    this.toasts.push({ x: this.ring.x, y: this.ring.y, t: now, glyph, text, error });
  }

  frame(now = performance.now()) {
    const dt = Math.min(0.05, ((now - (this.last ?? now)) / 1000) || 1 / 60);
    this.last = now;
    const { ctx, w, h } = this;
    ctx.clearRect(0, 0, w, h);
    this.updateRing(dt);
    this.drawZoom(ctx, now);
    this.drawRipples(ctx, now);
    this.drawRing(ctx, now);
    this.drawToasts(ctx, now);
  }

  updateRing(dt) {
    const s = this.state, g = this.ring;
    const k = 1 - Math.exp(-dt / 0.035);  // follows like the real cursor's glide
    const kl = 1 - Math.exp(-dt / 0.09);
    if (s.mode !== 'lost' && s.mode !== 'off') { g.x = lerp(g.x, s.x, g.alpha < 0.05 ? 1 : k); g.y = lerp(g.y, s.y, g.alpha < 0.05 ? 1 : k); }
    const t = LOOK[s.mode] || LOOK.ready;
    for (const key of ['r', 'alpha', 'fill', 'palm']) g[key] = lerp(g[key], t[key], kl);
    g.armed = lerp(g.armed, s.palm?.armed ? 1 : 0, 1 - Math.exp(-dt / 0.06));
    g.scroll = lerp(g.scroll || 0, s.palm?.scrolling ? 1 : 0, 1 - Math.exp(-dt / 0.06));
  }

  drawRing(ctx, now) {
    const g = this.ring, S = scheme(), ACCENT = S.accent, still = motionQuery?.matches;
    if (g.alpha < 0.02) return;
    const x = g.x * this.w, y = g.y * this.h;
    ctx.save();
    ctx.globalAlpha = g.alpha;
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 5;
    ctx.lineWidth = 2;
    ctx.strokeStyle = g.palm > 0.5 ? (g.armed > 0.5 ? ACCENT : 'rgba(255,255,255,0.9)') : '#fff';
    ctx.beginPath(); ctx.arc(x, y, Math.max(2, g.r), 0, Math.PI * 2); ctx.stroke();
    if (g.fill > 0.02) {
      ctx.globalAlpha = g.alpha * g.fill * 0.9;
      ctx.fillStyle = ACCENT;
      ctx.beginPath(); ctx.arc(x, y, Math.max(2, g.r - 1), 0, Math.PI * 2); ctx.fill();
    }
    // Open palm: chevrons show what it can do (up/down = scroll, left = back, right = forward).
    // They light up once the palm is still (armed).
    if (g.palm > 0.05 && g.scroll < 0.95) {
      ctx.globalAlpha = g.alpha * g.palm * (0.35 + 0.65 * g.armed) * (1 - g.scroll);
      ctx.strokeStyle = g.armed > 0.5 ? ACCENT : '#fff';
      ctx.lineWidth = 2.4;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      const d = g.r + 14 + (still ? 0 : 3 * Math.sin(now / 260) * g.armed);
      chevron(ctx, x - d, y, 'left', 7);
      chevron(ctx, x + d, y, 'right', 7);
      chevron(ctx, x, y + d, 'down', 7);
      chevron(ctx, x, y - d, 'up', 7);
    }
    // Scrolling: a track beside the ring with arrows that flow with the page.
    if (g.scroll > 0.05) {
      const tx = x + g.r + 18, th = 64;
      ctx.globalAlpha = g.alpha * g.scroll;
      ctx.shadowBlur = 6;
      ctx.fillStyle = S.hud;
      roundRect(ctx, tx - 9, y - th / 2, 18, th, 9); ctx.fill();
      ctx.shadowBlur = 0;
      glassEdge(ctx, S, y - th / 2, y + th / 2);
      ctx.save();
      roundRect(ctx, tx - 9, y - th / 2, 18, th, 9); ctx.clip();
      ctx.strokeStyle = ACCENT; ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      // Arrows point and flow the way the page moves (with the hand).
      const off = ((this.scrollFlow % 16) + 16) % 16;
      const dir = this.scrollDir < 0 ? 'up' : 'down';
      for (let k = -3; k <= 3; k++) chevron(ctx, tx, y + k * 16 + off, dir, 4);
      ctx.restore();
    }
    // Dragging: a small glass label under the filled ring, so a held button is never a surprise.
    if (this.state.mode === 'dragging') {
      ctx.globalAlpha = g.alpha; ctx.shadowBlur = 8; ctx.shadowColor = 'rgba(0,0,0,0.3)';
      ctx.font = FONT;
      const text = 'Dragging', tw = ctx.measureText(text).width, bw = tw + 24, bh = 26, by = y + g.r + 14;
      ctx.fillStyle = S.hud;
      roundRect(ctx, x - bw / 2, by, bw, bh, bh / 2); ctx.fill();
      ctx.shadowBlur = 0;
      roundRect(ctx, x - bw / 2, by, bw, bh, bh / 2);
      glassEdge(ctx, S, by, by + bh);
      ctx.fillStyle = S.label; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(text, x, by + bh / 2 + 0.5);
    }
    ctx.restore();
  }

  drawRipples(ctx, now) {
    const ACCENT = scheme().accent;
    this.ripples = this.ripples.filter(r => now - r.t < 380);
    for (const r of this.ripples) {
      const t = (now - r.t) / 380;
      ctx.save();
      ctx.globalAlpha = 0.8 * (1 - t);
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 2.5 * (1 - t) + 0.5;
      ctx.beginPath(); ctx.arc(r.x * this.w, r.y * this.h, 8 + 26 * easeOut(t), 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
  }

  drawZoom(ctx, now) {
    const z = this.state.zoom;
    this.zoomPulse = this.zoomPulse.filter(p => now - p.t < 300);
    if (!z || this.state.mode !== 'zooming') return;
    const S = scheme(), ACCENT = S.accent;
    const ax = z.a.x * this.w, ay = z.a.y * this.h, bx = z.b.x * this.w, by = z.b.y * this.h;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.5)';
    ctx.shadowBlur = 5;
    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 6]);
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = ACCENT;
    for (const [px, py] of [[ax, ay], [bx, by]]) { ctx.beginPath(); ctx.arc(px, py, 7, 0, Math.PI * 2); ctx.fill(); }
    // Zoom badge between the hands; it pops on each notch.
    const pulse = this.zoomPulse.length ? 1 - (now - this.zoomPulse[this.zoomPulse.length - 1].t) / 300 : 0;
    const mx = (ax + bx) / 2, my = (ay + by) / 2, r = 16 + 5 * pulse;
    ctx.fillStyle = S.hud;
    ctx.beginPath(); ctx.arc(mx, my, r, 0, Math.PI * 2); ctx.fill();
    ctx.shadowBlur = 0;
    glassEdge(ctx, S, my - r, my + r);
    ctx.strokeStyle = ACCENT; ctx.lineWidth = 2.4; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(mx - 6, my); ctx.lineTo(mx + 6, my);
    if (z.level >= 0) { ctx.moveTo(mx, my - 6); ctx.lineTo(mx, my + 6); }
    ctx.stroke();
    ctx.restore();
  }

  drawToasts(ctx, now) {
    const LIFE = 900, S = scheme(), ACCENT = S.accent;
    this.toasts = this.toasts.filter(t => now - t.t < LIFE);
    for (const t of this.toasts) {
      const age = (now - t.t) / LIFE;
      const a = age < 0.15 ? age / 0.15 : age > 0.7 ? (1 - age) / 0.3 : 1;
      const x = t.x * this.w, y = t.y * this.h - 54 - (motionQuery?.matches ? 0 : 8 * easeOut(Math.min(1, age * 2)));
      ctx.save();
      ctx.globalAlpha = a;
      ctx.font = FONT;
      const tw = ctx.measureText(t.text).width, pad = 12, gw = t.glyph ? 22 : 0;
      const bw = tw + pad * 2 + gw, bh = 32;
      ctx.fillStyle = S.hud;
      ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = 10;
      roundRect(ctx, x - bw / 2, y - bh / 2, bw, bh, bh / 2); ctx.fill();
      ctx.shadowBlur = 0;
      roundRect(ctx, x - bw / 2, y - bh / 2, bw, bh, bh / 2);
      glassEdge(ctx, S, y - bh / 2, y + bh / 2, t.error);
      if (t.glyph) {
        ctx.strokeStyle = ACCENT; ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        chevron(ctx, x - bw / 2 + pad + 7, y, t.glyph, 6);
      }
      ctx.fillStyle = t.error ? S.errLabel : S.label;
      ctx.textBaseline = 'middle';
      ctx.fillText(t.text, x - bw / 2 + pad + gw, y + 0.5);
      ctx.restore();
    }
  }
}

function easeOut(t) { return 1 - (1 - t) ** 3; }

function chevron(ctx, x, y, dir, s) {
  const pts = {
    left: [[x + s * 0.5, y - s], [x - s * 0.5, y], [x + s * 0.5, y + s]],
    right: [[x - s * 0.5, y - s], [x + s * 0.5, y], [x - s * 0.5, y + s]],
    down: [[x - s, y - s * 0.5], [x, y + s * 0.5], [x + s, y - s * 0.5]],
    up: [[x - s, y + s * 0.5], [x, y - s * 0.5], [x + s, y + s * 0.5]],
  }[dir];
  ctx.beginPath(); ctx.moveTo(...pts[0]); ctx.lineTo(...pts[1]); ctx.lineTo(...pts[2]); ctx.stroke();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
