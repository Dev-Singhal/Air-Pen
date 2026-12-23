import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, pinchRatio, createEngine, mapToScreen, boxFromCorners, DEFAULTS, FEEL } from '../ui/gestures.js';
import { makeHand, jitter } from '../ui/sim-hand.js';

const A = 16 / 9;
const FRAME = 45; // ~22 fps, like Dev's laptop

function run(engine, frames, t0 = 0) {
  const out = []; let t = t0;
  for (const f of frames) { out.push(engine.update(f, t, A)); t += FRAME; }
  return { out, t, events: out.flatMap(o => o.events), last: out[out.length - 1] };
}
const repeat = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const types = r => r.events.map(e => e.type).filter(t => t !== 'tapStart');
const H = (pose, cx = 0.5, cy = 0.4, extra = {}) => makeHand({ pose, cx, cy, ...extra });
let gseed = 5;
const grnd = () => { gseed = (gseed * 16807) % 2147483647; return gseed / 2147483647; };
const gauss = () => Math.sqrt(-2 * Math.log(grnd() + 1e-9)) * Math.cos(2 * Math.PI * grnd());
const noisy = (lm, s) => lm.map(p => ({ x: p.x + gauss() * s, y: p.y + gauss() * s, z: 0 }));

test('classifies the poses, and a fist is never a pinch', () => {
  assert.ok(classify(H('palm'), A).palm);
  assert.ok(classify(H('point'), A).point);
  assert.ok(classify(H('pinch'), A).pr < DEFAULTS.pinchOn);
  const fist = classify(H('fist'), A);
  assert.ok(!fist.palm && !fist.point && fist.pr > DEFAULTS.pinchOff);
});

test('pointing moves the cursor; a relaxed hand leaves it where it is', () => {
  const e = createEngine();
  let r = run(e, repeat(5, () => H('point', 0.5)));
  assert.equal(e.mode, 'pointing');
  assert.ok(r.last.move, 'cursor moves while pointing');
  r = run(e, repeat(5, () => H('fist', 0.3)), r.t);
  assert.equal(e.mode, 'ready');
  assert.ok(!r.last.move, 'cursor stays put with a relaxed hand');
});

const G = (cx = 0.5, cy = 0.4) => makeHand({ pose: 'point', thumb: 'up', cx, cy });   // finger gun
const P = (cx = 0.5, cy = 0.4) => makeHand({ pose: 'point', thumb: 'down', cx, cy }); // thumb pressed / tucked

test('thumb tap = one click: thumb up, down, up', () => {
  const e = createEngine();
  let r = run(e, repeat(5, () => G()));
  r = run(e, [...repeat(3, () => P()), ...repeat(3, () => G())], r.t);
  assert.deepEqual(types(r), ['down', 'up']);
});

test('the cursor holds still while the thumb is down, so the click lands where you aimed', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => G(0.5)));
  const aim = { x: r.last.x, y: r.last.y };
  r = run(e, [P(0.5), P(0.51), P(0.52)], r.t); // tapping nudges the hand
  assert.equal(e.mode, 'tapping');
  for (const o of r.out) assert.ok(Math.abs(o.x - aim.x) < 1e-9 && !o.move, 'held still');
});

test('pointing with the thumb tucked in never clicks', () => {
  const e = createEngine();
  const r = run(e, repeat(40, i => P(0.5 + i * 0.004)));
  assert.equal(types(r).length, 0);
  assert.equal(e.mode, 'pointing');
  assert.ok(r.last.move, 'and the cursor still moves');
});

test('a thumb held down for long is resting, not clicking', () => {
  const e = createEngine();
  let r = run(e, repeat(5, () => G()));
  r = run(e, [...repeat(20, () => P()), ...repeat(3, () => G())], r.t); // ~0.9 s down
  assert.equal(types(r).length, 0);
  r = run(e, [...repeat(3, () => P()), ...repeat(10, () => G())], r.t);  // a proper tap afterwards still works
  assert.deepEqual(types(r), ['down', 'up']);
});

test('two taps = two clicks (double-click)', () => {
  const e = createEngine();
  let r = run(e, repeat(5, () => G()));
  r = run(e, [...repeat(2, () => P()), ...repeat(2, () => G()), ...repeat(2, () => P()), ...repeat(2, () => G())], r.t);
  assert.deepEqual(types(r), ['down', 'up', 'down', 'up']);
});

const T2 = (cx = 0.5, cy = 0.4) => H('two', cx, cy); // index and middle finger out
const press = r => r.out.find(o => o.events.some(ev => ev.type === 'down'));

