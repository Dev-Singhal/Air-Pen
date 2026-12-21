// Copies MediaPipe's hand tracker into ui/vendor/mediapipe so the app works offline.
// Run after `npm ci`. The model file is downloaded once from Google's model storage.
//
//   npm ci && node scripts/fetch-vendor.mjs

import { mkdirSync, copyFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'node_modules', '@mediapipe', 'tasks-vision');
const dst = join(root, 'ui', 'vendor', 'mediapipe');
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

if (!existsSync(src)) {
  console.error('MediaPipe is not installed. Run `npm ci` first.');
  process.exit(1);
}
mkdirSync(join(dst, 'wasm'), { recursive: true });

for (const f of ['vision_bundle.mjs', 'LICENSE']) copyFileSync(join(src, f), join(dst, f));
// The default (non-module) WASM build is the one FilesetResolver.forVisionTasks loads.
for (const f of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']) copyFileSync(join(src, 'wasm', f), join(dst, 'wasm', f));

const model = join(dst, 'hand_landmarker.task');
if (!existsSync(model) || statSync(model).size < 1_000_000) {
  console.log('Downloading the hand model…');
  const res = await fetch(MODEL_URL);
  if (!res.ok) { console.error(`Model download failed: HTTP ${res.status}`); process.exit(1); }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1_000_000) { console.error(`Model looks wrong (${buf.length} bytes)`); process.exit(1); }
  writeFileSync(model, buf);
}
console.log(`MediaPipe ready in ui/vendor/mediapipe (model ${(statSync(model).size / 1e6).toFixed(1)} MB)`);
