// One-time link test per board: which Bluetooth settings does this board handle? The camera checks every step, so a
// setting is only used after the wall has visibly shown the right LEDs with it.
//
//   1. calibrate   all test LEDs off, then on: per LED an "on" threshold
//   2. mode        LEDs A on (safe), then a raw frame with only B and no black entries for A:
//                  A still lit -> the board merges frames, A dark -> it replaces them
//   3. chunk       largest Bluetooth write (20 .. 240 bytes) after which a big frame still shows correctly
//   4. pause       smallest pause between writes (8 .. 0 ms) at which a burst of frames still ends correct
//
// Everything that touches hardware comes in through `io`, so the logic runs in unit tests without a camera.
import { SAFE_LINK, MAX_LEDS_PER_FRAME } from './aurora.js';
import { rng } from '../core/rng.js';

export const CHUNKS = [20, 60, 120, 180, 240];
export const DELAYS = [8, 4, 2, 0];
export const MIN_TEST_LEDS = 8;
const MIN_CONTRAST = 10;        // signal units between off and on for an LED to count as visible
const TOLERANCE = 0.03;         // share of LEDs allowed to read wrong (camera noise) before a step fails
const BURST = 6;                // frames per pause test
const GREEN = { r: 0, g: 255, b: 0 };

/**
 * Spread-out LEDs for the test: holds with an LED, at least `minDistPx` apart so one LED's glow never reads as its
 * neighbour being on. holds: [{cx, cy, led}] -> indexes into holds, at most `max`.
 */
export function pickTestHolds(holds, minDistPx, max = 120, seed = 3) {
  const r = rng(seed), idx = holds.map((_, i) => i).filter((i) => holds[i].led != null);
  for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  const out = [], d2 = minDistPx * minDistPx;
  for (const i of idx) {
    if (out.length >= max) break;
    if (out.every((k) => (holds[k].cx - holds[i].cx) ** 2 + (holds[k].cy - holds[i].cy) ** 2 >= d2)) out.push(i);
  }
  return out;
}

/** Which test LEDs read as on. */
export function litSet(obs, thr) { const s = new Set(); obs.forEach((v, i) => { if (thr[i] != null && v > thr[i]) s.add(i); }); return s; }

/** Compare what the camera saw with what should be lit (both as sets of indexes into the visible LEDs). */
export function compare(seen, expected, visible) {
  let missing = 0, extra = 0;
  for (const i of visible) { const on = seen.has(i), want = expected.has(i); if (want && !on) missing++; else if (on && !want) extra++; }
  const bad = missing + extra;
  return { ok: bad <= Math.max(1, Math.floor(visible.length * TOLERANCE)), missing, extra };
}

/** Decide replace / merge from the share of A and B that stayed lit after the raw B-only frame. */
export function classifyMode(aShare, bShare) {
  if (bShare < 0.8) return 'unclear';
  if (aShare >= 0.8) return 'merge';
  if (aShare <= 0.2) return 'replace';
  return 'unclear';
}

/**
 * Run the whole test.
 * io = {
 *   board,                         AuroraBoard (connected)
 *   leds: [pos],                   LED position per test LED
 *   observe(): Promise<number[]>,  brightness per test LED (same order), LEDs given time to settle by the caller
 *   settle(): Promise,             wait until the board and the camera show the latest frame
 *   progress(text, share),         optional
 *   cancelled(): boolean,          optional
 * }
 * Returns { mode, chunk, delay, msPerFrame, visible, steps } and leaves the board configured with the result.
 */
