import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, dodgeGrid, COLORS } from '../../src/game/games.js';
import { rng } from '../../src/core/rng.js';

// A Kilter-like LED field: 21 rows of 20 LEDs, 48 px apart (17 cm at 2.8 px/cm)
const PX = 2.8, P = 48;
const ledRows = Array.from({ length: 21 }, (_, r) => Array.from({ length: 20 }, (_, c) => ({ pos: r * 20 + c, x: 24 + c * P, y: 24 + r * P })));
const wall = { RW: 1000, RH: 1030, pxPerCm: PX, field: { x0: 0, y0: 0, x1: 984, y1: 1030 }, rowPitchPx: P, colPitchPx: P, ledRows };
const holds = ledRows.flat().map((l) => ({ id: l.pos + 1, cx: l.x, cy: l.y, led: l.pos }));
const none = { LH: null, RH: null, LF: null, RF: null };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Same interface the games use from BodyModel, as a box. */
function box(cx, cy, wCm = 60, hCm = 170) {
  const w = wCm * PX, h = hCm * PX, b = { x0: cx - w / 2, x1: cx + w / 2, y0: cy - h / 2, y1: cy + h / 2 };
  return {
    tracked: true, centre: { x: cx, y: cy }, bounds: b,
    hitsRect(r, s = 0) { s *= PX; return { hit: b.x0 < r.x1 - s && b.x1 > r.x0 + s && b.y0 < r.y1 - s && b.y1 > r.y0 + s }; },
  };
}
const ctx = (body, contacts = none, tracked = true) => ({ contacts, body, tracked });
function adv(g, to, arg) { let t = g.lastNow ?? 0; while (t < to) { t = Math.min(to, t + 50); g.update(t, typeof arg === 'function' ? arg(t) : arg); } }
const dodge = (level = 'medium', seed = 1, body = box(500, 700)) => { const g = createGame('dodge', holds, wall, rng(seed), level); g.start(0); adv(g, 3000, ctx(body)); return g; };

test('dodge grid: the LED rows of the map, or a virtual grid on screen only', () => {
  const g = dodgeGrid(wall);
  assert.equal(g.rows.length, 21); assert.ok(g.mapped); assert.equal(g.rows[0].leds.length, 20);
  const v = dodgeGrid({ RW: 1000, RH: 1000, pxPerCm: PX });
  assert.ok(!v.mapped && v.rows.length >= 18 && v.rows[0].leds.every((l) => l.pos === null));
});

test('dodge: countdown shows 3, 2, 1 white dots in the middle, then a short green flash', () => {
  const g = createGame('dodge', holds, wall, rng(1)); g.start(0);
  const counts = [];
  for (const t of [100, 1100, 2100]) { adv(g, t, ctx(box(500, 700))); counts.push(g.wallLeds().length); }
  assert.deepEqual(counts, [3, 2, 1]);
  assert.ok(g.wallLeds().every((l) => l.color === COLORS.countdown));
  adv(g, 3100, ctx(box(500, 700)));
  assert.equal(g.phase, 'running');
  assert.ok(g.wallLeds().some((l) => l.color === COLORS.go));
});

test('dodge: a new block waits dim in the top row, then falls one LED row per step, and leaves at the bottom', () => {
  const g = dodge('medium', 2, box(500, 900));
  const b = g.blocks[0];
  assert.ok(b, 'a block appears right after the start');
  assert.equal(b.row, 0); assert.ok(b.waitSteps > 0);
  assert.deepEqual(g.colorOf(b), COLORS.warn);
  assert.ok(g.ledsOf(b).length >= 1 && g.ledsOf(b).length <= 3, 'a block is a couple of LEDs');
  const steps0 = g.steps;
  adv(g, g.lastNow + g.stepMs() * (g.cfg.warnSteps + 3), ctx(box(500, 900)));
  assert.equal(b.waitSteps, 0); assert.deepEqual(g.colorOf(b), COLORS.danger);
  assert.ok(b.row >= 2 && b.row <= 4, `row ${b.row} after ${g.steps - steps0} steps`);
  adv(g, g.lastNow + g.stepMs() * 30, ctx(box(80, 900, 30)));
  assert.ok(!g.blocks.includes(b), 'gone below the last row');
});

