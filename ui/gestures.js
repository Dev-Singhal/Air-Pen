// Air Pen gesture engine. Pure logic, no DOM: hand landmarks in, pen state out.
//
// Input: MediaPipe's 21 hand landmarks (x, y in 0..1 of the camera frame).
// Output, per frame: the pen mode, the pen position (0..1 of the screen) and
// events (stroke start/point/end), plus the eraser (duster) while the palm is open.
//
// Modes:
//   off      engine not running
//   lost     no hand in view
//   erasing  open palm: a duster the size of your palm wipes ink it passes over
//   ready    hand in view, not drawing, not pointing
//   pointing index finger out: laser pointer
//   drawing  thumb and index pinched: ink

/** Pen feel presets. Each pairs a One Euro filter (strong smoothing when the hand is still,
 *  light when it moves) with a dead zone: the pen stays put until the hand moves farther
 *  than `deadZone` (in screen widths; 0.0042 ≈ 8 px on a 1920 px screen), then follows it
 *  like a pen on a short string. Tuned against realistic tracker jitter at 22 fps. */
export const FEEL = {
  responsive: { minCutoff: 1.5, beta: 0.15, deadZone: 0.0026 },
  balanced: { minCutoff: 1.2, beta: 0.12, deadZone: 0.0042 },
  steady: { minCutoff: 0.8, beta: 0.08, deadZone: 0.0063 },
};

export const LM = {
  WRIST: 0, THUMB_MCP: 2, THUMB_IP: 3, THUMB_TIP: 4,
  INDEX_MCP: 5, INDEX_PIP: 6, INDEX_TIP: 8,
  MIDDLE_MCP: 9, MIDDLE_PIP: 10, MIDDLE_TIP: 12,
  RING_PIP: 14, RING_TIP: 16, PINKY_PIP: 18, PINKY_TIP: 20,
};

export const DEFAULTS = {
  // Comfortable box in front of you (mirrored camera coords, 0..1) mapped to the whole screen.
  box: { x0: 0.22, y0: 0.18, x1: 0.78, y1: 0.68 },
  pinchOn: 0.30,     // thumb-index gap / hand size below this starts a pinch
  pinchOff: 0.45,    // ...above this ends it (gap between = hysteresis, no flicker)
  pinchFrames: 2,    // frames a pinch change must hold
  modeFrames: 3,     // frames other mode changes must hold
  lostMs: 250,       // no hand for this long = lost
  releaseTrim: 0.06, // drop trailing points where the fingers had begun to open (pinch ratio above pinchOn - this)
  minStrokePoints: 2,
  eraserScale: 0.85, // duster radius = this × your palm's width, as it maps onto the screen
  eraserMin: 0.025,  // duster radius limits, in screen widths
  eraserMax: 0.12,
  // One Euro filter (smoothing), in units of 1/1000 of the screen, plus the dead zone. Default = 'balanced'.
  minCutoff: 1.2,
  beta: 0.12,
  dCutoff: 1.0,
  deadZone: 0.0042,
  screenAspect: 16 / 9, // screen width / height, so the dead zone is round on screen
};

