// Opens the microphone for clap control and runs the detector on the audio thread.
// Also plays the short confirmation sounds.

export class ClapListener {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.handlers = {};
    this.sensitivity = 'medium';
    this.strict = true;
  }

  get running() { return !!this.node; }

  /** Is sound still arriving? Wakes the audio engine if it went to sleep. */
  async healthy() {
    if (!this.node) return false;
    if (this.ctx.state !== 'running') await Promise.race([this.ctx.resume(), new Promise(r => setTimeout(r, 1000))]).catch(() => {});
    const before = this.ctx.currentTime;
    await new Promise(r => setTimeout(r, 300));
    return !!this.node && this.ctx.state === 'running' && this.ctx.currentTime > before
      && this.stream.getAudioTracks().every(tr => tr.readyState === 'live');
  }

  /** handlers: { double(ev), clap(ev), other(ev), level(ev), burst(ev) } */
  async start(handlers, sensitivity = 'medium') {
    this.handlers = handlers || {};
    this.sensitivity = sensitivity;
    if (this.node) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      // The raw sound: echo cancelling, noise suppression and volume levelling all soften claps.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      video: false,
    });
    this.stream = stream;
    // The microphone can vanish: headphones unplugged, the laptop slept, another app took it.
    const lost = () => { if (this.stream === stream) { this.stop(); this.handlers.lost?.(); } };
    for (const tr of stream.getAudioTracks()) tr.addEventListener('ended', lost);
    this.ctx ??= new AudioContext({ latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
    await this.ctx.audioWorklet.addModule(new URL('./clap-worklet.js', import.meta.url));
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'clap-processor', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      processorOptions: { sensitivity, strict: this.strict },
    });
    this.node.port.onmessage = e => this.handlers[e.data.type]?.(e.data);
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    src.connect(this.node).connect(mute).connect(this.ctx.destination);
    this.src = src;
  }

  stop() {
    this.node?.port.close();
    this.node?.disconnect();
    this.src?.disconnect();
    for (const t of this.stream?.getTracks() || []) t.stop();
    this.node = null; this.src = null; this.stream = null;
  }

  setSensitivity(s) { this.sensitivity = s; this.node?.port.postMessage({ sensitivity: s }); }
  /** Strict while Air Cursor is off: a false alarm would switch the camera on. */
  setStrict(on) { this.strict = on; this.node?.port.postMessage({ strict: on }); }
  setMeter(on) { this.node?.port.postMessage({ meter: on }); }

  /** A soft two-note chime: rising when Air Cursor turns on, falling when it turns off. */
  chime(on) {
    try {
      this.ctx ??= new AudioContext();
      const ctx = this.ctx, t0 = ctx.currentTime + 0.01;
      const notes = on ? [660, 990] : [990, 660];
      notes.forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain(), t = t0 + i * 0.09;
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.12, t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
        o.connect(g).connect(ctx.destination);
        o.start(t); o.stop(t + 0.18);
      });
    } catch { /* no sound is fine */ }
  }
}