test('two fingers drag: press where you aimed, follow the hand, drop when a finger goes down', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => G(0.5)));
  const aim = { x: r.last.x, y: r.last.y };
  r = run(e, repeat(5, () => T2(0.503)), r.t);                  // raising a finger nudges the hand
  assert.deepEqual(types(r), ['down']);
  assert.equal(e.mode, 'dragging');
  assert.ok(Math.abs(press(r).x - aim.x) < 1e-9 && press(r).move, 'pressed exactly where you aimed');
  r = run(e, repeat(12, i => T2(0.5 - i * 0.02)), r.t);
  assert.equal(types(r).length, 0, 'held down');
  assert.ok(r.last.x > aim.x + 0.1, 'the cursor follows');
  const drop = r.last.x;
  r = run(e, repeat(6, () => G(0.27)), r.t);
  assert.deepEqual(types(r), ['up']);
  const up = r.out.find(o => o.events.length);
  assert.ok(Math.abs(up.x - drop) < 1e-9, 'dropped where you let go');
  assert.equal(e.mode, 'pointing');
});

test('opening the whole hand passes through two fingers without dragging or clicking', () => {
  for (const n of [1, 2]) {
    const e = createEngine();
    const r = run(e, [...repeat(6, () => G()), ...repeat(n, () => T2()), ...repeat(8, () => H('palm'))]);
    assert.equal(types(r).length, 0, `${n} frames`);
    assert.equal(e.mode, 'palm');
  }
});

test('two fingers without aiming first also drag, after a longer hold', () => {
  const e = createEngine();
  let r = run(e, [...repeat(6, () => H('fist')), ...repeat(7, () => T2())]);
  assert.equal(types(r).length, 0, 'not yet');
  r = run(e, repeat(6, () => T2()), r.t);
  assert.deepEqual(types(r), ['down']);
});

test('a brief tracking slip mid-drag keeps hold; the hand opening, closing or vanishing drops', () => {
  const start = () => { const e = createEngine(); return [e, run(e, [...repeat(6, () => G()), ...repeat(5, () => T2())])]; };
  let [e, r] = start();
  r = run(e, [G(), G(), ...repeat(4, () => T2(0.48))], r.t);
  assert.equal(types(r).length, 0, 'slip');
  assert.equal(e.mode, 'dragging');
  for (const after of [() => H('palm'), () => H('fist'), () => null]) {
    [e, r] = start();
    r = run(e, repeat(12, after), r.t);
    assert.deepEqual(types(r), ['up'], String(after));
  }
});

test('selecting text: a steady two-finger press does not smear, even with tracker jitter', () => {
  const e = createEngine();
  let r = run(e, [...repeat(10, () => noisy(G(), 0.002)), ...repeat(4, () => noisy(T2(), 0.002))]);
  const at = press(r).x;
  r = run(e, repeat(25, () => noisy(T2(), 0.002)), r.t);
  assert.ok(Math.max(...r.out.map(o => Math.abs(o.x - at))) * 1920 < 6);
});

test('clicks are instant, and two taps land on one spot even if the hand drifts a little', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => G()));
  r = run(e, [...repeat(2, () => P()), G()], r.t);
  assert.deepEqual(types(r), ['down', 'up'], 'on the frame the thumb lifts');
  const first = press(r);
  r = run(e, [G(0.497), G(0.495), ...repeat(2, () => P(0.495)), G(0.495)], r.t);
  assert.deepEqual(types(r), ['down', 'up']);
  assert.equal(press(r).x, first.x);
  r = run(e, repeat(6, i => G(0.48 - i * 0.03)), r.t);
  assert.ok(r.last.x > first.x + 0.05, 'moving on is not held back');
});

test('losing the hand or relaxing it mid-tap cancels the click', () => {
  const e = createEngine();
  let r = run(e, repeat(5, () => G()));
  r = run(e, [...repeat(2, () => P()), ...repeat(10, () => null), ...repeat(4, () => G())], r.t);
  assert.equal(types(r).length, 0, 'lost');
  r = run(e, [...repeat(4, () => G()), ...repeat(2, () => P()), ...repeat(5, () => H('fist')), ...repeat(5, () => G())], r.t);
  assert.equal(types(r).length, 0, 'relaxed');
});

