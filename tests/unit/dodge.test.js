import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, dodgeGrid } from '../../src/game/games.js';
import { DodgeGame, DODGE_COLORS as C, LimbLeds } from '../../src/game/dodge.js';
import { rng } from '../../src/core/rng.js';

// A Kilter-like LED field: 21 rows of 20 LEDs, 48 px apart (17 cm at 2.8 px/cm)
const PX = 2.8, P = 48;
const ledRows = Array.from({ length: 21 }, (_, r) => Array.from({ length: 20 }, (_, c) => ({ pos: r * 20 + c, x: 24 + c * P, y: 24 + r * P })));
const wall = { RW: 1000, RH: 1030, pxPerCm: PX, field: { x0: 0, y0: 0, x1: 984, y1: 1030 }, rowPitchPx: P, colPitchPx: P, ledRows };
const holds = ledRows.flat().map((l) => ({ id: l.pos + 1, cx: l.x, cy: l.y, led: l.pos }));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Same interface the game uses from BodyModel, as a box; hands at the top corners, feet at the bottom. */
function box(cx, cy, wCm = 60, hCm = 170) {
  const w = wCm * PX, h = hCm * PX, b = { x0: cx - w / 2, x1: cx + w / 2, y0: cy - h / 2, y1: cy + h / 2 };
  return {
    tracked: true, centre: { x: cx, y: cy }, bounds: b,
    hitsRect(r, s = 0) { s *= PX; return { hit: b.x0 < r.x1 - s && b.x1 > r.x0 + s && b.y0 < r.y1 - s && b.y1 > r.y0 + s }; },
    limbs: { LH: [{ x: b.x0, y: b.y0 }], RH: [{ x: b.x1, y: b.y0 }], LF: [{ x: b.x0 + 20, y: b.y1 }], RF: [{ x: b.x1 - 20, y: b.y1 }] },
  };
}
const ctx = (body, extra = {}) => ({ body, tracked: !!body, limbs: body?.limbs ?? null, ...extra });
function adv(g, to, arg) { let t = g.lastNow ?? 0; while (t < to) { t = Math.min(to, t + 50); g.update(t, typeof arg === 'function' ? arg(t) : arg); } }
/** A game through its readiness check and countdown, running. */
function dodge(level = 'medium', seed = 1, body = box(500, 700)) {
  const g = createGame('dodge', holds, wall, rng(seed), level); g.start(0);
  adv(g, g.cfg.checkSeenMs + g.cfg.countdownMs + 100, ctx(body));
  assert.equal(g.phase, 'running');
  return g;
}
const colors = (g) => g.wallLeds().map((l) => l.color);

test('dodge grid: the LED rows of the map, or a virtual grid on screen only', () => {
  const g = dodgeGrid(wall);
  assert.equal(g.rows.length, 21); assert.ok(g.mapped); assert.equal(g.rows[0].leds.length, 20);
  const v = dodgeGrid({ RW: 1000, RH: 1000, pxPerCm: PX });
  assert.ok(!v.mapped && v.rows.length >= 18 && v.rows[0].leds.every((l) => l.pos === null));
  assert.ok(createGame('dodge', holds, wall, rng(1)) instanceof DodgeGame);
});

test('readiness check: nothing counts until the camera has seen you for 2 s; then 3-2-1 dots, then a short green flash', () => {
  const g = createGame('dodge', holds, wall, rng(1)); g.start(0);
  adv(g, 5000, ctx(null));
  assert.equal(g.phase, 'check'); assert.equal(g.state().problem, 'notSeen');
  assert.deepEqual(colors(g), [C.ready], 'one dim dot in the middle, nothing else');
  adv(g, 6000, ctx(box(500, 700)));
  assert.equal(g.phase, 'check', 'seen only for 1 s'); assert.equal(g.state().problem, null);
  assert.ok(colors(g).includes(C.hand) && colors(g).includes(C.foot), 'your hands and feet show while you wait');
  const counts = [];
  for (const t of [7100, 8100, 9100]) { adv(g, t, ctx(box(500, 700))); counts.push(g.wallLeds().filter((l) => l.color === C.countdown).length); }
  assert.deepEqual(counts, [3, 2, 1]);
  assert.equal(g.state().countdown, 1);
  adv(g, 10_100, ctx(box(500, 700)));
  assert.equal(g.phase, 'running');
  assert.ok(colors(g).includes(C.go));
});

