import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMessage, decodeStream, encodeColor, AuroraBoard, MockTransport, BleTransport, WRITE_TIMEOUT_MS, decodeColor } from '../../src/board/aurora.js';

// Reference implementation copied 1:1 from the supplied board.js, to guard against regressions.
function refMessage(leds) {
  const enc = (r, g, b) => ((r >> 5) << 5) | ((g >> 5) << 2) | (b >> 6);
  const fr = (payload) => { let s = 0; for (const x of payload) s = (s + x) & 0xff; return [0x01, payload.length & 0xff, ~s & 0xff, 0x02, ...payload, 0x03]; };
  const groups = [];
  if (leds.length <= 84) groups.push(leds); else for (let i = 0; i < leds.length; i += 84) groups.push(leds.slice(i, i + 84));
  const out = [];
  groups.forEach((g, i) => {
    const cmd = groups.length === 1 ? 84 : i === 0 ? 82 : i === groups.length - 1 ? 83 : 81;
    const p = [cmd]; for (const l of g) p.push(l.pos & 0xff, (l.pos >> 8) & 0xff, enc(l.r, l.g, l.b)); out.push(...fr(p));
  });
  return Uint8Array.from(out);
}

test('buildMessage matches the reference implementation', () => {
  for (const n of [0, 1, 5, 84, 85, 168, 169, 500]) {
    const leds = Array.from({ length: n }, (_, i) => ({ pos: i * 3, r: (i * 37) % 256, g: (i * 91) % 256, b: (i * 53) % 256 }));
    assert.deepEqual([...buildMessage(leds)], [...refMessage(leds)]);
  }
  assert.equal(Buffer.from(buildMessage([])).toString('hex'), '0101ab025403');
  assert.equal(Buffer.from(buildMessage([{ pos: 12, r: 0, g: 255, b: 0 }])).toString('hex'), '01048302540c001c03');
});

test('colour encoding 3-3-2', () => {
  assert.equal(encodeColor(255, 0, 0), 0xe0);
  assert.equal(encodeColor(0, 255, 0), 0x1c);
  assert.equal(encodeColor(0, 0, 255), 0x03);
  assert.equal(encodeColor(255, 255, 255), 0xff);
  assert.deepEqual(decodeColor(0x1c), { r: 0, g: 252, b: 0 });
});

test('multi-frame commands and stream decoding', () => {
  const leds = Array.from({ length: 200 }, (_, i) => ({ pos: i, r: 255, g: 0, b: 0 }));
  const frames = decodeStream(buildMessage(leds));
  assert.deepEqual(frames.map((f) => [f.cmd, f.leds.length]), [[82, 84], [81, 84], [83, 32]]);
  assert.equal(frames[2].leds[31].pos, 199);
  assert.throws(() => buildMessage([{ pos: 70000, r: 0, g: 0, b: 0 }]), RangeError);
  assert.throws(() => buildMessage([{ pos: 1, r: 300, g: 0, b: 0 }]), RangeError);
});

test('board: chunking, safe diff updates, allOff', async () => {
  const frames = [], sizes = [];
  const t = new MockTransport((bytes) => frames.push(...decodeStream(bytes)));
  const origWrite = t.write.bind(t);
  t.write = async (c) => { sizes.push(c.length); return origWrite(c); };
  const b = new AuroraBoard(t);
  b.delay = 0;
  await b.connect();
  await b.setLeds([{ pos: 5, r: 0, g: 255, b: 0 }, { pos: 9, r: 0, g: 255, b: 0 }]);
  await b.setLeds([{ pos: 9, r: 255, g: 0, b: 0 }]);
  // second frame must switch 5 off explicitly (black) and recolour 9
  const last = frames.at(-1).leds.map((l) => [l.pos, l.color]);
  assert.deepEqual(last, [[5, 0], [9, 0xe0]]);
  assert.ok(sizes.every((s) => s <= 20));
  b.setKnownPositions([1, 2, 3]);
  await b.allOff();
  assert.deepEqual(frames.at(-2).leds, []); // clear frame
  assert.deepEqual(frames.at(-1).leds.map((l) => l.pos), [9], 'only what we lit: not every known LED (that froze the wall ~20 s)');
  assert.equal(b.lit.size, 0);
  const n = frames.length;
  await b.allOff();
  assert.equal(frames.length - n, 1, 'nothing lit: just the clear frame');
});

