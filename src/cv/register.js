// Camera registration from blinking LEDs: find the lit spots in a raw camera image, match them to predicted positions and
// fit a homography robustly. Pure functions on typed arrays, no DOM, so they are unit-tested with synthetic images.
//
// Unlike cv/calibrate.js (which knows the scale of the rectified wall) the image here is the RAW camera picture: the scale
// is unknown, so spots are found by size relative to the image width, not in centimetres.
import { solveHomography, applyH, invert3 } from '../core/geometry.js';
import { boxMean } from './ledmap.js';
import { rng } from '../core/rng.js';

/** A spot wider than this share of the image width is a person, a lamp or a light change, never an LED glow. */
export const MAX_SPOT_WIDTH = 0.04;

/**
 * One value per pixel that rises where a GREEN LED lights: G minus the mean of R and B. Gym light, flicker and exposure drift
 * move all channels alike and cancel out (same idea as ledSignal() in ledmap.js). Works on RGBA bytes.
 */
export function chromaGreen(rgba, out = new Float32Array(rgba.length >> 2)) {
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = rgba[p + 1] - (rgba[p] + rgba[p + 2]) / 2;
  return out;
}

/** Signal image from two averaged chroma images (lit minus dark) with the slow background removed. Float32, >= 0. */
export function spotSignal(lit, dark, w, h, { bgFrac = 0.05 } = {}) {
  const d = new Float32Array(lit.length);
  for (let i = 0; i < d.length; i++) d[i] = lit[i] - dark[i];
  const bg = boxMean(d, w, h, Math.max(4, Math.round(bgFrac * w)));
  for (let i = 0; i < d.length; i++) { const v = d[i] - bg[i]; d[i] = v > 0 ? v : 0; }
  return d;
}

const median = (a) => { const s = Float32Array.from(a).sort(); return s[s.length >> 1] || 0; };

/**
 * Bright spots in a signal image. Threshold from the image noise (median + k * MAD of a light blur), connected components,
 * each re-cut at 40 % of its own peak so a glow's halo does not count as width. Components wider than `maxWidthFrac` of the
 * image width (or larger than minArea allows) are rejected. Returns [{x, y, peak, area, width, mass}] brightest first;
 * `stats` (optional) receives {thr, rejectedWide, components}.
 */
export function findBlobs(sig, w, h, { maxWidthFrac = MAX_SPOT_WIDTH, minAbs = 10, noiseK = 7, minArea = 3, minPeakFactor = 1.6, cutFrac = 0.4, maxBlobs = 80 } = {}, stats = {}) {
  const sm = boxMean(sig, w, h, 1), N = w * h;
  const sample = []; for (let i = 0; i < N; i += 11) sample.push(sm[i]);
  const med = median(sample), mad = median(sample.map((v) => Math.abs(v - med))), thr = Math.max(minAbs, med + noiseK * 1.4826 * mad);
  stats.thr = thr; stats.rejectedWide = 0; stats.components = 0;
  const maxW = Math.max(3, maxWidthFrac * w), stamp = new Uint32Array(N); let run = 0;
  /** Connected components (4-neighbourhood) of pixels >= t among `seeds` (null = the whole image). */
  const components = (t, seeds) => {
    const out = []; run++;
    const visit = (s0) => {
      const pix = [], stack = [s0]; stamp[s0] = run;
      while (stack.length) {
        const i = stack.pop(); pix.push(i);
        const x = i % w, y = (i / w) | 0;
        if (x > 0 && stamp[i - 1] !== run && sm[i - 1] >= t) { stamp[i - 1] = run; stack.push(i - 1); }
        if (x < w - 1 && stamp[i + 1] !== run && sm[i + 1] >= t) { stamp[i + 1] = run; stack.push(i + 1); }
        if (y > 0 && stamp[i - w] !== run && sm[i - w] >= t) { stamp[i - w] = run; stack.push(i - w); }
        if (y < h - 1 && stamp[i + w] !== run && sm[i + w] >= t) { stamp[i + w] = run; stack.push(i + w); }
      }
      return pix;
    };
    if (seeds) { for (const i of seeds) if (stamp[i] !== run && sm[i] >= t) out.push(visit(i)); }
    else for (let i = 0; i < N; i++) if (stamp[i] !== run && sm[i] >= t) out.push(visit(i));
    return out;
  };
  const blobs = [];
  for (const comp of components(thr, null)) {
    stats.components++;
    let peak = 0; for (const i of comp) if (sm[i] > peak) peak = sm[i];
    const cut = Math.max(thr, cutFrac * peak), parts = cut > thr ? components(cut, comp) : [comp];
    for (const pix of parts) {
      let x0 = w, x1 = 0, y0 = h, y1 = 0, pk = 0, sw = 0, sx = 0, sy = 0, mass = 0;
      for (const i of pix) {
        const x = i % w, y = (i / w) | 0, v = sm[i];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (v > pk) pk = v; const wt = v - cut + 1e-3; sw += wt; sx += x * wt; sy += y * wt; mass += sig[i];
      }
      const width = Math.max(x1 - x0 + 1, y1 - y0 + 1);
      if (pix.length < minArea || pk < minPeakFactor * thr) continue; // specks on the edge of a big glow barely clear the threshold
      if (width > maxW) { stats.rejectedWide++; continue; }
      blobs.push({ x: sx / sw, y: sy / sw, peak: pk, area: pix.length, width, mass });
    }
  }
  blobs.sort((a, b) => b.peak - a.peak);
  return blobs.slice(0, maxBlobs);
}

