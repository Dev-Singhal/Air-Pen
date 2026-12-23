import test from 'node:test';
import assert from 'node:assert/strict';
import { ClapDetector } from '../ui/clap.js';

const SR = 48000, BLOCK = 128;
let seed = 1;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const noise = () => rnd() * 2 - 1;

/** Builds a sound of `secs` seconds from layers; each layer adds into the buffer. */
function sound(secs, ...layers) {
  const buf = new Float32Array(Math.round(secs * SR));
  for (const layer of layers) layer(buf);
  for (let i = 0; i < buf.length; i++) buf[i] = Math.max(-1, Math.min(1, buf[i]));
  return buf;
}
const room = (amp = 0.003) => buf => { for (let i = 0; i < buf.length; i++) buf[i] += noise() * amp; };
/** A short burst of noise around one pitch (a band-pass filter), scaled to `peak`. */
const burstAt = (t, { peak, tau, hz, q }) => buf => {
  const w = 2 * Math.PI * hz / SR, al = Math.sin(w) / (2 * q), a0 = 1 + al, n = Math.round(SR * 0.12);
  const y = new Float32Array(n); let x1 = 0, x2 = 0, y1 = 0, y2 = 0, m = 0;
  for (let i = 0; i < n; i++) {
    const x = noise() * Math.exp(-i / SR / tau);
    const v = (al * x - al * x2 + 2 * Math.cos(w) * y1 - (1 - al) * y2) / a0;
    x2 = x1; x1 = x; y2 = y1; y1 = v; y[i] = v; m = Math.max(m, Math.abs(v));
  }
  const s = Math.round(t * SR);
  for (let i = 0; i < n && s + i < buf.length; i++) buf[s + i] += y[i] / m * peak;
};
/** A clap: noise centred near 1500 Hz that fades in about 12 ms, as measured on real recordings. */
const clapAt = (t, peak = 0.6, tau = 0.012) => burstAt(t, { peak, tau, hz: 1500, q: 0.9 });
/** A key or mouse button: a very short, very high click. */
const clickAt = (t, peak = 0.6) => burstAt(t, { peak, tau: 0.003, hz: 9000, q: 1 });
/** A knock on wood: low and hollow. */
const knockAt = (t, peak = 0.6) => buf => {
  const s = Math.round(t * SR);
  for (let i = 0; i < SR * 0.1 && s + i < buf.length; i++) { const tt = i / SR; buf[s + i] += peak * Math.exp(-tt / 0.012) * (0.7 * Math.sin(2 * Math.PI * 240 * tt) + 0.3 * Math.sin(2 * Math.PI * 520 * tt)); }
};
/** Speech-like: syllables that swell over 40 ms and hold for 150 ms, some with a sharp consonant first. */
const speech = (amp = 0.25) => buf => {
  for (let t = 0.1; t < buf.length / SR - 0.3; t += 0.22 + rnd() * 0.1) {
    const s = Math.round(t * SR);
    if (rnd() < 0.5) for (let i = 0; i < SR * 0.006; i++) buf[s + i] += noise() * amp * 1.2; // "t", "k", "p"
    const f = 120 + rnd() * 80;
    for (let i = 0; i < SR * 0.19; i++) {
      const tt = i / SR, env = Math.min(1, tt / 0.04) * (tt > 0.15 ? Math.max(0, 1 - (tt - 0.15) / 0.04) : 1);
      buf[s + Math.round(SR * 0.008) + i] += amp * env * (0.6 * Math.sin(2 * Math.PI * f * tt) + 0.4 * Math.sin(2 * Math.PI * f * 3 * tt) + 0.15 * noise());
    }
  }
};
/** Typing: short clicks at uneven intervals. */
const typing = (amp = 0.1) => buf => {
  for (let t = 0.1; t < buf.length / SR - 0.05; t += 0.09 + rnd() * 0.25) clickAt(t, amp * (0.6 + rnd() * 0.6))(buf);
};
/** Music: a held chord, plus a kick drum on every beat. */
const music = (bpm = 120) => buf => {
  for (let i = 0; i < buf.length; i++) { const tt = i / SR; buf[i] += 0.08 * (Math.sin(2 * Math.PI * 220 * tt) + Math.sin(2 * Math.PI * 277 * tt) + Math.sin(2 * Math.PI * 330 * tt)); }
  for (let t = 0.2; t < buf.length / SR; t += 60 / bpm) {
    const s = Math.round(t * SR);
    for (let i = 0; i < SR * 0.15 && s + i < buf.length; i++) { const tt = i / SR; buf[s + i] += 0.5 * Math.exp(-tt / 0.05) * Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-tt / 0.01)) * tt) + 0.2 * noise() * Math.exp(-tt / 0.004); }
  }
};

function listen(buf, opts) {
  const d = new ClapDetector(SR, opts);
  d.setStrict(opts?.strict);
  const events = [];
  for (let i = 0; i + BLOCK <= buf.length; i += BLOCK) events.push(...d.process(buf.subarray(i, i + BLOCK)));
  return { doubles: events.filter(e => e.type === 'double'), claps: events.filter(e => e.type === 'clap'), events };
}

test('a double clap is heard once, shortly after the second clap', () => {
  const r = listen(sound(2, room(), clapAt(0.5), clapAt(0.85)));
  assert.equal(r.doubles.length, 1);
  assert.ok(r.doubles[0].t > 0.84 && r.doubles[0].t < 0.9, `at ${r.doubles[0].t}`);
});

test('double claps at different speeds within 0.12-0.7 s all count', () => {
  for (const gap of [0.15, 0.3, 0.5, 0.65]) {
    const r = listen(sound(2.5, room(), clapAt(0.5), clapAt(0.5 + gap)));
    assert.equal(r.doubles.length, 1, `gap ${gap}`);
  }
});