test('board: when the state is unknown (fresh connection, raw send) allOff blacks out every known LED once', async () => {
  const frames = [];
  const b = new AuroraBoard(new MockTransport((bytes) => frames.push(...decodeStream(bytes))));
  b.setKnownPositions([1, 2, 3]);
  await b.connect();
  await b.allOff();
  assert.deepEqual(frames.at(-1).leds.map((l) => l.pos), [1, 2, 3], 'after connecting: the board may show an earlier session');
  await b.allOff();
  assert.deepEqual(frames.at(-1).leds, [], 'afterwards known state: the clear frame is enough');
  await b.sendRaw([{ pos: 7, color: 0x1c }]);
  await b.allOff();
  assert.deepEqual(frames.at(-1).leds.map((l) => l.pos), [1, 2, 3, 7]);
});

test('board: retries a failing chunk and slows down', async () => {
  let fail = 1, got = [];
  const t = new MockTransport((bytes) => got.push(bytes));
  const w = t.write.bind(t);
  t.write = async (c) => { if (fail-- > 0) throw new Error('GATT busy'); return w(c); };
  const b = new AuroraBoard(t);
  b.delay = 0;
  await b.connect();
  await b.setLeds([{ pos: 1, r: 255, g: 255, b: 255 }]);
  assert.equal(got.length, 1);
  assert.ok(b.delay >= 16); // slowed down after the error, then recovers a little per good frame
});

test('board: a write that fails after delivery is remembered so the next update blacks it out', async () => {
  const frames = [];
  const t = new MockTransport((bytes) => frames.push(...decodeStream(bytes)));
  const b = new AuroraBoard(t);
  b.delay = 0;
  await b.connect();
  await b.setLeds([{ pos: 1, r: 255, g: 0, b: 0 }]);
  const w = t.write.bind(t);
  let fail = 3;
  t.write = async (c) => { await w(c); if (fail-- > 0) throw new Error('no response'); }; // delivered, but the ack failed
  await assert.rejects(b.setLeds([{ pos: 300, r: 255, g: 0, b: 0 }]));
  t.write = w;
  await b.setLeds([{ pos: 5, r: 255, g: 0, b: 0 }]);
  const last = frames.at(-1).leds.map((l) => [l.pos, l.color]);
  assert.deepEqual(last, [[1, 0], [5, 0xe0], [300, 0]]);
});

test('board: replace mode sends the full state without black entries, an empty state as a clear frame', async () => {
  const frames = [];
  const b = new AuroraBoard(new MockTransport((bytes) => frames.push(...decodeStream(bytes))));
  await b.connect();
  b.configure({ mode: 'replace', chunk: 120, delay: 0 });
  await b.setLeds([{ pos: 5, r: 0, g: 255, b: 0 }, { pos: 9, r: 0, g: 255, b: 0 }]);
  await b.setLeds([{ pos: 9, r: 255, g: 0, b: 0 }]);
  assert.deepEqual(frames.at(-1).leds.map((l) => [l.pos, l.color]), [[9, 0xe0]]);
  await b.setLeds([]);
  assert.deepEqual(frames.at(-1), { cmd: 84, leds: [] });
});

test('board: merge mode sends only what changed plus black entries', async () => {
  const frames = [];
  const b = new AuroraBoard(new MockTransport((bytes) => frames.push(...decodeStream(bytes))));
  await b.connect();
  b.configure({ mode: 'merge', chunk: 60, delay: 0 });
  await b.setLeds([{ pos: 1, r: 0, g: 255, b: 0 }, { pos: 2, r: 0, g: 255, b: 0 }, { pos: 3, r: 0, g: 255, b: 0 }]);
  await b.setLeds([{ pos: 1, r: 0, g: 255, b: 0 }, { pos: 2, r: 255, g: 0, b: 0 }, { pos: 4, r: 0, g: 255, b: 0 }]);
  assert.deepEqual(frames.at(-1).leds.map((l) => [l.pos, l.color]), [[2, 0xe0], [3, 0], [4, 0x1c]]);
  // after a reconnect the board may show anything: the next frame is complete again
  await b.reconnect();
  await b.setLeds([{ pos: 1, r: 0, g: 255, b: 0 }]);
  assert.deepEqual(frames.at(-1).leds.map((l) => [l.pos, l.color]), [[1, 0x1c], [2, 0], [4, 0]]);
});

