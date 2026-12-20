import test from 'node:test';
import assert from 'node:assert/strict';
import { rng, gauss, glowImage } from './helpers.js';
import { applyH, solveHomography } from '../../src/core/geometry.js';
import { spotSignal } from '../../src/cv/register.js';
import { codeLength, codes, chooseProbeLeds, planBlinks, decodeBlinks, matchCandidates, fitCandidate, sameLayout, MIN_GAP_CM } from '../../src/board/identify.js';
import { pickAnchors, spreadOrder, packFrames, inView } from '../../src/board/alignplan.js';

/** A board: jittered grid of LEDs in wall px (pxPerCm 2.78, 360 cm square). */
function board(seed, { n = 20, jitterCm = 7, pxPerCm = 1000 / 360, drop = 0.04, origin = [0, 0], base = null } = {}) {
  const r = rng(seed), leds = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const pos = j * n + i;
    if (base) { const b = base.leds.find((l) => l.pos === pos); if (!b) continue; if (r() < drop) continue; leds.push({ pos, x: b.x + origin[0] * pxPerCm + gauss(r) * 0.8 * pxPerCm, y: b.y + origin[1] * pxPerCm + gauss(r) * 0.8 * pxPerCm }); continue; }
    if (r() < drop) continue;
    leds.push({ pos, x: ((i + 0.5) / n * 360 + (r() - 0.5) * 2 * jitterCm) * pxPerCm, y: ((j + 0.5) / n * 360 + (r() - 0.5) * 2 * jitterCm) * pxPerCm });
  }
  return { key: `b${seed}`, name: `Board ${seed}`, leds, pxPerCm };
}
function cameraH(r, { mirror = false } = {}) {
  const th = (r() - 0.5) * 0.6, s = 2 + r() * 1.0, tx = 300 + r() * 300, ty = 40 + r() * 80, persp = (r() - 0.5) * 0.0003;
  const f = (x, y) => { const X = (mirror ? 360 - x : x) * s, Y = y * s, u = X * Math.cos(th) - Y * Math.sin(th) + tx, v = X * Math.sin(th) + Y * Math.cos(th) + ty, w = 1 + persp * u; return [u / w, v / w]; };
  const P = [], Q = [];
  for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) { P.push([i * 90, j * 90]); Q.push(f(i * 90, j * 90)); }
  return solveHomography(P, Q); // cm -> image px
}
const W = 1920, H = 1080;

test('constant-weight codes: enough, unique, equal weight', () => {
  assert.equal(codeLength(18), 6); assert.equal(codeLength(24), 7); assert.equal(codeLength(35), 7); assert.equal(codeLength(10), 5); assert.equal(codeLength(3), 3);
  for (const n of [3, 10, 18]) { const B = codeLength(n), cs = codes(n, B); assert.equal(cs.length, n); assert.equal(new Set(cs).size, n); for (const c of cs) assert.equal(c.toString(2).split('1').length - 1, B >> 1); }
});

test('planBlinks: <= 24 LEDs per frame, >= 25 cm apart, every LED has a unique code', () => {
  const cands = [board(1), board(2), board(3)], plan = planBlinks(cands);
  assert.equal(plan.leds.length, 24); assert.equal(plan.B, 7); assert.equal(plan.frames[0].kind, 'dark'); assert.equal(plan.frames[1].kind, 'ref');
  assert.equal(new Set(plan.leds.map((l) => l.code)).size, 24);
  for (const f of plan.frames.slice(1)) {
    assert.ok(f.positions.length <= 24);
    for (const c of cands) { const m = new Map(c.leds.map((l) => [l.pos, l])); for (const a of f.positions) for (const b of f.positions) if (a < b && m.has(a) && m.has(b)) assert.ok(Math.hypot(m.get(a).x - m.get(b).x, m.get(a).y - m.get(b).y) / c.pxPerCm >= MIN_GAP_CM - 1e-9); }
  }
  // every LED is lit in exactly `weight` code frames
  for (const l of plan.leds) assert.equal(plan.frames.slice(2).filter((f) => f.positions.includes(l.pos)).length, plan.weight);
  // all probe LEDs exist on every candidate
  for (const c of cands) { const have = new Set(c.leds.map((l) => l.pos)); assert.ok(plan.leds.filter((l) => have.has(l.pos)).length >= 20); }
});

/** Render the blink frames of `plan` as seen by a camera (cm -> image `Hc`) and decode them. */
function observe(plan, trueBoard, Hc, r, { drop = 0.1, falseSpots = 2, person = true, noise = 2 } = {}) {
  const map = new Map(trueBoard.leds.map((l) => [l.pos, l])), vis = new Map();
  for (const l of plan.leds) {
    const m = map.get(l.pos); if (!m) continue;
    const [x, y] = applyH(Hc, m.x / trueBoard.pxPerCm, m.y / trueBoard.pxPerCm);
    if (x < 10 || x > W - 10 || y < 10 || y > H - 10 || r() < drop) continue;
    vis.set(l.pos, { x, y, amp: 60 + r() * 190, sigma: 3.5 + r() * 2.5 });
  }
  const extra = []; for (let k = 0; k < falseSpots; k++) extra.push({ x: 50 + r() * (W - 100), y: 50 + r() * (H - 100), amp: 120, sigma: 5 });
  if (person) extra.push({ x: 900, y: 500, amp: 100, sigma: 60 }); // a person's lit shape in every frame
  const blank = new Float32Array(W * H), frameSig = (positions, seed) => spotSignal(glowImage(W, H, [...positions.map((p) => vis.get(p)).filter(Boolean), ...extra], { noise, seed }), glowImage(W, H, [], { noise, seed: seed + 100 }), W, H);
  void blank;
  const ref = frameSig(plan.frames[1].positions, 1), cs = plan.frames.slice(2).map((f, k) => frameSig(f.positions, 10 + k));
  return decodeBlinks(plan, ref, cs, W, H);
}

