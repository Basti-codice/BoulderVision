import test from 'node:test';
import assert from 'node:assert/strict';
import { gameSoundEvents, resultText } from '../../src/game/sound.js';
import { ThrottleWatch } from '../../src/core/device.js';
import { composeWall, statusPos } from '../../src/game/wallhud.js';

test('sound: countdown ticks once per number, go on the start, nothing when nothing changed', () => {
  assert.deepEqual(gameSoundEvents(null, { phase: 'ready', countdown: 3, score: 0 }), ['tick']);
  assert.deepEqual(gameSoundEvents({ phase: 'ready', countdown: 3 }, { phase: 'ready', countdown: 3 }), []);
  assert.deepEqual(gameSoundEvents({ phase: 'ready', countdown: 3 }, { phase: 'ready', countdown: 2 }), ['tick']);
  assert.deepEqual(gameSoundEvents({ phase: 'ready', countdown: 1, score: 0 }, { phase: 'running', countdown: 0, score: 0 }), ['go']);
  assert.deepEqual(gameSoundEvents({ phase: 'running', score: 4, lives: 3 }, { phase: 'running', score: 4, lives: 3 }), []);
});

test('sound: hits, coins (Coins only), tracking lost and back, game over or record exactly once', () => {
  const run = (o) => ({ phase: 'running', score: 0, lives: 3, paused: false, ...o });
  assert.deepEqual(gameSoundEvents(run({}), run({ lives: 2 })), ['hit']);
  assert.deepEqual(gameSoundEvents(run({ score: 1 }), run({ score: 2 }), { id: 'coins' }), ['coin']);
  assert.deepEqual(gameSoundEvents(run({ score: 1 }), run({ score: 2 }), { id: 'dodge' }), []); // Dodge counts seconds: no beep every second
  assert.deepEqual(gameSoundEvents(run({}), run({ paused: true })), ['lost']);
  assert.deepEqual(gameSoundEvents(run({ paused: true }), run({})), ['back']);
  assert.deepEqual(gameSoundEvents(run({}), { ...run({}), phase: 'over' }), ['over']);
  assert.deepEqual(gameSoundEvents(run({}), { ...run({}), phase: 'over' }, { record: true }), ['record']);
  assert.deepEqual(gameSoundEvents({ ...run({}), phase: 'over' }, { ...run({}), phase: 'over' }), []);
});

test('sound: the spoken result follows the browser language', () => {
  assert.equal(resultText('coins', 12, false, 'de-DE'), 'Spiel vorbei. 12 Punkte.');
  assert.equal(resultText('dodge', 40, true, 'en-US'), 'New record! 40 seconds.');
});

test('throttle watch: a lasting drop against the best rate counts, a short dip does not, recovery clears it', () => {
  const w = new ThrottleWatch();
  let t = 0;
  const feed = (fps, ms) => { let r; for (const end = t + ms; t < end; t += 120) r = w.update(t, fps); return r; };
  assert.equal(feed(20, 30_000), false);
  assert.equal(feed(12, 8_000), false);   // short dip
  assert.equal(feed(20, 15_000), false);
  assert.equal(feed(12, 40_000), true);   // lasting: throttled
  assert.equal(feed(19, 15_000), false);  // cooled down
});

test('wall: a status warning takes the right end of the top row and wins over the strips', () => {
  const leds = [];
  for (let r = 0; r < 6; r++) for (let c = 0; c < 10; c++) leds.push({ pos: r * 10 + c, x: 20 + c * 20, y: 20 + r * 20 });
  const layout = { leds, top: leds.slice(0, 10), rows: [leds.slice(0, 10)], hud: false, hudPos: new Set(), middle: [] };
  assert.equal(statusPos(layout), 9);
  const out = composeWall(layout, { status: { r: 255, g: 0, b: 0 }, holdLeds: [{ pos: 9, color: { r: 0, g: 255, b: 0 } }] });
  assert.deepEqual(out.find((l) => l.pos === 9), { pos: 9, r: 255, g: 0, b: 0 });
  assert.equal(composeWall(layout, { status: null }).length, 0);
});
