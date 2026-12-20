import test from 'node:test';
import assert from 'node:assert/strict';
import { rng, gauss, glowImage } from './helpers.js';
import { applyH, solveHomography } from '../../src/core/geometry.js';
import { findBlobs, windowSearch, ransacHomography, homographySign, chromaGreen, spotSignal, wallCornersInImage } from '../../src/cv/register.js';

test('findBlobs: finds glows at sub-pixel accuracy and rejects a person-sized light change', () => {
  const w = 1280, h = 720, spots = [{ x: 200.3, y: 150.6 }, { x: 640.2, y: 300.1, amp: 60 }, { x: 1000.7, y: 600.4 }, { x: 400, y: 600, amp: 255, sigma: 6 }];
  const img = glowImage(w, h, [...spots, { x: 800, y: 200, sigma: 40, amp: 120 }]);
  const stats = {}, blobs = findBlobs(img, w, h, {}, stats);
  assert.equal(blobs.length, 4, JSON.stringify(blobs.map((b) => [b.x | 0, b.y | 0])));
  assert.ok(stats.rejectedWide >= 1);
  for (const s of spots) { const b = blobs.find((q) => Math.hypot(q.x - s.x, q.y - s.y) < 1); assert.ok(b, `spot ${s.x},${s.y}`); }
  assert.ok(blobs[0].peak >= blobs[1].peak);
});

test('findBlobs: pure noise gives no spots', () => {
  assert.equal(findBlobs(glowImage(640, 360, [], { noise: 4 }), 640, 360).length, 0);
});

test('spotSignal + chromaGreen: lit minus dark on RGBA frames, background gradient removed', () => {
  const w = 320, h = 180, dark = new Uint8ClampedArray(w * h * 4), lit = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { const x = i % w, base = 60 + x * 0.2; for (const a of [dark, lit]) { a[i * 4] = base; a[i * 4 + 1] = base; a[i * 4 + 2] = base; a[i * 4 + 3] = 255; } }
  for (let y = 80; y < 86; y++) for (let x = 100; x < 106; x++) { const i = (y * w + x) * 4; lit[i + 1] = 255; lit[i] = 70; }
  for (let i = 0; i < w * h; i++) { lit[i * 4] = Math.min(255, lit[i * 4] + 15); lit[i * 4 + 1] = Math.min(255, lit[i * 4 + 1] + 15); lit[i * 4 + 2] = Math.min(255, lit[i * 4 + 2] + 15); } // overall exposure change: cancels in the chroma
  const sig = spotSignal(chromaGreen(lit), chromaGreen(dark), w, h), blobs = findBlobs(sig, w, h);
  assert.equal(blobs.length, 1);
  assert.ok(Math.hypot(blobs[0].x - 102.5, blobs[0].y - 82.5) < 1.5);
});

test('windowSearch: brightest valid spot per prediction, each spot claimed once', () => {
  const blobs = [{ x: 100, y: 100, peak: 50 }, { x: 108, y: 100, peak: 90 }, { x: 300, y: 300, peak: 200 }, { x: 150, y: 100, peak: 70 }];
  const got = windowSearch(blobs, [[102, 100], [152, 101], [500, 500], [300, 310]], 20);
  assert.equal(got[0].peak, 90);                 // the brighter of two in range
  assert.equal(got[1].peak, 70);
  assert.equal(got[2], null);
  assert.equal(got[3].peak, 200);
  const twice = windowSearch([{ x: 10, y: 10, peak: 80 }], [[8, 10], [12, 10]], 10);
  assert.equal(twice.filter(Boolean).length, 1);
});

