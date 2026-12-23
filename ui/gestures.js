// Air Cursor gesture engine. Pure logic, no DOM: hand landmarks in, cursor and actions out.
//
// Input: up to two hands of MediaPipe landmarks (21 points, x and y in 0..1 of the camera frame).
// Output, per frame: the mode, the cursor position (0..1 of the screen), whether the cursor
// should move, and actions for the computer:
//   down + up      a click: while pointing, tap the thumb down against the hand and back up
//   down ... up    a drag or selection: raise the middle finger next to the index finger and
//                  move; lower it to drop. Two quick taps are a double-click.
//   back           open palm swiped left
//   forward        open palm swiped right
//   scroll (delta) open palm moved up or down: the page follows the hand (wheel units)
//   zoom (steps)   both hands pinching, moved apart (+) or together (-)
//
// Modes:
//   lost      no hand in view
//   ready     hand in view, relaxed: the cursor stays where it is
//   pointing  index finger out: the cursor follows the hand
//   tapping   pointing with the thumb pressed down: the cursor holds still; lifting the thumb clicks
//   dragging  index and middle finger out: the mouse button is down and the cursor follows
//   palm      open palm: scroll and swipe back / forward; the cursor stays put
//   zooming   both hands pinching

/** Cursor feel presets. Each pairs a One Euro filter (strong smoothing when the hand is still,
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
  // Thumb tap (the click): the thumb tip near the side of the index or middle finger = down,
  // away from it = up (with a gap between, so it never flickers). The cursor holds still while
  // the thumb is down. A tap counts only if the thumb was up first and comes back up quickly:
  // a thumb resting tucked in (how many people point) never clicks or holds the button.
  thumbDown: 0.17,       // thumb-to-hand gap / hand size below this = thumb down (pressed on the middle finger)
  thumbUp: 0.24,         // ...above this = thumb up (a raised "finger gun" thumb sits around 0.3-0.45)
  tapMaxMs: 700,         // a thumb held down longer than this is resting, not clicking
  settleMs: 400,         // after a click the cursor stays put this long (or until the hand moves
  settleDist: 0.02,      // this far, in screen widths), so a double-click lands on one spot
  // Drag or select: index and middle finger out. Opening the whole hand passes through that
  // shape for a frame or two, so it must hold briefly before the button goes down.
  dragHoldMs: 130,       // ...when you were pointing just before (aim with one finger, add the second)
  dragColdMs: 350,       // ...when two fingers came up straight away
  dragAimMs: 400,        // "just before"
  dragStartDist: 0.006,  // the cursor stays on the press point until the hand moves this far
  dropMs: 120,           // fingers must be gone this long to drop, so a tracking slip doesn't
  // Open palm: it must rest still briefly first (so raising a hand never scrolls or swipes).
  // Then a quick sideways swipe left = back, and moving up or down scrolls.
  armStillMs: 160,
  armSpeed: 0.35,        // frame widths per second counts as "still"
  swipeMs: 450,
  swipeDist: 0.13,       // frame heights
  swipeRatio: 1.6,       // main direction vs the other
  swipeCooldownMs: 700,
  scrollStart: 0.025,    // frame heights of up/down movement before scrolling begins
  scrollGain: 2000,      // wheel units per screen height of hand movement (120 = one notch)
  scrollMin: 20,         // send scroll in pieces at least this big
  // Two-hand zoom: one zoom notch per this much change in the distance between the hands.
  zoomStep: 1.12,
  pinchOn: 0.30,     // thumb-index gap / hand size below this starts a pinch
  pinchOff: 0.45,    // ...above this ends it (gap between = hysteresis, no flicker)
  pinchFrames: 2,    // frames a pinch change must hold
  modeFrames: 3,     // frames other mode changes must hold
  lostMs: 250,       // no hand for this long = lost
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
export function extended(lm, tip, pip, aspect = 1, by = 1.15) {
  const w = lm[LM.WRIST];
  return d(lm[tip], w, aspect) > d(lm[pip], w, aspect) * by;
}

export function pinchRatio(lm, aspect = 1) {
  return d(lm[LM.THUMB_TIP], lm[LM.INDEX_TIP], aspect) / handScale(lm, aspect);
}

/** Thumb gap: how far the thumb tip is from the side of the hand (index and middle finger
 *  knuckles and middle joints), relative to hand size. Small = thumb pressed down. */
