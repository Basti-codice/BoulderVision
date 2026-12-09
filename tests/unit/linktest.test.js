import test from 'node:test';
import assert from 'node:assert/strict';
import { AuroraBoard, decodeStream } from '../../src/board/aurora.js';
import { runLinkTest, runSpeedTest, pickTestHolds, classifyMode, compare } from '../../src/board/linktest.js';

/**
 * A board as the camera would see it. semantics: 'replace' (cmd 84/82 clears) or 'merge'. Writes larger than maxChunk,
 * or sent with less than minDelay ms pause, corrupt their frame: the board ignores it (checksum).
 */
function simBoard({ semantics = 'replace', maxChunk = Infinity, minDelay = 0 } = {}) {
  const shown = new Map();
  const t = {
    name: 'Sim board', connected: false, onDisconnect() {}, buf: [], bad: false,
    async request() {}, async open() { this.connected = true; }, close() { this.connected = false; },
    async write(chunk) {
      if (chunk.length > maxChunk || board.delay < minDelay) this.bad = true;
      this.buf.push(...chunk);
      while (this.buf.length >= 6 && this.buf.length >= this.buf[1] + 5) {
        const bytes = Uint8Array.from(this.buf.splice(0, this.buf[1] + 5));
        if (this.bad) { this.bad = false; continue; }
        for (const f of decodeStream(bytes)) {
          if (semantics === 'replace' && (f.cmd === 84 || f.cmd === 82)) shown.clear();
          for (const l of f.leds) { if (l.color) shown.set(l.pos, l.color); else shown.delete(l.pos); }
        }
      }
    },
  };
  const board = new AuroraBoard(t);
  return { board, shown };
}

const LEDS = Array.from({ length: 30 }, (_, i) => 10 + i * 3);
const io = (board, shown, leds = LEDS, visible = () => true) => ({
  board, leds, settle: async () => {},
  observe: async () => leds.map((p, i) => (shown.has(p) && visible(i) ? 90 : 2) + ((i * 7) % 5)),
});

test('link test: a replacing board with 60-byte packets and a 4 ms minimum pause', async () => {
  const { board, shown } = simBoard({ semantics: 'replace', maxChunk: 60, minDelay: 4 });
  await board.connect();
  const r = await runLinkTest(io(board, shown));
  assert.deepEqual([r.mode, r.chunk, r.delay], ['replace', 60, 4]);
  assert.equal(r.visible, 30);
  assert.deepEqual(board.link, { mode: 'replace', chunk: 60, delay: 4 }, 'the board is left configured with the result');
  assert.equal(shown.size, 0, 'everything off at the end');
});

test('link test: a merging board keeps the fast settings it handles', async () => {
  const { board, shown } = simBoard({ semantics: 'merge' });
  await board.connect();
  const r = await runLinkTest(io(board, shown));
  assert.deepEqual([r.mode, r.chunk, r.delay], ['merge', 120, 0]);
  assert.ok(r.msPerFrame != null);
});

test('link test: too few LEDs visible on camera is an error, not a guess', async () => {
  const { board, shown } = simBoard();
  await board.connect();
  await assert.rejects(runLinkTest(io(board, shown, LEDS, (i) => i < 4)), /visible/);
});

test('link test helpers', () => {
  assert.equal(classifyMode(1, 1), 'merge');
  assert.equal(classifyMode(0, 0.95), 'replace');
  assert.equal(classifyMode(0.5, 1), 'unclear');
  assert.equal(classifyMode(0, 0.3), 'unclear');
  assert.equal(compare(new Set([1, 2]), new Set([1, 2]), [0, 1, 2, 3]).ok, true);
  assert.equal(compare(new Set([1]), new Set([1, 2, 3]), [0, 1, 2, 3]).ok, false);
  const holds = [{ cx: 0, cy: 0, led: 1 }, { cx: 5, cy: 0, led: 2 }, { cx: 50, cy: 0, led: 3 }, { cx: 100, cy: 0, led: null }];
  const p = pickTestHolds(holds, 20);
  assert.equal(p.length, 2, 'close neighbours and holds without an LED are left out');
  assert.ok(p.includes(2));
});

test('speed test reports frames per second and leaves the board dark', async () => {
  const { board, shown } = simBoard();
  await board.connect();
  board.configure({ mode: 'replace', chunk: 120, delay: 0 });
  const r = await runSpeedTest(board, LEDS, { frames: 10, size: 12 });
  assert.equal(r.frames, 10); assert.equal(r.ledsPerFrame, 12);
  assert.ok(r.fps > 0 && r.medianMs >= 0);
  assert.equal(r.link.mode, 'replace');
  assert.equal(shown.size, 0);
});