test('board: colours are reduced to the board depth before comparing, so invisible changes are not sent', async () => {
  const frames = [];
  const b = new AuroraBoard(new MockTransport((bytes) => frames.push(...decodeStream(bytes))));
  await b.connect();
  await b.setLeds([{ pos: 7, r: 200, g: 10, b: 0 }]);
  const n = frames.length;
  await b.setLeds([{ pos: 7, r: 210, g: 20, b: 30 }]);   // same 3-3-2 colour
  await b.setLeds([{ pos: 7, r: 205, g: 0, b: 0 }, { pos: 8, r: 10, g: 10, b: 10 }]); // pos 8 encodes to black = off
  assert.equal(frames.length, n);
  assert.equal(b.stats.skipped, 2);
  assert.equal(b.stats.frames, 1);
});

test('board: link settings are validated and chunk size is used for the writes', async () => {
  const sizes = [];
  const t = new MockTransport();
  const w = t.write.bind(t); t.write = async (c) => { sizes.push(c.length); return w(c); };
  const b = new AuroraBoard(t);
  await b.connect();
  b.configure({ mode: 'bogus', chunk: 3, delay: -1 });
  assert.deepEqual(b.link, { mode: 'safe', chunk: 20, delay: 8 });
  b.configure({ mode: 'replace', chunk: 120, delay: 2 });
  await b.setLeds(Array.from({ length: 60 }, (_, i) => ({ pos: i, r: 255, g: 0, b: 0 })));
  assert.deepEqual(sizes, [120, 66]); // 60 LEDs = 3*60 + cmd + 5 framing bytes
});

/** A BleTransport with a fake characteristic: `failFast(n)` says whether the n-th fast write throws. */
function fakeBle(failFast) {
  const t = new BleTransport(), log = [];
  let n = 0;
  t.rx = {
    properties: { writeWithoutResponse: true },
    async writeValueWithoutResponse(c) { if (failFast(n++)) throw new Error('GATT busy'); log.push(['fast', c.length]); },
    async writeValueWithResponse(c) { log.push(['acked', c.length]); },
  };
  return { t, log };
}

test('ble: one failed fast write is repeated acknowledged, the next chunk is fast again (no slow link for the rest of the session)', async () => {
  const { t, log } = fakeBle((n) => n === 1);
  for (let i = 0; i < 4; i++) await t.write(new Uint8Array(20));
  assert.deepEqual(log.map((e) => e[0]), ['fast', 'acked', 'fast', 'fast']);
  assert.equal(t.slow, false);
  assert.deepEqual(t.wstats, { fast: 3, acked: 1, fastFails: 1, fastPauses: 0, timeouts: 0 });
});

test('ble: three failed fast writes in a row rest the fast write for a few seconds, then it is tried again', async () => {
  let now = 1000; const real = performance.now; performance.now = () => now;
  try {
    const { t, log } = fakeBle((n) => n < 3);
    for (let i = 0; i < 3; i++) await t.write(new Uint8Array(20));
    assert.equal(t.slow, true);
    await t.write(new Uint8Array(20));
    assert.deepEqual(log.at(-1)[0], 'acked', 'resting: straight to the acknowledged write');
    now += 6000;
    assert.equal(t.slow, false);
    await t.write(new Uint8Array(20));
    assert.deepEqual(log.at(-1)[0], 'fast', 'after the rest the fast write is back');
    assert.equal(t.wstats.fastPauses, 1);
    t.resetFast(); assert.equal(t.slow, false);
  } finally { performance.now = real; }
});

test('ble: a write that never finishes fails after the timeout instead of freezing the wall', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const t = new BleTransport();
  t.rx = { properties: { writeWithoutResponse: true }, writeValueWithoutResponse: () => new Promise(() => {}), writeValueWithResponse: () => new Promise(() => {}) };
  const p = t.write(new Uint8Array(20));
  const done = assert.rejects(p, /timed out/);
  for (let i = 0; i < 2; i++) { ctx.mock.timers.tick(WRITE_TIMEOUT_MS); await new Promise((r) => setImmediate(r)); }
  await done;
  assert.equal(t.wstats.timeouts, 2, 'the fast write and the acknowledged retry');
});