test('readiness check: a slow pipeline is reported, and after a while the game starts anyway (said once)', () => {
  const g = createGame('dodge', holds, wall, rng(1)); g.start(0);
  const slow = ctx(box(500, 700), { health: { poseFps: 4, wallMs: 120 } });
  adv(g, 5000, slow);
  assert.equal(g.phase, 'check'); assert.equal(g.state().problem, 'slowPose');
  adv(g, 9000, ctx(box(500, 700), { health: { poseFps: 20, wallMs: 900 } }));
  assert.equal(g.state().problem, 'slowWall');
  adv(g, g.cfg.checkMaxMs + 100, ctx(box(500, 700), { health: { poseFps: 20, wallMs: 900 } }));
  assert.equal(g.phase, 'ready'); assert.equal(g.state().startedSlow, true); assert.equal(g.state().problem, null);
});

test('a new block waits dim at the top, then falls one LED row per step and leaves at the bottom', () => {
  const g = dodge('medium', 2, box(500, 900));
  adv(g, g.lastNow + 100, ctx(box(500, 900)));
  const b = g.blocks[0];
  assert.ok(b, 'a block appears right after the start');
  assert.equal(b.row, 0); assert.ok(b.waitSteps > 0);
  assert.deepEqual(g.colorOf(b), C.warn);
  assert.equal(g.ledsOf(b).length, 2, 'a block is two LEDs');
  adv(g, g.lastNow + g.stepMs() * (g.cfg.warnSteps + 3), ctx(box(500, 900)));
  assert.equal(b.waitSteps, 0); assert.deepEqual(g.colorOf(b), C.block);
  assert.ok(b.row >= 2 && b.row <= 4, `row ${b.row}`);
  adv(g, g.lastNow + g.stepMs() * 30, ctx(box(80, 900, 30)));
  assert.ok(!g.blocks.includes(b), 'gone below the last row');
});

test('the wall changes only on real events and stays within the LED budget, even with a jittery pose', () => {
  for (const level of ['easy', 'medium', 'hard']) {
    const g = dodge(level, 5); const r = rng(9);
    let prev = '', changes = 0, maxLeds = 0;
    const t0 = g.lastNow;
    for (let t = t0; t <= t0 + 120_000; t += 40) {
      const body = box(500 + (r() - 0.5) * 2 * 2 * PX, 700 + (r() - 0.5) * 2 * 2 * PX);      // ±2 cm pose jitter every frame
      g.update(t, ctx(body)); g.lives = 99;
      const leds = g.wallLeds(); maxLeds = Math.max(maxLeds, leds.length);
      const sig = leds.map((l) => `${l.pos}:${l.color.r},${l.color.g},${l.color.b}`).join('|'); if (sig !== prev) changes++; prev = sig;
    }
    assert.ok(maxLeds <= 16, `${level}: at most ${maxLeds} LEDs`);
    const perS = changes / 120;
    assert.ok(perS < 3, `${level}: ${perS.toFixed(1)} wall changes per second`);
  }
});

test('hands cyan, feet orange, one LED each; a hand inside a falling block turns yellow', () => {
  const g = dodge('medium', 1, box(80, 900, 30));
  g.nextStepAt = Infinity; g.nextSpawnAt = Infinity;
  const body = box(500, 500), hand = body.limbs.RH[0];
  g.blocks = [{ id: 9, row: g.rowAt(hand.y), col: g.colAt(hand.x) - 1, waitSteps: 0, hitUntil: -Infinity }];
  g.cfg.graceMs = 1e9; // no life lost in this test
  adv(g, g.lastNow + 200, ctx(body));
  const out = g.wallLeds();
  assert.equal(out.filter((l) => l.color === C.hand).length, 1, 'the other hand');
  assert.equal(out.filter((l) => l.color === C.foot).length, 2);
  assert.equal(out.filter((l) => l.color === C.touch).length, 1, 'the hand in the block');
  assert.equal(g.output().limbs, false, 'the game draws them itself, not the hold contacts');
});

test('limb LEDs: the nearest LED, kept until another one is clearly nearer; gone when far from any LED', () => {
  const ll = new LimbLeds(ledRows.flat(), P);
  const at = (x, y) => ll.update({ LH: [{ x, y }] }).LH;
  assert.equal(at(24, 24).pos, 0);
  assert.equal(at(24 + 0.6 * P, 24).pos, 0, 'just past the middle: stays (hysteresis)');
  assert.equal(at(24 + 0.8 * P, 24).pos, 1, 'clearly nearer: moves');
  assert.equal(at(-500, -500), null);
  assert.equal(ll.update({}).RH, null);
});

