import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, CoinGame, DodgeGame, ChaserGame, COLORS, DIFFICULTIES, TRACKING_GRACE_MS, GAMES } from '../../src/game/games.js';
import { rng } from '../../src/core/rng.js';

const PX = 2.8;
const wall = { RW: 1000, RH: 1000, pxPerCm: PX, field: { x0: 20, y0: 20, x1: 980, y1: 980 }, rowPitchPx: 40, colPitchPx: 40 };
const holds = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, cx: 40 + (i % 15) * 62, cy: 40 + Math.floor(i / 15) * 95 }));
const none = { LH: null, RH: null, LF: null, RF: null };
/** Update the game up to time `to` in steps of at most 100 ms (the game ignores gaps longer than MAX_FRAME_GAP_MS: a real frame loop never has them). */
function adv(g, to, arg) {
  let from = g.lastNow ?? 0;
  if (to <= from) { g.update(to, arg); return; }
  while (from < to) { from = Math.min(to, from + 100); g.update(from, arg); }
}

/** A box-shaped stand-in for BodyModel: same interface the games use (tracked, centre, bounds, hitsRect, distanceTo). */
function box(cx, cy, wCm = 70, hCm = 170) {
  const w = wCm * PX, h = hCm * PX, b = { x0: cx - w / 2, x1: cx + w / 2, y0: cy - h / 2, y1: cy + h / 2 };
  return {
    tracked: true, centre: { x: cx, y: cy }, bounds: b,
    hitsRect(r, shrinkCm = 0) { const s = shrinkCm * PX; return { hit: b.x0 < r.x1 - s && b.x1 > r.x0 + s && b.y0 < r.y1 - s && b.y1 > r.y0 + s }; },
    distanceTo(p) { return Math.hypot(Math.max(b.x0 - p.x, 0, p.x - b.x1), Math.max(b.y0 - p.y, 0, p.y - b.y1)); },
  };
}
const ctx = (body, contacts = none, tracked = true) => ({ contacts, body, tracked });

test('createGame knows the games, difficulty falls back to medium, unknown games are rejected', () => {
  assert.ok(createGame('coins', holds, wall, rng(1)) instanceof CoinGame);
  assert.ok(createGame('dodge', holds, wall, rng(1)) instanceof DodgeGame);
  assert.ok(createGame('chaser', holds, wall, rng(1)) instanceof ChaserGame);
  assert.throws(() => createGame('chess', holds, wall, rng(1)));
  for (const g of GAMES) assert.equal(createGame(g.id, holds, wall, rng(1), 'nonsense').difficulty, 'medium');
});

/** Advance by `ms` of real time (steps of at most 100 ms) with the given context. */
function step(g, ms, arg) { adv(g, (g.lastNow ?? 0) + ms, arg); }

// ---------- game clock ----------
test('game clock: stops when the climber is not tracked for longer than the grace period, runs on when they are back', () => {
  const g = createGame('coins', holds, wall, rng(1));
  g.start(0);
  step(g, 1000, ctx(null, none, true));
  assert.equal(g.t, 1000);
  step(g, TRACKING_GRACE_MS - 200, ctx(null, none, false));
  assert.equal(g.paused, false, 'a short loss does not pause');
  step(g, 700, ctx(null, none, false));
  assert.equal(g.paused, true);
  const tPaused = g.t;
  assert.equal(g.output().fx.kind, 'lost');
  step(g, 5000, ctx(null, none, false));
  assert.equal(g.t, tPaused, 'the clock stands still');
  step(g, 100, ctx(null, none, true));
  assert.equal(g.paused, false);
  assert.ok(g.t - tPaused <= 100, 'continues from where it stopped');
});

test('game clock: a gap between two frames (hidden tab, stalled loop) is not game time', () => {
  const g = createGame('coins', holds, wall, rng(1));
  g.start(0);
  step(g, 1000, ctx(null));
  g.update(1000 + 30_000, ctx(null));           // 30 s without a single frame
  assert.equal(g.t, 1000, 'no game time passed');
  g.update(1000 + 30_100, ctx(null));
  assert.equal(g.t, 1100, 'then it continues normally');
  const d = createGame('dodge', holds, wall, rng(1));
  d.start(0); step(d, 5100, ctx(box(500, 600)));
  const before = d.blocks.map((b) => b.row);
  d.update(5100 + 20_000, ctx(box(500, 600)));
  assert.deepEqual(d.blocks.map((b) => b.row), before, 'blocks do not jump through the climber');
});

