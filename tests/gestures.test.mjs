import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, pinchRatio, createEngine, mapToScreen, boxFromCorners, OneEuro, DEFAULTS, FEEL } from '../ui/gestures.js';
import { makeHand, jitter } from '../ui/sim-hand.js';

const A = 16 / 9;
const FRAME = 33; // ~30 fps

function run(engine, frames, t0 = 0) {
  const out = []; let t = t0;
  for (const lm of frames) { out.push(engine.update(lm, t, A)); t += FRAME; }
  return { out, t, events: out.flatMap(o => o.events) };
}
const repeat = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('classifies the four poses', () => {
  const palm = classify(makeHand({ pose: 'palm' }), A);
  assert.ok(palm.palm && !palm.point, 'palm');
  const point = classify(makeHand({ pose: 'point' }), A);
  assert.ok(point.point && !point.palm, 'point');
  const pinch = classify(makeHand({ pose: 'pinch' }), A);
  assert.ok(pinch.pr < DEFAULTS.pinchOn && !pinch.palm, `pinch ratio ${pinch.pr}`);
  const fist = classify(makeHand({ pose: 'fist' }), A);
  assert.ok(!fist.palm && !fist.point && fist.pr > DEFAULTS.pinchOff, 'fist is not a pinch');
});

test('a fist never starts ink, even held for a while', () => {
  const e = createEngine();
  const r = run(e, repeat(30, i => jitter(makeHand({ pose: 'fist' }), 0.003, i + 3)));
  assert.equal(r.events.filter(ev => ev.type === 'strokeStart').length, 0);
});

test('hand appearing goes straight to ready, pointing needs a few steady frames', () => {
  const e = createEngine();
  const r = run(e, [makeHand({ pose: 'fist' })]);
  assert.equal(r.out[0].mode, 'ready');
  const p = run(e, repeat(4, () => makeHand({ pose: 'point' })), r.t);
  assert.deepEqual(p.out.map(o => o.mode), ['ready', 'ready', 'pointing', 'pointing']);
});

test('pinch draws a stroke; opening the fingers trims only the dragged tail', () => {
  const e = createEngine();
  let r = run(e, repeat(3, () => makeHand({ pose: 'point', cx: 0.4, cy: 0.4 })));
  const draw = repeat(20, i => makeHand({ pose: 'pinch', cx: 0.4 + i * 0.01, cy: 0.4 }));
  r = run(e, draw, r.t);
  assert.equal(r.events[0].type, 'strokeStart');
  assert.ok(r.events.filter(ev => ev.type === 'strokePoint').length >= 18);
  // Fingers open over a few frames while the hand keeps moving (the drag we want gone).
  const opening = [0.12, 0.22, 0.32, 0.42, 0.55, 0.7].map((gap, i) => makeHand({ pose: 'pinch', gap, cx: 0.6 + i * 0.02, cy: 0.4 }));
  r = run(e, [...opening, ...repeat(3, () => makeHand({ pose: 'point', cx: 0.75, cy: 0.4 }))], r.t);
  const end = r.events.find(ev => ev.type === 'strokeEnd');
  assert.ok(end, 'stroke ended');
  assert.ok(end.points.length >= 20 && end.points.length <= 22, `kept ${end.points.length} points`);
  const lastX = end.points.at(-1)[0];
  assert.ok(lastX < 0.6, `dragged tail removed (last x ${lastX})`);
  assert.equal(e.mode, 'pointing');
});

test('short strokes such as arrowheads survive', () => {
  const e = createEngine();
  let r = run(e, repeat(3, () => makeHand({ pose: 'fist' })));
  r = run(e, [...repeat(5, i => makeHand({ pose: 'pinch', cx: 0.5 + i * 0.01 })), ...repeat(3, () => makeHand({ pose: 'fist' }))], r.t);
  const end = r.events.find(ev => ev.type === 'strokeEnd');
  assert.ok(end && end.points.length >= 4, `kept ${end?.points.length}`);
});

