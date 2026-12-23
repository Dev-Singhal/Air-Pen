// Synthetic hand landmarks, for tests and the demo page (no camera needed).
// Camera-frame coordinates (not mirrored), 0..1, fingers pointing up.

const FINGERS = [ // [mcp, pip, dip, tip] indices and knuckle x offset (in hand sizes)
  [[5, 6, 7, 8], -0.30],
  [[9, 10, 11, 12], -0.10],
  [[13, 14, 15, 16], 0.10],
  [[17, 18, 19, 20], 0.28],
];

/**
 * pose: 'palm' | 'point' | 'two' | 'pinch' | 'fist'
 * thumb: for 'point': 'down' (tucked against the middle finger, default) or 'up' (a "finger gun")
 * cx, cy: where the pen point (middle of the four knuckles) should be, in camera coords
 * size: hand size (wrist to knuckles), in frame heights
 * gap: thumb-index gap for 'pinch' (in hand sizes); lets tests sweep the pinch
 */
export function makeHand({ pose = 'palm', cx = 0.5, cy = 0.4, size = 0.12, gap = 0.04, thumb = 'down', aspect = 16 / 9 } = {}) {
  const sx = size / aspect, sy = size; // keep the hand's shape in an aspect-corrected frame
  const lm = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
  // Place the wrist so that the middle of the knuckle row (the pen point) lands on (cx, cy).
  const wx = cx + 0.005 * sx, wy = cy + 0.9 * sy;
  const at = (i, ox, oy) => { lm[i] = { x: wx + ox * sx, y: wy + oy * sy, z: 0 }; };
  at(0, 0, 0);
  FINGERS.forEach(([[m, p, dd, t], ox], f) => {
    at(m, ox, -0.9);
    const out = pose === 'palm' || (pose === 'point' && f === 0) || (pose === 'two' && f < 2) || (pose === 'pinch' && f > 0);
    if (out) { at(p, ox, -1.3); at(dd, ox, -1.55); at(t, ox, -1.75); }
    else { at(p, ox + 0.02, -1.15); at(dd, ox + 0.03, -1.0); at(t, ox + 0.03, -0.8); }
  });
  // Thumb
  at(1, -0.35, -0.25);
  at(2, -0.55, -0.45);
  if (pose === 'pinch') {
    at(6, -0.42, -1.22); at(7, -0.48, -1.16); at(8, -0.52 + gap / 2, -1.06);
    at(3, -0.62, -0.75); at(4, -0.52 - gap / 2, -1.06);
  } else if (pose === 'palm') {
    at(3, -0.68, -0.65); at(4, -0.78, -0.82);
  } else if (pose === 'point' && thumb === 'up') { // finger gun: thumb raised beside the index finger
    at(3, -0.62, -0.85); at(4, -0.64, -1.18);
  } else { // thumb tucked across the palm
    at(3, -0.40, -0.70); at(4, -0.15, -0.85);
  }
  return lm;
}

/** Small random jitter, like a real tracker (deterministic with a seed). */
export function jitter(lm, amount = 0.002, seed = 1) {
  let s = seed;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
  return lm.map(p => ({ x: p.x + rnd() * amount, y: p.y + rnd() * amount, z: p.z }));
}