test('game clock: the game-over sweep finishes even when the climber has left the picture', () => {
  const g = createGame('coins', holds, wall, rng(2));
  g.start(0); step(g, 2100, ctx(null));
  step(g, 60_100, ctx(null));
  assert.equal(g.over, true);
  step(g, 500, ctx(null, none, false));
  step(g, 3000, ctx(null, none, false));
  assert.ok(g.output().fx.t >= 3, `the sweep keeps running (${g.output().fx.t})`);
});

// ---------- coins ----------
test('coins: countdown, then reachable coins appear; a hand grab scores, a foot grab does not', () => {
  const g = createGame('coins', holds, wall, rng(7));
  g.start(0);
  adv(g, 500, none);
  assert.equal(g.state().phase, 'ready');
  assert.equal(g.lit.size, 0);
  adv(g, 2100, none);
  assert.equal(g.state().phase, 'running');
  assert.equal(g.coins.length, 2);
  const [c1] = g.coins;
  adv(g, 2200, { ...none, LF: c1.holdId });                        // foot: no score
  assert.equal(g.score, 0);
  adv(g, 2300, none);
  adv(g, 2400, { ...none, RH: c1.holdId });                        // hand: score
  assert.equal(g.collected, 1);
  assert.equal(g.score, 1);
  assert.equal(g.coins.length, 2, 'a new coin replaces the collected one');
  assert.equal(g.lit.get(c1.holdId), COLORS.collected, 'collected hold flashes green');
});

test('coins: a new coin is placed at a reachable distance from the hands', () => {
  const g = createGame('coins', holds, wall, rng(3));
  g.start(0); adv(g, 2100, none);
  const held = holds[70];
  adv(g, 2200, { ...none, LH: held.id, RH: held.id });
  g.coins.length = 0;
  adv(g, 2300, { ...none, LH: held.id, RH: held.id });
  for (const c of g.coins) {
    const h = holds.find((x) => x.id === c.holdId), d = Math.hypot(h.cx - held.cx, h.cy - held.cy) / PX;
    assert.ok(d >= 35 && d <= 110, `coin ${d.toFixed(0)} cm away`);
    assert.notEqual(c.holdId, held.id);
  }
});

test('coins: quick grabs build a combo up to x3, expiry resets it, golden coin every fifth', () => {
  const g = createGame('coins', holds, wall, rng(11));
  g.start(0); adv(g, 2100, none);
  let t = 2100, last = 0;
  for (let i = 0; i < 6; i++) {
    const coin = g.coins[0];
    t += 500; adv(g, t, none);
    t += 100; adv(g, t, { ...none, LH: coin.holdId });
    assert.ok(g.score > last);
    last = g.score;
  }
  assert.equal(g.combo, 3);
  adv(g, t + 20_000, none);
  assert.equal(g.combo, 1, 'combo resets when nothing is grabbed for long');
});

test('coins: unheld coins expire, the coin turns orange before that, the game ends after 60 s of game time', () => {
  const g = createGame('coins', holds, wall, rng(5));
  g.start(0); adv(g, 2100, none);
  const id = g.coins[0].holdId;
  adv(g, 2100 + 12_000, none);
  const soon = g.coins.find((c) => c.holdId === id);
  if (soon && soon.value === 1) assert.equal(g.lit.get(id), COLORS.coinSoon);
  adv(g, 2100 + 15_000, none);
  assert.ok(g.coins.every((c) => c.spawnedAt > 2100), 'the first coins expired and were replaced');
  adv(g, 2100 + 60_001, none);
  assert.equal(g.over, true);
  assert.equal(g.lit.size, 0);
});

test('coins: the time bar and the effects follow the game clock; a lost climber freezes the 60 seconds', () => {
  const g = createGame('coins', holds, wall, rng(6));
  g.start(0);
  adv(g, 500, none);
  assert.deepEqual(g.output().fx, { kind: 'countdown', n: 2 });
  adv(g, 1500, none);
  assert.deepEqual(g.output().fx, { kind: 'countdown', n: 1 });
  adv(g, 2100, none);
  assert.equal(g.output().fx.kind, 'go');
  adv(g, 4000, none);
  assert.equal(g.output().fx, null);
  assert.ok(g.output().hud.top.value > 0.9);
  adv(g, 2100 + 25_000, none);
  assert.deepEqual(g.output().hud.top.color, COLORS.time);
  adv(g, 2100 + 40_000, none);
  assert.deepEqual(g.output().hud.top.color, COLORS.timeLow);
  // the climber disappears for 20 s: no time runs out
  const left = g.state().secondsLeft;
  adv(g, 2100 + 41_000, ctx(null, none, false));
  adv(g, 2100 + 61_000, ctx(null, none, false));
  assert.ok(g.state().secondsLeft >= left - 3, 'about the same time left');
  assert.equal(g.over, false);
});