export function thumbGap(lm, aspect = 1) {
  const t = lm[LM.THUMB_TIP];
  const near = Math.min(...[LM.INDEX_MCP, LM.INDEX_PIP, LM.MIDDLE_MCP, LM.MIDDLE_PIP].map(i => d(t, lm[i], aspect)));
  return near / handScale(lm, aspect);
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
  // Two fingers. To start a drag the ring and little finger must be folded; to keep one going
  // it's enough that the two stay roughly out (the ring finger tends to rise along).
  const two = index && middle && !ring && !pinky;
  const twoLoose = !palm && !(ring && pinky)
    && extended(lm, LM.INDEX_TIP, LM.INDEX_PIP, aspect, 1.05) && extended(lm, LM.MIDDLE_TIP, LM.MIDDLE_PIP, aspect, 1.05);
  return { pr, reach, palm, point, two, twoLoose, thumb: thumbGap(lm, aspect), fingers: { index, middle, ring, pinky } };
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


/** Middle of the palm (wrist and knuckles), mirrored like a selfie. Swipes follow this. */
export function palmCentre(lm) {
  const ids = [LM.WRIST, LM.INDEX_MCP, LM.MIDDLE_MCP, 13, 17];
  let x = 0, y = 0;
  for (const i of ids) { x += lm[i].x; y += lm[i].y; }
  return { x: 1 - x / ids.length, y: y / ids.length };
}

/** Where thumb and index meet, mirrored. Two-hand zoom measures between these. */
export function pinchPoint(lm) {
  return { x: 1 - (lm[LM.THUMB_TIP].x + lm[LM.INDEX_TIP].x) / 2, y: (lm[LM.THUMB_TIP].y + lm[LM.INDEX_TIP].y) / 2 };
}

const newSlot = () => ({ lm: null, a: null, c: null, seen: -Infinity, pinching: false, count: 0, latch: false });

export function createEngine(options = {}) {
  const feel = FEEL[options.feel] || {};
  const cfg = { ...DEFAULTS, ...feel, ...options, box: { ...DEFAULTS.box, ...(options.box || {}) } };
  const fx = new OneEuro(cfg.minCutoff, cfg.beta, cfg.dCutoff);
  const fy = new OneEuro(cfg.minCutoff, cfg.beta, cfg.dCutoff);
  const sfy = new OneEuro(1.5, 0.05, 1.0); // palm height while scrolling
  let held = null;                 // dead-zone position
  let mode = 'lost', pending = null, pendingCount = 0, lastSeen = -Infinity;
  let pos = { x: 0.5, y: 0.5 };
  const slots = [newSlot(), newSlot()];
  let primary = 0;
  let tap = null;                  // thumb down: { t0, at, raw }
  let settle = null;               // just clicked or dropped: { until, at, from }, cursor stays at `at`
  let drag = null;                 // button held: { at, last, from, moving, goneSince }
  let twoSince = null;             // two fingers seen, not long enough yet: { t, at, need }
  let lastPointed = { x: 0.5, y: 0.5 }, pointedAt = -Infinity; // where one finger last aimed
  let thumbDown = false, thumbSeenUp = false;
  let palm = null;                 // { stillSince, armed, trail, last }
  let cooldownUntil = -Infinity;
  let zoom = null;                 // { base, level }

  const resetFilter = () => { fx.reset(); fy.reset(); held = null; };
  const aspectDist = (a, b, aspect) => Math.hypot((a.x - b.x) * aspect, a.y - b.y);

  /** Match this frame's hands to the two slots, keeping each hand in its slot between frames. */
  function assign(hands, t, aspect) {
    const anchors = hands.map(anchor);
    const order = [null, null];
    if (hands.length === 1) {
      let best = slots[primary].a || !slots[1 - primary].a ? primary : 1 - primary, bd = Infinity;
      slots.forEach((s, i) => { if (s.a && t - s.seen <= cfg.lostMs) { const dd = aspectDist(s.a, anchors[0], aspect); if (dd < bd) { bd = dd; best = i; } } });
      order[best] = 0;
    } else if (hands.length === 2) {
      const cost = (i, j) => (slots[i].a ? aspectDist(slots[i].a, anchors[j], aspect) : 0.5);
      if (cost(0, 0) + cost(1, 1) <= cost(0, 1) + cost(1, 0)) { order[0] = 0; order[1] = 1; } else { order[0] = 1; order[1] = 0; }
    }
    slots.forEach((s, i) => {
      const k = order[i];
      if (k === null) {
        s.lm = null;
        if (t - s.seen > cfg.lostMs) Object.assign(s, newSlot()); // gone for good: forget its pinch
        return;
      }
      s.lm = hands[k]; s.a = anchors[k]; s.seen = t;
      s.c = classify(s.lm, aspect);
      const want = s.pinching ? s.c.pr < cfg.pinchOff : s.c.pr < cfg.pinchOn;
      if (want !== s.pinching) {
        if (++s.count >= cfg.pinchFrames) { s.pinching = want; s.count = 0; if (!want) s.latch = false; }
      } else s.count = 0;
    });
  }

  function setMode(next, events, t) {
    if (next === mode) return;
    if (mode === 'dragging') { events.push({ type: 'up' }); drag = null; } // any other mode drops
    if (next !== 'pointing') { twoSince = null; settle = null; }
    if (mode === 'palm') palm = null;
    if (next !== 'pointing' && next !== 'tapping') { tap = null; thumbSeenUp = false; }
    if (next === 'palm') { palm = { stillSince: null, armed: false, trail: [], last: null, scrolling: false, lastY: 0, acc: 0 }; sfy.reset(); }
    mode = next;
  }

  const screenDist = (a, b) => Math.hypot(a.x - b.x, (a.y - b.y) / cfg.screenAspect);

  /** Thumb taps while pointing. A click needs: thumb seen up, then down, then up again quickly. */
  function thumbTaps(s, t, events) {
    // Only a pointing hand taps. Opening or closing the hand moves the thumb too (opening a
    // palm lifts it), so any other shape cancels a tap in progress instead of clicking.
    if (!s.c.point) {
      if (tap) { tap = null; mode = 'pointing'; }
      thumbSeenUp = false;
      thumbDown = s.c.thumb < cfg.thumbDown;
      return;
    }
    const g = s.c.thumb;
    const wasDown = thumbDown;
    thumbDown = thumbDown ? g < cfg.thumbUp : g < cfg.thumbDown;
    if (!thumbDown) {
      if (tap) {
        if (t - tap.t0 <= cfg.tapMaxMs) {
          events.push({ type: 'down' }, { type: 'up' });
          settle = { until: t + cfg.settleMs, at: tap.at, from: { ...held } };
        }
        tap = null;
        mode = 'pointing';
      }
      thumbSeenUp = true;
      return;
    }
    if (!wasDown && thumbSeenUp && !tap) {
      tap = { t0: t, at: { ...pos }, raw: s.a };
      mode = 'tapping';
      events.push({ type: 'tapStart', raw: s.a });
    }
    if (tap && t - tap.t0 > cfg.tapMaxMs) { // held down: a resting thumb, not a click
      tap = null; thumbSeenUp = false; mode = 'pointing';
    }
  }

  /** Two fingers = the mouse button is held. Returns true while two fingers are in charge. */
  function twoFingers(s, t, events) {
    if (mode === 'dragging') {
      if (s.c.twoLoose) {
        drag.goneSince = null;
        // Stay put until the hand really moves, so a press never smears what you aimed at.
        if (!drag.moving && screenDist(held, drag.from) > cfg.dragStartDist) drag.moving = true;
        pos = drag.moving ? held : drag.at;
        drag.last = { ...pos };
        return true;
      }
      // Finger down: hold still where it was let go. A brief tracking slip carries on.
      drag.goneSince ??= t;
      pos = drag.last;
      if (t - drag.goneSince >= cfg.dropMs) {
        events.push({ type: 'up' });
        settle = { until: t + cfg.settleMs, at: drag.last, from: { ...held } };
        drag = null; mode = 'pointing'; thumbSeenUp = false;
      }
      return true;
    }
    if (!s.c.two) { twoSince = null; return false; }
    if (!twoSince) {
      // Aimed with one finger first: press exactly there. Otherwise two fingers steer for a
      // moment, so you can see where the press will land.
      const aimed = t - pointedAt <= cfg.dragAimMs;
      twoSince = { t, at: aimed ? { ...lastPointed } : null, need: aimed ? cfg.dragHoldMs : cfg.dragColdMs };
    }
    tap = null; thumbSeenUp = false;
    mode = 'pointing';
    if (twoSince.at) pos = twoSince.at;
    if (t - twoSince.t >= twoSince.need) {
      events.push({ type: 'down', drag: true });
      drag = { at: { ...pos }, last: { ...pos }, from: { ...held }, moving: false, goneSince: null };
      twoSince = null; mode = 'dragging';
    }
    return true;
  }

  function swipes(s, t, aspect, events) {
    const p = palmCentre(s.lm);
    const last = palm.last;
    palm.last = { ...p, t };
    const speed = last ? aspectDist(p, last, aspect) / Math.max(0.001, (t - last.t) / 1000) : 0;
    if (!palm.armed) {
      if (speed < cfg.armSpeed && t >= cooldownUntil) {
        palm.stillSince ??= t;
        if (t - palm.stillSince >= cfg.armStillMs) { palm.armed = true; palm.trail = [{ ...p, t }]; }
      } else palm.stillSince = null;
      return;
    }
    // Hand height in screen units (through the control area, not clamped), smoothed.
    const sy = sfy.filter(((p.y - cfg.box.y0) / (cfg.box.y1 - cfg.box.y0)) * 1000, t) / 1000;
    if (palm.scrolling) {
      // The page follows the hand, like dragging a touch screen: hand up = page up (scrolls down).
      palm.acc += (sy - palm.lastY) * cfg.scrollGain;
      palm.lastY = sy;
      if (Math.abs(palm.acc) >= cfg.scrollMin) {
        const delta = Math.trunc(palm.acc);
        palm.acc -= delta;
        events.push({ type: 'scroll', delta });
      }
      return;
    }
    palm.trail.push({ ...p, t });
    palm.trail = palm.trail.filter(q => t - q.t <= cfg.swipeMs);
    const first = palm.trail[0];
    const dx = (p.x - first.x) * aspect, dy = p.y - first.y;
    const ax = Math.abs(dx), ay = Math.abs(dy);
    if (ax > cfg.swipeDist && ax > ay * cfg.swipeRatio) {
      events.push({ type: dx < 0 ? 'back' : 'forward' });
      cooldownUntil = t + cfg.swipeCooldownMs;
      palm.armed = false; palm.stillSince = null; palm.trail = [];
    } else if (ay > cfg.scrollStart && ay > ax * 1.2) {
      palm.scrolling = true;
      palm.lastY = sy;
    }
  }

  function out(events, extra = {}) {
    const move = mode === 'pointing' || mode === 'dragging';
    const at = mode === 'tapping' && tap ? tap.at : pos;
    return { mode, x: at.x, y: at.y, move, events, palm: palm ? { armed: palm.armed, scrolling: palm.scrolling } : null, zoom: null, ...extra };
  }

  return {
    get mode() { return mode; },
    get config() { return cfg; },
    setBox(box) { cfg.box = { ...box }; },
    /** Change the cursor feel (smoothing) on the fly. */
    setFeel(name) {
      const f = FEEL[name];
      if (!f) return;
      Object.assign(cfg, f);
      for (const filt of [fx, fy]) { filt.minCutoff = f.minCutoff; filt.beta = f.beta; }
      held = null;
    },
    /** Feed one camera frame: `hands` is an array of 0-2 landmark sets (or a single set, or null). */
    update(hands, tMs, aspect = 16 / 9) {
      const events = [];
      if (hands && hands.length && !Array.isArray(hands[0])) hands = [hands]; // a single hand's landmarks
      hands = (hands || []).filter(Boolean).slice(0, 2);
      if (!hands.length) {
        if (tMs - lastSeen > cfg.lostMs) {
          if (zoom) zoom = null;
          setMode('lost', events, tMs);
          slots.forEach(s => Object.assign(s, newSlot()));
          pending = null; resetFilter();
        }
        return out(events);
      }
      lastSeen = tMs;
      assign(hands, tMs, aspect);

      // ---- two hands, both pinching: zoom ----
      const [s0, s1] = slots;
      if (s0.lm && s1.lm && s0.pinching && s1.pinching) {
        const a = pinchPoint(s0.lm), b = pinchPoint(s1.lm), dist = aspectDist(a, b, aspect);
        if (!zoom) {
          setMode('zooming', events, tMs);
          zoom = { base: Math.max(0.02, dist), level: 0 };
        }
        const level = Math.round(Math.log(Math.max(0.02, dist) / zoom.base) / Math.log(cfg.zoomStep));
        if (level !== zoom.level) { events.push({ type: 'zoom', steps: level - zoom.level }); zoom.level = level; }
        const sa = mapToScreen(a, cfg.box), sb = mapToScreen(b, cfg.box);
        return out(events, { zoom: { a: sa, b: sb, level: zoom.level } });
      }
      if (zoom) {
        // Zoom over: a hand that is still pinching must let go before it can click.
        zoom = null;
        slots.forEach(s => { if (s.pinching) s.latch = true; });
        setMode('ready', events, tMs);
        pending = null;
      }

      // ---- one hand drives: the primary ----
      const active = i => slots[i].lm && (slots[i].c?.point || slots[i].c?.two);
      if (!slots[primary].lm) { primary = 1 - primary; resetFilter(); }
      else if (mode !== 'tapping' && mode !== 'dragging' && !active(primary) && active(1 - primary)) { primary = 1 - primary; resetFilter(); thumbSeenUp = false; }
      const s = slots[primary];
      if (!s.lm) return out(events);

      const raw = mapToScreen(s.a, cfg.box);
      const smooth = { x: fx.filter(raw.x * 1000, tMs) / 1000, y: fy.filter(raw.y * 1000, tMs) / 1000 };
      if (!held || !cfg.deadZone) held = smooth;
      else {
        const dx = smooth.x - held.x, dy = (smooth.y - held.y) / cfg.screenAspect, dd = Math.hypot(dx, dy);
        if (dd > cfg.deadZone) { const k = (dd - cfg.deadZone) / dd; held = { x: held.x + (smooth.x - held.x) * k, y: held.y + (smooth.y - held.y) * k }; }
      }
      if (mode !== 'tapping') pos = held; // the cursor holds still while the thumb is down
      if (settle) {
        if (tMs > settle.until || screenDist(held, settle.from) > cfg.settleDist) settle = null;
        else if (mode !== 'tapping') pos = settle.at;
      }

      const target = s.c.palm ? 'palm' : s.c.point || s.c.two || (drag && s.c.twoLoose) ? 'pointing' : 'ready';
      const current = mode === 'tapping' || mode === 'dragging' ? 'pointing' : mode;
      if (current === 'lost' || current === 'zooming') {
        pending = null; pendingCount = 0;
        setMode(target, events, tMs);
      } else if (target !== current) {
        if (target === pending) { if (++pendingCount >= cfg.modeFrames) { setMode(target, events, tMs); pending = null; } }
        else { pending = target; pendingCount = 1; }
      } else { pending = null; pendingCount = 0; }

      if (mode === 'pointing' || mode === 'tapping' || mode === 'dragging') {
        if (!twoFingers(s, tMs, events)) thumbTaps(s, tMs, events);
        if (s.c.point && mode === 'pointing') { lastPointed = { ...pos }; pointedAt = tMs; }
      }
      else thumbDown = false;
      if (mode === 'palm' && palm) {
        // Two hands in view (clapping, for instance): no swipes or scrolling, so clapping to
        // turn Air Cursor off never also goes back, forward or scrolls the page.
        if (slots[0].lm && slots[1].lm) { palm.armed = false; palm.stillSince = null; palm.scrolling = false; }
        else swipes(s, tMs, aspect, events);
      }

      return out(events, { raw: s.a });
    },
  };
}