/** Every band of one body height (any window of rows): every inner gap closed or body-wide, one gap fits the body. */
function checkGaps(g) {
  const n = Math.max(2, Math.ceil(g.px(170) / g.grid.pitchY)), need = Math.ceil(g.px(g.cfg.bodyCm + g.cfg.gapMarginCm) / g.colW);
  const starts = new Set(g.blocks.flatMap((b) => [g._vrow(b), g._vrow(b) - n]));
  for (const s0 of starts) {
    const band = g.blocks.filter((b) => g._vrow(b) >= s0 && g._vrow(b) <= s0 + n);
    if (!band.length) continue;
    const taken = new Array(g.cols).fill(false);
    for (const b of band) for (let i = 0; i < g.cfg.blockCols; i++) taken[b.col + i] = true;
    const runs = []; let s = null;
    for (let c = 0; c <= g.cols; c++) { const free = c < g.cols && !taken[c]; if (free && s == null) s = c; if (!free && s != null) { runs.push([s, c]); s = null; } }
    for (const [x, y] of runs) if (x > 0 && y < g.cols) assert.ok(y - x >= need, `inner gap of ${y - x} columns`);
    assert.ok(runs.some(([x, y]) => y - x >= need), 'room for the body');
  }
}

test('no narrow gaps, ever (every level, several seeds, 3 minutes, a climber moving around)', () => {
  for (const level of ['easy', 'medium', 'hard']) for (let seed = 1; seed <= 6; seed++) {
    const g = dodge(level, seed); const t0 = g.lastNow;
    for (let t = t0; t <= t0 + 180_000; t += 100) {
      g.update(t, ctx(box(500 + 380 * Math.sin(t / 7000), 700)));
      g.lives = 99;
      checkGaps(g);
    }
  }
});

/** A sensible climber: watches the blocks that reach the body within ~5 s and moves at a calm speed to the nearest free gap. */
function play(level, seed, { seconds = 180, y = 700, speedCmS = 15 } = {}) {
  const g = dodge(level, seed, box(500, y));
  let x = 500, keep = null;
  const halfW = (60 * PX) / 2, top = y - (170 * PX) / 2, bottom = y + (170 * PX) / 2, t0 = g.lastNow;
  for (let t = t0; t < t0 + seconds * 1000; t += 50) {
    const rowsAhead = Math.ceil(5000 / g.stepMs());
    const danger = g.blocks.filter((b) => { const r = g.rectOf(b), ahead = g.grid.pitchY * (rowsAhead + b.waitSteps); return r.y1 + ahead > top && r.y0 < bottom; })
      .map((b) => { const r = g.rectOf(b); return [r.x0 - halfW - 8, r.x1 + halfW + 8]; }).sort((p, q) => p[0] - q[0]);
    const inDanger = (p) => danger.some(([a, b]) => p > a && p < b);
    let goal = keep != null && !inDanger(keep) ? keep : x;
    if (inDanger(goal)) {
      const free = []; let from = g.field.x0 + halfW;
      for (const [a, b] of danger) { if (a > from) free.push([from, a]); from = Math.max(from, b); }
      if (from < g.field.x1 - halfW) free.push([from, g.field.x1 - halfW]);
      const best = free.sort((p, q) => Math.abs(clamp(x, p[0], p[1]) - x) - Math.abs(clamp(x, q[0], q[1]) - x))[0];
      if (best) goal = clamp(x, best[0] + 10, best[1] - 10);
    }
    keep = goal !== x ? goal : null;
    const stepPx = speedCmS * PX * 0.05;
    x += clamp(goal - x, -stepPx, stepPx);
    g.update(t, ctx(box(x, y)));
    if (g.over) break;
  }
  return g;
}

test('every hit can be avoided: a sensible climber at a calm 15 cm/s is not hit in 3 minutes, on every level', () => {
  for (const level of ['easy', 'medium', 'hard']) for (let seed = 1; seed <= 5; seed++) {
    const g = play(level, seed);
    assert.equal(g.cfg.lives - g.lives, 0, `${level} seed ${seed}`);
  }
});

test('standing still gets hit (it is a game)', () => {
  const g = dodge('medium', 3);
  adv(g, g.lastNow + 120_000, ctx(box(500, 700)));
  assert.ok(g.lives < g.cfg.lives);
});

test('a body part in a falling block gets a moment to leave, then costs one life; then a shield', () => {
  const g = dodge('medium', 1, box(80, 900, 30));
  g.blocks = [{ id: 99, row: 10, col: 9, waitSteps: 0, hitUntil: -Infinity }];
  g.nextStepAt = Infinity; g.nextSpawnAt = Infinity;
  const r = g.rectOf(g.blocks[0]), inside = box((r.x0 + r.x1) / 2, r.y0 + 100), away = box(80, 900, 30), lives = g.lives;
  adv(g, g.lastNow + g.cfg.graceMs - 100, ctx(inside));
  assert.equal(g.lives, lives, 'not yet');
  adv(g, g.lastNow + 300, ctx(away));
  assert.equal(g.lives, lives, 'left in time');
  adv(g, g.lastNow + g.cfg.graceMs + 100, ctx(inside));
  assert.equal(g.lives, lives - 1, 'one life');
  assert.deepEqual(g.colorOf(g.blocks[0]), C.hit, 'the block flashes white');
  adv(g, g.lastNow + g.cfg.invulnerableMs - 200, ctx(inside));
  assert.equal(g.lives, lives - 1, 'shield');
});

