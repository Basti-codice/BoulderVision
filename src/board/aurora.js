// Aurora-protocol (v3) LED board control over Web Bluetooth (Kilter etc.).
// Based on the supplied board.js. Changes: transport abstraction (real BLE / mock),
// adaptive chunk delay + whole-frame retry, reconnect without the picker, status events,
// and "safe" state updates that work whether the board replaces or merges frames.
//
// Chrome/Edge only, HTTPS or localhost; connect() must run from a click.

export const ADVERTISED = '4488b571-7806-4df6-bcff-a2897e4953ff';
export const UART_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const UART_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';

/** Fast (unacknowledged) writes that fail in a row before they rest, and for how long (ms). */
const FAST_FAILS_TO_PAUSE = 3;
const FAST_PAUSE_MS = 5_000;
/**
 * A single Bluetooth write that has not finished after this long counts as failed. Without it one stuck write (Android
 * waits up to ~30 s for a GATT operation) freezes the wall while the game runs on: the 2026-12-10 Dodge block that stood
 * for 20 s and then jumped 8 rows.
 */
export const WRITE_TIMEOUT_MS = 1_500;
function withTimeout(p, ms, what) {
  let timer;
  return Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
}

const CMD_ONLY = 84, CMD_FIRST = 82, CMD_MIDDLE = 81, CMD_LAST = 83;
export const MAX_LEDS_PER_FRAME = 84;

/**
 * How the app talks to one board. 'safe' works on every board but is the slowest; the faster settings are only used
 * after the one-time link test (board/linktest.js) has seen on camera that this board handles them.
 *   mode  'safe'    full state + black entries for LEDs that went off (correct whether the board replaces or merges)
 *         'replace' the board clears on a new frame: full state, no black entries
 *         'merge'   the board keeps LEDs it is not told about: only changed LEDs + black entries
 *   chunk bytes per Bluetooth write (20 always fits the default MTU)
 *   delay ms pause between two writes
 */
export const SAFE_LINK = Object.freeze({ mode: 'safe', chunk: 20, delay: 8 });
export const LINK_MODES = ['safe', 'replace', 'merge'];
export function normalizeLink(l) {
  const mode = LINK_MODES.includes(l?.mode) ? l.mode : SAFE_LINK.mode;
  const chunk = Number.isInteger(l?.chunk) && l.chunk >= 20 && l.chunk <= 512 ? l.chunk : SAFE_LINK.chunk;
  const delay = Number.isFinite(l?.delay) && l.delay >= 0 && l.delay <= 100 ? l.delay : SAFE_LINK.delay;
  return { mode, chunk, delay };
}

// ---------- protocol (pure) ----------

export function encodeColor(r, g, b) { return ((r >> 5) << 5) | ((g >> 5) << 2) | (b >> 6); }
export function decodeColor(c) {
  // approximate inverse (for the simulator / tests)
  return { r: ((c >> 5) & 7) * 36, g: ((c >> 2) & 7) * 36, b: (c & 3) * 85 };
}

function frame(payload) {
  let sum = 0;
  for (const x of payload) sum = (sum + x) & 0xff;
  return [0x01, payload.length & 0xff, ~sum & 0xff, 0x02, ...payload, 0x03];
}

function check(l) {
  for (const k of ['pos', 'r', 'g', 'b']) if (!Number.isInteger(l[k])) throw new RangeError(`LED ${k} must be an integer`);
  if (l.pos < 0 || l.pos > 0xffff) throw new RangeError(`pos ${l.pos} outside 0..65535`);
  for (const k of ['r', 'g', 'b']) if (l[k] < 0 || l[k] > 255) throw new RangeError(`${k} ${l[k]} outside 0..255`);
}

/** Bytes for a complete LED state. Empty list = clear frame. */
export function buildMessage(leds) {
  leds.forEach(check);
  return buildRaw(leds.map((l) => ({ pos: l.pos, color: encodeColor(l.r, l.g, l.b) })));
}

/** Same as buildMessage, with colours already encoded to the board's 3-3-2 byte. */
export function buildRaw(leds) {
  const groups = [];
  if (leds.length <= MAX_LEDS_PER_FRAME) groups.push(leds);
  else for (let i = 0; i < leds.length; i += MAX_LEDS_PER_FRAME) groups.push(leds.slice(i, i + MAX_LEDS_PER_FRAME));
  const out = [];
  groups.forEach((g, i) => {
    const cmd = groups.length === 1 ? CMD_ONLY : i === 0 ? CMD_FIRST : i === groups.length - 1 ? CMD_LAST : CMD_MIDDLE;
    const payload = [cmd];
    for (const l of g) payload.push(l.pos & 0xff, (l.pos >> 8) & 0xff, l.color & 0xff);
    out.push(...frame(payload));
  });
  return Uint8Array.from(out);
}