test('end to end: blink codes decode to the right LEDs through a camera with noise, dropouts, false spots and a person', () => {
  const cands = [board(1), board(2), board(3)], plan = planBlinks(cands), r = rng(9), Hc = cameraH(r);
  const { obs, stats } = observe(plan, cands[1], Hc, r);
  assert.ok(obs.length >= 12, JSON.stringify(stats));
  const map = new Map(cands[1].leds.map((l) => [l.pos, l]));
  for (const o of obs) { const m = map.get(o.pos), [x, y] = applyH(Hc, m.x / cands[1].pxPerCm, m.y / cands[1].pxPerCm); assert.ok(Math.hypot(o.x - x, o.y - y) < 1.5, `pos ${o.pos}`); }
  const res = matchCandidates(cands, obs, plan.leds.map((l) => l.pos), W, H);
  assert.equal(res.status, 'match'); assert.equal(res.best.key, 'b2'); assert.ok(res.best.rms < 2); assert.ok(res.best.inliers >= 12);
});

test('recognition picks the right of three different boards over many random cameras (incl. mirrored)', () => {
  const cands = [board(1), board(2), board(3)], plan = planBlinks(cands);
  let ok = 0, total = 0;
  for (let t = 0; t < 12; t++) {
    const r = rng(500 + t), ti = t % 3, Hc = cameraH(r, { mirror: t % 4 === 3 });
    const { obs } = observe(plan, cands[ti], Hc, r, { drop: 0.1 + 0.2 * r() });
    const res = matchCandidates(cands, obs, plan.leds.map((l) => l.pos), W, H);
    total++; if (res.status === 'match' && res.best.key === cands[ti].key) { ok++; if (t % 4 === 3) assert.equal(res.best.mirrored, true); }
    assert.notEqual(res.status === 'match' && res.best.key !== cands[ti].key, true, 'never a wrong match');
  }
  assert.ok(ok >= 11, `${ok}/${total}`);
});

test('two boards of one model are ambiguous, a board that is not saved is none', () => {
  const a = board(1), twin = { ...board(4, { base: a, origin: [3, -2], drop: 0.05 }), key: 'twin', name: 'Twin' }, other = board(7);
  assert.ok(sameLayout(a, twin)); assert.ok(!sameLayout(a, other));
  const cands = [a, twin], plan = planBlinks(cands), r = rng(3), Hc = cameraH(r);
  const { obs } = observe(plan, a, Hc, r, { drop: 0.1 });
  const res = matchCandidates(cands, obs, plan.leds.map((l) => l.pos), W, H);
  assert.equal(res.status, 'ambiguous'); assert.deepEqual(res.matches.map((m) => m.key).sort(), ['b1', 'twin']);
  // unknown board in front of the camera
  const plan2 = planBlinks([a, other]), unknown = board(11, { jitterCm: 9 });
  const o2 = observe(plan2, unknown, cameraH(rng(4)), rng(4)).obs, none = matchCandidates([a, other], o2, plan2.leds.map((l) => l.pos), W, H);
  assert.equal(none.status, 'none');
});

test('fitCandidate: missing LEDs that should be in view cost score, LEDs the candidate lacks count as extras', () => {
  const a = board(1), Hc = cameraH(rng(2)), lit = a.leds.slice(0, 20).map((l) => l.pos);
  const proj = (l) => applyH(Hc, l.x / a.pxPerCm, l.y / a.pxPerCm);
  const obs = a.leds.slice(0, 14).map((l) => ({ pos: l.pos, x: proj(l)[0], y: proj(l)[1] }));
  const f = fitCandidate(a, obs, lit, W, H);
  assert.equal(f.inliers, 14); assert.ok(f.missing >= 1 && f.missing <= 6); assert.ok(f.score < 14);
  const fewer = { ...a, leds: a.leds.filter((l) => l.pos !== obs[0].pos) };
  assert.equal(fitCandidate(fewer, obs, lit, W, H).extras, 1);
});

test('alignplan: anchors spread over the board, frames respect the 25 cm gap and the size limit', () => {
  const b = board(1), RW = 1000, RH = 1000, anchors = pickAnchors(b.leds, RW, RH);
  assert.equal(anchors.length, 6); assert.equal(new Set(anchors.map((a) => a.pos)).size, 6);
  assert.ok(anchors[0].x < 250 && anchors[0].y < 250 && anchors[2].x > 750 && anchors[2].y > 750);
  const order = spreadOrder(b.leds.filter((l) => !anchors.includes(l)), 48, anchors), gap = 25 * b.pxPerCm;
  assert.equal(order.length, 48);
  const frames = packFrames(order, { minGap: gap, maxPerFrame: 20, maxFrames: 3 });
  assert.ok(frames.length >= 2 && frames.length <= 3);
  let n = 0; for (const f of frames) { assert.ok(f.length <= 20); n += f.length; for (const p of f) for (const q of f) if (p !== q) assert.ok(Math.hypot(p.x - q.x, p.y - q.y) >= gap); }
  assert.ok(n >= 40, `packed ${n}`);
  const inside = inView(b.leds, (x, y) => [x * 1.9, y * 1.9], 1920, 1080);
  assert.ok(inside.length < b.leds.length && inside.every((l) => l.x * 1.9 <= 1920 && l.y * 1.9 <= 1080));
});