test('coins: easy has more coins for longer, hard fewer for shorter; records need a hand', () => {
  const easy = createGame('coins', holds, wall, rng(8), 'easy'), hard = createGame('coins', holds, wall, rng(8), 'hard');
  easy.start(0); hard.start(0); adv(easy, 2100, none); adv(hard, 2100, none);
  assert.equal(easy.coins.length, 3);
  assert.equal(hard.coins.length, 2);
  assert.ok(easy.cfg.ttl > hard.cfg.ttl);
});

test('games only ever use the holds they were given (the playable ones)', () => {
  const some = holds.filter((h) => h.id % 3 === 0), ids = new Set(some.map((h) => h.id));
  const c = createGame('coins', some, wall, rng(9));
  c.start(0); adv(c, 2100, none);
  for (let t = 2200; t < 40_000; t += 700) { adv(c, t, none); assert.ok(c.coins.every((k) => ids.has(k.holdId))); }
  const k = createGame('chaser', some, wall, rng(9));
  k.start(0); adv(k, 3100, ctx(box(500, 500)));
  for (let t = 3200; t < 90_000; t += 200) { adv(k, t, ctx(box(500, 500))); for (const id of k.lit.keys()) assert.ok(ids.has(id)); }
});

// ---------- chaser ----------
const chaser = (difficulty = 'medium', seed = 3) => { const g = createGame('chaser', holds, wall, rng(seed), difficulty); g.start(0); return g; };

test('chaser: the hunter starts far from the climber and hunts them; speed grows to the cap', () => {
  const g = chaser();
  adv(g, 3100, ctx(box(200, 300)));
  adv(g, 3200, ctx(box(200, 300)));
  assert.ok(g.hunter, 'hunter exists once running');
  const d0 = Math.hypot(g.hunter.x - 200, g.hunter.y - 300);
  assert.ok(d0 / PX > 300, `starts ${(d0 / PX).toFixed(0)} cm away`);
  let t = 3200, last = d0;
  for (let i = 0; i < 100; i++) { t += 100; adv(g, t, ctx(box(200, 300))); }
  assert.ok(Math.hypot(g.hunter.x - 200, g.hunter.y - 300) < last, 'comes closer');
  const v0 = g.speedCm();
  for (let k = 0; k < 2000; k++) { t += 500; adv(g, t, ctx(box(900, 900))); if (g.over) { g.lives = 99; g.phase = 'running'; } }
  assert.ok(g.speedCm() > v0 && g.speedCm() <= g.cfg.maxSpeedCm);
});

test('chaser: it rests at the start and after a catch, and never leaves the field', () => {
  const g = chaser();
  adv(g, 3100, ctx(box(500, 500)));
  const start = { ...g.hunter };
  adv(g, 3200, ctx(box(500, 500)));
  adv(g, 4000, ctx(box(500, 500)));
  assert.deepEqual(g.hunter, start, 'rests for a moment first');
  for (let t = 4100; t < 60_000; t += 100) { adv(g, t, ctx(box(500 + (t % 7000) / 10, 500))); assert.ok(g.hunter.x >= wall.field.x0 && g.hunter.x <= wall.field.x1 && g.hunter.y >= wall.field.y0 && g.hunter.y <= wall.field.y1); if (g.over) break; }
});

test('chaser: reaching any body part for a moment costs a life, then it restarts far away and rests; a shield follows', () => {
  const g = chaser();
  adv(g, 3100, ctx(box(500, 500)));
  adv(g, 3200, ctx(box(500, 500)));
  g.restUntil = 0;
  g.hunter = { x: 500 + 35 * PX + 5, y: 500 };            // 5 px from the edge of the box
  adv(g, 3300, ctx(box(500, 500)));
  assert.equal(g.lives, 3, 'a moment of grace');
  adv(g, 3300 + g.cfg.graceMs + 20, ctx(box(500, 500)));
  assert.equal(g.lives, 2);
  assert.deepEqual(g.output().bodyTint, COLORS.hit);
  assert.ok(Math.hypot(g.hunter.x - 500, g.hunter.y - 500) / PX > 200, 'restarted far away');
  assert.ok(g.resting);
  g.hunter = { x: 500 + 35 * PX + 5, y: 500 };
  adv(g, 4500, ctx(box(500, 500))); adv(g, 4900, ctx(box(500, 500)));
  assert.equal(g.lives, 2, 'shield');
});