export async function runLinkTest(io) {
  const { board, leds } = io, steps = [], say = io.progress || (() => {}), r = rng(11);
  const stop = () => { if (io.cancelled?.()) throw new Error('Link test cancelled'); };
  const look = async () => { await io.settle(); stop(); return io.observe(); };
  const on = (idx) => idx.map((i) => ({ pos: leds[i], ...GREEN }));
  const fastFails = () => board.t.wstats?.fastFails ?? 0; // a fast write the board refused = this packet size is too big
  board.configure(SAFE_LINK);

  // 1. calibrate (on all LEDs at once: the safe path is known to work at 20 bytes / 8 ms)
  say('Lights off, taking reference…', 0.02);
  await board.allOff(); const off = await look();
  say('All test LEDs on…', 0.06);
  const all = leds.map((_, i) => i).slice(0, MAX_LEDS_PER_FRAME);
  await board.setLeds(on(all)); const full = await look();
  const thr = leds.map((_, i) => (full[i] - off[i] >= MIN_CONTRAST ? off[i] + (full[i] - off[i]) / 2 : null));
  const visible = all.filter((i) => thr[i] != null);
  steps.push({ step: 'calibrate', leds: leds.length, visible: visible.length });
  if (visible.length < MIN_TEST_LEDS) throw new Error(`Only ${visible.length} test LEDs are visible on camera. Keep the whole board in view, the wall free and the camera still, then try again.`);
  const pick = (n) => { const v = [...visible]; for (let i = v.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [v[i], v[j]] = [v[j], v[i]]; } return v.slice(0, n); };
  const check = async (expected) => compare(litSet(await look(), thr), new Set(expected), visible);

  // 2. replace or merge (twice, with the halves swapped; both runs must agree)
  const half = Math.floor(visible.length / 2), halves = [visible.slice(0, half), visible.slice(half)];
  const verdicts = [];
  for (const [k, [A, B]] of [[0, halves], [1, [halves[1], halves[0]]]]) {
    say(`Does the board replace or merge frames? (${k + 1}/2)`, 0.12 + k * 0.08);
    await board.allOff(); await board.setLeds(on(A));
    const first = litSet(await look(), thr);
    if (A.filter((i) => first.has(i)).length < A.length * 0.8) { verdicts.push('unclear'); continue; }
    await board.sendRaw(B.map((i) => ({ pos: leds[i], color: 0x1c })));
    const seen = litSet(await look(), thr), share = (set) => set.filter((i) => seen.has(i)).length / set.length;
    verdicts.push(classifyMode(share(A), share(B)));
  }
  const mode = verdicts[0] === verdicts[1] && verdicts[0] !== 'unclear' ? verdicts[0] : 'safe';
  steps.push({ step: 'mode', verdicts, mode });

  // 3. chunk size: a frame of n LEDs is 3n+5 bytes; only sizes that split such a frame differently are worth testing
  const maxBytes = 3 * visible.length + 5;
  let chunk = SAFE_LINK.chunk;
  const chunks = CHUNKS.filter((c, i) => c > SAFE_LINK.chunk && CHUNKS[i - 1] < maxBytes);
  for (const [k, c] of chunks.entries()) {
    say(`Bluetooth packet size ${c} bytes…`, 0.3 + (k / chunks.length) * 0.3);
    board.configure({ mode: 'safe', chunk: c, delay: SAFE_LINK.delay });
    const failsBefore = fastFails();
    let ok = true, detail = null;
    for (let rep = 0; rep < 2 && ok; rep++) {
      try {
        await board.allOff();
        const n = Math.min(visible.length, Math.max(Math.ceil(visible.length / 2), Math.ceil(c / 3) + 2));
        const P = pick(n);
        await board.setLeds(on(P));
        const res = await check(P);
        if (fastFails() !== failsBefore) { ok = false; detail = 'fell back to acknowledged writes'; }
        else if (!res.ok) { ok = false; detail = res; }
      } catch (e) { ok = false; detail = e.message; }
    }
    if (fastFails() !== failsBefore) board.t.resetFast?.();      // the fallback only belongs to the oversized writes
    steps.push({ step: 'chunk', chunk: c, ok, detail });
    if (!ok) break;
    chunk = c;
  }

  // 4. pause between writes: a burst of frames back to back, then the last one must be on the wall
  let delay = SAFE_LINK.delay, msPerFrame = null;
  for (const [k, d] of DELAYS.entries()) {
    say(`Pause between packets ${d} ms…`, 0.62 + (k / DELAYS.length) * 0.33);
    board.configure({ mode, chunk, delay: d });
    let ok = true, detail = null, ms = [];
    for (let rep = 0; rep < 2 && ok; rep++) {
      try {
        await board.allOff();
        let P = null;
        for (let f = 0; f < BURST; f++) {
          stop();
          P = pick(Math.max(4, Math.floor(visible.length / 3)));
          const t0 = performance.now(); await board.setLeds(on(P)); ms.push(performance.now() - t0);
        }
        const res = await check(P);
        if (board.delay > d) { ok = false; detail = 'write errors, the app had to slow down'; }
        else if (!res.ok) { ok = false; detail = res; }
      } catch (e) { ok = false; detail = e.message; }
    }
    ms.sort((a, b) => a - b);
    const med = ms.length ? Math.round(ms[Math.floor(ms.length / 2)]) : null;
    steps.push({ step: 'delay', delay: d, ok, detail, msPerFrame: med });
    if (!ok) break;
    delay = d; msPerFrame = med;
  }

  board.configure({ mode, chunk, delay });
  await board.allOff();
  say('Done', 1);
  return { mode, chunk, delay, msPerFrame, visible: visible.length, steps };
}

/**
 * Wall speed without the camera: how fast do game-like frames (a moving group of LEDs) get to the board with the
 * current settings? positions: LED positions to use. Returns write times and frames per second.
 */
export async function runSpeedTest(board, positions, { frames = 40, size = 24, progress = () => {} } = {}) {
  const ms = [], P = positions.slice(), n = Math.min(size, P.length);
  if (n < 4) throw new Error('Needs at least 4 mapped LEDs.');
  const t0 = performance.now();
  for (let f = 0; f < frames; f++) {
    if (f % 8 === 0) progress(`Frame ${f + 1} of ${frames}…`, f / frames);
    const start = (f * 3) % P.length, set = [];
    for (let k = 0; k < n; k++) set.push({ pos: P[(start + k * 7) % P.length], r: k % 3 ? 0 : 255, g: k % 3 === 1 ? 255 : 0, b: k % 3 === 2 ? 255 : 0 });
    const t = performance.now(); await board.setLeds(set); ms.push(performance.now() - t);
  }
  const total = performance.now() - t0;
  await board.allOff();
  ms.sort((a, b) => a - b);
  const at = (p) => Math.round(ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]);
  return { frames, ledsPerFrame: n, medianMs: at(0.5), p95Ms: at(0.95), maxMs: Math.round(ms.at(-1)), fps: +(frames / (total / 1000)).toFixed(1), link: { ...board.link } };
}
