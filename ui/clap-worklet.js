// Runs on the browser's audio thread. Each block of microphone sound (128 samples, about 3 ms)
// goes through the clap detector, which keeps only the last fraction of a second in memory:
// nothing is stored or sent anywhere.
// The main page only hears from this thread when a clap is heard, plus a loudness reading
// about 15 times a second while the setup window's meter is showing.

import { ClapDetector } from './clap.js';

class ClapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.detector = new ClapDetector(sampleRate, { sensitivity: o.sensitivity || 'medium' });
    this.detector.setStrict(o.strict);
    this.meter = false;
    this.sinceMeter = 0;
    this.port.onmessage = e => {
      const m = e.data || {};
      if (m.sensitivity) this.detector.setSensitivity(m.sensitivity);
      if (m.strict !== undefined) this.detector.setStrict(m.strict);
      if (m.meter !== undefined) this.meter = !!m.meter;
    };
  }

  process(inputs, outputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (const ev of this.detector.process(ch)) this.port.postMessage(ev);
      if (this.meter && (this.sinceMeter += ch.length) >= sampleRate / 15) {
        this.sinceMeter = 0;
        this.port.postMessage({ type: 'level', db: this.detector.level, bg: this.detector.bgDb });
      }
    }
    // Output silence (the node is connected only to keep the audio graph running).
    const out = outputs[0] && outputs[0][0];
    if (out) out.fill(0);
    return true;
  }
}

registerProcessor('clap-processor', ClapProcessor);