test('a single clap, or two slow claps, do nothing', () => {
  assert.equal(listen(sound(2, room(), clapAt(0.5))).doubles.length, 0);
  assert.equal(listen(sound(3, room(), clapAt(0.5), clapAt(1.5))).doubles.length, 0);
});

test('three or more claps in a row (applause, a rhythm) do nothing', () => {
  assert.equal(listen(sound(2, room(), clapAt(0.4), clapAt(0.7), clapAt(1.0))).doubles.length, 0);
  const applause = buf => { for (let t = 0.2; t < 2.6; t += 0.12 + rnd() * 0.1) clapAt(t, 0.3 + rnd() * 0.4)(buf); };
  assert.equal(listen(sound(3, room(), applause)).doubles.length, 0);
});

test('speech does not trigger it, even with sharp consonants', () => {
  for (const amp of [0.1, 0.3, 0.6]) {
    seed = 3;
    const r = listen(sound(8, room(), speech(amp)));
    assert.equal(r.doubles.length, 0, `speech at ${amp}`);
  }
});

test('typing does not trigger it', () => {
  seed = 4;
  assert.equal(listen(sound(10, room(), typing(0.1))).doubles.length, 0);
});

test('music with a beat does not trigger it', () => {
  for (const bpm of [90, 120, 150]) assert.equal(listen(sound(8, room(), music(bpm))).doubles.length, 0, `${bpm} bpm`);
});

test('a double clap still works over background speech or music', () => {
  seed = 5;
  assert.equal(listen(sound(3, room(), speech(0.05), clapAt(1.0, 0.8), clapAt(1.35, 0.8))).doubles.length, 1, 'over quiet speech');
  assert.equal(listen(sound(3, room(0.01), clapAt(1.0, 0.8), clapAt(1.35, 0.8))).doubles.length, 1, 'noisy room');
});

test('after a double clap, a quick extra clap does not toggle again', () => {
  const r = listen(sound(3, room(), clapAt(0.5), clapAt(0.8), clapAt(1.5), clapAt(1.8)));
  assert.equal(r.doubles.length, 1);
  const r2 = listen(sound(4, room(), clapAt(0.5), clapAt(0.8), clapAt(2.5), clapAt(2.8)));
  assert.equal(r2.doubles.length, 2, 'a second double clap later works');
});

test('sensitivity: soft claps count on high, not on low', () => {
  const soft = () => sound(2, room(), clapAt(0.5, 0.1), clapAt(0.8, 0.1));
  assert.equal(listen(soft(), { sensitivity: 'high' }).doubles.length, 1);
  assert.equal(listen(soft(), { sensitivity: 'low' }).doubles.length, 0);
});

test('one clap much louder than the other is not a double clap', () => {
  assert.equal(listen(sound(2, room(), clapAt(0.5, 0.9), clapAt(0.8, 0.12)), { sensitivity: 'high' }).doubles.length, 0);
});

test('two knocks, two key presses or two mouse clicks are not a double clap, however loud', () => {
  for (const strict of [false, true]) for (const at of [knockAt, clickAt]) for (const peak of [0.2, 0.6, 0.95]) {
    const r = listen(sound(2.5, room(), at(1), at(1.35)).map(v => v * peak / 0.6), { strict });
    assert.equal(r.doubles.length, 0, `${at.name} at ${peak}`);
    assert.ok(r.events.some(e => e.type === 'other'), 'heard, and recognised as something else');
  }
});

test('strict (while off): a double clap on its own works', () => {
  for (const gap of [0.2, 0.35, 0.6]) assert.equal(listen(sound(3, room(), clapAt(1.2), clapAt(1.2 + gap)), { strict: true }).doubles.length, 1, `gap ${gap}`);
});

test('strict (while off): claps in the middle of other sudden sounds do nothing', () => {
  const run = extra => listen(sound(3.5, room(), clapAt(1.2), clapAt(1.55), extra), { strict: true }).doubles.length;
  assert.equal(run(clickAt(0.8)), 0, 'a click just before');
  assert.equal(run(knockAt(1.95)), 0, 'a knock just after');
});

test('quiet microphone: a soft double clap works on medium', () => {
  for (const peak of [0.05, 0.1]) assert.equal(listen(sound(3, room(0.0008), clapAt(1.2, peak), clapAt(1.5, peak)), { strict: true }).doubles.length, 1, `peak ${peak}`);
});

test('a fan or a video that starts and never stops does not deafen it', () => {
  const fan = buf => { for (let i = Math.round(SR * 0.5); i < buf.length; i++) buf[i] += noise() * 0.05; };
  assert.equal(listen(sound(9, room(), fan, clapAt(7, 0.8), clapAt(7.3, 0.8)), { strict: true }).doubles.length, 1);
  assert.equal(listen(sound(4, room(0.03), clapAt(3, 0.8), clapAt(3.3, 0.8)), { strict: true }).doubles.length, 1, 'already on when it starts listening');
});

test('strict: quiet talking just before does not block a clap', () => {
  assert.equal(listen(sound(4, room(), speech(0.05), clapAt(2.0, 0.8), clapAt(2.35, 0.8)), { strict: true }).doubles.length, 1);
});

test('cost: an hour of audio takes well under a second to check', () => {
  const buf = sound(10, room(), speech(0.2));
  const d = new ClapDetector(SR);
  const t0 = performance.now();
  for (let rep = 0; rep < 36; rep++) for (let i = 0; i + BLOCK <= buf.length; i += BLOCK) d.process(buf.subarray(i, i + BLOCK));
  const ms = performance.now() - t0; // 360 s of audio
  const share = ms / 360000;
  assert.ok(share < 0.005, `${(share * 100).toFixed(3)} % of one core`);
});