// ---- small vector helpers (aspect-corrected: x scaled by frame width/height) ----
function d(a, b, aspect) {
  const dx = (a.x - b.x) * aspect, dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

/** Hand size: wrist to middle knuckle. Every distance is measured relative to it. */
export function handScale(lm, aspect = 1) {
  return Math.max(1e-6, d(lm[LM.WRIST], lm[LM.MIDDLE_MCP], aspect));
}

/** A finger counts as out when its tip is clearly farther from the wrist than its middle joint. */
export function extended(lm, tip, pip, aspect = 1) {
  const w = lm[LM.WRIST];
  return d(lm[tip], w, aspect) > d(lm[pip], w, aspect) * 1.15;
}

export function pinchRatio(lm, aspect = 1) {
  return d(lm[LM.THUMB_TIP], lm[LM.INDEX_TIP], aspect) / handScale(lm, aspect);
}

/** What the hand is doing in this frame, before smoothing over time. */
export function classify(lm, aspect = 1) {
  const index = extended(lm, LM.INDEX_TIP, LM.INDEX_PIP, aspect);
  const middle = extended(lm, LM.MIDDLE_TIP, LM.MIDDLE_PIP, aspect);
  const ring = extended(lm, LM.RING_TIP, LM.RING_PIP, aspect);
  const pinky = extended(lm, LM.PINKY_TIP, LM.PINKY_PIP, aspect);
  // A fist with the thumb resting on the index finger also brings the two tips together.
  // A real pinch keeps the index finger reaching out, so a curled index never counts.
  const reach = d(lm[LM.INDEX_TIP], lm[LM.WRIST], aspect) / handScale(lm, aspect);
  const pr = reach > 1.05 ? pinchRatio(lm, aspect) : 1;
  const palm = index && middle && ring && pinky && pr > 0.55;
  const point = index && !middle && !ring && !pinky;
  return { pr, reach, palm, point, fingers: { index, middle, ring, pinky } };
}

const KNUCKLES = [LM.INDEX_MCP, LM.MIDDLE_MCP, 13, 17];

/** Pen position in the camera frame: the middle of the four knuckles, mirrored like a selfie.
 *  Knuckles move with your hand but barely move when the fingers pinch, point or open, so
 *  changing gesture never drags the pen (fingertips jump a few centimetres when you pinch).
 *  Averaging four of them halves the tracker's frame-to-frame jitter. */
export function anchor(lm) {
  let x = 0, y = 0;
  for (const i of KNUCKLES) { x += lm[i].x; y += lm[i].y; }
  return { x: 1 - x / KNUCKLES.length, y: y / KNUCKLES.length };
}

export function mapToScreen(p, box) {
  const x = (p.x - box.x0) / (box.x1 - box.x0);
  const y = (p.y - box.y0) / (box.y1 - box.y0);
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}

// ---- One Euro filter: steady when slow, responsive when fast ----
class LowPass {
  constructor() { this.y = null; }
  f(x, a) { this.y = this.y === null ? x : a * x + (1 - a) * this.y; return this.y; }
}
const alpha = (cutoff, dt) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));

export class OneEuro {
  constructor(minCutoff, beta, dCutoff) {
    Object.assign(this, { minCutoff, beta, dCutoff });
    this.x = new LowPass(); this.dx = new LowPass(); this.last = null; this.t = null;
  }
  reset() { this.x = new LowPass(); this.dx = new LowPass(); this.last = null; this.t = null; }
  filter(v, tMs) {
    if (this.t === null) { this.t = tMs; this.last = v; return this.x.f(v, 1); }
    const dt = Math.max(1e-3, (tMs - this.t) / 1000);
    this.t = tMs;
    const dv = this.dx.f((v - this.last) / dt, alpha(this.dCutoff, dt));
    this.last = v;
    return this.x.f(v, alpha(this.minCutoff + this.beta * Math.abs(dv), dt));
  }
}

/** Calibration box from two pinches (top-left, bottom-right), with a little margin. */
export function boxFromCorners(a, b) {
  const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
  if (x1 - x0 < 0.12 || y1 - y0 < 0.12) return null; // too small to draw with
  return { x0, y0, x1, y1 };
}

/** Palm centre and duster radius on the screen. Radius is in screen widths. */
export function palmEraser(lm, aspect, cfg = DEFAULTS) {
  const ids = [LM.WRIST, LM.INDEX_MCP, LM.MIDDLE_MCP, 13, 17];
  const cx = ids.reduce((s, i) => s + lm[i].x, 0) / ids.length;
  const cy = ids.reduce((s, i) => s + lm[i].y, 0) / ids.length;
  const c = mapToScreen({ x: 1 - cx, y: cy }, cfg.box);
  // Palm width (index knuckle to pinky knuckle) in frame widths, then in screen widths.
  const palmW = Math.hypot(lm[LM.INDEX_MCP].x - lm[17].x, (lm[LM.INDEX_MCP].y - lm[17].y) / aspect);
  const r = Math.min(cfg.eraserMax, Math.max(cfg.eraserMin, cfg.eraserScale * palmW / (cfg.box.x1 - cfg.box.x0)));
  return { x: c.x, y: c.y, r };
}