test('a waiting block cannot hurt', () => {
  const g = dodge('medium', 1, box(80, 900, 30));
  g.blocks = [{ id: 1, row: 0, col: 9, waitSteps: 5, hitUntil: -Infinity }];
  g.nextStepAt = Infinity; g.nextSpawnAt = Infinity;
  const top = g.rectOf(g.blocks[0]), lives = g.lives;
  adv(g, g.lastNow + 2000, ctx(box((top.x0 + top.x1) / 2, top.y0 + 60)));
  assert.equal(g.lives, lives);
});

test('camera loses you: the blocks stop, the corners turn amber, nothing is lost; back: a short freeze, then they move on', () => {
  const g = dodge('hard', 4); const t0 = g.lastNow;
  adv(g, t0 + 6000, ctx(box(500, 700)));
  adv(g, t0 + 8000, ctx(null));
  const rows = g.blocks.map((b) => b.row), lives = g.lives;
  adv(g, t0 + 20_000, ctx(null));
  assert.ok(g.paused); assert.equal(g.state().problem, 'notSeen');
  assert.deepEqual(g.blocks.map((b) => b.row), rows); assert.equal(g.lives, lives);
  assert.deepEqual(colors(g), [C.paused, C.paused, C.paused, C.paused]);
  adv(g, t0 + 20_000 + g.cfg.resumeFreezeMs - 100, ctx(box(500, 700)));
  assert.ok(!g.paused); assert.deepEqual(g.blocks.map((b) => b.row), rows, 'frozen right after the return');
  adv(g, g.lastNow + 3000, ctx(box(500, 700)));
  assert.notDeepEqual(g.blocks.map((b) => b.row), rows, 'moving again');
});

test('the app is interrupted (screen off, other app): the game pauses and the blocks never jump', () => {
  const g = dodge('medium', 2); const t0 = g.lastNow;
  adv(g, t0 + 8000, ctx(box(500, 700)));
  const before = g.blocks.map((b) => [b.id, b.row]), t = g.t;
  g.update(t0 + 28_000, ctx(box(500, 700)));                     // 20 s without a single update
  assert.ok(g.paused); assert.equal(g.state().pauseReason, 'interrupted'); assert.equal(g.state().problem, 'interrupted');
  assert.deepEqual(g.blocks.map((b) => [b.id, b.row]), before, 'no jump');
  assert.equal(g.t, t, 'no game time passed');
  adv(g, t0 + 28_000 + 100 + g.cfg.resumeFreezeMs, ctx(box(500, 700)));
  assert.ok(!g.paused);
  const moved = g.blocks.filter((b) => before.some(([id, row]) => id === b.id && b.row - row > 1));
  assert.equal(moved.length, 0, 'at most one row on resume');
  assert.equal(g.state().interruptions, 1);
});

test('a climber high up never gets a block dropped right on top of them', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const high = box(500, 240), g = dodge('hard', seed, high);
    adv(g, g.lastNow + 200, ctx(high));
    for (const b of g.blocks) { const r = g.rectOf(b); assert.ok(r.x1 <= high.bounds.x0 - 20 || r.x0 >= high.bounds.x1 + 20, `seed ${seed}`); }
  }
});

test('harder is faster with more blocks; both grow over time up to the cap', () => {
  const e = dodge('easy'), h = dodge('hard');
  assert.ok(h.stepMs() < e.stepMs() && h.maxBlocks() >= e.maxBlocks());
  const s0 = h.stepMs(); h.t = 1e7;
  assert.equal(h.stepMs(), h.cfg.minStepMs); assert.ok(h.stepMs() < s0); assert.equal(h.maxBlocks(), h.cfg.maxBlocks);
});

test('lives run out -> a red line runs down the wall, then it is dark', () => {
  const g = dodge('medium', 3);
  g.lives = 1; g.blocks = [{ id: 1, row: 12, col: 9, waitSteps: 0, hitUntil: -Infinity }]; g.nextStepAt = Infinity; g.nextSpawnAt = Infinity;
  const r = g.rectOf(g.blocks[0]);
  adv(g, g.lastNow + 2000, ctx(box((r.x0 + r.x1) / 2, g.grid.rows[12].y)));
  assert.ok(g.over);
  assert.ok(g.wallLeds().length > 0 && g.wallLeds().every((l) => l.color === C.over));
  adv(g, g.lastNow + 3000, ctx(box(500, 700)));
  assert.equal(g.wallLeds().length, 0);
});