/**
 * For every prediction the brightest unclaimed spot within its radius (a number, or one radius per prediction), or null.
 * Greedy by score peak * (1 - 0.5 (d/r)^2), so a bright spot far out does not beat a slightly dimmer one on the prediction.
 */
export function windowSearch(blobs, predictions, radius) {
  const pairs = [];
  predictions.forEach((p, k) => {
    const px = Array.isArray(p) ? p[0] : p.x, py = Array.isArray(p) ? p[1] : p.y, r = Array.isArray(radius) ? radius[k] : radius;
    blobs.forEach((b, j) => { const d = Math.hypot(b.x - px, b.y - py); if (d <= r) pairs.push({ k, j, d, s: b.peak * (1 - 0.5 * (d / r) ** 2) }); });
  });
  pairs.sort((a, b) => b.s - a.s);
  const out = new Array(predictions.length).fill(null), taken = new Set();
  for (const q of pairs) { if (out[q.k] || taken.has(q.j)) continue; out[q.k] = { ...blobs[q.j], dist: q.d }; taken.add(q.j); }
  return out;
}

/** Orientation of a homography at (x, y): +1 keeps the handedness, -1 mirrors (a selfie image, or a wrong camera setting). */
export function homographySign(H, x, y) {
  const [a, b, c, d, e, f, g, hh, i] = H, w = g * x + hh * y + i, X = a * x + b * y + c, Y = d * x + e * y + f;
  const det = ((a * w - X * g) * (e * w - Y * hh) - (b * w - X * hh) * (d * w - Y * g)) / (w * w * w * w);
  return det < 0 ? -1 : 1;
}

const collinear = (P) => { // any three of the four points (almost) on a line
  const span = Math.max(...P.flatMap((p, i) => P.map((q, j) => (i < j ? (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 : 0)))) || 1;
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) for (let k = j + 1; k < 4; k++) {
    if (Math.abs((P[j][0] - P[i][0]) * (P[k][1] - P[i][1]) - (P[j][1] - P[i][1]) * (P[k][0] - P[i][0])) < 0.03 * span) return true;
  }
  return false;
};

/**
 * Robust homography src -> dst. RANSAC over 4-point samples (all of them when there are few, otherwise `iters` random ones from
 * a seeded generator, so a result is reproducible), scored by truncated squared error, then least-squares refits on the
 * inliers until they stop changing. Residuals are in dst units (wall pixels or cm). Returns {H, inliers: [index], rms, errs}
 * or null when fewer than `minInliers` agree.
 */
export function ransacHomography(src, dst, { thresh, iters = 400, seed = 1, minInliers = 4 } = {}) {
  const n = src.length;
  if (n < Math.max(4, minInliers)) return null;
  const errsOf = (H) => src.map((p, i) => { const q = applyH(H, p[0], p[1]); return Math.hypot(q[0] - dst[i][0], q[1] - dst[i][1]); });
  const t2 = thresh * thresh;
  const cost = (errs) => { let c = 0, k = 0; for (const e of errs) { if (e <= thresh) k++; c += Math.min(e * e, t2); } return { c, k }; };
  const valid = (H) => { // a finite map without a pole inside the points
    if (!H || H.some((v) => !Number.isFinite(v))) return false;
    let sg = 0; for (const p of src) { const s = Math.sign(H[6] * p[0] + H[7] * p[1] + H[8]); if (!s || (sg && s !== sg)) return false; sg = s; }
    return true;
  };
  let best = null;
  const tryIdx = (ix) => {
    const S = ix.map((i) => src[i]), D = ix.map((i) => dst[i]);
    if (collinear(S) || collinear(D)) return;
    const H = solveHomography(S, D);
    if (!valid(H)) return;
    const errs = errsOf(H), sc = cost(errs);
    if (!best || sc.c < best.c) best = { H, ...sc };
  };
  const combos = (n * (n - 1) * (n - 2) * (n - 3)) / 24;
  if (combos <= iters) { for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) tryIdx([a, b, c, d]); }
  else {
    const r = rng(seed);
    for (let it = 0; it < iters; it++) { const ix = []; while (ix.length < 4) { const i = Math.floor(r() * n); if (!ix.includes(i)) ix.push(i); } tryIdx(ix); }
  }
  if (!best) return null;
  let H = best.H, inl = [];
  for (let round = 0; round < 6; round++) {
    const errs = errsOf(H), ix = errs.map((e, i) => (e <= thresh ? i : -1)).filter((i) => i >= 0);
    if (ix.length < Math.max(4, minInliers)) return round === 0 ? null : finish(H, inl);
    if (round > 0 && ix.length === inl.length && ix.every((v, k) => v === inl[k])) break;
    inl = ix;
    const H2 = solveHomography(ix.map((i) => src[i]), ix.map((i) => dst[i]));
    if (!valid(H2)) break;
    H = H2;
  }
  return finish(H, inl);
  function finish(Hf, ix) {
    const errs = errsOf(Hf), fin = errs.map((e, i) => (e <= thresh ? i : -1)).filter((i) => i >= 0);
    if (fin.length < Math.max(4, minInliers)) return null;
    return { H: Hf, inliers: fin, rms: Math.sqrt(fin.reduce((s, i) => s + errs[i] * errs[i], 0) / fin.length), errs };
  }
}

/** Image corners [TL, TR, BR, BL] of the wall rectangle [x0..x1] x [y0..y1] for a homography image -> wall. */
export function wallCornersInImage(Himg2wall, x0, y0, x1, y1) {
  const Hi = invert3(Himg2wall);
  return Hi ? [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => applyH(Hi, x, y)) : null;
}