export function createEngine(options = {}) {
  const feel = FEEL[options.feel] || {};
  const cfg = { ...DEFAULTS, ...feel, ...options, box: { ...DEFAULTS.box, ...(options.box || {}) } };
  const fx = new OneEuro(cfg.minCutoff, cfg.beta, cfg.dCutoff);
  const fy = new OneEuro(cfg.minCutoff, cfg.beta, cfg.dCutoff);
  let mode = 'lost', pending = null, pendingCount = 0;
  let pinching = false, pinchCount = 0, pinchFrom = null; // where the pinch began, before it was confirmed
  let lastSeen = -Infinity, pos = { x: 0.5, y: 0.5 }, rawPos = { x: 0.5, y: 0.5 };
  let held = null; // dead-zone ("pen on a string") position
  let stroke = null; // points [x, y, t]
  let eraser = null;

  function setMode(next, events, t) {
    if (next === mode) return;
    if (mode === 'drawing') endStroke(events);
    if (next === 'drawing') {
      // Start from where the fingers first met, not where the pinch was confirmed a frame or two later.
      const p0 = pinchFrom || pos;
      stroke = [[p0.x, p0.y, t, 0]];
      events.push({ type: 'strokeStart', x: p0.x, y: p0.y });
    }
    mode = next;
  }

  function endStroke(events) {
    if (!stroke) return;
    // Opening the fingers to lift the pen drags it a little. Drop the points recorded
    // after the opening began (the pinch ratio was already climbing), not a fixed time,
    // so short strokes such as arrowheads survive.
    let n = stroke.length;
    while (n > cfg.minStrokePoints && stroke[n - 1][3] > cfg.pinchOn - cfg.releaseTrim) n--;
    const pts = stroke.slice(0, n);
    events.push({ type: 'strokeEnd', points: pts.map(p => [p[0], p[1]]) });
    stroke = null;
  }

  return {
    get mode() { return mode; },
    get config() { return cfg; },
    setBox(box) { cfg.box = { ...box }; },
    /** Change the pen feel (smoothing) on the fly, keeping any stroke in progress. */
    setFeel(name) {
      const f = FEEL[name];
      if (!f) return;
      Object.assign(cfg, f);
      for (const filt of [fx, fy]) { filt.minCutoff = f.minCutoff; filt.beta = f.beta; }
      held = null;
    },
    /** Feed one camera frame. `lm` is the 21 landmarks or null; `aspect` = frame width / height. */
    update(lm, tMs, aspect = 16 / 9) {
      const events = [];
      if (!lm) {
        if (tMs - lastSeen > cfg.lostMs) {
          setMode('lost', events, tMs);
          pinching = false; pinchCount = 0; fx.reset(); fy.reset(); held = null;
        }
        return { mode, x: pos.x, y: pos.y, events };
      }
      lastSeen = tMs;
      const c = classify(lm, aspect);

      // Pinch with hysteresis, held for a couple of frames either way.
      const wantPinch = pinching ? c.pr < cfg.pinchOff : c.pr < cfg.pinchOn;
      const a = anchor(lm);
      rawPos = mapToScreen(a, cfg.box);
      const smooth = { x: fx.filter(rawPos.x * 1000, tMs) / 1000, y: fy.filter(rawPos.y * 1000, tMs) / 1000 };
      // Dead zone: the pen only moves once the hand has moved farther than deadZone, then trails
      // it by that much. A still hand's leftover jitter stays inside it, so the pen rests still.
      if (!held || !cfg.deadZone) held = smooth;
      else {
        const dx = smooth.x - held.x, dy = (smooth.y - held.y) / cfg.screenAspect, d = Math.hypot(dx, dy);
        if (d > cfg.deadZone) { const k = (d - cfg.deadZone) / d; held = { x: held.x + (smooth.x - held.x) * k, y: held.y + (smooth.y - held.y) * k }; }
      }
      pos = held;

      if (wantPinch !== pinching) {
        if (pinchCount === 0 && wantPinch) pinchFrom = { ...pos };
        if (++pinchCount >= cfg.pinchFrames) { pinching = wantPinch; pinchCount = 0; }
      } else { pinchCount = 0; if (!pinching) pinchFrom = null; }

      const target = pinching ? 'drawing' : c.palm ? 'erasing' : c.point ? 'pointing' : 'ready';
      if (target === 'drawing' || mode === 'drawing') {
        // Pinch already debounced: act at once so the first and last ink isn't lost.
        pending = null; pendingCount = 0;
        setMode(target, events, tMs);
      } else if (target !== mode) {
        if (target === pending) { if (++pendingCount >= cfg.modeFrames) { setMode(target, events, tMs); pending = null; } }
        else { pending = target; pendingCount = 1; if (mode === 'lost') { setMode(target, events, tMs); pending = null; } }
      } else { pending = null; pendingCount = 0; }

      if (mode === 'drawing' && stroke) {
        stroke.push([pos.x, pos.y, tMs, c.pr]);
        pinchFrom = null;
        events.push({ type: 'strokePoint', x: pos.x, y: pos.y });
      }
      // The duster: centred on the palm, as wide as the palm (as it maps onto the screen).
      eraser = mode === 'erasing' ? palmEraser(lm, aspect, cfg) : null;

      return { mode, x: pos.x, y: pos.y, eraser, raw: a, pinch: c.pr, events };
    },
  };
}
