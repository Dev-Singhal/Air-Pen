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
const types = r => r.events.map(e => e.type).filter(t => t !== 'pinchStart');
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

test('a quick pinch is one click', () => {
  const e = createEngine();
  let r = run(e, repeat(4, () => H('point')));
  r = run(e, [...repeat(2, () => H('pinch')), ...repeat(4, () => H('point'))], r.t);
  assert.deepEqual(types(r), ['down', 'up']);
});

test('pinch and hold presses the button; moving drags; letting go releases', () => {
  const e = createEngine();
  let r = run(e, repeat(4, () => H('point', 0.5)));
  r = run(e, repeat(6, () => H('pinch', 0.5)), r.t);
  assert.deepEqual(types(r), ['down'], 'button down after a short hold');
  r = run(e, repeat(10, i => H('pinch', 0.5 - i * 0.02)), r.t);
  assert.ok(r.last.move, 'dragging moves the cursor');
  assert.equal(types(r).length, 0);
  r = run(e, repeat(4, () => H('point', 0.3)), r.t);
  assert.deepEqual(types(r), ['up']);
});

test('the cursor freezes at the pinch point so a click lands where you aimed', () => {
  const e = createEngine();
  let r = run(e, repeat(6, () => H('point', 0.5)));
  const aim = { x: r.last.x, y: r.last.y };
  // Pinching nudges the hand a little.
  r = run(e, [H('pinch', 0.5), H('pinch', 0.503), H('pinch', 0.505)], r.t);
  const p = r.out[2];
  assert.ok(Math.abs(p.x - aim.x) < 0.003 && Math.abs(p.y - aim.y) < 0.003, `moved ${((p.x - aim.x) * 1920).toFixed(1)} px`);
});

test('pinch hysteresis: a half-open pinch does not release, one stray frame is ignored', () => {
  const e = createEngine();
  let r = run(e, repeat(5, () => H('pinch', 0.5, 0.4, { gap: 0.05 })));
  const mid = (DEFAULTS.pinchOn + DEFAULTS.pinchOff) / 2 * 0.9;
  r = run(e, [...repeat(4, () => H('pinch', 0.5, 0.4, { gap: mid })), H('palm'), H('pinch')], r.t);
  assert.ok(r.out.every(o => o.mode === 'pressing'));
  assert.equal(types(r).length, 0);
});

test('losing the hand mid-drag releases the button; a short dropout does not', () => {
  const e = createEngine();
  let r = run(e, repeat(5, () => H('pinch')));
  r = run(e, [null, H('pinch')], r.t);
  assert.equal(types(r).length, 0, 'one missing frame changes nothing');
  r = run(e, repeat(8, () => null), r.t);
  assert.deepEqual(types(r), ['up']);
  assert.equal(e.mode, 'lost');
});

test('palm swipes: left = back, down = minimise, up = restore, after a brief rest', () => {
  for (const [dir, want] of [[[0.05, 0], 'back'], [[0, 0.035], 'minimise'], [[0, -0.035], 'restore']]) {
    const e = createEngine();
    let r = run(e, repeat(8, () => H('palm', 0.5, 0.45)));             // rest: arms the swipe
    r = run(e, repeat(6, i => H('palm', 0.5 + dir[0] * (i + 1), 0.45 + dir[1] * (i + 1))), r.t);
    assert.deepEqual(types(r), [want], `${want}: got ${types(r)}`);
  }
});

test('raising a hand straight into a swipe does nothing (no rest = not armed)', () => {
  const e = createEngine();
  const r = run(e, repeat(10, i => H('palm', 0.5, 0.75 - i * 0.04)));
  assert.equal(types(r).length, 0);
});

test('slow drift, a right swipe and the return movement after a swipe do nothing', () => {
  const e = createEngine();
  let r = run(e, repeat(8, () => H('palm', 0.5)));
  r = run(e, repeat(30, i => H('palm', 0.5 - i * 0.004)), r.t);
  assert.equal(types(r).length, 0, 'slow drift');
  r = run(e, repeat(8, () => H('palm', 0.4)), r.t);
  r = run(e, repeat(6, i => H('palm', 0.4 - (i + 1) * 0.05)), r.t);
  assert.equal(types(r).length, 0, 'right swipe (camera mirrored)');
  // swipe down, then the hand comes straight back up: one minimise, no restore
  const e2 = createEngine();
  let r2 = run(e2, repeat(8, () => H('palm', 0.5, 0.4)));
  r2 = run(e2, [...repeat(6, i => H('palm', 0.5, 0.4 + (i + 1) * 0.035)), ...repeat(6, i => H('palm', 0.5, 0.61 - (i + 1) * 0.035))], r2.t);
  assert.deepEqual(types(r2), ['minimise']);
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

test('after zooming, a hand still pinching must let go before it can click', () => {
  const e = createEngine();
  let r = run(e, repeat(4, () => [H('pinch', 0.4), H('pinch', 0.6)]));
  r = run(e, repeat(6, () => [H('pinch', 0.4), H('point', 0.6)]), r.t);
  assert.ok(!types(r).includes('down'), 'no click from the leftover pinch');
  r = run(e, [...repeat(3, () => H('point', 0.4)), ...repeat(2, () => H('pinch', 0.4)), ...repeat(3, () => H('point', 0.4))], r.t);
  assert.deepEqual(types(r), ['down', 'up'], 'clicks again once released');
});

test('a second hand pinching mid-drag switches to zoom and releases the button', () => {
  const e = createEngine();
  let r = run(e, repeat(5, () => H('pinch', 0.4)));
  assert.deepEqual(types(r), ['down']);
  r = run(e, repeat(4, () => [H('pinch', 0.4), H('pinch', 0.65)]), r.t);
  assert.equal(e.mode, 'zooming');
  assert.deepEqual(types(r).filter(t => t !== 'zoom'), ['up']);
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

test('pinchStart carries the raw hand position (used by calibration)', () => {
  const e = createEngine();
  const r = run(e, repeat(4, () => H('pinch', 0.5)));
  const ps = r.events.find(ev => ev.type === 'pinchStart');
  assert.ok(ps && ps.raw && ps.raw.x > 0 && ps.raw.x < 1);
});
