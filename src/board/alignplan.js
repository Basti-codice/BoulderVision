// Which LEDs to light for the camera registration, and in which frames. Pure, all lengths in wall pixels (a LED map's own frame).

/** Anchor positions as fractions of the board (corners inset a little, two inner points so no three are on a line). */
export const ANCHORS = [[0.12, 0.12], [0.88, 0.12], [0.88, 0.88], [0.12, 0.88], [0.36, 0.5], [0.64, 0.5]];

/** For each anchor fraction the nearest LED not taken yet. */
export function pickAnchors(leds, RW, RH, anchors = ANCHORS) {
  const picks = [];
  for (const [ax, ay] of anchors) {
    let best = null, bd = Infinity;
    for (const l of leds) { if (picks.includes(l)) continue; const d = Math.hypot(l.x - ax * RW, l.y - ay * RH); if (d < bd) { bd = d; best = l; } }
    if (best) picks.push(best);
  }
  return picks;
}

/** Farthest-point order: every next LED is as far as possible from those already chosen (spread over the whole board). */
export function spreadOrder(leds, count, seed = []) {
  const out = [], chosen = seed.slice(), d = leds.map((l) => (chosen.length ? Math.min(...chosen.map((c) => Math.hypot(l.x - c.x, l.y - c.y))) : Infinity));
  const used = new Set();
  while (out.length < count && used.size < leds.length) {
    let bi = -1, bv = -1;
    for (let i = 0; i < leds.length; i++) if (!used.has(i) && (d[i] > bv || bi < 0)) { bv = d[i]; bi = i; }
    used.add(bi); out.push(leds[bi]);
    for (let i = 0; i < leds.length; i++) if (!used.has(i)) d[i] = Math.min(d[i], Math.hypot(leds[i].x - leds[bi].x, leds[i].y - leds[bi].y));
  }
  return out;
}

/**
 * Distribute LEDs over at most `maxFrames` frames so that no two LEDs of one frame are closer than `minGap`
 * (neighbouring glows would merge) and no frame has more than `maxPerFrame` (small power supplies, short Bluetooth frames).
 * Frames are filled round-robin so they stay similar in size. LEDs that fit nowhere are dropped.
 */
export function packFrames(leds, { minGap, maxPerFrame = 18, maxFrames = 3, minFrames = 1 } = {}) {
  const nFrames = Math.max(minFrames, Math.min(maxFrames, Math.ceil(leds.length / maxPerFrame)));
  const frames = Array.from({ length: nFrames }, () => []);
  let next = 0;
  for (const l of leds) {
    for (let k = 0; k < nFrames; k++) {
      const f = frames[(next + k) % nFrames];
      if (f.length < maxPerFrame && f.every((o) => Math.hypot(o.x - l.x, o.y - l.y) >= minGap)) { f.push(l); next = (next + k + 1) % nFrames; break; }
    }
  }
  return frames.filter((f) => f.length);
}

/** LEDs whose predicted image point (through `toImage(x, y) -> [px, py]`) lies inside the image, with `margin` pixels to spare. */
export function inView(leds, toImage, w, h, margin = 0.03 * w) {
  const out = [];
  for (const l of leds) {
    const [px, py] = toImage(l.x, l.y);
    if (Number.isFinite(px) && px >= margin && px <= w - margin && py >= margin && py <= h - margin) out.push(l);
  }
  return out;
}