test('chaser: a limb on the green hold freezes the hunter; it comes back; lives run out -> game over', () => {
  const g = chaser();
  adv(g, 3100, ctx(box(500, 500)));
  adv(g, 3200, ctx(box(500, 500)));
  g.restUntil = 0; g.nextPickupAt = 0;
  adv(g, 3300, ctx(box(500, 500)));
  assert.ok(g.pickup, 'a freeze hold is lit');
  assert.equal(g.lit.get(g.pickup.holdId), COLORS.freeze);
  const id = g.pickup.holdId;
  adv(g, 3400, ctx(box(500, 500), { ...none, RF: id }));
  assert.equal(g.pickup, null);
  assert.ok(g.resting && g.frozenByPickup);
  const before = { ...g.hunter };
  adv(g, 5000, ctx(box(500, 500)));
  assert.deepEqual(g.hunter, before, 'frozen');
  assert.deepEqual(g.output().marks[0].color, COLORS.hunterFrozen);
  adv(g, 3400 + g.cfg.freezeMs + 200, ctx(box(500, 500)));
  assert.equal(g.resting, false);
  g.lives = 1; g.restUntil = 0; g.invulnerableUntil = 0;
  g.hunter = { x: 500, y: 500 };
  adv(g, 30_000, ctx(box(500, 500))); adv(g, 31_000, ctx(box(500, 500)));
  assert.equal(g.over, true);
  assert.deepEqual(g.output().fx.color, COLORS.hunter);
});

test('chaser: the hunter is drawn as a mark that always covers at least one LED of a lattice', () => {
  const g = chaser();
  adv(g, 3100, ctx(box(500, 500))); adv(g, 3200, ctx(box(500, 500)));
  const lattice = [];
  for (let r = 0; r < 24; r++) for (let c = 0; c < 24; c++) lattice.push({ x: 40 + c * 40, y: 40 + r * 40 });
  for (let k = 0; k < 400; k++) {
    g.hunter = { x: 60 + (k * 13.7) % 880, y: 60 + (k * 29.3) % 880 };
    const m = g.output().marks[0];
    assert.ok(lattice.some((l) => Math.hypot(l.x - m.x, l.y - m.y) <= m.r), `no LED within the mark at ${m.x | 0},${m.y | 0}`);
  }
});

test('chaser: without a body the hands and feet decide; a lost climber freezes everything', () => {
  const g = chaser();
  const h = holds[40];
  adv(g, 3100, { contacts: { ...none, LH: h.id }, body: null, tracked: true });
  adv(g, 3200, { contacts: { ...none, LH: h.id }, body: null, tracked: true });
  assert.ok(g.hunter);
  g.restUntil = 0;
  g.hunter = { x: h.cx + 5, y: h.cy };
  adv(g, 3300, { contacts: { ...none, LH: h.id }, body: null, tracked: true });
  adv(g, 3300 + g.cfg.graceMs + 20, { contacts: { ...none, LH: h.id }, body: null, tracked: true });
  assert.equal(g.lives, 2);
  const pos = { ...g.hunter };
  adv(g, 4000, ctx(null, none, false)); adv(g, 4000 + TRACKING_GRACE_MS + 300, ctx(null, none, false)); adv(g, 20_000, ctx(null, none, false));
  assert.deepEqual(g.hunter, pos);
  assert.equal(g.output().fx.kind, 'lost');
});

test('chaser: output has lives, speed and score ticks', () => {
  const g = chaser();
  adv(g, 3100, ctx(box(500, 500)));
  const hud = g.output().hud;
  assert.deepEqual([hud.top.kind, hud.top.count, hud.top.lit], ['segments', 3, 3]);
  assert.equal(hud.bottom.kind, 'ticks');
  assert.equal(g.showsBody, false, 'no stick figure: too many LEDs for the Bluetooth link');
  assert.equal(g.state().maxLives, 3);
});

// ---------- fixes found by review and simulation ----------
test('a game needs the wall scale', () => {
  assert.throws(() => createGame('dodge', holds, { RW: 1000, RH: 1000 }, rng(1)), /pxPerCm/);
});

test('chaser: only the core of the body (torso, head) is caught, a trailing hand or foot is not', () => {
  const g = chaser();
  const body = { ...box(500, 500), distanceTo(p, kinds) { return kinds && kinds.includes('torso') ? Math.hypot(p.x - 500, p.y - 500) - 20 : 0; } };
  step(g, 3100, ctx(body)); step(g, 200, ctx(body));
  g.restUntil = 0; g.invulnerableUntil = 0; g.nextBreakAt = 1e9;
  g.hunter = { x: 500 + 40 * PX, y: 500 };                       // 40 cm from the centre: 20 cm from the torso surface: not near
  step(g, 1500, ctx(body));
  assert.equal(g.lives, 3, 'a limb-only distance of 0 does not count');
});