test('pinch hysteresis: a gap between the thresholds does not flicker', () => {
  const e = createEngine();
  let r = run(e, repeat(3, () => makeHand({ pose: 'pinch', gap: 0.05 })));
  assert.equal(e.mode, 'drawing');
  // Open the gap to a ratio between pinchOn and pinchOff: still drawing.
  const mid = (DEFAULTS.pinchOn + DEFAULTS.pinchOff) / 2 * 0.9; // gap in hand sizes ≈ ratio * 0.9
  r = run(e, repeat(5, () => makeHand({ pose: 'pinch', gap: mid })), r.t);
  assert.ok(r.out.every(o => o.mode === 'drawing'), 'still drawing');
  // One stray wide frame is ignored too.
  r = run(e, [makeHand({ pose: 'palm' }), makeHand({ pose: 'pinch', gap: 0.05 })], r.t);
  assert.ok(r.out.every(o => o.mode === 'drawing'), 'one stray frame ignored');
});

test('losing the hand ends the stroke, but a one-frame dropout does not', () => {
  const e = createEngine();
  let r = run(e, repeat(4, () => makeHand({ pose: 'pinch' })));
  r = run(e, [null], r.t);
  assert.equal(e.mode, 'drawing', 'short dropout keeps drawing');
  r = run(e, repeat(10, () => null), r.t);
  assert.equal(e.mode, 'lost');
  assert.ok(r.events.some(ev => ev.type === 'strokeEnd'));
});

test('open palm becomes the duster, sized to the palm and following it', () => {
  const e = createEngine();
  let r = run(e, repeat(4, () => makeHand({ pose: 'palm', cx: 0.4 })));
  assert.equal(e.mode, 'erasing');
  const er = r.out.at(-1).eraser;
  assert.ok(er && er.r >= DEFAULTS.eraserMin && er.r <= DEFAULTS.eraserMax, `radius ${er?.r}`);
  r = run(e, repeat(4, () => makeHand({ pose: 'palm', cx: 0.6 })), r.t);
  assert.ok(r.out.at(-1).eraser.x < er.x, 'moving the hand right on camera moves the duster left (mirrored)');
  assert.equal(r.events.length, 0, 'wiping never starts ink');
  r = run(e, repeat(4, () => makeHand({ pose: 'fist', cx: 0.6 })), r.t);
  assert.equal(r.out.at(-1).eraser, null, 'closing the hand puts the duster away');
});

test('a bigger hand (closer to the camera) gets a bigger duster', () => {
  const small = createEngine(), big = createEngine();
  run(small, repeat(4, () => makeHand({ pose: 'palm', size: 0.08 })));
  run(big, repeat(4, () => makeHand({ pose: 'palm', size: 0.16 })));
  const rs = small.update(makeHand({ pose: 'palm', size: 0.08 }), 500, A).eraser.r;
  const rb = big.update(makeHand({ pose: 'palm', size: 0.16 }), 500, A).eraser.r;
  assert.ok(rb > rs * 1.5, `${rs} vs ${rb}`);
});

test('pen feel: responsive trails the hand much less than steady', () => {
  const trail = feel => {
    const e = createEngine({ feel }); let f, t = 0;
    for (let i = 0; i < 20; i++, t += FRAME) f = e.update(makeHand({ pose: 'point', cx: 0.7 - i * 0.015, cy: 0.4 }), t, A);
    const target = mapToScreen({ x: 1 - (0.7 - 19 * 0.015), y: 0.4 }, DEFAULTS.box).x;
    return Math.abs(target - f.x);
  };
  assert.ok(trail('responsive') < trail('steady') / 2, `${trail('responsive')} vs ${trail('steady')}`);
});

test('pen feel can change mid-stroke without breaking it', () => {
  const e = createEngine({ feel: 'steady' });
  let r = run(e, repeat(5, i => makeHand({ pose: 'pinch', cx: 0.4 + i * 0.01 })));
  e.setFeel('responsive');
  assert.equal(e.config.minCutoff, FEEL.responsive.minCutoff);
  r = run(e, repeat(5, i => makeHand({ pose: 'pinch', cx: 0.45 + i * 0.01 })), r.t);
  assert.equal(e.mode, 'drawing');
  assert.ok(r.events.every(ev => ev.type === 'strokePoint'));
});

test('mapping: box corners reach screen corners, mirrored, clamped', () => {
  const b = DEFAULTS.box;
  assert.deepEqual(mapToScreen({ x: b.x0, y: b.y0 }, b), { x: 0, y: 0 });
  assert.deepEqual(mapToScreen({ x: b.x1, y: b.y1 }, b), { x: 1, y: 1 });
  assert.deepEqual(mapToScreen({ x: -1, y: 2 }, b), { x: 0, y: 1 });
  // Hand on the camera's left side (x small) is on the user's right → screen right.
  const e = createEngine({ minCutoff: 1000 });
  const o = e.update(makeHand({ pose: 'point', cx: 0.3, cy: 0.4 }), 0, A);
  assert.ok(o.x > 0.75, `x ${o.x}`);
});