/** Parse a byte stream back into frames (used by the simulator and tests). Throws on malformed data. */
export function decodeStream(bytes) {
  const frames = [];
  let i = 0;
  while (i < bytes.length) {
    if (bytes[i] !== 0x01) throw new Error(`bad start byte at ${i}`);
    const len = bytes[i + 1], chk = bytes[i + 2];
    if (bytes[i + 3] !== 0x02 || bytes[i + 4 + len] !== 0x03) throw new Error(`bad framing at ${i}`);
    const payload = bytes.slice(i + 4, i + 4 + len);
    let sum = 0;
    for (const x of payload) sum = (sum + x) & 0xff;
    if ((~sum & 0xff) !== chk) throw new Error(`bad checksum at ${i}`);
    const cmd = payload[0], leds = [];
    for (let k = 1; k + 2 < payload.length + 0; k += 3) leds.push({ pos: payload[k] | (payload[k + 1] << 8), color: payload[k + 2] });
    frames.push({ cmd, leds });
    i += len + 5;
  }
  return frames;
}

// ---------- transports ----------

export class BleTransport {
  constructor() {
    this.device = null; this.rx = null; this.onDisconnect = () => {};
    this.fastFailsInRow = 0; this.fastPausedUntil = 0;
    this.wstats = { fast: 0, acked: 0, fastFails: 0, fastPauses: 0, timeouts: 0 }; // per Bluetooth write (chunk), for the debug report
  }
  static supported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }
  get connected() { return !!(this.device && this.device.gatt.connected && this.rx); }
  get name() { return this.device?.name || 'Board'; }
  /** Chrome's id for this device on this site: stable across visits, unlike the name unique per controller. */
  get id() { return this.device?.id || null; }
  async request() {
    if (!BleTransport.supported()) throw new Error('Web Bluetooth is not available (use Chrome or Edge over HTTPS/localhost).');
    // One picker for every known way a board shows up (filters are OR-ed). A second request after a failed first one
    // would run without the user gesture Chrome requires.
    this.use(await navigator.bluetooth.requestDevice({ filters: [{ services: [ADVERTISED] }, { namePrefix: 'Kilter' }, { namePrefix: 'Aurora' }], optionalServices: [UART_SERVICE] }));
  }
  /** Take a device without the picker (one from getDevices()). */
  use(device) {
    if (this.device && this._h) this.device.removeEventListener('gattserverdisconnected', this._h);
    this.device = device;
    this._h = () => { this.rx = null; this.onDisconnect(); };
    this.device.addEventListener('gattserverdisconnected', this._h);
  }
  /**
   * getDevices() lists the boards this site was allowed before, so a saved board connects without Chrome's picker.
   * Chrome only offers it with chrome://flags/#enable-web-bluetooth-new-permissions-backend (also on Android).
   */
  static canSkipPicker() { return BleTransport.supported() && typeof navigator.bluetooth.getDevices === 'function'; }
  static async knownDevices() { return BleTransport.canSkipPicker() ? navigator.bluetooth.getDevices() : []; }
  async open(timeoutMs = 12000) {
    // An out-of-range board can make gatt.connect() hang for a long time: give up with a clear message instead.
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => { try { this.device.gatt.disconnect(); } catch { /* ignore */ } rej(new Error('The board did not answer. Is it switched on, in range and not connected to another phone?')); }, timeoutMs); });
    try { await Promise.race([this._open(), timeout]); } finally { clearTimeout(timer); }
  }
  async _open() {
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(UART_SERVICE);
    this.rx = await service.getCharacteristic(UART_RX);
  }
  /**
   * Without response is much faster (no round trip per 20 bytes). A failed fast write is repeated acknowledged. Only after
   * FAST_FAILS_TO_PAUSE failures in a row the fast write rests for FAST_PAUSE_MS and is then tried again: one transient error
   * (a busy radio) must not slow the rest of the session down for good (wall test 2026-12-10: 85 ms -> 654 ms per frame).
   */
  async write(chunk) {
    const canFast = this.rx.properties?.writeWithoutResponse && this.rx.writeValueWithoutResponse;
    if (canFast && performance.now() >= this.fastPausedUntil) {
      try { await withTimeout(this.rx.writeValueWithoutResponse(chunk), WRITE_TIMEOUT_MS, 'Bluetooth write'); this.fastFailsInRow = 0; this.wstats.fast++; return; }
      catch (e) {
        this.wstats.fastFails++;
        if (/timed out/.test(e.message)) this.wstats.timeouts++;
        if (++this.fastFailsInRow >= FAST_FAILS_TO_PAUSE) { this.fastFailsInRow = 0; this.fastPausedUntil = performance.now() + FAST_PAUSE_MS; this.wstats.fastPauses++; }
      }
    }
    try { await withTimeout(this.rx.writeValueWithResponse(chunk), WRITE_TIMEOUT_MS, 'Bluetooth write'); }
    catch (e) { if (/timed out/.test(e.message)) this.wstats.timeouts++; throw e; }
    this.wstats.acked++;
  }
  /** Forget earlier fast-write failures (after the link test's deliberately oversized packets). */
  resetFast() { this.fastFailsInRow = 0; this.fastPausedUntil = 0; }
  /** True while the fast write rests after repeated failures (every chunk then waits for the board's answer). */
  get slow() { return performance.now() < this.fastPausedUntil; }
  close() { if (this.device?.gatt.connected) this.device.gatt.disconnect(); }
}

