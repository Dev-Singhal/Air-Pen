// Camera + MediaPipe hand tracking. Everything runs on this computer; no frame leaves it.

const VENDOR = './vendor/mediapipe';

let landmarkerPromise = null;

async function loadLandmarker() {
  const { FilesetResolver, HandLandmarker } = await import(`${VENDOR}/vision_bundle.mjs`);
  const files = await FilesetResolver.forVisionTasks(`${VENDOR}/wasm`);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: `${VENDOR}/hand_landmarker.task`, delegate },
    runningMode: 'VIDEO',
    numHands: 2,
    minHandDetectionConfidence: 0.6,
    minHandPresenceConfidence: 0.6,
    minTrackingConfidence: 0.5,
  });
  try {
    const lm = await HandLandmarker.createFromOptions(files, options('GPU'));
    lm.__delegate = 'GPU';
    return lm;
  } catch (e) {
    console.warn('GPU tracking unavailable, using the processor', e);
    const lm = await HandLandmarker.createFromOptions(files, options('CPU'));
    lm.__delegate = 'CPU';
    return lm;
  }
}

export class Tracker {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.running = false;
    this.fps = 0;
    this.detectMs = 0;   // average time tracking takes per frame
    this.delegate = '';  // 'GPU' or 'CPU'
    this.camFps = 0;     // frame rate the camera says it delivers
  }

  /** Starts the camera and calls onFrame(hands, timeMs, aspect) for every video frame; hands is an array of 0-2 landmark sets. */
  async start(onFrame) {
    if (this.running) return;
    landmarkerPromise ||= loadLandmarker().catch(e => { landmarkerPromise = null; throw e; });
    const [landmarker, stream] = await Promise.all([
      landmarkerPromise,
      navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 30 }, facingMode: 'user' },
        audio: false,
      }),
    ]);
    this.stream = stream;
    this.delegate = landmarker.__delegate || '';
    this.camFps = Math.round(stream.getVideoTracks()[0]?.getSettings?.().frameRate || 0);
    this.video.srcObject = stream;
    await this.video.play();
    this.running = true;

    let lastT = -1, frames = 0, fpsStart = performance.now();
    const step = () => {
      if (!this.running) return;
      const v = this.video;
      if (v.readyState >= 2 && v.currentTime !== lastT) {
        lastT = v.currentTime;
        const t = performance.now();
        let hands = [];
        try { hands = landmarker.detectForVideo(v, t).landmarks || []; } catch (e) { console.warn(e); }
        const took = performance.now() - t;
        this.detectMs = this.detectMs ? this.detectMs * 0.9 + took * 0.1 : took;
        onFrame(hands, t, (v.videoWidth || 16) / (v.videoHeight || 9));
        frames++;
        if (t - fpsStart > 1000) { this.fps = Math.round(frames * 1000 / (t - fpsStart)); frames = 0; fpsStart = t; }
      }
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(step);
      else requestAnimationFrame(step);
    };
    step();
  }

  stop() {
    this.running = false;
    if (this.stream) for (const t of this.stream.getTracks()) t.stop();
    this.stream = null;
    this.video.srcObject = null;
  }
}

/** Turns camera errors into plain words for the pill. */
export function cameraProblem(e) {
  const n = e?.name || '';
  if (n === 'NotAllowedError' || n === 'SecurityError') return ['Camera blocked', 'Allow it in camera settings'];
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return ['No camera found', 'Connect or turn on a webcam'];
  if (n === 'NotReadableError' || n === 'AbortError') return ['Camera busy', 'Close apps using it, then retry'];
  if (String(e?.message || '').match(/fetch|wasm|task|model/i)) return ['Tracking didn\'t load', 'Reinstall Air Cursor'];
  return ['Camera unavailable', String(e?.message || e || 'Unknown error').slice(0, 60)];
}