test('calibration box rejects corners that are too close', () => {
  assert.equal(boxFromCorners({ x: 0.4, y: 0.4 }, { x: 0.45, y: 0.6 }), null);
  assert.deepEqual(boxFromCorners({ x: 0.7, y: 0.6 }, { x: 0.3, y: 0.2 }), { x0: 0.3, y0: 0.2, x1: 0.7, y1: 0.6 });
});

test('pen feel: under heavy jitter, steady trembles less than responsive', () => {
  const swing = feel => {
    let seed = 9; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());
    const e = createEngine({ feel }); const xs = [];
    for (let i = 0; i < 90; i++) xs.push(e.update(makeHand({ pose: 'pinch' }).map(p => ({ x: p.x + gauss() * 0.004, y: p.y + gauss() * 0.004, z: 0 })), i * 45, A).x);
    const s2 = xs.slice(25); return Math.max(...s2) - Math.min(...s2);
  };
  assert.ok(swing('steady') < swing('responsive'), `${swing('steady')} vs ${swing('responsive')}`);
});

test('responsive feel: still steadies a jittery still hand', () => {
  const e = createEngine();
  const xs = [];
  for (let i = 0; i < 120; i++) xs.push(e.update(jitter(makeHand({ pose: 'pinch', cx: 0.5, cy: 0.4 }), 0.0025, i + 1), i * FRAME, A).x);
  const raw = [];
  for (let i = 0; i < 120; i++) raw.push(mapToScreen({ x: 1 - jitter(makeHand({ pose: 'pinch', cx: 0.5, cy: 0.4 }), 0.0025, i + 1)[5].x, y: 0 }, DEFAULTS.box).x);
  const sd = a => { const s = a.slice(30), m = s.reduce((x, y) => x + y) / s.length; return Math.sqrt(s.reduce((x, y) => x + (y - m) ** 2, 0) / s.length); };
  assert.ok(sd(xs) < sd(raw) / 2, `smoothed ${sd(xs)} raw ${sd(raw)}`);
});

test('smoothing still follows a fast move closely', () => {
  const e = createEngine();
  let last;
  for (let i = 0; i <= 15; i++) last = e.update(makeHand({ pose: 'point', cx: 0.7 - i * 0.025, cy: 0.4 }), i * FRAME, A);
  const target = mapToScreen({ x: 1 - (0.7 - 15 * 0.025), y: 0.4 - 0 }, DEFAULTS.box).x;
  assert.ok(Math.abs(last.x - target) < 0.06, `lag ${Math.abs(last.x - target)}`);
});

test('real-world jitter does not create phantom strokes while pointing', () => {
  const e = createEngine();
  const r = run(e, repeat(90, i => jitter(makeHand({ pose: 'point', cx: 0.5, cy: 0.4 }), 0.004, i + 1)));
  assert.equal(r.events.filter(ev => ev.type === 'strokeStart').length, 0);
  assert.ok(pinchRatio(makeHand({ pose: 'point' }), A) > DEFAULTS.pinchOff);
});

test('dead zone: a still hand with realistic jitter leaves the pen perfectly still', () => {
  let seed = 5; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const e = createEngine();
  const xs = [];
  for (let i = 0; i < 90; i++) {
    const lm = makeHand({ pose: 'pinch', cx: 0.5, cy: 0.4 }).map(p => ({ x: p.x + gauss() * 0.002, y: p.y + gauss() * 0.002, z: 0 }));
    xs.push(e.update(lm, i * 45, A).x * 1920);
  }
  const s = xs.slice(25);
  assert.ok(Math.max(...s) - Math.min(...s) < 3, `pen swings ${(Math.max(...s) - Math.min(...s)).toFixed(1)} px`);
});

test('dead zone: the pen still follows real movement', () => {
  const e = createEngine();
  let f;
  for (let i = 0; i < 30; i++) f = e.update(makeHand({ pose: 'pinch', cx: 0.7 - i * 0.008, cy: 0.4 }), i * 45, A);
  const target = mapToScreen({ x: 1 - (0.7 - 29 * 0.008), y: 0.4 }, DEFAULTS.box).x;
  assert.ok(Math.abs(f.x - target) < 0.012, `behind by ${((target - f.x) * 1920).toFixed(0)} px`);
});