/** In-memory board for the demo mode and tests. `onFrame` receives decoded frames. */
export class MockTransport {
  constructor(onBytes = () => {}) { this.onBytes = onBytes; this.connected = false; this.name = 'Demo board'; this.id = 'demo'; this.onDisconnect = () => {}; this.buf = []; }
  async request() {}
  async open() { this.connected = true; }
  async write(chunk) {
    this.buf.push(...chunk);
    // a frame is complete when it ends with 0x03 at the declared length
    while (this.buf.length >= 6) {
      const len = this.buf[1], total = len + 5;
      if (this.buf.length < total) break;
      this.onBytes(Uint8Array.from(this.buf.splice(0, total)));
    }
  }
  close() { this.connected = false; this.onDisconnect(); }
}

// ---------- board ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AuroraBoard extends EventTarget {
  constructor(transport = new BleTransport()) {
    super();
    this.t = transport;
    this.t.onDisconnect = () => { this._status('disconnected'); }; // `lit` is kept: the board may still show those LEDs after a BLE drop
    this.lit = new Map();          // pos -> colour byte (3-3-2) we believe is shown
    this.known = new Set();        // all positions we know exist (from calibration)
    this.queue = Promise.resolve();
    this.link = { ...SAFE_LINK };
    this.delay = 8;                // ms between chunks; starts at link.delay, grows after errors and recovers
    this.stale = false;            // true when the board may not show `lit` (after a reconnect): next frame is sent in full
    this.stats = { frames: 0, skipped: 0, bytes: 0, errors: 0 };
    this.state = 'disconnected';
  }
  get baseDelay() { return this.t instanceof MockTransport ? 0 : this.link.delay; }
  /** Use these link settings from now on (see SAFE_LINK). */
  configure(link) { this.link = normalizeLink(link); this.delay = this.baseDelay; this.stale = true; }
  _status(s, detail) { this.state = s; this.dispatchEvent(new CustomEvent('status', { detail: { state: s, name: this.t.name, id: this.t.id ?? null, detail } })); }
  get connected() { return this.t.connected; }
  /** What the link does right now, for the logs: settings, current pause between chunks, how chunks were written. */
  get diag() { return { ...this.stats, mode: this.link.mode, chunk: this.link.chunk, delay: this.delay, lastMs: this.lastMs ?? null, writes: this.t.wstats ? { ...this.t.wstats, slowNow: !!this.t.slow } : null }; }
  setKnownPositions(list) { this.known = new Set(list); }

  /** Connect; with `device` (from getDevices) without the picker. */
  async connect(device = null) {
    this._status('connecting');
    try { if (device) this.t.use(device); else await this.t.request(); await this.t.open(); this.lit = new Map(); this.delay = this.baseDelay; this.stale = true; this._status('connected'); } // stale: it may still show an earlier session's LEDs
    catch (e) { this._status(this.t.device ? 'disconnected' : 'idle', e.message); throw e; }
  }
  /** Re-open the already selected device (no picker). */
  async reconnect() {
    if (!this.t.device && !(this.t instanceof MockTransport)) throw new Error('No device selected yet');
    this._status('connecting');
    try { await this.t.open(); this.stale = true; this._status('connected'); } // keep `lit`: next update switches stale LEDs off
    catch (e) { this._status('disconnected', e.message); throw e; }
  }

  async _write(bytes) {
    if (!this.connected) throw new Error('Not connected');
    const size = this.link.chunk, base = this.baseDelay;
    for (let attempt = 0; ; attempt++) {
      try {
        for (let i = 0; i < bytes.length; i += size) {
          await this.t.write(bytes.slice(i, i + size));
          if (this.delay) await sleep(this.delay);
        }
        if (this.delay > base) this.delay = Math.max(base, this.delay - 4); // recover speed after a transient error
        this.stats.bytes += bytes.length;
        return;
      } catch (e) {
        this.stats.errors++;
        if (attempt >= 2 || !this.connected) throw e;
        this.delay = Math.min(100, Math.max(20, this.delay * 2)); // slow down and resend the whole frame
        await sleep(50);
      }
    }
  }
  _enqueue(fn) { const run = this.queue.then(fn, fn); this.queue = run.catch(() => {}); return run; }

  /**
   * Show exactly these LEDs. Colours are reduced to what the board can show (3-3-2 bit) first, so a state that only
   * differs below that depth is not sent again. What goes over the air depends on link.mode (see SAFE_LINK).
   * Colours that encode to 0 count as off.
   */
  setLeds(leds) {
    return this._enqueue(async () => {
      const next = new Map();
      for (const l of leds) { const c = encodeColor(l.r, l.g, l.b); if (c) next.set(l.pos, c); }
      const msg = this._diff(next);
      if (!msg) { this.stats.skipped++; return; }
      const t0 = performance.now();
      try { await this._write(buildRaw(msg)); this.lastMs = Math.round(performance.now() - t0); this.stats.frames++; }
      catch (e) { for (const [p, c] of next) this.lit.set(p, c); this.stale = true; throw e; } // the board may have received it: remember, so the next update blacks it out
      this.lit = next; this.stale = false;
    });
  }
  /** Entries to send for the step lit -> next, or null when nothing changes. */
  _diff(next) {
    const same = !this.stale && next.size === this.lit.size && [...next].every(([p, c]) => this.lit.get(p) === c);
    if (same) return null;
    const mode = this.stale && this.link.mode === 'merge' ? 'safe' : this.link.mode;
    const msg = [];
    if (mode === 'merge') { for (const [pos, color] of next) if (this.lit.get(pos) !== color) msg.push({ pos, color }); }
    else for (const [pos, color] of next) msg.push({ pos, color });
    if (mode !== 'replace') for (const pos of this.lit.keys()) if (!next.has(pos)) msg.push({ pos, color: 0 });
    if (!msg.length && mode !== 'replace') return null;
    return msg.sort((a, b) => a.pos - b.pos);                    // replace + nothing lit = an empty (clear) frame
  }

  /** Send exactly these entries, bypassing the state tracking (link test only). Afterwards the state is unknown. */
  sendRaw(leds) {
    return this._enqueue(async () => {
      this.stale = true;
      for (const l of leds) if (l.color) this.lit.set(l.pos, l.color);
      await this._write(buildRaw(leds));
    });
  }

  /**
   * Blink these positions so a person can see which wall this is. Alternates two colours, switches them off again
   * and then restores what the app showed before. Black entries are used for "off", so it works in every link mode.
   */
  identify(positions, { flashes = 3, onMs = 350, offMs = 250, colors = [encodeColor(0, 255, 255), encodeColor(255, 0, 255)] } = {}) {
    return this._enqueue(async () => {
      const off = positions.map((pos) => ({ pos, color: 0 }));
      try {
        for (let i = 0; i < flashes; i++) {
          await this._write(buildRaw(positions.map((pos) => ({ pos, color: colors[i % colors.length] }))));
          await sleep(onMs);
          await this._write(buildRaw(off));
          if (i < flashes - 1) await sleep(offMs);
        }
        if (this.lit.size) await this._write(buildRaw([...this.lit].sort((a, b) => a[0] - b[0]).map(([pos, color]) => ({ pos, color }))));
        this.stale = false;
      } catch (e) { this.stale = true; throw e; } // board state unknown: next update is sent in full
    });
  }

  /**
   * Clear frame, then black entries for the LEDs we lit. Only when the board state is unknown (fresh connection, after an
   * error or a raw send) for every LED we know of: those ~500 black entries are ~75 Bluetooth writes, which froze the wall
   * for ~20 s at every game start (wall test 2026-12-15).
   */
  allOff() {
    return this._enqueue(async () => {
      await this._write(buildMessage([]));
      const pos = new Set([...this.lit.keys(), ...(this.stale ? this.known : [])]);
      if (pos.size) await this._write(buildMessage([...pos].sort((a, b) => a - b).map((p) => ({ pos: p, r: 0, g: 0, b: 0 }))));
      this.lit = new Map(); this.stale = false;
    });
  }

  async disconnect() {
    try { if (this.connected) await this.allOff(); } finally { this.t.close(); }
  }
}