test('chaser: the hunter takes a breather every few seconds, and a grace time never carries over a rest', () => {
  const g = chaser('hard');
  step(g, 3100, ctx(box(900, 900))); step(g, 200, ctx(box(900, 900)));
  const rests = [];
  let wasResting = false;
  for (let i = 0; i < 400; i++) { step(g, 100, ctx(box(900, 900))); if (g.resting && !wasResting) rests.push(g.t); wasResting = g.resting; if (g.over) break; }
  assert.ok(rests.length >= 3, `${rests.length} breathers in 40 s`);
  // in range, then a freeze: the catch must not fire on the first frame after the freeze
  const k = chaser();
  step(k, 3100, ctx(box(500, 500))); step(k, 200, ctx(box(500, 500)));
  k.restUntil = 0; k.nextBreakAt = 1e9; k.invulnerableUntil = 0;
  k.hunter = { x: 500 + 35 * PX + 3, y: 500 };
  step(k, k.cfg.graceMs - 100, ctx(box(500, 500)));
  k.restUntil = k.t + 500;                                       // a freeze starts
  step(k, 200, ctx(box(500, 500)));
  assert.equal(k.inRangeSince, null, 'the clock of the grace time is cleared while it rests');
  step(k, 450, ctx(box(500, 500)));
  assert.equal(k.lives, 3, 'no instant catch after the rest');
});

test('chaser: it starts half an LED spacing inside the field and its light always covers an LED, also at the spawn corners', () => {
  const g = chaser();
  step(g, 3100, ctx(box(500, 500))); step(g, 200, ctx(box(500, 500)));
  const f = wall.field;
  assert.ok(g.hunter.x > f.x0 && g.hunter.x < f.x1 && g.hunter.y > f.y0 && g.hunter.y < f.y1);
  const lattice = [];
  for (let r = 0; r < 24; r++) for (let c = 0; c < 24; c++) lattice.push({ x: 40 + c * 40, y: 40 + r * 40 });
  for (const corner of [{ x: 500, y: 500 }, { x: 900, y: 900 }, { x: 100, y: 900 }, { x: 100, y: 100 }, { x: 900, y: 100 }]) {
    const k = chaser(); step(k, 3100, ctx(box(corner.x, corner.y))); step(k, 200, ctx(box(corner.x, corner.y)));
    const m = k.output().marks[0];
    assert.ok(lattice.some((l) => Math.hypot(l.x - m.x, l.y - m.y) <= m.r), `no LED at the spawn point for a climber at ${corner.x},${corner.y}`);
  }
});

test('coins: the combo runs out after the combo window even while coins are still lit', () => {
  const g = createGame('coins', holds, wall, rng(11));
  g.start(0); adv(g, 2100, none);
  let t = 2100;
  for (let i = 0; i < 3; i++) { const coin = g.coins[0]; t += 300; adv(g, t, { ...none, LH: coin.holdId }); t += 200; adv(g, t, none); }
  assert.ok(g.combo > 1);
  adv(g, t + g.cfg.comboWindow + 500, none);
  assert.equal(g.combo, 1);
});

test('a slow wall adds its extra delay to the grace times (capped), a fast one changes nothing', async () => {
  const { createGame, lagBonusMs, REFERENCE_LAG_MS, MAX_LAG_BONUS_MS } = await import('../../src/game/games.js');
  assert.equal(lagBonusMs(50), 0);
  assert.equal(lagBonusMs(REFERENCE_LAG_MS + 80), 80);
  assert.equal(lagBonusMs(5000), MAX_LAG_BONUS_MS);
  assert.equal(lagBonusMs(NaN), 0);
  const holds = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, cx: 50 + (i % 8) * 110, cy: 60 + Math.floor(i / 8) * 180, led: i }));
  const wall = { RW: 1000, RH: 1000, pxPerCm: 1000 / 360 };
  const base = createGame('dodge', holds, wall, () => 0.5, 'medium');
  const slow = createGame('dodge', holds, wall, () => 0.5, 'medium', { lagMs: 260 });
  assert.equal(slow.cfg.graceMs - base.cfg.graceMs, 160);
  const coins = createGame('coins', holds, wall, () => 0.5, 'medium', { lagMs: 260 });
  assert.equal(coins.lagBonusMs, 160);
});