test('dodge: the wall only changes when blocks step (few Bluetooth frames) and stays within a small LED budget', () => {
  for (const level of ['easy', 'medium', 'hard']) {
    const g = createGame('dodge', holds, wall, rng(5), level); g.start(0);
    let prev = '', changes = 0, maxLeds = 0;
    for (let t = 0; t <= 120_000; t += 50) {
      g.update(t, ctx(box(500, 700)));
      const leds = g.wallLeds(); maxLeds = Math.max(maxLeds, leds.length);
      const sig = leds.map((l) => `${l.pos}:${l.color.r}`).join(','); if (sig !== prev) changes++; prev = sig;
      if (g.over) break;
    }
    assert.ok(maxLeds <= 3 * g.cfg.maxBlocks + 5, `${level}: at most ${maxLeds} LEDs`);
    const perS = changes / (g.t / 1000);
    assert.ok(perS < 4, `${level}: ${perS.toFixed(1)} wall changes per second`);
  }
});

/** Gaps between blocks that can be on one climber at the same time: every gap is closed or fits the body, one gap fits the body. */
function checkGaps(g) {
  const bodyRows = Math.max(2, Math.ceil(g.px(170) / g.grid.pitchY)), need = g.px(g.cfg.bodyCm + g.cfg.gapMarginCm) - 1e-6;
  for (const a of g.blocks) {
    // no gap that only looks passable next to any block it can share the climber with
    for (const b of g.blocks) if (b !== a && Math.abs(g._vrow(b) - g._vrow(a)) <= bodyRows) { const gap = Math.abs(b.cx - a.cx) - (a.w + b.w) / 2; assert.ok(gap <= 0 || gap >= need, `gap of ${g.cm(gap).toFixed(0)} cm`); }
    // and in every body-high band a free gap the body fits through
    const band = g.blocks.filter((b) => g._vrow(b) >= g._vrow(a) && g._vrow(b) - g._vrow(a) <= bodyRows).map((b) => [b.cx - b.w / 2, b.cx + b.w / 2]).sort((x, y) => x[0] - y[0]);
    const m = [];
    for (const s of band) { const l = m[m.length - 1]; if (l && s[0] <= l[1]) l[1] = Math.max(l[1], s[1]); else m.push([...s]); }
    let widest = Math.max(m[0][0] - g.field.x0, g.field.x1 - m[m.length - 1][1]);
    for (let i = 1; i < m.length; i++) widest = Math.max(widest, m[i][0] - m[i - 1][1]);
    assert.ok(widest >= need, 'room for the body');
  }
}

test('dodge: no narrow gaps, ever (every level, several seeds, 3 minutes, a climber moving around)', () => {
  for (const level of ['easy', 'medium', 'hard']) for (let seed = 1; seed <= 6; seed++) {
    const g = createGame('dodge', holds, wall, rng(seed), level); g.start(0);
    for (let t = 0; t <= 180_000; t += 100) {
      const x = 500 + 380 * Math.sin(t / 7000);
      g.update(t, ctx(box(x, 700)));
      g.lives = 99; // keep playing
      checkGaps(g);
    }
  }
});

/**
 * A climber who plays sensibly: looks at the blocks that will be on their body within the next 5 seconds and moves (at a
 * realistic 25 cm/s, starting after 0.6 s) to the middle of the nearest gap that fits them.
 */
