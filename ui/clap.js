// Double-clap detector. Pure logic: blocks of microphone samples in, events out.
// Runs inside the audio thread (clap-worklet.js) and in tests. Nothing is recorded or sent:
// each block is reduced to its loudness and peak, and only the last ~0.2 s of sound is held in
// memory (constantly overwritten), so a possible clap's tone can be checked.
//
// A clap is a sudden, loud, very short sound:
//   1. onset:  this block is much louder than the room's background, and much louder than the
//              block just before it (sounds like speech and music swell up; claps don't)
//   2. short:  within 70 ms it has faded by 12 dB or more (speech and music hold their level)
//   3. done:   and it stays down until 90 ms after it began (a consonant like "t" or "k" is
//              short too, but a vowel follows straight away)
//   4. tone:   its energy sits where a clap's does, mostly 700-3000 Hz. A knock, a footstep or a
//              door is mostly low; a mouse click or a key is mostly high; a drip is a single note.
// A double clap is two claps 0.12 to 0.7 s apart, of similar loudness and tone, and then no third
// one for 0.35 s (so applause and drum beats, which keep going, don't count).
// Turning the camera on by mistake is worse than missing a clap, so while Air Cursor is off the
// detector is strict (setStrict): the double clap must stand alone, with no other sudden sound of
// similar loudness just before or after. Typing, footsteps and ticking come in runs.

export const SENSITIVITY = {
  // minPeak is low on purpose: with volume levelling off, many laptop mics record a normal clap
  // at only a few percent of full scale. riseDb (above the room's level) does the real work.
  low:    { riseDb: 22, minPeak: 0.12 },   // only loud, close claps
  medium: { riseDb: 17, minPeak: 0.03 },
  high:   { riseDb: 13, minPeak: 0.015 },  // softer claps, or a quiet microphone
};

const DEFAULTS = {
  sensitivity: 'medium',
  jumpDb: 9,           // louder than the previous block by at least this (a sudden onset)
  peakWindowMs: 8,     // the clap's loudness is its loudest block in this window
  decayMs: 90,         // ...and it must fade within this long
  decayDb: 9,          // ...by at least this much
  settleMs: 100,       // ...and stay down (no more than reboundDb below the peak) until this long after the onset
  reboundDb: 6,
  echoDb: 14,          // sounds this much quieter than a clap just before are its echo: ignored
  minGapS: 0.12,       // two claps of a double: at least this far apart
  maxGapS: 0.7,        // ...and at most this far
  burstQuietS: 1.0,    // after 3+ quick claps (applause), ignore claps until this long passes without one
  refractoryS: 1.0,    // after a double clap, ignore claps this long
  backgroundTauS: 1.5, // how quickly the background level follows the room
};

/** The tone check. Shares of the sound's energy (0..1) in each band, limits chosen on real
 *  recordings of claps, knocks, typing, mouse clicks, footsteps and so on (see README). They are
 *  wide because microphones colour sound a lot: a dull or bright one must not lose real claps. */
export const BANDS = [0, 300, 700, 1500, 3000, 5000, 8000, 20000];
export const TONE = {
  maxLow: 0.50, minMid: 0.18, maxHigh: 0.60, minFlat: 0.02,
  // Cupped hands clap deeper (300-700 Hz), like a knock, but a knock is hollow (a few notes)
  // where a clap is still noisy and keeps some energy above 1500 Hz.
  cupBody: 0.40, cupFlat: 0.06, cupTop: 0.04,
};
/** How alike the two claps must be, in loudness (dB) and tone (0 = same, 1 = nothing in common),
 *  and how long to listen for a third sound before believing it. */
export const MATCH = {
  normal: { db: 14, tone: 0.80, aloneS: 0, confirmS: 0.35 },
  strict: { db: 14, tone: 0.80, aloneS: 0.8, confirmS: 0.5 },   // aloneS: quiet before the first clap
};

/** In-place FFT, power-of-two length. */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const a = re[i]; re[i] = re[j]; re[j] = a; const b = im[i]; im[i] = im[j]; im[j] = b; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** Does this tone belong to a hand clap? */
export function clapTone(tone) {
  const b = tone.bands;
  if (b[0] > TONE.maxLow) return false;
  const high = b[5] + b[6];
  const open = b[2] + b[3] >= TONE.minMid && high <= TONE.maxHigh && tone.flat >= TONE.minFlat;
  const cupped = b[1] + b[2] >= TONE.cupBody && tone.flat >= TONE.cupFlat && b[3] + b[4] + high >= TONE.cupTop && high <= 0.3;
  return open || cupped;
}
export const toneDistance = (a, b) => a.bands.reduce((s, v, i) => s + Math.abs(v - b.bands[i]), 0) / 2;