test('opening the hand from a tucked-thumb point never clicks (the thumb lifts as the palm opens)', () => {
  const e = createEngine();
  let r = run(e, [...repeat(5, () => G()), ...repeat(4, () => P())]);   // thumb up, then tucked while pointing
  r = run(e, repeat(8, () => H('palm')), r.t);                          // open the hand
  assert.equal(types(r).length, 0, 'palm');
  const e2 = createEngine();
  let r2 = run(e2, [...repeat(5, () => G()), ...repeat(3, () => P())]);
  r2 = run(e2, [...repeat(6, () => H('fist')), ...repeat(6, () => G())], r2.t); // close, then back to pointing
  assert.equal(types(r2).length, 0, 'fist then point');
});

test('clapping in view (two open palms meeting) never swipes or scrolls', () => {
  const e = createEngine();
  let r = run(e, repeat(10, () => [H('palm', 0.3, 0.45), H('palm', 0.7, 0.45)]));     // hands apart, still
  r = run(e, [...repeat(4, i => [H('palm', 0.3 + (i + 1) * 0.045, 0.45), H('palm', 0.7 - (i + 1) * 0.045, 0.45)]),
    ...repeat(4, i => [H('palm', 0.48 - (i + 1) * 0.045, 0.45), H('palm', 0.52 + (i + 1) * 0.045, 0.45)])], r.t);
  assert.equal(types(r).length, 0);
});

test('a single-hand pinch no longer clicks', () => {
  const e = createEngine();
  const r = run(e, [...repeat(4, () => G()), ...repeat(4, () => H('pinch')), ...repeat(4, () => G())]);
  assert.equal(types(r).length, 0);
});

test('tapStart carries the raw hand position (used by calibration)', () => {
  const e = createEngine();
  const r = run(e, [...repeat(4, () => G()), P()]);
  const ts = r.events.find(ev => ev.type === 'tapStart');
  assert.ok(ts && ts.raw && ts.raw.x > 0 && ts.raw.x < 1);
});

const scrolled = r => r.events.filter(e => e.type === 'scroll').reduce((n, e) => n + e.delta, 0);

test('open palm, rest, move up: the page follows the hand (scrolls down)', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => H('palm', 0.5, 0.5)));                 // rest: arms
  r = run(e, repeat(12, i => H('palm', 0.5, 0.5 - (i + 1) * 0.012)), r.t); // hand moves up
  assert.ok(scrolled(r) < -400, `scrolled ${scrolled(r)}`);
  assert.ok(!types(r).includes('back'));
  r = run(e, repeat(12, i => H('palm', 0.5, 0.356 + (i + 1) * 0.012)), r.t); // and back down
  assert.ok(scrolled(r) > 400, `scrolled back ${scrolled(r)}`);
});

test('scrolling is smooth: many small steps, not big jumps', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => H('palm', 0.5, 0.5)));
  r = run(e, repeat(20, i => H('palm', 0.5, 0.5 - (i + 1) * 0.006)), r.t);
  const steps = r.events.filter(ev => ev.type === 'scroll');
  assert.ok(steps.length >= 10, `${steps.length} steps`);
  assert.ok(steps.every(ev => Math.abs(ev.delta) <= 120), 'no step bigger than one wheel notch');
});

test('a still open palm, and raising a hand into view, never scroll', () => {
  const e = createEngine();
  let r = run(e, repeat(60, () => noisy(H('palm', 0.5, 0.5), 0.002)));
  assert.equal(scrolled(r), 0, 'still palm');
  const e2 = createEngine();
  r = run(e2, repeat(10, i => H('palm', 0.5, 0.8 - i * 0.04)));
  assert.equal(scrolled(r), 0, 'raising the hand (no rest)');
});

test('closing the hand stops scrolling, so it can be moved back (like lifting a mouse)', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => H('palm', 0.5, 0.5)));
  r = run(e, repeat(8, i => H('palm', 0.5, 0.5 - (i + 1) * 0.015)), r.t);
  r = run(e, repeat(4, () => H('fist', 0.5, 0.38)), r.t);
  r = run(e, repeat(10, i => H('fist', 0.5, 0.38 + (i + 1) * 0.012)), r.t);
  assert.equal(scrolled(r), 0, 'moving the closed hand back does not scroll');
});

test('swipe left (after a rest) still goes back, and does not scroll', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => H('palm', 0.5, 0.45)));
  r = run(e, repeat(6, i => H('palm', 0.5 + (i + 1) * 0.05, 0.45)), r.t);
  assert.deepEqual(types(r), ['back']);
});

test('swipe right (after a rest) goes forward', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => H('palm', 0.5, 0.45)));
  r = run(e, repeat(6, i => H('palm', 0.5 - (i + 1) * 0.05, 0.45)), r.t); // camera is mirrored
  assert.deepEqual(types(r), ['forward']);
});

