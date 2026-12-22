// Double-clap detector. Pure logic: blocks of microphone samples in, events out.
// Runs inside the audio thread (clap-worklet.js) and in tests. Nothing is recorded or kept:
// each block is reduced to two numbers (its loudness and its peak) and then discarded.
//
// A clap is a sudden, loud, very short sound:
//   1. onset:  this block is much louder than the room's background, and much louder than the
//              block just before it (sounds like speech and music swell up; claps don't)
//   2. short:  within 70 ms it has faded by 12 dB or more (speech and music hold their level)
//   3. done:   and it stays down until 90 ms after it began (a consonant like "t" or "k" is
//              short too, but a vowel follows straight away)
// A double clap is two claps 0.12 to 0.7 s apart, of similar loudness, and then no third one
// for 0.35 s (so applause and drum beats, which keep going, don't count).

export const SENSITIVITY = {
  low:    { riseDb: 22, minPeak: 0.25 },   // only loud, close claps
  medium: { riseDb: 17, minPeak: 0.12 },
  high:   { riseDb: 13, minPeak: 0.06 },   // softer claps, or a quiet microphone
};

const DEFAULTS = {
  sensitivity: 'medium',
  jumpDb: 9,           // louder than the previous block by at least this (a sudden onset)
  peakWindowMs: 8,     // the clap's loudness is its loudest block in this window
  decayMs: 70,         // ...and it must fade within this long
  decayDb: 12,         // ...by at least this much
  settleMs: 90,        // ...and stay down (no more than reboundDb below the peak) until this long after the onset
  reboundDb: 8,
  minGapS: 0.12,       // two claps of a double: at least this far apart
  maxGapS: 0.7,        // ...and at most this far
  matchDb: 12,         // ...and within this much loudness of each other
  confirmS: 0.35,      // no third clap within this long after the second
  burstQuietS: 1.0,    // after 3+ quick claps (applause), ignore claps until this long passes without one
  refractoryS: 1.0,    // after a double clap, ignore claps this long
  backgroundTauS: 1.5, // how quickly the background level follows the room
};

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
    this.hold = false;       // a long sound is still going: wait for it to end before new onsets
    this.claps = [];         // recent confirmed claps: { t, db }
    this.pending = null;     // a double clap waiting for its confirmation: { at, t }
    this.quietUntil = 0;     // ignore claps until this time (applause, or just after a double clap)
    this.level = -60;        // latest block level, for the setup meter
  }

  setSensitivity(name) {
    this.sens = SENSITIVITY[name] || SENSITIVITY.medium;
  }

  /** Feed one block of samples (Float32Array, -1..1). Returns events: { type: 'clap' | 'double' | 'burst', t }. */
  process(block) {
    const n = block.length;
    let sum = 0, peak = 0;
    for (let i = 0; i < n; i++) {
      const v = block[i];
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

    // A clap waiting to be confirmed (it must be short).
    if (this.candidate) {
      const k = this.candidate;
      if (t - k.t0 <= c.peakWindowMs / 1000 && levelDb > k.peakDb) { k.peakDb = levelDb; k.peak = Math.max(k.peak, peak); }
      if (!k.decayed && levelDb <= k.peakDb - c.decayDb) k.decayed = true;
      if (k.decayed && levelDb > k.peakDb - c.reboundDb && t - k.t0 > c.peakWindowMs / 1000) {
        this.candidate = null;   // it came straight back: a consonant before a vowel, not a clap
        this.hold = true;
      } else if (k.decayed && t - k.t0 >= c.settleMs / 1000) {
        this.candidate = null;
        this.confirm(k, events);
      } else if (!k.decayed && t - k.t0 > c.decayMs / 1000) {
        this.candidate = null;   // still loud: speech, music, a held note. Not a clap.
        this.hold = true;
      }
      if (this.hold && this.pending) this.cancelPending(t);
    } else if (this.hold) {
      if (levelDb < this.bgDb + this.sens.riseDb / 2) this.hold = false;
    } else if (levelDb - this.bgDb >= this.sens.riseDb && levelDb - this.prevDb >= c.jumpDb && peak >= this.sens.minPeak) {
      this.candidate = { t0: t, peakDb: levelDb, peak };
      // Any sudden loud sound right after a double clap (clap or not) means more noise is
      // going on, like applause or a beat: cancel it.
      if (this.pending) this.cancelPending(t);
    }

    // Background: follows the room, but not the claps themselves.
    if (!this.candidate && !this.hold) {
      const a = 1 - Math.exp(-dt / c.backgroundTauS);
      this.bgDb += (levelDb - this.bgDb) * a;
    }
    this.prevDb = levelDb;

    // A double clap is announced once no third clap has followed.
    if (this.pending && t - this.pending.t >= c.confirmS) {
      events.push({ type: 'double', t: this.pending.t });
      this.pending = null;
      this.claps = [];
      this.quietUntil = t + c.refractoryS;
    }
    return events;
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
    this.burst = false;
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
    this.claps.push({ t, db: k.peakDb });
    if (prev && t - prev.t >= c.minGapS && Math.abs(k.peakDb - prev.db) <= c.matchDb) {
      this.pending = { t };
    }
  }
}