const db = x => 20 * Math.log10(Math.max(x, 1e-6));

export class ClapDetector {
  constructor(sampleRate, options = {}) {
    this.sr = sampleRate;
    this.cfg = { ...DEFAULTS, ...options };
    this.setSensitivity(this.cfg.sensitivity);
    this.t = 0;              // seconds of audio seen
    this.bgDb = -60;         // background level
    this.prevDb = -60;
    this.candidate = null;   // { t0, peakDb, peak }
    this.holdDb = -60;       // how loud that long sound is
    this.hold = false;       // a long sound is still going: wait for it to end before new onsets
    this.claps = [];         // recent confirmed claps: { t, db }
    this.lastClap = null;    // { t, db }, to recognise echoes
    this.pending = null;     // a double clap waiting for its confirmation: { at, t }
    this.quietUntil = 0;     // ignore claps until this time (applause, or just after a double clap)
    this.level = -60;        // latest block level, for the setup meter
    this.strict = false;
    this.onsets = [];        // times of recent sudden sounds, claps or not
    this.win = sampleRate > 60000 ? 2048 : sampleRate > 24000 ? 1024 : 512; // about 21 ms
    this.ring = new Float32Array(16 * 1024);  // the last ~0.2-0.35 s of sound
    this.count = 0;          // samples seen
    this.re = new Float32Array(this.win); this.im = new Float32Array(this.win);
    this.power = new Float32Array(this.win / 2); this.before = new Float32Array(this.win / 2);
  }

  setSensitivity(name) {
    this.sens = SENSITIVITY[name] || SENSITIVITY.medium;
  }

  /** Strict while Air Cursor is off: a false alarm would switch the camera on. */
  setStrict(on) { this.strict = !!on; }

  /** Power spectrum of the window starting at sample `from`, into `out`. */
  spectrum(from, out) {
    const n = this.win, mask = this.ring.length - 1;
    for (let i = 0; i < n; i++) {
      const fade = i < n / 2 ? 1 : 0.5 + 0.5 * Math.cos(2 * Math.PI * (i - n / 2) / n);
      this.re[i] = from + i < 0 ? 0 : this.ring[(from + i) & mask] * fade;
      this.im[i] = 0;
    }
    fft(this.re, this.im);
    for (let i = 0; i < n / 2; i++) out[i] = this.re[i] * this.re[i] + this.im[i] * this.im[i];
  }

  /** Tone of the sound that began at sample `at`, minus the room's sound just before it. */
  toneAt(at) {
    const n = this.win, hz = this.sr / n, from = at - 64;
    this.spectrum(from, this.power);
    this.spectrum(from - n, this.before);
    const bands = new Array(BANDS.length - 1).fill(0);
    let logSum = 0, sum = 0, m = 0;
    for (let i = 1, b = 0; i < n / 2; i++) {
      const f = i * hz, p = this.power[i];
      while (b < bands.length - 1 && f >= BANDS[b + 1]) b++;
      bands[b] += p - this.before[i];
      if (f >= 500 && f < 6000) { logSum += Math.log(p + 1e-12); sum += p + 1e-12; m++; }
    }
    // The room is taken off band by band: single frequencies are too random to subtract.
    let total = 1e-12;
    for (let b = 0; b < bands.length; b++) { bands[b] = Math.max(0, bands[b]); total += bands[b]; }
    // flat: near 1 = noise-like, near 0 = a pure note
    return { bands: bands.map(v => v / total), flat: Math.exp(logSum / m) / (sum / m) };
  }