function randomH(r, { mirror = false } = {}) {
  const th = (r() - 0.5) * 1.2, s = 1.5 + r() * 2.5, persp = (r() - 0.5) * 0.0006, tx = 200 + r() * 400, ty = 100 + r() * 200;
  const f = (x, y) => { const X = (mirror ? -x : x) * s, Y = y * s, u = X * Math.cos(th) - Y * Math.sin(th) + tx + (mirror ? 700 : 0), v = X * Math.sin(th) + Y * Math.cos(th) + ty, w = 1 + persp * u; return [u / w, v / w]; };
  // fit a homography through a grid of mapped points so the result is a true 3x3
  const P = [], Q = [];
  for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) { P.push([i * 90, j * 90]); Q.push(f(i * 90, j * 90)); }
  return solveHomography(P, Q);
}

test('ransacHomography: recovers the map with 30-60 % missing, false spots and noise (30 random cameras)', () => {
  let worst = 0;
  for (let t = 0; t < 30; t++) {
    const r = rng(100 + t), Hw2i = randomH(r, { mirror: t % 5 === 0 }), pts = [];
    for (let k = 0; k < 60; k++) pts.push([r() * 360, r() * 360]);
    const keep = 0.4 + r() * 0.3, src = [], dst = [];
    for (const p of pts) { if (r() > keep) continue; const [u, v] = applyH(Hw2i, p[0], p[1]); src.push([u + gauss(r) * 0.8, v + gauss(r) * 0.8]); dst.push(p); }
    const nFalse = Math.round(src.length * 0.25);
    for (let k = 0; k < nFalse; k++) { src.push([r() * 1280, r() * 720]); dst.push([r() * 360, r() * 360]); } // false spots paired with random LEDs
    const fit = ransacHomography(src, dst, { thresh: 3, seed: t });
    assert.ok(fit, `fit ${t}`);
    // map the wall corners through the true and fitted inverse: compare in wall units
    const Hi2w = solveHomography([[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5]].map(([a, b]) => applyH(Hw2i, a * 360, b * 360)), [[0, 0], [360, 0], [360, 360], [0, 360], [180, 180]]);
    let e = 0; for (const [a, b] of [[0, 0], [360, 0], [360, 360], [0, 360], [180, 100]]) { const [u, v] = applyH(Hw2i, a, b), [x, y] = applyH(fit.H, u, v); e = Math.max(e, Math.hypot(x - a, y - b)); }
    worst = Math.max(worst, e);
    assert.ok(fit.rms < 2, `rms ${fit.rms}`);
    assert.equal(homographySign(fit.H, ...applyH(Hw2i, 180, 180)), t % 5 === 0 ? -1 : 1);
    assert.ok(Hi2w);
  }
  assert.ok(worst < 2.5, `worst corner error ${worst}`);
});

test('ransacHomography: deterministic for a seed, null with too few points, ignores collinear samples', () => {
  const r = rng(5), H = randomH(r), src = [], dst = [];
  for (let k = 0; k < 40; k++) { const p = [r() * 360, r() * 360], [u, v] = applyH(H, p[0], p[1]); src.push([u, v]); dst.push(k % 7 === 0 ? [r() * 360, r() * 360] : p); }
  const a = ransacHomography(src, dst, { thresh: 2, seed: 4 }), b = ransacHomography(src, dst, { thresh: 2, seed: 4 });
  assert.deepEqual(a.H, b.H);
  assert.equal(a.inliers.length, 40 - 6);
  assert.equal(ransacHomography(src.slice(0, 3), dst.slice(0, 3), { thresh: 2 }), null);
  const line = [[0, 0], [10, 0], [20, 0], [30, 0], [40, 0]].map(([x, y]) => [x, y]);
  assert.equal(ransacHomography(line, line, { thresh: 1 }), null);
});

test('wallCornersInImage: corners of the wall rectangle in the image', () => {
  const Hw2i = randomH(rng(3)), Hi2w = solveHomography([[0, 0], [360, 0], [360, 360], [0, 360]].map(([x, y]) => applyH(Hw2i, x, y)), [[0, 0], [360, 0], [360, 360], [0, 360]]);
  const c = wallCornersInImage(Hi2w, 0, 0, 360, 360), t = applyH(Hw2i, 360, 360);
  assert.ok(Math.hypot(c[2][0] - t[0], c[2][1] - t[1]) < 1e-6);
});