test('once scrolling, sideways drift never triggers back or forward', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => H('palm', 0.5, 0.5)));
  r = run(e, repeat(6, i => H('palm', 0.5, 0.5 - (i + 1) * 0.015)), r.t);
  r = run(e, repeat(6, i => H('palm', 0.5 + (i + 1) * 0.05, 0.41)), r.t);
  assert.ok(!types(r).includes('back') && !types(r).includes('forward'));
});

test('pointing while moving fast never counts as a swipe', () => {
  const e = createEngine();
  const r = run(e, repeat(20, i => H('point', 0.2 + i * 0.03)));
  assert.equal(types(r).length, 0);
});

test('two-hand zoom: pinch with both hands, apart = zoom in, together = zoom out', () => {
  const e = createEngine();
  let r = run(e, repeat(3, () => [H('pinch', 0.4), H('pinch', 0.6)]));
  assert.equal(e.mode, 'zooming');
  r = run(e, repeat(8, i => [H('pinch', 0.4 - i * 0.02), H('pinch', 0.6 + i * 0.02)]), r.t);
  const zin = r.events.filter(ev => ev.type === 'zoom').reduce((s, ev) => s + ev.steps, 0);
  assert.ok(zin >= 3, `zoomed in ${zin}`);
  r = run(e, repeat(8, i => [H('pinch', 0.26 + i * 0.02), H('pinch', 0.74 - i * 0.02)]), r.t);
  const zout = r.events.filter(ev => ev.type === 'zoom').reduce((s, ev) => s + ev.steps, 0);
  assert.ok(zout <= -3, `zoomed out ${zout}`);
  assert.ok(!r.events.some(ev => ev.type === 'down'), 'zooming never clicks');
  assert.ok(r.last.zoom && r.last.zoom.a && r.last.zoom.b, 'zoom positions for the overlay');
});

test('zooming never clicks, and a tap works right after', () => {
  const e = createEngine();
  let r = run(e, repeat(6, i => [H('pinch', 0.4 - i * 0.02), H('pinch', 0.6 + i * 0.02)]));
  assert.ok(!types(r).includes('down'));
  r = run(e, [...repeat(4, () => G(0.4)), ...repeat(2, () => P(0.4)), ...repeat(10, () => G(0.4))], r.t);
  assert.deepEqual(types(r), ['down', 'up']);
});

test('with two hands, the pointing one drives the cursor', () => {
  const e = createEngine();
  const r = run(e, repeat(6, () => [H('fist', 0.7), H('point', 0.3)]));
  assert.equal(e.mode, 'pointing');
  assert.ok(r.last.x > 0.6, `cursor follows the pointing hand (x ${r.last.x})`); // camera x 0.3 = screen right
});

test('dead zone: a still pointing hand with realistic jitter keeps the cursor still', () => {
  const e = createEngine();
  const xs = run(e, repeat(90, () => noisy(H('point'), 0.002))).out.map(o => o.x * 1920).slice(25);
  assert.ok(Math.max(...xs) - Math.min(...xs) < 3, `swings ${(Math.max(...xs) - Math.min(...xs)).toFixed(1)} px`);
});

test('cursor feel: responsive follows closer than steady, and can change mid-move', () => {
  const trail = feel => {
    const e = createEngine({ feel }); let f;
    for (let i = 0; i < 20; i++) f = e.update(H('point', 0.7 - i * 0.015), i * FRAME, A);
    return Math.abs(mapToScreen({ x: 1 - (0.7 - 19 * 0.015), y: 0.4 }, DEFAULTS.box).x - f.x);
  };
  assert.ok(trail('responsive') < trail('steady'));
  const e = createEngine({ feel: 'steady' });
  run(e, repeat(4, () => H('point')));
  e.setFeel('responsive');
  assert.equal(e.config.minCutoff, FEEL.responsive.minCutoff);
});

test('mapping and calibration box', () => {
  const b = DEFAULTS.box;
  assert.deepEqual(mapToScreen({ x: b.x0, y: b.y0 }, b), { x: 0, y: 0 });
  assert.deepEqual(mapToScreen({ x: -1, y: 2 }, b), { x: 0, y: 1 });
  assert.equal(boxFromCorners({ x: 0.4, y: 0.4 }, { x: 0.45, y: 0.6 }), null);
  assert.deepEqual(boxFromCorners({ x: 0.7, y: 0.6 }, { x: 0.3, y: 0.2 }), { x0: 0.3, y0: 0.2, x1: 0.7, y1: 0.6 });
  assert.ok(pinchRatio(H('point'), A) > DEFAULTS.pinchOff);
});