  /** Feed one block of samples (Float32Array, -1..1). Returns events: { type: 'clap' | 'double' | 'burst', t }. */
  process(block) {
    const n = block.length;
    let sum = 0, peak = 0;
    const start = this.count, ring = this.ring, mask = ring.length - 1;
    this.count += n;
    for (let i = 0; i < n; i++) {
      const v = block[i];
      ring[(start + i) & mask] = v;
      sum += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    const levelDb = db(Math.sqrt(sum / n));
    const dt = n / this.sr;
    const t = this.t;
    this.t += dt;
    this.level = levelDb;
    const events = [];
    const c = this.cfg;
    if (start === 0) this.bgDb = this.prevDb = levelDb; // begin at the room's own level

    // A clap is far louder than quiet talking or a video: it interrupts whatever was going on.
    const busy = this.candidate ? this.candidate.peakDb : this.hold ? this.holdDb : null;
    if (busy !== null && levelDb >= busy + c.echoDb && levelDb - this.prevDb >= c.jumpDb) {
      this.candidate = null; this.hold = false;
    }
    if (this.hold) this.holdDb = Math.max(levelDb, this.holdDb - 20 * dt);

    // A clap waiting to be confirmed (it must be short).
    if (this.candidate) {
      const k = this.candidate;
      if (t - k.t0 <= c.peakWindowMs / 1000 && levelDb > k.peakDb) { k.peakDb = levelDb; k.peak = Math.max(k.peak, peak); }
      if (!k.decayed && levelDb <= k.peakDb - c.decayDb) k.decayed = true;
      if (k.decayed && levelDb > k.peakDb - c.reboundDb && t - k.t0 > c.peakWindowMs / 1000) {
        this.candidate = null;   // it came straight back: a consonant before a vowel, not a clap
        this.hold = true; this.holdDb = k.peakDb;
      } else if (k.decayed && t - k.t0 >= c.settleMs / 1000) {
        this.candidate = null;
        this.confirm(k, events);
      } else if (!k.decayed && t - k.t0 > c.decayMs / 1000) {
        this.candidate = null;   // still loud: speech, music, a held note. Not a clap.
        this.hold = true; this.holdDb = k.peakDb;
      }
      if (this.hold && this.pending) this.cancelPending(t);
    } else if (this.hold) {
      if (levelDb < this.bgDb + this.sens.riseDb / 2) this.hold = false;
    } else if (levelDb - this.bgDb >= this.sens.riseDb && levelDb - this.prevDb >= c.jumpDb && peak >= this.sens.minPeak && !this.isEcho(t, levelDb)) {
      this.candidate = { t0: t, at: start, peakDb: levelDb, peak };
      // Any sudden loud sound right after a double clap (clap or not) means more noise is
      // going on, like applause or a beat: cancel it.
      if (this.pending) this.cancelPending(t);
      this.onsets = this.onsets.filter(o => t - o.t < 2);
      this.onsets.push({ t, db: levelDb });
    }

    // Background: follows the room, but not the claps themselves. It keeps following during a
    // long sound, so a fan or a video that starts and never stops becomes the new background
    // instead of blocking claps for good.
    if (!this.candidate) {
      const a = 1 - Math.exp(-dt / c.backgroundTauS);
      this.bgDb += (levelDb - this.bgDb) * a;
    }
    this.prevDb = levelDb;

    // A double clap is announced once no third clap has followed.
    if (this.pending && t - this.pending.t >= (this.strict ? MATCH.strict : MATCH.normal).confirmS) {
      events.push({ type: 'double', t: this.pending.t });
      this.pending = null;
      this.claps = [];
      this.quietUntil = t + c.refractoryS;
    }
    return events;
  }

  /** The room's reply to a clap that just happened. */
  isEcho(t, levelDb) {
    const last = this.lastClap;
    return !!last && t - last.t < this.cfg.maxGapS && levelDb < last.db - this.cfg.echoDb;
  }

  cancelPending(t) {
    this.pending = null;
    this.claps = [];
    this.burst = true;
    this.quietUntil = t + this.cfg.burstQuietS;
  }

  confirm(k, events) {
    const c = this.cfg, t = k.t0;
    if (t < this.quietUntil) {
      // During applause (or right after a double clap), every clap pushes the quiet time out.
      if (this.burst) this.quietUntil = t + c.burstQuietS;
      return;
    }
    const tone = this.toneAt(k.at);
    if (!clapTone(tone)) {   // sudden and short, but it doesn't sound like hands
      events.push({ type: 'other', t });
      this.claps = [];
      return;
    }
    this.burst = false;
    this.lastClap = { t, db: k.peakDb };
    events.push({ type: 'clap', t, db: k.peakDb });
    if (this.pending) {
      // A third clap: this is applause or a rhythm, not a double clap.
      this.pending = null;
      this.claps = [];
      this.burst = true;
      this.quietUntil = t + c.burstQuietS;
      events.push({ type: 'burst', t });
      return;
    }
    this.claps = this.claps.filter(p => t - p.t <= c.maxGapS);
    const prev = this.claps[this.claps.length - 1];
    this.claps.push({ t, db: k.peakDb, tone });
    const match = this.strict ? MATCH.strict : MATCH.normal;
    if (prev && t - prev.t >= c.minGapS && Math.abs(k.peakDb - prev.db) <= match.db && toneDistance(tone, prev.tone) <= match.tone
      && !this.onsets.some(o => o.t < prev.t && prev.t - o.t < match.aloneS && o.db > prev.db - c.echoDb)) {
      this.pending = { t };
    }
  }
}