function play(level, seed, { seconds = 180, y = 700, speedCmS = 25 } = {}) {
  const g = createGame('dodge', holds, wall, rng(seed), level); g.start(0);
  let x = 500, keep = null;
  const halfW = (60 * PX) / 2, top = y - (170 * PX) / 2, bottom = y + (170 * PX) / 2;
  for (let t = 0; t < seconds * 1000; t += 50) {
    const rowsAhead = Math.ceil(5000 / g.stepMs()); // looks about 5 s ahead
    const danger = g.blocks.filter((b) => { const r = g.rectOf(b), ahead = (g.rowsN && g.grid.pitchY * (rowsAhead + b.waitSteps)); return r.y1 + ahead > top && r.y0 < bottom; })
      .map((b) => [b.cx - b.w / 2 - halfW - 8, b.cx + b.w / 2 + halfW + 8]).sort((p, q) => p[0] - q[0]);
    const inDanger = (p) => danger.some(([a, b]) => p > a && p < b);
    let goal = keep != null && !inDanger(keep) ? keep : x;   // stick to a chosen escape while it stays free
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

test('dodge: every hit can be avoided: a sensible climber at a calm 15 cm/s is not hit in 3 minutes, on every level', () => {
  for (const level of ['easy', 'medium', 'hard']) for (let seed = 1; seed <= 5; seed++) {
    const g = play(level, seed, { speedCmS: 15 });
    assert.equal(g.cfg.lives - g.lives, 0, `${level} seed ${seed}`);
  }
});

test('dodge: standing still gets hit (it is a game)', () => {
  const g = createGame('dodge', holds, wall, rng(3), 'medium'); g.start(0);
  adv(g, 120_000, ctx(box(500, 700)));
  assert.ok(g.lives < g.cfg.lives);
});

test('dodge: a body part in a falling block gets a moment to leave, then costs one life; then a shield', () => {
  const g = dodge('medium', 1, box(80, 900, 30));
  g.blocks = [{ id: 99, row: 10, cx: 500, w: g.blockW, waitSteps: 0, hitUntil: -Infinity }];
  g.nextStepAt = Infinity; g.nextSpawnAt = Infinity;
  const r = g.rectOf(g.blocks[0]), inside = box(500, r.y0 + 100), lives = g.lives;
  adv(g, g.lastNow + g.cfg.graceMs - 100, ctx(inside));
  assert.equal(g.lives, lives, 'not yet');
  adv(g, g.lastNow + 300, ctx(box(80, 900, 30)));
  assert.equal(g.lives, lives, 'left in time');
  adv(g, g.lastNow + g.cfg.graceMs + 100, ctx(inside));
  assert.equal(g.lives, lives - 1, 'one life');
  assert.deepEqual(g.colorOf(g.blocks[0]), COLORS.hit, 'the block flashes white');
  adv(g, g.lastNow + g.cfg.invulnerableMs - 200, ctx(inside));
  assert.equal(g.lives, lives - 1, 'shield');
});

test('dodge: a waiting block cannot hurt; without a body the held holds decide', () => {
  const g = dodge('medium', 1, box(80, 900, 30));
  g.blocks = [{ id: 1, row: 0, cx: 500, w: g.blockW, waitSteps: 5, hitUntil: -Infinity }, { id: 2, row: 12, cx: 300, w: g.blockW, waitSteps: 0, hitUntil: -Infinity }];
  g.nextStepAt = Infinity; g.nextSpawnAt = Infinity;
  const lives = g.lives, top = g.rectOf(g.blocks[0]);
  adv(g, g.lastNow + 2000, ctx(box(500, top.y0 + 60)));
  assert.equal(g.lives, lives, 'warning only');
  const h = holds.find((x) => Math.abs(x.cx - 300) < 30 && Math.abs(x.cy - g.grid.rows[12].y) < 5);
  adv(g, g.lastNow + 1000, ctx(null, { ...none, RH: h.id }));
  assert.equal(g.lives, lives - 1);
});

test('dodge: when the camera loses the climber the blocks stop, the corners turn amber and nothing is lost', () => {
  const g = dodge('hard', 4);
  adv(g, 9000, ctx(box(500, 700)));
  adv(g, 11_000, ctx(null, none, false));
  const rows = g.blocks.map((b) => b.row), lives = g.lives;
  adv(g, 25_000, ctx(null, none, false));
  assert.ok(g.paused); assert.deepEqual(g.blocks.map((b) => b.row), rows); assert.equal(g.lives, lives);
  const leds = g.wallLeds();
  assert.equal(leds.length, 4); assert.ok(leds.every((l) => l.color === COLORS.paused));
  assert.equal(g.state().seen, false);
});

test('dodge: a climber high up never gets a block dropped right on top of them', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const g = createGame('dodge', holds, wall, rng(seed), 'hard'); g.start(0);
    const high = box(500, 240);
    adv(g, 3100, ctx(high));
    for (const b of g.blocks) assert.ok(b.cx + b.w / 2 <= high.bounds.x0 - 20 || b.cx - b.w / 2 >= high.bounds.x1 + 20, `seed ${seed}`);
  }
});

test('dodge: harder is faster with more blocks; both grow over time up to the cap', () => {
  const e = dodge('easy'), h = dodge('hard');
  assert.ok(h.stepMs() < e.stepMs() && h.maxBlocks() >= e.maxBlocks());
  const s0 = h.stepMs(); h.survived = 1000;
  assert.equal(h.stepMs(), h.cfg.minStepMs); assert.ok(h.stepMs() < s0); assert.equal(h.maxBlocks(), h.cfg.maxBlocks);
});

test('dodge: lives run out -> a red line runs down the wall, then it is dark; hands and feet only while playing', () => {
  const g = dodge('medium', 3);
  assert.equal(g.output().limbs, true);
  g.lives = 1; g.blocks = [{ id: 1, row: 12, cx: 500, w: g.blockW, waitSteps: 0, hitUntil: -Infinity }]; g.nextStepAt = Infinity; g.nextSpawnAt = Infinity;
  adv(g, g.lastNow + 2000, ctx(box(500, g.grid.rows[12].y)));
  assert.ok(g.over);
  assert.equal(g.output().limbs, false);
  assert.ok(g.wallLeds().length > 0 && g.wallLeds().every((l) => l.color === COLORS.danger));
  adv(g, g.lastNow + 3000, ctx(box(500, 700)));
  assert.equal(g.wallLeds().length, 0);
});
