// Application controller: owns camera, geometry, hold data, board, live pipeline and outputs.
import { createStore } from '../store/store.js';
import { FrameSource } from '../core/camera.js';
import { Warper, warpCPU } from '../core/warp.js';
import { wallSize } from '../core/wall.js';
import { intersectionArea, resolveOverlaps, wallHomography, invert3, applyH, solveHomography, isValidQuad, pointInPolygon, polygonDistance, ellipsePolygon, polygonCentroid, polygonArea, orderCorners } from '../core/geometry.js';
import { OneEuro2D } from '../core/filters.js';
import { LatencyMeter } from '../core/latency.js';
import { sanitize as sanitizeContact, withPreset as contactPreset, withValue as contactValue, resolve as resolveContact } from '../core/responsiveness.js';
import { bindLeds } from '../core/binding.js';
import { ContactTracker, LIMBS } from '../core/contact.js';
import { numberHolds } from '../core/numbering.js';
import { analyzeWall, segmentHolds, filterHolds, fitHoldAt } from '../cv/holds.js';
import { scanLayout, spotImage, brightestSpot } from '../cv/calibrate.js';
import { holdRegions, regionMeans, decodeHolds, orphanSpots, estimateShift, pathCheck, planProbes, evaluateProbe, confirmPlan, evaluateConfirm, restrictLayout, ledSignal, noiseFloorOf, DEFAULT_RING_CM, DEFAULT_INNER_CM } from '../cv/ledmap.js';
import { AuroraBoard, BleTransport, SAFE_LINK, normalizeLink } from '../board/aurora.js';
import { setNickname, boardLabel, identifyPositions, resolveNickname, moveNickname, forgetNickname, listNicknames } from '../board/nicknames.js';
import { runLinkTest, runSpeedTest, pickTestHolds, MIN_TEST_LEDS } from '../board/linktest.js';
import { PoseEngine, SKELETON, pickClimber, limbPoints, limbQuality, SideGuard, VARIANTS } from '../pose/pose.js';
import { Bus, WebSocketSink, SerialSink, KilterSink, SessionRecorder, download, downloadBlob } from '../outputs/sinks.js';
import { showFrame, ROLES } from '../outputs/lightshow.js';
import { debugLog } from '../core/debuglog.js';
import { GamesController } from './gamesController.js';
import { isLiveMode } from './modes.js';
import { rng } from '../core/rng.js';
import pkg from '../../package.json';
import { DemoWorld, DemoPose } from '../sim/demo.js';
import { resolveProfile, searchRotations, DEVICE_CHOICES, ThrottleWatch } from '../core/device.js';
import { Sound } from '../game/sound.js';
import { registerServiceWorker, applyUpdate, persistStorage } from '../core/pwa.js';
import * as profiles from '../store/profiles.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (o) => structuredClone(o);
const SETTINGS_KEY = 'bv.settings';
const MAX_SHOW_LEDS = 36;
const MAX_PROBE_FRAMES = 40;       // per probing round: unusual boards must not turn the scan into an endless search
const GAME_LED_INTERVAL_MS = 120;
const LED_MIN_GAP_MS = 110;
const LED_PRIORITY_MS = 150;     // frame(): the pose waits at most this long for an LED frame on its way to the board       // _pushLeds: at most ~9 frames per second to the board, however often the game changes  // minimum time between LED frames (Bluetooth is slow)
const ENDURANCE_LOG_MS = 60_000;   // live: one 'endurance' log line per minute (debug report)
const WALL_SHOW_LEDS = 60;         // "show on the wall": LEDs per band (one Bluetooth message, safe current)
const WALL_SHOW_MS = 3000;         // how long each band stays lit

export const store = createStore({
  ready: false, profiles: [], profileId: null, profileName: 'My wall', saved: true,
  kilter: false, mode: 'setup', step: 'camera', demo: false,
  device: { choice: 'auto', id: 'pc' }, fullscreen: false, keepAwake: false, awake: false, update: false, health: { battery: null, charging: true, throttled: false }, wallShow: { running: false, band: 0, bands: 0 },
  wall: { wm: 3.6, hm: 3.6 }, corners: null, fixedCamera: false,
  cam: { status: 'off', kind: 'none', label: '', width: 0, height: 0, fps: 0, devices: [], deviceId: '', lens: '', res: 1080, rotation: 0, mirror: false, locked: false, lockMsg: '', error: '' },
  holds: [], tool: 'select', selected: null, numbering: 'rows', numberStart: 1, canUndo: false, canRedo: false,
  detect: { sensitivity: 0.5, contrast: 0.25, minDia: 0, maxDia: 30, showUncertain: false, effMin: 0, busy: false, hasAnalysis: false, message: '' },
  board: { state: 'idle', name: '', id: null, nick: '', choices: [], saved: [], identifying: false, ledCount: 1024, leds: [], rejected: 0, testing: null, scan: { running: false, progress: 0, message: '', result: null, verify: null }, align: { running: false, message: '' }, link: null, linkTest: { running: false, progress: 0, message: '', result: null }, speed: { running: false, message: '', result: null } },
  live: { footUp: 0, handUp: 0, parallax: 0, contact: sanitizeContact({}), timing: null, running: false, loading: false, variant: 'auto', activeVariant: '', delegate: '', fps: 0, latency: 0, person: false, contacts: { LH: null, RH: null, LF: null, RF: null }, tolCm: 2.5, facing: 'wall', swapLR: false, lightBoard: false, screen: 'camera', error: '' },
  outputs: { ws: { url: 'ws://localhost:8765', state: 'off', detail: '' }, serial: { state: 'off', detail: '' } },
  session: { recording: false, events: 0, duration: 0, replayT: null, playing: false, summary: null },
  toast: null, ui: { labels: true, grid: true, sheet: 'open' },
  game: { id: 'coins', current: null, active: false, state: null, best: {}, opts: { difficulty: 'medium', hud: false, limbs: true, sound: true, volume: 0.7 }, info: { onWall: false, hud: false, playable: 0 } },
  kilterTab: 'test', show: { running: false, pattern: 'rainbow', speed: 1 }, routes: { items: [], active: null, brush: 'hand', sync: true },
});

class App {
  constructor() {
    this.source = new FrameSource();
    this.snapWarper = null;
    this.bus = new Bus();
    this.recorder = new SessionRecorder();
    this.analysis = null; this.seg = null; this.deleted = new Set(); this.sourceId = 0; this.snapKey = null; this._runId = 0; this.peopleSegs = [];
    this.snapshot = null; this.snapshotBitmap = null; this.snapshotBlob = null;
    this.holds = []; this.suppress = []; this.ignoredLeds = []; this.nextId = 1;
    this.history = []; this.future = []; this._liveToken = 0;
    this.board = null; this.kilterSink = null; this.world = null;
    this.engine = null; this.tracker = null; this.liveDraw = null; this.sideGuard = new SideGuard();
    this.filters = new Map(); this.prevPerson = null; this.poseBusy = false; this._lat = 0; this._poseFrames = 0; this._poseT = performance.now();
    this._saveTimer = null; this._detectTimer = null; this._H = null; this._Hkey = '';
    this.ws = new WebSocketSink((state, detail = '') => this.set({ outputs: { ...this.s.outputs, ws: { ...this.s.outputs.ws, state, detail } } }));
    this.serial = new SerialSink((state, detail = '') => this.set({ outputs: { ...this.s.outputs, serial: { state, detail } } }));
    this.bus.on((m) => { this.recorder.handle(m); this.ws.handle(m); this.serial.handle(m); this.kilterSink?.handle(m); });
    this.meter = new LatencyMeter(); this._lastStepAt = 0; this._timingAt = 0; this._filterOpts = resolveContact(this.s.live.contact).filter;
    this.showLit = null; this.showZones = null; this.showMarks = null; this.showLeds = null; this.game = null; this.games = new GamesController(this); this._ledSig = null; this._ledNext = null; this._ledBusy = false;
    this.source.addEventListener('change', () => this._camChanged());
    this._lastUi = 0; this._lastPoseAt = 0; this._wakeLock = null;
    this.profile = resolveProfile('auto');
    this.sound = new Sound(); this.throttle = new ThrottleWatch();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && (this.s.live.running || this.s.keepAwake)) this._holdScreen(true); // the browser drops the lock when the page is hidden
        // the screen went off or another app came up: camera and pose stop. A game pauses itself on the gap; this is for the log.
        if (this.game) this.log('game', { page: document.visibilityState, wakeLock: !!this._wakeLock });
      });
      document.addEventListener('fullscreenchange', () => this.set({ fullscreen: !!document.fullscreenElement }));
    }
  }
  get s() { return store.get(); }
  set(p) { store.set(p); }
  /** Record an event for the debug report. */
  log(kind, data) { debugLog.info(kind, data); }
  toast(msg, kind = 'info') {
    if (kind === 'error') debugLog.error('toast', msg); const id = Math.random(); this.set({ toast: { msg, kind, id } }); setTimeout(() => { if (this.s.toast?.id === id) this.set({ toast: null }); }, kind === 'error' ? 7000 : 3500); }

  // ---------- lifecycle ----------
  async init() {
    const st = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    const choice = DEVICE_CHOICES.includes(st.device) ? st.device : 'auto';
    const prof = this.profile = resolveProfile(choice);
    this.set({
      device: { choice, id: prof.id },
      cam: { ...this.s.cam, res: st.res || prof.camRes, deviceId: st.deviceId || '', lens: st.lens ?? (prof.id === 'mobile' ? 'back' : '') },
      live: { ...this.s.live, screen: st.screen || prof.screen, tolCm: st.tolCm ?? 2.5, facing: st.facing || 'wall', variant: st.variant || 'auto', footUp: st.footUp ?? 0, handUp: st.handUp ?? 0, parallax: st.parallax ?? 0, contact: sanitizeContact(st.contact) },
      outputs: { ...this.s.outputs, ws: { ...this.s.outputs.ws, url: st.wsUrl || this.s.outputs.ws.url } },
      keepAwake: st.keepAwake ?? prof.id === 'mobile',
    });
    if (this.s.keepAwake) this._holdScreen(true);
    this.games.load();
    try { this.set({ profiles: await profiles.listProfiles() }); } catch (e) { console.warn('profiles unavailable', e); }
    const last = localStorage.getItem('bv.lastProfile');
    if (last && this.s.profiles.some((p) => p.id === last)) await this.loadProfile(last); else await this.newProfile('My wall', false);
    this.set({ ready: true });
    this.refreshDevices();
    this._watchBattery();
    if (import.meta.env?.PROD) {
      registerServiceWorker(() => this.set({ update: true })).then((r) => this.log('pwa', { serviceWorker: !!r }));
      persistStorage().then((p) => this.log('pwa', { persistentStorage: p }));
    }
    const loop = (now) => { this.frame(now); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }
  saveSettings() {
    const { cam, live, outputs } = this.s;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ device: this.s.device.choice, res: cam.res, deviceId: cam.deviceId, lens: cam.lens, screen: live.screen, tolCm: live.tolCm, facing: live.facing, variant: live.variant, footUp: live.footUp, handUp: live.handUp, parallax: live.parallax, contact: live.contact, wsUrl: outputs.ws.url, keepAwake: this.s.keepAwake }));
  }

  // ---------- main loop ----------
  frame(now) {
    const fresh = this.source.tick(now);
    if (this.s.show.running) this._showTick(now);
    if (this.game) this.games.tick(now);
    // phone profile: a fixed pose rate below the maximum (sustainable without thermal throttling); the PC runs at frame rate
    const due = !this.profile.poseHz || now - this._lastPoseAt >= 1000 / this.profile.poseHz - 4;
    // A pose blocks this thread for ~60-90 ms on a phone, and every Bluetooth packet of an LED frame waits behind it: a 2-packet
    // frame took ~400 ms during a game instead of ~30 ms (wall test 2026-12-15). So the pose waits while a frame is on its way,
    // at most LED_PRIORITY_MS, so that it can never starve.
    const ledFirst = this._ledBusy && now - (this._ledSentAt ?? -Infinity) < LED_PRIORITY_MS;
    if (fresh && due && !ledFirst && this.tracking && this.engine && !this.poseBusy) { this._lastPoseAt = now; this._liveStep(now); }
  }

  // ---------- geometry ----------
  get wallDims() { const { wm, hm } = this.s.wall; return wallSize(wm, hm); }
  get Himg2wall() {
    const c = this.s.corners;
    if (!c || !isValidQuad(c)) return null;
    const { RW, RH } = this.wallDims, key = JSON.stringify([c, RW, RH]);
    if (key !== this._Hkey) { this._H = wallHomography(c, RW, RH); this._Hkey = key; }
    return this._H;
  }
  /** Identifies the picture + geometry an analysis/snapshot belongs to. */
  _geoKey() {
    const c = this.s.corners ? this.s.corners.map((p) => `${Math.round(p[0])},${Math.round(p[1])}`).join(';') : '';
    const { RW, RH } = this.wallDims;
    return `${this.sourceId}|${c}|${RW}x${RH}|${this.s.cam.rotation}${this.s.cam.mirror ? 'm' : ''}`;
  }
  /** The stored snapshot may only be shown/exported while it matches the current picture. */
  get snapshotValid() { return !!this.snapshotBitmap && (this.snapKey === '*profile' ? !this.source.active : this.snapKey === this._geoKey()); }
  /**
   * Drops everything that was computed from a particular picture (analysis, candidates, snapshot, people mask, deletions).
   * Holds themselves live in wall coordinates and stay.
   */
  _invalidateAnalysis() {
    this._runId++;
    clearTimeout(this._detectTimer); clearTimeout(this._commitTimer);
    this.analysis = null; this.seg = null; this.deleted = new Set(); this.peopleSegs = [];
    this.snapshot = null; this.snapshotBitmap = null; this.snapshotBlob = null; this.snapKey = null;
    if (this.s.detect.hasAnalysis) this.set({ detect: { ...this.s.detect, hasAnalysis: false, busy: false } });
  }
  imgToWall(x, y) { const H = this.Himg2wall; return H ? applyH(H, x, y) : [x, y]; }
  defaultCorners() { const w = this.source.width, h = this.source.height; return [[w * 0.2, h * 0.12], [w * 0.8, h * 0.12], [w * 0.8, h * 0.9], [w * 0.2, h * 0.9]]; }
  setCorners(c, { save = true } = {}) {
    const old = this.s.corners, moved = !old || c.some((p, i) => Math.abs(p[0] - old[i][0]) + Math.abs(p[1] - old[i][1]) > 0.5);
    this.set({ corners: c });
    if (moved && this.analysis) this._invalidateAnalysis(); // the rectification changed: the old analysis no longer fits
    if (save) this.saveSoon();
  }
  /** Which corner the arrow pad moves (the one touched last). */
  selectCorner(i) { if (this.s.ui.corner !== i) this.setUi({ corner: i }); }
  /** Move the selected corner by (dx, dy) camera pixels: fine-tuning on a phone, where a finger covers the handle. */
  nudgeCorner(dx, dy) {
    const c = this.s.corners; if (!c) return;
    const i = this.s.ui.corner ?? 0, n = c.map((p) => p.slice());
    n[i] = [Math.max(0, Math.min(this.source.width, n[i][0] + dx)), Math.max(0, Math.min(this.source.height, n[i][1] + dy))];
    this.setUi({ corner: i, nudgeAt: performance.now() });
    this.setCorners(n);
  }
  setWall(patch) {
    const wall = { ...this.s.wall, ...patch };
    if (!(wall.wm >= 0.5 && wall.wm <= 20 && wall.hm >= 0.5 && wall.hm <= 20)) return;
    const old = this.wallDims;
    this.set({ wall });
    const now = this.wallDims;
    if (now.RW !== old.RW || now.RH !== old.RH) { // rescale holds and LED positions to the new pixel frame, drop the analysis
      const sx = now.RW / old.RW, sy = now.RH / old.RH;
      for (const h of this.holds) { h.poly = h.poly.map(([x, y]) => [x * sx, y * sy]); h.cx *= sx; h.cy *= sy; h.area *= sx * sy; h.diaCm = (2 * Math.sqrt(h.area / Math.PI)) / now.pxPerCm; }
      this.set({ holds: this.holds, board: { ...this.s.board, leds: this.s.board.leds.map((l) => ({ ...l, x: l.x * sx, y: l.y * sy })) } });
      this._invalidateAnalysis();
    }
    this.saveSoon();
  }

  // ---------- camera ----------
  _camChanged() {
    const s = this.source;
    this.set({ cam: { ...this.s.cam, status: s.kind === 'none' ? 'off' : 'on', kind: s.kind, label: s.label, width: s.active ? s.width : 0, height: s.active ? s.height : 0, fps: s.fps } });
  }
  async refreshDevices() { try { const devices = await this.source.listDevices(); this.set({ cam: { ...this.s.cam, devices } }); } catch { /* ignore */ } }
  async _startSource(fn, label) {
    this.set({ cam: { ...this.s.cam, status: 'starting', error: '' } });
    try { await fn(); await this._afterSource(); }
    catch (e) { this.set({ cam: { ...this.s.cam, status: 'error', error: e.message || String(e) } }); this.toast(`${label}: ${e.message || e}`, 'error'); }
  }
  async _afterSource() {
    this.sourceId++;
    this._invalidateAnalysis();
    // Holds and corners belong to the picture they were made for. A different photo or video file is a new setup,
    // unless the camera is on a fixed mount: then the geometry is the same and both are kept.
    const picture = ['image', 'video'].includes(this.source.kind), fresh = picture && !this.s.fixedCamera;
    if (fresh && this.holds.some((h) => !h.ghost)) { this.clearHolds(); this.toast('New picture: holds cleared. Ctrl+Z brings them back.'); }
    this.source.setOrientation({ rotation: this.s.cam.rotation, mirror: this.s.cam.mirror });
    for (let i = 0; i < 40 && !this.source.tick(performance.now()); i++) await sleep(50);
    this._camChanged();
    // corners belong to a camera view: keep them for the same resolution, scale them for the same aspect, else start over
    const dims = [this.source.width, this.source.height], prev = this._srcDims;
    if (dims[0]) {
      if (!this.s.corners || fresh) this.setCorners(this.defaultCorners(), { save: false });
      else if (prev && (prev[0] !== dims[0] || prev[1] !== dims[1])) {
        const sameAspect = Math.abs(prev[0] / prev[1] - dims[0] / dims[1]) < 0.02;
        this.setCorners(sameAspect ? this.s.corners.map(([x, y]) => [x * dims[0] / prev[0], y * dims[1] / prev[1]]) : this.defaultCorners(), { save: false });
      }
      this._srcDims = dims;
    }
    this.refreshDevices();
  }
  useCamera(deviceId) {
    this.set({ cam: { ...this.s.cam, deviceId: deviceId ?? this.s.cam.deviceId } }); this.saveSettings();
    return this._startSource(() => this.source.useCamera(this.s.cam.deviceId, this.s.cam.res, this.s.cam.lens), 'Camera');
  }
  /** Phones: back or front camera by facing direction (clears a specific camera choice). The view changes: re-align. */
  async setLens(lens) {
    const changed = lens !== this.s.cam.lens || !!this.s.cam.deviceId;
    this.set({ cam: { ...this.s.cam, lens, deviceId: '' } }); this.saveSettings();
    await this.useCamera('');
    if (changed && this.s.cam.status === 'on' && this.holds.some((h) => !h.ghost)) this.toast('New camera view: align the corners again (Auto-align with LEDs keeps the holds).');
  }
  /** PC / phone defaults ('auto' detects). Model, frame rate cap and screen apply from the next start of tracking. */
  setDevice(choice) {
    if (!DEVICE_CHOICES.includes(choice)) return;
    this.profile = resolveProfile(choice);
    this.set({ device: { choice, id: this.profile.id } }); this.saveSettings();
  }
  async toggleFullscreen() {
    try {
      if (document.fullscreenElement) { await document.exitFullscreen(); return; }
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      if (this.s.live.running) this._lockOrientation(true);
    } catch (e) { this.toast(`Fullscreen not available: ${e.message}`, 'error'); }
  }
  /** Battery level for the warnings (Chrome on Android has the Battery Status API; elsewhere nothing is shown). */
  async _watchBattery() {
    try {
      const b = await navigator.getBattery?.();
      if (!b) return;
      const upd = () => this.set({ health: { ...this.s.health, battery: Math.round(b.level * 100), charging: b.charging } });
      b.addEventListener('levelchange', upd); b.addEventListener('chargingchange', upd); upd();
    } catch { /* not supported */ }
  }
  /** A warning colour for the wall, or null: battery low (amber) or the phone throttling from heat (red, blinking). */
  statusColor(now = performance.now()) {
    const h = this.s.health;
    if (h.throttled) return Math.floor(now / 500) % 2 ? { r: 255, g: 0, b: 0 } : null;
    if (h.battery != null && h.battery <= 20 && !h.charging) return { r: 255, g: 150, b: 0 };
    return null;
  }
  /** Load the new version (reloads the page): never while tracking, so a session is never cut. */
  applyUpdate() { if (this.s.live.running) { this.toast('Stop tracking first, then update.'); return; } applyUpdate(); }
  /**
   * Keep the display on: while tracking on a phone (Android stops the camera when it goes off) and always while the
   * "Screen stays on" switch is on. `on` false only lets go when neither wants it.
   */
  async _holdScreen(on) {
    const want = on || this.s.keepAwake;
    try {
      if (want && navigator.wakeLock && !this._wakeLock && (this.s.keepAwake || this.profile.wakeLock)) {
        this._wakeLock = await navigator.wakeLock.request('screen');
        this._wakeLock.addEventListener?.('release', () => { this._wakeLock = null; this.set({ awake: false }); });
      } else if (!want && this._wakeLock) { const w = this._wakeLock; this._wakeLock = null; await w.release(); }
    } catch (e) { this.log('device', `wake lock: ${e.message}`); }
    this.set({ awake: !!this._wakeLock });
    if (on) this._lockOrientation(true); else if (!this.s.live.running) this._lockOrientation(false);
  }
  /** The "Screen stays on" switch (saved). */
  async setKeepAwake(on) {
    this.set({ keepAwake: !!on }); this.saveSettings();
    if (on && !navigator.wakeLock) this.toast('This browser cannot keep the screen on. Set a longer screen timeout in the phone settings.', 'error');
    await this._holdScreen(this.s.live.running && this.profile.wakeLock);
    this.log('device', { keepAwake: !!on, held: !!this._wakeLock });
  }
  /** A turn of the phone would change the frame size and break the calibration: freeze the current orientation (fullscreen only). */
  async _lockOrientation(on) {
    const o = typeof screen !== 'undefined' ? screen.orientation : null;
    if (!o || !this.profile.lockOrientation) return;
    try { if (on) await o.lock(o.type); else o.unlock(); } catch { /* needs fullscreen or an installed app: the hint in the UI says so */ }
  }
  useFile(file) { return this._startSource(() => this.source.useFile(file), 'File'); }
  setRes(res) { this.set({ cam: { ...this.s.cam, res } }); this.saveSettings(); if (this.s.cam.kind === 'camera') this.useCamera(); }
  setOrientation(o) {
    const cam = { ...this.s.cam, ...o };
    let corners = this.s.corners;
    if (corners && this.source.width) {
      // display = mirror(rotate(source)). Undo the old mirror, rotate by the delta, apply the new mirror.
      let W0 = this.source.width, H0 = this.source.height;
      if (this.s.cam.mirror) corners = corners.map(([x, y]) => [W0 - x, y]);
      const steps = ((((cam.rotation - this.s.cam.rotation) % 360) + 360) % 360) / 90;
      for (let i = 0; i < steps; i++) { corners = corners.map(([x, y]) => [H0 - y, x]); [W0, H0] = [H0, W0]; }
      if (cam.mirror) corners = corners.map(([x, y]) => [W0 - x, y]);
      corners = orderCorners(corners);
    }
    this.set({ cam, corners }); this.source.setOrientation({ rotation: cam.rotation, mirror: cam.mirror });
    this._invalidateAnalysis();
    this.saveSoon();
  }
  async lockCamera(on) {
    const r = await this.source.lock(on);
    this.set({ cam: { ...this.s.cam, locked: r.ok ? on : false, lockMsg: r.ok ? (on ? `Locked: ${r.applied.join(', ')}` : 'Auto mode restored') : r.reason } });
    return r;
  }


  // ---------- demo ----------
  async startDemo() {
    this.world = new DemoWorld();
    this.source.useDemo(this.world);
    this.set({ demo: true, kilter: true, wall: { wm: 3.6, hm: 3.6 } });
    await this._afterSource();
    // start with a slightly wrong marking so the alignment step has something to do
    const jit = [[10, 6], [-8, 9], [7, -9], [-9, -6]];
    this.setCorners(this.world.corners.map(([x, y], i) => [x + jit[i][0], y + jit[i][1]]), { save: false });
    this.board = new AuroraBoard(this.world.transport); this.board.delay = 0; this._wireBoard();
    this.holds = []; this.suppress = []; this.ignoredLeds = []; this.history = []; this.future = [];
    this.set({ holds: [], board: { ...this.s.board, leds: [], scan: { ...this.s.board.scan, result: null, verify: null } }, step: 'align', canUndo: false, canRedo: false });
    this.history.push(this._snap());
    try { await this.board.connect(); } catch (e) { this.toast(e.message, 'error'); }
  }

  // ---------- snapshot / rectification ----------
  _rectifyOnce() {
    const H = this.Himg2wall, wall = this.wallDims, src = this.source;
    if (!H) throw new Error('Mark the four wall corners first.');
    if (!this.snapWarper) { const c = document.createElement('canvas'); try { this.snapWarper = new Warper(c); } catch { this.snapWarper = { ok: false }; } }
    if (this.snapWarper.ok) return this.snapWarper.snapshot(src.canvas, src.width, src.height, H, wall);
    return warpCPU(src.ctx.getImageData(0, 0, src.width, src.height), H, wall.RW, wall.RH);
  }
  async _waitFrames(n) {
    if (this.source.kind === 'image') return;
    const target = this.source.frameId + n;
    for (let i = 0; i < 400 && this.source.frameId < target; i++) await new Promise((r) => requestAnimationFrame(r));
  }
  /** Average of n fresh rectified frames (reduces sensor noise). */
  async captureWall(n = 4) {
    const { RW, RH } = this.wallDims, acc = new Uint16Array(RW * RH * 4);
    n = this.source.kind === 'image' ? 1 : n;
    for (let k = 0; k < n; k++) { await this._waitFrames(2); const f = this._rectifyOnce(); for (let i = 0; i < acc.length; i++) acc[i] += f.data[i]; }
    const out = new Uint8ClampedArray(RW * RH * 4);
    for (let i = 0; i < out.length; i++) out[i] = acc[i] / n;
    return { data: out, width: RW, height: RH };
  }
  /**
   * The wall photo for hold detection. The phone profile tracks at 720p, but small holds need detail: switch the camera to
   * 1080p for the capture and back afterwards. The corners are scaled with the frame (same aspect) and restored exactly.
   * Anything unexpected (other aspect, camera refuses) falls back to the current stream.
   */
  async _captureForDetection(alive = () => true) {
    const src = this.source, cam = this.s.cam;
    if (this.profile.id !== 'mobile' || src.kind !== 'camera' || cam.res >= 1080 || this.tracking) return this.captureWall(4);
    const before = { w: src.width, h: src.height, corners: this.s.corners.map((p) => p.slice()) };
    let switched = false;
    try {
      this.set({ detect: { ...this.s.detect, message: 'Capturing wall in full resolution…' } });
      await src.useCamera(cam.deviceId, 1080, cam.lens); switched = true;
      src.setOrientation({ rotation: cam.rotation, mirror: cam.mirror });
      await this._waitFrames(3);
      const k = src.width / before.w;
      if (!src.width || Math.abs(src.width / src.height - before.w / before.h) > 0.02 || k <= 1.01) throw new Error('no higher resolution with the same aspect');
      this.set({ corners: before.corners.map(([x, y]) => [x * k, y * k]) });
      if (src.kind === 'camera' && cam.locked) await src.lock(true);
      return await this.captureWall(4);
    } catch (e) {
      this.log('detect', `full-resolution capture skipped: ${e.message}`);
      if (switched) { await this._restoreStream(before); switched = false; }
      return this.captureWall(4);
    } finally {
      if (switched) await this._restoreStream(before);
    }
  }
  async _restoreStream(before) {
    const cam = this.s.cam;
    try {
      await this.source.useCamera(cam.deviceId, cam.res, cam.lens);
      this.source.setOrientation({ rotation: cam.rotation, mirror: cam.mirror });
      await this._waitFrames(2);
      if (cam.locked) await this.source.lock(true);
    } catch (e) { this.toast(`Camera: ${e.message}`, 'error'); }
    this.set({ corners: before.corners });
    this._camChanged();
  }
  async _storeSnapshot(img) {
    this.snapshot = img;
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    this.snapshotBitmap = c;
    this.snapshotBlob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
  }

  // ---------- holds: detection ----------
  get pxPerCm() { return this.wallDims.pxPerCm; }
  /**
   * Fresh detection run on the current picture. Deletions and the old analysis are discarded; holds the user edited or
   * added survive (a new picture has already cleared them in _afterSource, unless the mount is fixed).
   */
  async runDetect() {
    if (this.s.detect.busy) return;
    this._invalidateAnalysis();
    const run = this._runId;
    const alive = () => run === this._runId;
    this.set({ detect: { ...this.s.detect, busy: true, hasAnalysis: false, message: 'Capturing wall…' } });
    try {
      for (const h of this.holds) delete h.cand; // candidate numbers belong to one analysis only
      if (this.board?.connected && this.board.lit.size) await this.board.allOff();
      const t0 = performance.now();
      const img = await this._captureForDetection(alive);
      if (!alive()) return;
      const tCapture = performance.now() - t0;
      this.set({ detect: { ...this.s.detect, message: 'Detecting holds…' } });
      await sleep(30);
      await this._storeSnapshot(img);
      const res = await this._analyze(img);
      if (!alive()) return;
      this.analysis = res.analysis; this.seg = res.seg;
      this.timings = { captureMs: Math.round(tCapture), analyzeMs: res.analyzeMs, segmentMs: res.segmentMs, worker: res.worker };
      this.snapKey = this._geoKey();
      this.set({ detect: { ...this.s.detect, message: 'Checking for people in view…' } });
      const people = await this._findPeople();
      if (!alive()) return;
      this.history = []; this.future = [];
      this.set({ detect: { ...this.s.detect, hasAnalysis: true, effMin: +this.seg.minDiaEff.toFixed(1) } });
      this._applyDetection(true);
      this.commit();
      const n = this.holds.filter((h) => !h.ghost).length;
      this.log('detect', { holds: n, candidates: this.seg.candidates.length, otsu: this.seg.otsu, medianDiaCm: +this.seg.medianDia.toFixed(1), people, ...this.timings, params: { sensitivity: this.s.detect.sensitivity, contrast: this.s.detect.contrast } });
      this.set({ detect: { ...this.s.detect, busy: false, message: n ? `${n} holds found${people ? ` (ignored ${people} ${people > 1 ? 'people' : 'person'} in view)` : ''}` : 'No holds found. Check the corners and the wall size.' } });
    } catch (e) {
      this.set({ detect: { ...this.s.detect, busy: false, message: e.message } }); this.toast(e.message, 'error');
    }
  }
  /**
   * Analysis + segmentation of a wall photo. Runs in a worker so the page stays responsive (seconds on a phone);
   * falls back to the main thread when workers are unavailable or fail.
   */
  async _analyze(img) {
    const pxPerCm = this.pxPerCm;
    const inline = () => { const t1 = performance.now(), analysis = analyzeWall(img), t2 = performance.now(), seg = segmentHolds(analysis, pxPerCm); return { analysis, seg, analyzeMs: Math.round(t2 - t1), segmentMs: Math.round(performance.now() - t2), worker: false }; };
    if (typeof Worker === 'undefined' || this._noWorker) return inline();
    try {
      this._detWorker ??= new Worker(new URL('../cv/detectWorker.js', import.meta.url), { type: 'module' });
      const id = (this._detId = (this._detId || 0) + 1);
      const out = await new Promise((resolve, reject) => {
        const w = this._detWorker;
        const done = () => { w.removeEventListener('message', onMsg); w.removeEventListener('error', onErr); };
        const onMsg = (e) => { if (e.data?.id !== id) return; done(); e.data.error ? reject(new Error(e.data.error)) : resolve(e.data); };
        const onErr = (e) => { done(); reject(new Error(e.message || 'worker failed')); };
        w.addEventListener('message', onMsg); w.addEventListener('error', onErr);
        w.postMessage({ id, img, pxPerCm });
      });
      return { analysis: out.analysis, seg: out.seg, analyzeMs: out.analyzeMs, segmentMs: out.segmentMs, worker: true };
    } catch (e) {
      this.log('detect', `worker unavailable, detecting on the main thread: ${e.message}`);
      this._noWorker = true; this._detWorker?.terminate(); this._detWorker = null;
      return inline();
    }
  }
  /** Overlap of a polygon with an existing hold, relative to the smaller one (0..1). */
  _overlap(poly, area, h) { if (!h.poly) return 0; const inter = intersectionArea(h.poly, poly); return inter / Math.max(1, Math.min(area, h.area || Infinity)); }
  /**
   * Apply the slider values to the stored candidates (instant, never re-segments). Edited/added holds are kept;
   * auto holds keep their id when they stay; holds the user deleted stay deleted until the next Detect.
   */
  _applyDetection(fromRun = false) {
    if (!this.seg || (this.s.detect.busy && !fromRun)) return false; // sliders wait while a detection run is in progress
    const d = this.s.detect, px = this.pxPerCm;
    const cands = filterHolds(this.seg, { sensitivity: d.sensitivity, contrast: d.contrast, minDiaCm: d.minDia, maxDiaCm: d.maxDia, ...(d.showUncertain ? { minConfidence: 0 } : {}) });
    const keep = this.holds.filter((h) => h.source === 'manual');
    const prevId = new Map(this.holds.filter((h) => h.source === 'auto' && h.cand != null).map((h) => [h.cand, h.id]));
    const taken = new Set(keep.map((h) => h.cand).filter((v) => v != null));
    const out = keep.slice();
    for (const c of cands) {
      if (this.deleted.has(c.idx) || taken.has(c.idx)) continue;
      if (keep.some((k) => this._overlap(c.poly, c.area, k) > 0.25)) continue; // already covered by an edited / added hold
      if (this._inPeople(c.cx, c.cy, px)) continue;                            // a person stood there while the wall was captured
      const { idx, ...rest } = c;
      out.push({ ...rest, poly: c.poly.map((p) => [p[0], p[1]]), id: prevId.get(idx) ?? this.nextId++, cand: idx, source: 'auto' });
    }
    resolveOverlaps(out.filter((h) => h.source === 'auto')); // touching holds: cut along the line between them
    this.holds = out;
    this._rebind(); this._renumber();
    this.saveSoon();
    return true;
  }
  _inPeople(x, y, px) {
    const r = 11 * px;
    for (const [ax, ay, bx, by] of this.peopleSegs || []) {
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy, t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
      if (Math.hypot(x - (ax + t * dx), y - (ay + t * dy)) < r) return true;
    }
    return false;
  }
  /** Finds people in the captured frame (skeleton segments in wall px) so they are not mistaken for holds. Best effort. */
  async _findPeople() {
    this.peopleSegs = [];
    if (this.s.demo || !this.source.active || this.source.kind === 'none') return 0;
    try {
      if (!this.engine || this.engine instanceof DemoPose) this.engine = new PoseEngine();
      await this.engine.load(this.engine.variant || 'full');
      await this.engine.ensureProbe(); for (let i = 0; i < 40 && !this.engine.probe; i++) await sleep(100);
      if (!this.engine.probe) return 0;
      const { width: W, height: H } = this.source, c = this.s.corners, xs = c.map((p) => p[0]), ys = c.map((p) => p[1]);
      const roi = { x: Math.max(0, Math.min(...xs) - 20), y: Math.max(0, Math.min(...ys) - 20), w: 0, h: 0 };
      roi.w = Math.min(W, Math.max(...xs) + 20) - roi.x; roi.h = Math.min(H, Math.max(...ys) + 20) - roi.y;
      let best = [], bq = -1;
      for (const rot of [0, 90, -90]) { // keep the rotation that sees the most body
        const found = this.engine.detect(this.source.canvas, performance.now(), roi, rot, true).filter((p) => p.lm.filter((q) => q.v > 0.4).length >= 16); // real bodies only, not ghost detections
        const q = found.reduce((s, p) => s + p.lm.filter((l) => l.v > 0.4).length, 0);
        if (q > bq) { bq = q; best = found; }
      }
      const cen = (p) => { const v = p.lm.filter((q) => q.v > 0.4); return [v.reduce((s, q) => s + q.x, 0) / v.length, v.reduce((s, q) => s + q.y, 0) / v.length]; };
      best = best.filter((p, i) => best.findIndex((o) => Math.hypot(cen(o)[0] - cen(p)[0], cen(o)[1] - cen(p)[1]) < 0.12) === i); // same person detected twice
      for (const p of best) {
        const P = p.lm.map((l) => (l.v > 0.2 ? this.imgToWall(l.x * W, l.y * H) : null));
        for (const [a, b] of SKELETON) if (P[a] && P[b]) this.peopleSegs.push([...P[a], ...P[b]]);
        if (P[0]) this.peopleSegs.push([...P[0], ...P[0]]);
      }
      return best.length;
    } catch (e) { console.warn('people mask unavailable', e); return 0; }
  }
  /** Slider moved: apply instantly to the stored candidates; one undo entry per gesture. */
  setDetectParam(patch) {
    this.set({ detect: { ...this.s.detect, ...patch } });
    if (!this.seg) return;
    clearTimeout(this._detectTimer); clearTimeout(this._commitTimer);
    this._detectTimer = setTimeout(() => { if (this._applyDetection()) this._commitTimer = setTimeout(() => this.commit(), 450); }, 90);
  }

  // ---------- holds: editing ----------
  _renumber() {
    const mode = this.s.numbering === 'led' && !this.s.board.leds.length ? 'rows' : this.s.numbering;
    this.holds = numberHolds(this.holds, mode, this.s.numberStart);
    this.set({ holds: this.holds });
  }
  setUi(p) { this.set({ ui: { ...this.s.ui, ...p } }); }
  setNumberStart(n) { this.set({ numberStart: n ? 1 : 0 }); this._renumber(); this.saveSoon(); }
  setNumbering(mode) { this.set({ numbering: mode }); this._renumber(); this.saveSoon(); }
  _snap() { const { sensitivity, contrast, minDia, maxDia, showUncertain } = this.s.detect; return { holds: clone(this.holds), ignoredLeds: [...this.ignoredLeds], nextId: this.nextId, leds: clone(this.s.board.leds), deleted: [...this.deleted], detect: { sensitivity, contrast, minDia, maxDia, showUncertain } }; }
  _restore(s) {
    this.holds = clone(s.holds); this.ignoredLeds = [...s.ignoredLeds]; this.nextId = s.nextId; this.deleted = new Set(s.deleted || []);
    if (s.detect) this.set({ detect: { ...this.s.detect, ...s.detect } });
    this.set({ board: { ...this.s.board, leds: clone(s.leds || []) } }); this.board?.setKnownPositions((s.leds || []).map((l) => l.pos));
    this._renumber();
  }
  /** Call after a finished edit (not during drags). */
  commit() {
    this.history.push(this._snap()); if (this.history.length > 100) this.history.shift();
    this.future = [];
    this.set({ canUndo: this.history.length > 1, canRedo: false }); this.saveSoon();
  }
  undo() { if (this.history.length < 2) return; this.future.push(this.history.pop()); this._restore(this.history.at(-1)); this.set({ canUndo: this.history.length > 1, canRedo: true, selected: null }); this.saveSoon(); }
  redo() { const s = this.future.pop(); if (!s) return; this.history.push(s); this._restore(s); this.set({ canUndo: true, canRedo: this.future.length > 0, selected: null }); this.saveSoon(); }
  setTool(tool) { this.set({ tool, selected: tool === 'select' ? this.s.selected : null }); }
  select(id) { this.set({ selected: id }); }
  hitTest(x, y) {
    const tol = 0.8 * this.pxPerCm;
    let best = null, ba = Infinity;
    for (const h of this.holds) {
      if (polygonDistance(h.poly, x, y) <= (pointInPolygon(h.poly, x, y) ? 0 : tol)) { const a = polygonArea(h.poly); if (a < ba) { ba = a; best = h; } }
    }
    return best;
  }
  /** True when a polygon covers a clear part (>20 %) of an existing real hold. */
  _coversHold(poly, area) { return this.holds.some((h) => !h.ghost && this._overlap(poly, area, h) > 0.2); }
  addAt(x, y) {
    let f = this.analysis ? fitHoldAt(this.analysis, x, y, this.pxPerCm) : null;
    let note = '';
    if (!f) { const r = 2.5 * this.pxPerCm; f = { cx: x, cy: y, poly: ellipsePolygon(x, y, r, r, 8), area: Math.PI * r * r, solidity: 1, diaCm: 5 }; note = 'No clear hold edge found: placed a default shape. Drag its corners to fit.'; }
    if (this.holds.some((h) => !h.ghost && pointInPolygon(h.poly, f.cx, f.cy)) || this._coversHold(f.poly, f.area)) { this.toast('There is already a hold here.'); return null; }
    const h = { id: this.nextId++, ...f, source: 'manual' };
    this.holds.push(h); this._rebind(); this._renumber(); this.commit();
    this.set({ selected: h.id });
    if (note) this.toast(note);
    return h;
  }
  /** Search an area more eagerly: take every stored candidate in it that is not covered yet. */
  addInRegion(r) {
    if (!this.seg) { this.toast('Run hold detection first.'); return 0; }
    const d = this.s.detect;
    const found = filterHolds(this.seg, { sensitivity: 1.4, contrast: 0, minConfidence: 0, minDiaCm: Math.max(1.5, (d.minDia || this.seg.minDiaEff) * 0.7), maxDiaCm: d.maxDia, region: r });
    let n = 0;
    for (const c of found) {
      if (this._coversHold(c.poly, c.area)) continue;
      const { idx, ...rest } = c;
      this.deleted.delete(idx);
      this.holds.push({ ...rest, poly: c.poly.map((p) => [p[0], p[1]]), id: this.nextId++, cand: idx, source: 'manual' }); n++;
    }
    if (n) { this._rebind(); this._renumber(); this.commit(); this.toast(`Added ${n} hold${n > 1 ? 's' : ''}.`); } else this.toast('Nothing new found in that area. Click a hold to add it directly.');
    return n;
  }
  removeIds(ids) {
    const set = new Set(ids);
    for (const h of this.holds) {
      if (!set.has(h.id)) continue;
      if (h.ghost && h.led != null) this.ignoredLeds.push(h.led);
      else if (h.cand != null) this.deleted.add(h.cand); // stays deleted while the sliders move; a new Detect starts fresh
    }
    this.holds = this.holds.filter((h) => !set.has(h.id));
    this._rebind(); this._renumber(); this.commit();
    if (set.has(this.s.selected)) this.set({ selected: null });
  }
  removeInRegion(r) { const ids = this.holds.filter((h) => h.cx >= r.x0 && h.cx <= r.x1 && h.cy >= r.y0 && h.cy <= r.y1).map((h) => h.id); if (ids.length) { this.removeIds(ids); this.toast(`Removed ${ids.length}.`); } }
  /** Live edit (drag). Call commit() when the drag ends. */
  editHold(id, fn) {
    const h = this.holds.find((x) => x.id === id);
    if (!h) return;
    fn(h);
    const [cx, cy] = polygonCentroid(h.poly); h.cx = cx; h.cy = cy; h.area = polygonArea(h.poly); h.source = 'manual'; h.ghost = false;
  }
  scaleHold(id, k) {
    this.editHold(id, (h) => { const { cx, cy } = h; h.poly = h.poly.map(([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]); });
    this.commit(); this._renumber();
  }
  setHoldGhost(id, ghost) { const h = this.holds.find((x) => x.id === id); if (h) { h.ghost = ghost; if (!ghost) h.source = 'manual'; this._renumber(); this.commit(); } }
  /** Remove every hold. Candidates stay deleted until the next Detect, so the sliders cannot bring them back. */
  clearHolds() {
    this.holds = []; this.ignoredLeds = [];
    if (this.seg) this.deleted = new Set(this.seg.candidates.map((c) => c.idx));
    this.set({ selected: null }); this._renumber(); this.commit();
  }
  /** Drop manual edits and deletions and show the automatic result of the current sliders again. */
  resetToAuto() {
    if (!this.seg) { this.toast('Run hold detection first.'); return; }
    this.holds = this.holds.filter((h) => h.source !== 'manual'); this.deleted = new Set(); this.ignoredLeds = [];
    this.set({ selected: null }); this._applyDetection(); this.commit();
  }
  setFixedCamera(on) { this.set({ fixedCamera: !!on }); this.saveSoon(); }
  endEdit() { this._rebind(); this._renumber(); this.commit(); }

  /** One line per minute while live: enough to see heat, battery and Bluetooth drift over a 30-45 min session. */
  _logEndurance(now, fps) {
    this._enduranceAt = now;
    this._liveSince ??= now;
    const st = (k) => { const v = this.meter.stats(k); return v ? [v.median, v.p95] : null; };
    this.log('endurance', {
      min: Math.round((now - this._liveSince) / 60000), fps, poseMs: st('pose'), ledMs: st('led'), ledWriteMs: st('ledWrite'), ledFrameMs: st('ledFrame'),
      battery: this.s.health.battery, charging: this.s.health.charging, throttled: this.s.health.throttled, game: this.game?.id ?? null,
      ble: this.board ? { state: this.board.state, ...this.board.diag } : null,
    });
  }

  // ---------- board ----------
  _wireBoard() {
    this.board.addEventListener('status', (e) => {
      const { nick, choices } = resolveNickname(e.detail.id, e.detail.name);
      this.log('board', { state: e.detail.state, name: e.detail.name, nick: nick || null, choices: choices.length || undefined, detail: e.detail.detail });
      this.set({ board: { ...this.s.board, state: e.detail.state, name: e.detail.name, id: e.detail.id ?? null, nick, choices } });
      if (e.detail.state === 'connected') this._applyStoredLink();
      if (e.detail.state === 'disconnected' && this.tracking && !this._reconnecting && !this._manualDisc) this._autoReconnect();
      if (e.detail.state === 'disconnected' && this.game && !this._manualDisc) this.sound.play('alarm'); // the wall went dark: only the phone can say so
    });
    this.kilterSink = new KilterSink(this.board, (e) => this.toast(`Board: ${e.message}`, 'error'), (t) => { this.meter.add('led', t.total); this.meter.add('ledWrite', t.write); });
    this.kilterSink.enabled = this.s.live.lightBoard;
    this.board.setKnownPositions(this.s.board.leds.map((l) => l.pos));
  }
  /** Connect; with `device` (from getDevices) without Chrome's picker. */
  async connectBoard(device = null) {
    this._manualDisc = false;
    if (!this.board || this.s.demo) { this.board = new AuroraBoard(new BleTransport()); this._wireBoard(); }
    try { await this.board.connect(device); this.toast(`Connected to ${this._boardLabel()}`, 'ok'); return true; }
    catch (e) {
      const msg = e?.message || String(e);
      if (e?.name === 'NotFoundError' && /cancel/i.test(msg)) return; // the user closed the picker
      // Chrome also reports "picker not shown" (adapter off, permission blocked) as NotFoundError: say so instead of failing silently
      const hint = /adapter/i.test(msg) ? 'The computer reports no usable Bluetooth: switch Bluetooth on (and flight mode off) in Windows, then restart Chrome. Test at chrome://bluetooth-internals.' : 'Check that Bluetooth is not blocked for this site (lock icon in the address bar, Site settings).';
      this.toast(e?.name === 'NotFoundError' ? `${msg} ${hint}` : msg, 'error');
      return false;
    }
  }
  /** Saved boards (own names) for the quick list; `direct` = Chrome can connect them without its picker. */
  refreshSavedBoards() { this.set({ board: { ...this.s.board, saved: listNicknames(), direct: BleTransport.canSkipPicker() } }); }
  /**
   * Connect a saved board by tapping its name. Without the picker when Chrome offers getDevices() and still has the
   * permission; otherwise Chrome's picker opens (the advertised name to look for is shown) and the result is checked.
   */
  async connectSaved(id) {
    const want = this.s.board.saved.find((b) => b.id === id);
    if (!want) return;
    if (this.board?.connected) {
      if (this.board.t.id === id) { this.toast(`${want.nick} is already connected.`); return; }
      await this.disconnectBoard();
    }
    this.log('board', { connectSaved: want.nick, direct: BleTransport.canSkipPicker() });
    if (BleTransport.canSkipPicker()) {
      let dev = null;
      try { dev = (await BleTransport.knownDevices()).find((d) => d.id === id) || null; } catch { /* fall back to the picker */ }
      if (dev) {
        if (!(await this.connectBoard(dev))) this.toast(`Could not reach ${want.nick}. Is it switched on and in range, and is no one else connected to it?`, 'error');
        return;
      }
      this.toast(`Chrome no longer remembers ${want.nick}. Pick "${want.name}" in the list once.`);
    } else this.toast(`Pick "${want.name}" in the list.`);
    if (!(await this.connectBoard())) return;
    const got = this.board.t.id;
    if (got !== id && this.s.board.nick && this.s.board.nick !== want.nick) this.toast(`That is ${this.s.board.nick}, not ${want.nick}.`, 'error');
  }
  /** "This is board X": the connected board (unknown id) takes over the saved name of X. */
  claimBoard(fromId) {
    const id = this.board?.t?.id;
    if (!id) return;
    const nick = moveNickname(fromId, id);
    try { const old = localStorage.getItem(`bv.link:id:${fromId}`); if (old && !localStorage.getItem(`bv.link:id:${id}`)) localStorage.setItem(`bv.link:id:${id}`, old); localStorage.removeItem(`bv.link:id:${fromId}`); } catch { /* ignore */ }
    this.set({ board: { ...this.s.board, nick, choices: [] } });
    this._applyStoredLink(); this.refreshSavedBoards();
    this.log('board', { claimed: nick });
  }
  forgetSavedBoard(id) {
    forgetNickname(id);
    try { localStorage.removeItem(`bv.link:id:${id}`); } catch { /* ignore */ }
    if (this.board?.t?.id === id) this.set({ board: { ...this.s.board, nick: '' } });
    this.refreshSavedBoards();
  }
  async disconnectBoard() { this._manualDisc = true; try { await this.board?.disconnect(); } catch (e) { this.toast(e.message, 'error'); } }
  async _autoReconnect() {
    this._reconnecting = true;
    for (let i = 0; i < 6 && this.s.live.running; i++) { await sleep(1500 * (i + 1)); try { await this.board.reconnect(); this._reconnecting = false; this.toast('Board reconnected.', 'ok'); return; } catch { /* retry */ } }
    this._reconnecting = false; this.toast('Board connection lost. Reconnect it in the Board step.', 'error');
  }
  _boardLabel() { return boardLabel(this.s.board.nick, this.board?.t?.name); }
  /** Own name for the connected board, remembered per device id (empty = forget it). */
  renameBoard(nick) {
    const id = this.board?.t?.id;
    if (!id) { this.toast('Connect the board first.', 'error'); return; }
    const clean = setNickname(id, nick, this.board.t.name);
    this.set({ board: { ...this.s.board, nick: clean, choices: clean ? [] : this.s.board.choices } });
    this.refreshSavedBoards();
    this.log('board', { nick: clean || null });
  }
  /** Blink the connected board (corners when LEDs are mapped, otherwise spread over the wall) to see which one it is. */
  async identifyBoard() {
    if (!this.board?.connected) { this.toast('Connect the board first.', 'error'); return; }
    if (this.s.board.identifying) return;
    const pos = identifyPositions(this.s.board.leds, this.s.board.ledCount);
    this.set({ board: { ...this.s.board, identifying: true } });
    this.log('board', { identify: pos.length });
    try { await this.board.identify(pos); }
    catch (e) { this.toast(`Board: ${e.message}`, 'error'); }
    finally { this.set({ board: { ...this.s.board, identifying: false } }); }
  }
  setLedCount(n) { this.set({ board: { ...this.s.board, ledCount: Math.max(16, Math.min(4096, n | 0)) } }); this.saveSoon(); }

  async _captureSignal(dark, n = 3, mode = 'luma') {
    const f = await this.captureWall(n);
    return ledSignal(f, dark, f.width, f.height, { mode, pxPerCm: this.wallDims.pxPerCm });
  }

  /** Only one board job (scan / auto-align) at a time; the camera lock taken for it is released afterwards. */
  async _exclusive(fn) {
    if (this._busyBoard || this.s.board.scan.running || this.s.board.align.running || this.s.board.linkTest.running || this.s.board.speed.running) { this.toast('Another board operation is still running.'); return; }
    this._busyBoard = true;
    const wasLocked = this.s.cam.locked;
    try { await fn(); } finally { this._busyBoard = false; if (!wasLocked && this.s.cam.locked) await this.lockCamera(false); }
  }
  /** mode 'missing': keep every LED found so far and only look for the rest; 'fresh': start from scratch. */
  scanLeds(mode = 'fresh') { return this._exclusive(() => this._scanLeds(mode)); }
  testBoardLink() { return this._exclusive(() => this._testBoardLink()); }
  measureWallSpeed() { return this._exclusive(() => this._measureWallSpeed()); }

  // ---------- Bluetooth link (one-time test per board, settings kept per board name) ----------
  // Keyed by device id: two controllers can advertise the same name. Older results (by name) are still read once.
  _linkKey() { const id = this.board?.t?.id; return id ? `bv.link:id:${id}` : this._linkNameKey(); }
  _linkNameKey() { return `bv.link:${this.board?.t?.name || 'Board'}`; }
  _applyStoredLink() {
    let link = null;
    try { link = JSON.parse(localStorage.getItem(this._linkKey()) || localStorage.getItem(this._linkNameKey()) || 'null'); } catch { /* ignore */ }
    this.board.configure(link ? normalizeLink(link) : SAFE_LINK);
    if (this.s.demo) this.board.delay = 0;
    this.set({ board: { ...this.s.board, link } });
    this.log('board', { link: link ? normalizeLink(link) : 'safe (not tested)' });
  }
  resetBoardLink() {
    try { localStorage.removeItem(this._linkKey()); localStorage.removeItem(this._linkNameKey()); } catch { /* ignore */ }
    this.board?.configure(SAFE_LINK);
    this.set({ board: { ...this.s.board, link: null, linkTest: { running: false, progress: 0, message: '', result: null } } });
    this.toast('Back to the safe Bluetooth settings.', 'ok');
  }
  cancelLinkTest() { this._abortLink = true; }
  /**
   * Find the fastest settings this board handles (board/linktest.js), checked on camera. Needs the LED scan, a still
   * camera and a free wall. The result is stored per board name, so it runs once per board.
   */
  async _testBoardLink() {
    const lt = (p) => this.set({ board: { ...this.s.board, linkTest: { ...this.s.board.linkTest, ...p } } });
    if (!this.board?.connected) { this.toast('Connect the board first.', 'error'); return; }
    if (!this.Himg2wall) { this.toast('Mark the wall corners first.', 'error'); return; }
    const mapped = this.holds.filter((h) => !h.ghost && h.led != null && h.poly?.length);
    const { RW, RH, pxPerCm } = this.wallDims;
    const pick = pickTestHolds(mapped, 18 * pxPerCm, 120).map((i) => mapped[i]);
    if (pick.length < MIN_TEST_LEDS) { this.toast('Scan the LEDs first: the link test needs holds with a known LED.', 'error'); return; }
    this._abortLink = false;
    lt({ running: true, progress: 0, message: 'Preparing…', result: null });
    this.log('link', { start: true, testLeds: pick.length, board: this.board.t.name });
    const before = { ...this.board.link };
    try {
      if (this.s.cam.kind === 'camera') await this.lockCamera(true);
      const labels = holdRegions(pick, RW, RH, Math.round(DEFAULT_RING_CM * pxPerCm));
      await this.board.allOff(); await sleep(500);
      const dark = await this.captureWall(4);
      const result = await runLinkTest({
        board: this.board, leds: pick.map((h) => h.led),
        settle: () => sleep(400),
        observe: async () => Array.from(regionMeans(labels, pick.length, await this._captureSignal(dark, 2))),
        progress: (message, progress) => lt({ running: true, message, progress }),
        cancelled: () => this._abortLink,
      });
      const link = { ...normalizeLink(result), msPerFrame: result.msPerFrame, testedAt: new Date().toISOString(), board: this.board.t.name, nick: this.s.board.nick || undefined };
      try { localStorage.setItem(this._linkKey(), JSON.stringify(link)); } catch { /* private mode: still used for this session */ }
      if (this.s.demo) this.board.delay = 0;
      this.set({ board: { ...this.s.board, link } });
      lt({ running: false, progress: 1, message: 'Done', result });
      this.log('link', { done: true, ...result });
    } catch (e) {
      this.board.configure(before);
      try { await this.board.allOff(); } catch { /* ignore */ }
      this.log('link', { failed: e.message });
      lt({ running: false, message: e.message });
      if (e.message !== 'Link test cancelled') this.toast(e.message, 'error');
    }
  }
  /** Frames per second to the board with the current settings, plus (with a camera) how long until an LED is seen. */
  async _measureWallSpeed() {
    const sp = (p) => this.set({ board: { ...this.s.board, speed: { ...this.s.board.speed, ...p } } });
    if (!this.board?.connected) { this.toast('Connect the board first.', 'error'); return; }
    const positions = this.s.board.leds.length >= 4 ? this.s.board.leds.map((l) => l.pos) : Array.from({ length: 200 }, (_, i) => i);
    sp({ running: true, message: 'Sending frames…', result: null });
    try {
      const result = await runSpeedTest(this.board, positions, { progress: (message) => sp({ message }) });
      result.stats = this.board.diag;
      if (this.Himg2wall && (this.source.kind === 'camera' || this.s.demo)) {
        sp({ message: 'Timing an LED on camera…' });
        result.seen = await this._seenLatency().catch((e) => ({ error: e.message }));
      }
      sp({ running: false, message: '', result });
      this.log('speed', result);
    } catch (e) {
      sp({ running: false, message: e.message });
      this.log('speed', { failed: e.message });
      this.toast(e.message, 'error');
    }
  }
  /** Brightness of a small patch of the camera image around a wall point (cheap: no rectification). */
  _patch(ix, iy, r = 4) {
    const src = this.source, x0 = Math.max(0, Math.round(ix - r)), y0 = Math.max(0, Math.round(iy - r)), w = Math.min(src.width - x0, 2 * r + 1), h = Math.min(src.height - y0, 2 * r + 1);
    if (w <= 0 || h <= 0) return 0;
    const d = src.ctx.getImageData(x0, y0, w, h).data; let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
    return sum / (d.length / 4) / 3;
  }
  /**
   * ms from sending one LED until the camera sees it (Bluetooth + board + camera delay), 5 tries on the best visible
   * mapped hold. The camera part is roughly what the pose model also waits for, so this is the delay a climber feels.
   */
  async _seenLatency() {
    const holds = this.holds.filter((h) => !h.ghost && h.led != null);
    if (!holds.length || !this.Himg2wall) throw new Error('needs mapped LEDs');
    const Hi = invert3(this.Himg2wall), { RW, RH } = this.wallDims;
    const h = holds.slice().sort((a, b) => Math.hypot(a.cx - RW / 2, a.cy - RH / 2) - Math.hypot(b.cx - RW / 2, b.cy - RH / 2))[0];
    // the ring of light sits around the hold: sample the brightest of a few points on its outline
    const pts = (h.poly || [[h.cx, h.cy]]).filter((_, i, a) => i % Math.max(1, Math.floor(a.length / 8)) === 0).map(([x, y]) => applyH(Hi, x, y));
    const read = () => pts.map(([x, y]) => this._patch(x, y));
    const frame = async () => { const id = this.source.frameId; for (let i = 0; i < 200 && this.source.frameId === id; i++) await new Promise((r) => requestAnimationFrame(r)); };
    const avg = async () => { const acc = pts.map(() => 0); for (let k = 0; k < 3; k++) { await frame(); read().forEach((v, i) => { acc[i] += v / 3; }); } return acc; };
    await this.board.allOff(); await sleep(600); const off = await avg();
    await this.board.setLeds([{ pos: h.led, r: 0, g: 255, b: 0 }]); await sleep(600); const on = await avg();
    const best = on.map((v, i) => v - off[i]).reduce((b, v, i, a) => (v > a[b] ? i : b), 0);
    if (on[best] - off[best] < 8) { await this.board.allOff(); throw new Error('the LED is not visible on camera'); }
    const thr = off[best] + (on[best] - off[best]) / 2, ms = [];
    for (let k = 0; k < 5; k++) {
      await this.board.allOff(); await sleep(500);
      const t0 = performance.now();
      const send = this.board.setLeds([{ pos: h.led, r: 0, g: 255, b: 0 }]);
      let t = null;
      while (performance.now() - t0 < 2000) { await frame(); if (read()[best] > thr) { t = performance.now() - t0; break; } }
      await send;
      if (t != null) ms.push(Math.round(t));
    }
    await this.board.allOff();
    if (!ms.length) throw new Error('the LED was never seen within 2 s');
    ms.sort((a, b) => a - b);
    return { medianMs: ms[Math.floor(ms.length / 2)], minMs: ms[0], maxMs: ms.at(-1), tries: ms.length, cameraFps: this.source.fps };
  }
  autoAlign() { return this._exclusive(() => this._autoAlign()); }

  /**
   * Find which LED belongs to which hold. The light is a ring around the whole hold, so brightness is measured per hold
   * (cv/ledmap.js). Phases: sparse row/column patterns (never more than ~sqrt(N) LEDs on at once) -> decode per hold
   * -> targeted probing of holds/positions that stayed open -> every new LED is confirmed individually.
   * mode 'missing' keeps the LEDs found before (their holds act as anchors) and lights only the positions still unknown,
   * so several short passes add up; 'fresh' forgets the old result first.
   */
  async _scanLeds(mode = 'fresh') {
    const sc = (p) => this.set({ board: { ...this.s.board, scan: { ...this.s.board.scan, ...p } } });
    if (!this.board?.connected) { this.toast('Connect the board first.', 'error'); return; }
    if (!this.Himg2wall) { this.toast('Mark the wall corners first.', 'error'); return; }
    const holds = this.holds.filter((h) => !h.ghost);
    if (holds.length < 8) { this.toast('Detect the holds first (Holds step): the LED scan assigns LEDs to detected holds.', 'error'); return; }
    const incremental = mode === 'missing' && this.s.board.leds.length > 0;
    const keepLeds = incremental ? this.s.board.leds.slice() : [];
    const knownPos = new Set(keepLeds.map((l) => l.pos));
    const known = new Map();                                       // holdIndex -> pos of holds mapped before
    if (incremental) holds.forEach((h, k) => { if (h.led != null && knownPos.has(h.led)) known.set(k, h.led); });
    this._abortScan = false;
    const N = this.s.board.ledCount, layout = incremental ? restrictLayout(scanLayout(N), knownPos) : scanLayout(N), F = layout.frames.length, GREEN = { r: 0, g: 255, b: 0 };
    const { RW, RH, pxPerCm } = this.wallDims;
    let done = 0, total = F + 6;                                   // refined once the later phases are planned
    const step = async (msg) => { if (this._abortScan) throw new Error('Scan cancelled'); sc({ running: true, progress: Math.min(0.98, done / total), message: msg }); };
    const capture = async (positions) => {                         // light these LEDs, wait, take the signal
      await this.board.setLeds(positions.map((pos) => ({ pos, ...GREEN }))); await sleep(380);
      return this._captureSignal(dark, 3, 'green');
    };
    let dark = null;
    sc({ running: true, progress: 0, message: 'Preparing…', result: null, verify: null });
    this.log('scan', { start: true, mode: incremental ? 'missing' : 'fresh', range: N, patterns: F, holds: holds.length, known: known.size, keptLeds: keepLeds.length });
    try {
      if (this.s.cam.kind === 'camera') await this.lockCamera(true);
      await step('Lights off, taking reference…');
      await this.board.allOff(); await sleep(500);
      dark = await this.captureWall(4);
      done++;

      // 1. sparse patterns (incremental: only the positions still unknown; an empty frame needs no capture)
      const signals = [];
      for (let k = 0; k < F; k++) {
        const f = layout.frames[k];
        await step(`Pattern ${k + 1} of ${F} (${f.positions.length} LEDs on)…`);
        signals.push(f.positions.length ? await capture(f.positions) : new Uint8Array(RW * RH)); done++;
      }
      await this.board.allOff();

      // 2. decode per hold (after correcting a camera shift since the holds were detected; an incremental pass lights
      // too few LEDs for a reliable estimate and the holds were placed by the previous pass already)
      await step('Decoding…');
      const shift = incremental ? { dx: 0, dy: 0, gain: 1 } : estimateShift(holds, spotImage(layout, signals), RW, RH, { pxPerCm });
      if (shift.dx || shift.dy) {
        for (const h of this.holds) { h.poly = h.poly.map(([x, y]) => [x + shift.dx, y + shift.dy]); h.cx += shift.dx; h.cy += shift.dy; }
        this.log('scan', { shiftedHoldsPx: [shift.dx, shift.dy], gain: shift.gain });
      }
      const labels = holdRegions(holds, RW, RH, Math.round(DEFAULT_RING_CM * pxPerCm), { innerPx: Math.round(DEFAULT_INNER_CM * pxPerCm) });
      const means = (sig) => regionMeans(labels, holds.length, sig);
      const patMeans = signals.map(means);
      for (const m of patMeans) for (const k of known.keys()) m[k] = 0;    // their LEDs stay off: never decode them again
      const open0 = holds.map((_, k) => k).filter((k) => !known.has(k)), vals = [];
      for (const m of patMeans) for (const k of open0) vals.push(m[k]);
      const dec = decodeHolds(patMeans, layout, { noiseFloor: noiseFloorOf(vals) });
      const assigned = new Map(known), conf = new Map(), fresh = new Set();   // holdIndex -> pos / confidence; fresh = found in this pass
      dec.holds.forEach((d, k) => { if (d.pos !== null && !known.has(k) && !knownPos.has(d.pos)) { assigned.set(k, d.pos); conf.set(k, d.conf); fresh.add(k); } });
      const orphans = orphanSpots(labels, signals, layout, RW, RH, pxPerCm, { decoded: dec.holds }).filter((o) => !knownPos.has(o.pos));
      const drop = (k) => { if (!fresh.has(k)) return; assigned.delete(k); conf.delete(k); fresh.delete(k); };
      for (const o of orphans) if (o.supersedes != null) drop(o.supersedes);   // that hold only caught a neighbour's glow
      const suspects = pathCheck(assigned, holds).filter((x) => fresh.has(x.holdIndex));
      for (const x of suspects) drop(x.holdIndex);                              // implausible neighbours: re-tested below
      const afterScan = fresh.size;
      const onLevels = [...fresh].map((k) => dec.holds[k].top).sort((a, b) => a - b);
      this.log('scan', { decoded: afterScan, ofOpenHolds: open0.length, orphans: orphans.length, suspects: suspects.length, noiseFloor: +dec.noiseFloor.toFixed(1), medianOn: onLevels.length ? Math.round(onLevels[onLevels.length >> 1]) : null, reasons: open0.reduce((m, k) => { for (const r of dec.holds[k].reasons || []) m[r] = (m[r] || 0) + 1; return m; }, {}) });

      // 3. targeted probing of holds without an LED and positions without a hold (up to two rounds)
      let probed = 0;
      for (let round = 0; round < 2; round++) {
        const used = new Set([...assigned.values(), ...orphans.map((o) => o.pos), ...knownPos]);
        const missing = []; for (let p = 0; p < N; p++) if (!used.has(p)) missing.push(p);
        const open = holds.map((_, k) => k).filter((k) => !assigned.has(k));
        const planned = planProbes(assigned, open, missing, holds, { pxPerCm });
        const probes = planned.slice(0, MAX_PROBE_FRAMES);
        if (planned.length > probes.length) this.log('scan', { probeFramesTruncated: planned.length, kept: probes.length });
        if (!probes.length) break;
        total = done + probes.length + 24;
        let gained = 0;
        for (let i = 0; i < probes.length; i++) {
          await step(`Checking open holds, frame ${i + 1} of ${probes.length}…`);
          const sig = await capture(probes[i].leds); done++;
          for (const r of evaluateProbe(means(sig), probes[i])) {
            if (r.holdIndex === null || assigned.has(r.holdIndex) || [...assigned.values()].includes(r.pos)) continue;
            assigned.set(r.holdIndex, r.pos); conf.set(r.holdIndex, r.conf); fresh.add(r.holdIndex); gained++;
          }
        }
        probed += gained;
        if (!gained) break;
      }
      await this.board.allOff();

      // 4. confirm every NEW LED on its own (one hold on, all others off); kept LEDs were confirmed in their own pass
      const toConfirm = new Map([...assigned].filter(([k]) => fresh.has(k)));
      const plan = confirmPlan(toConfirm, holds, { pxPerCm });
      total = done + plan.length + 2;
      const cm = [];
      for (let i = 0; i < plan.length; i++) {
        await step(`Confirming, frame ${i + 1} of ${plan.length}…`);
        cm.push(means(await capture(plan[i].leds))); done++;
      }
      await this.board.allOff();
      const ver = evaluateConfirm(cm, plan, toConfirm, holds, { pxPerCm });
      const failed = ver.holds.filter((x) => !x.ok);
      for (const x of failed) drop(x.holdIndex);

      // 5. result: kept LEDs + one entry per new LED at the centre of its hold (LEDs without a hold at their light spot)
      const leds = keepLeds.slice();
      for (const k of fresh) leds.push({ pos: assigned.get(k), x: holds[k].cx, y: holds[k].cy, conf: conf.get(k) ?? 0.5 });
      for (const o of orphans) if (!leds.some((l) => l.pos === o.pos)) leds.push({ pos: o.pos, x: o.x, y: o.y, conf: o.conf });
      leds.sort((a, b) => a.pos - b.pos);
      if (leds.length < 4) throw new Error(`Only ${leds.length} LEDs found. Check that the whole board is in view, that nothing covers it, and that the LEDs light up when you click a hold in the light test.`);
      const maxPos = leds.reduce((m, l) => Math.max(m, l.pos), 0);
      const result = {
        mode: incremental ? 'missing' : 'fresh', added: leds.length - keepLeds.length, kept: keepLeds.length,
        found: leds.length, matched: assigned.size, orphans: orphans.length, unassigned: holds.length - assigned.size,
        probed, fromPatterns: afterScan, unverified: failed.length, uncertain: leds.filter((l) => l.conf < 0.35).length,
        verifyOk: ver.ok, verifyBad: failed.length, maxPos, range: N, shiftPx: [shift.dx, shift.dy],
      };
      this.set({ board: { ...this.s.board, leds } });
      this.board.setKnownPositions(leds.map((l) => l.pos));
      this._rebind(); this._renumber(); this.commit();
      sc({ running: false, progress: 1, message: 'Done', result, verify: { ok: ver.ok, bad: failed.length } });
      this.log('scan', { done: true, ...result, failedConfirm: failed.map((x) => ({ pos: x.pos, reasons: x.reasons })).slice(0, 20) });
      this.saveSoon();
    } catch (e) {
      try { await this.board.allOff(); } catch { /* ignore */ }
      this.log('scan', { failed: e.message });
      sc({ running: false, message: e.message });
      if (e.message !== 'Scan cancelled') this.toast(e.message, 'error');
    }
  }
  cancelScan() { this._abortScan = true; }

  /** Attach LED positions to holds; create dashed "ghost" markers for LEDs without a hold. */
  _rebind() {
    const leds = this.s.board.leds;
    this.holds = this.holds.filter((h) => !(h.ghost && h.source === 'led'));
    for (const h of this.holds) delete h.led;
    if (!leds.length) return;
    const { byHold, unmatched } = bindLeds(this.holds, leds, this.pxPerCm);
    for (const h of this.holds) { const l = byHold.get(h.id); if (l) h.led = l.pos; }
    const r = 2 * this.pxPerCm;
    for (const l of unmatched) {
      if (this.ignoredLeds.includes(l.pos)) continue;
      if (this.holds.some((h) => !h.ghost && h.led != null && polygonDistance(h.poly, l.x, l.y) <= this.pxPerCm)) continue; // a second LED of a big hold: no extra outline
      this.holds.push({ id: 1e9 + l.pos, cx: l.x, cy: l.y, poly: ellipsePolygon(l.x, l.y, r, r, 8), area: Math.PI * r * r, solidity: 1, diaCm: 4, source: 'led', ghost: true, led: l.pos }); // stable id: selection survives re-binding
    }
  }

  async testHold(holdId) {
    const h = this.holds.find((x) => x.id === holdId);
    if (!this.board?.connected || !h || h.led == null) { this.toast(h ? 'This hold has no LED position yet.' : 'No hold selected.'); return; }
    const on = this.s.board.testing !== holdId;
    try { await this.board.setLeds(on ? [{ pos: h.led, r: 0, g: 255, b: 0 }] : []); this.set({ board: { ...this.s.board, testing: on ? holdId : null } }); } catch (e) { this.toast(e.message, 'error'); }
  }
  async lightsOff() { await this._ledsOff(); this.set({ board: { ...this.s.board, testing: null } }); }

  /** Flash known LEDs one by one, find them in the raw image and solve the wall corners from them. */
  async _autoAlign() {
    const al = (p) => this.set({ board: { ...this.s.board, align: { ...this.s.board.align, ...p } } });
    const leds = this.s.board.leds;
    if (!this.board?.connected || leds.length < 8) { this.toast('Needs a connected board and a finished LED scan.', 'error'); return; }
    const { RW, RH } = this.wallDims;
    const anchors = [[0.1, 0.1], [0.5, 0.1], [0.9, 0.1], [0.1, 0.5], [0.9, 0.5], [0.1, 0.9], [0.5, 0.9], [0.9, 0.9], [0.5, 0.5]];
    const picks = [];
    for (const [ax, ay] of anchors) {
      const t = leds.slice().sort((a, b) => Math.hypot(a.x - ax * RW, a.y - ay * RH) - Math.hypot(b.x - ax * RW, b.y - ay * RH)).find((l) => !picks.includes(l));
      if (t) picks.push(t);
    }
    const grab = async (n = 2) => {
      const { width: w, height: h } = this.source, acc = new Float32Array(w * h);
      for (let k = 0; k < n; k++) { await this._waitFrames(2); const d = this.source.ctx.getImageData(0, 0, w, h).data; for (let i = 0; i < acc.length; i++) acc[i] += (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3; }
      for (let i = 0; i < acc.length; i++) acc[i] /= n;
      return acc;
    };
    al({ running: true, message: 'Flashing reference LEDs…' });
    try {
      if (this.s.cam.kind === 'camera') await this.lockCamera(true);
      await this.board.allOff(); await sleep(500);
      const dark = await grab(3), { width: w, height: h } = this.source, imgPts = [], wallPts = [];
      for (const l of picks) {
        await this.board.setLeds([{ pos: l.pos, r: 0, g: 255, b: 0 }]); await sleep(450);
        const lit = await grab(2), sig = new Uint8Array(w * h);
        for (let i = 0; i < sig.length; i++) sig[i] = Math.max(0, Math.min(255, lit[i] - dark[i]));
        const sp = brightestSpot(sig, w, h, 20);
        if (sp) { imgPts.push([sp.x, sp.y]); wallPts.push([l.x, l.y]); }
      }
      await this.board.allOff();
      let ip = imgPts, wp = wallPts, H = null;
      for (let it = 0; it < 4 && ip.length >= 4; it++) {
        H = solveHomography(ip, wp); if (!H) break;
        const errs = ip.map((p, i) => { const [x, y] = applyH(H, p[0], p[1]); return Math.hypot(x - wp[i][0], y - wp[i][1]); });
        const worst = errs.indexOf(Math.max(...errs));
        if (errs[worst] < 0.012 * RW || ip.length === 4) break;
        ip = ip.filter((_, i) => i !== worst); wp = wp.filter((_, i) => i !== worst);
      }
      if (ip.length >= 4) H = solveHomography(ip, wp); // re-solve on the final, outlier-free set
      if (!H || ip.length < 4) throw new Error(`Found only ${imgPts.length} reference LEDs. Check the camera view.`);
      const err = ip.map((p, i) => { const [x, y] = applyH(H, p[0], p[1]); return Math.hypot(x - wp[i][0], y - wp[i][1]); });
      const rmsCm = Math.sqrt(err.reduce((s, e) => s + e * e, 0) / err.length) / this.pxPerCm;
      const Hi = invert3(H), corners = [[0, 0], [RW, 0], [RW, RH], [0, RH]].map(([x, y]) => applyH(Hi, x, y));
      if (!isValidQuad(corners)) throw new Error('Alignment result is not plausible. Mark the corners manually.');
      this.setCorners(corners);
      al({ running: false, message: `Aligned using ${ip.length} LEDs (error ${rmsCm.toFixed(1)} cm).` });
      this.toast(`Aligned using ${ip.length} LEDs (error ${rmsCm.toFixed(1)} cm).`, 'ok');
    } catch (e) {
      try { await this.board.allOff(); } catch { /* ignore */ }
      al({ running: false, message: e.message }); this.toast(e.message, 'error');
    }
  }

  // ---------- live ----------
  /** Tracking is running in live or games mode. */
  get tracking() { return isLiveMode(this.s) && this.s.live.running; }
  /** @param {'live'|'games'} [mode] which view to open while tracking */
  async startLive(mode = 'live') {
    if (this.s.live.loading || this.s.live.running) return;
    const token = ++this._liveToken;
    if (this.s.show.running) await this.stopShow();
    if (!this.source.active) { this.toast('Start a camera first.', 'error'); return; }
    if (!this.Himg2wall) { this.toast('Mark the wall corners first.', 'error'); return; }
    if (!this.holds.some((h) => !h.ghost)) { this.toast('Detect holds first.', 'error'); return; }
    this.set({ mode, live: { ...this.s.live, loading: true, running: false, error: '' } });
    try {
      const variant = this.s.live.variant;
      if (this.s.demo) { this.engine = new DemoPose(this.world); this.world.climber = true; this.world.t0 = null; }
      else {
        if (!this.engine || this.engine instanceof DemoPose) this.engine = new PoseEngine();
        await this.engine.load(variant === 'auto' ? this.profile.autoVariant : variant);
      }
      if (token !== this._liveToken) return; // stopped while the model was loading
      const l = this.s.live; // read after the await: settings changed while the model loaded must count
      this.engine.ensureProbe?.(); // stateless landmarker used while searching for the climber
      const rc = resolveContact(l.contact);
      this.tracker = new ContactTracker(this.holds.filter((h) => !h.ghost), this.pxPerCm, { tolCm: l.tolCm, ...rc.tracker });
      this._filterOpts = rc.filter; this.meter.reset(); this._lastStepAt = 0;
      this.filters.clear(); this.prevPerson = null; this.track = null; this._lost = 99; this._tile = -1; this._rot = 0; this._lowq = 0; this.sideGuard = new SideGuard(); this._lat = 0; this._slow = 0; this.throttle.reset();
      this.recorder.start(performance.now());
      this._liveSince = performance.now(); this._enduranceAt = 0;
      this.log('live', { start: true, variant: this.engine.variant, delegate: this.engine.delegate, holds: this.holds.length });
      this.source.alwaysFresh = true;
      this.set({ live: { ...this.s.live, loading: false, running: true, activeVariant: this.engine.variant, delegate: this.engine.delegate }, session: { recording: true, events: 0, duration: 0, replayT: null, playing: false, summary: null } });
      if (this.kilterSink) this.kilterSink.setEnabled(this.s.live.lightBoard && !!this.board?.connected && !this.game); // a running game draws the limbs itself
      this._holdScreen(true);
    } catch (e) {
      console.error(e);
      this.set({ mode: 'setup', live: { ...this.s.live, loading: false, running: false, error: e.message } });
      this.toast(`Live mode could not start: ${e.message}`, 'error');
    }
  }
  async stopLive() {
    this._liveToken++;
    this.log('live', { stop: true, events: this.recorder.events.length });
    await this.stopGame(false);
    const now = performance.now();
    this.recorder.stop(now);
    this.set({ live: { ...this.s.live, loading: false, running: false, person: false, contacts: { LH: null, RH: null, LF: null, RF: null } }, session: { ...this.s.session, recording: false, duration: this.recorder.duration, events: this.recorder.events.length, summary: this.recorder.summary() } });
    if (this.world) this.world.climber = false;
    this.source.alwaysFresh = false;
    this.liveDraw = null; this.liveBody = null;
    this.tracker = null; // a game or the wall test must not show the old session's last contacts
    this._holdScreen(false);
    try { await this.kilterSink?.setEnabled(false); } catch { /* ignore */ }
  }
  leaveLive() { this.stopLive(); this.set({ mode: 'setup' }); }
  /** Games area: starts tracking when needed (the games use the hand and foot contacts). */
  openGames() {
    if (this.s.mode === 'games') return;
    if (this.s.live.running || this.s.live.loading) this.set({ mode: 'games' }); else this.startLive('games');
  }
  /** Live view; a running game is stopped, tracking continues. */
  openLive() {
    if (this.s.mode === 'live') return;
    if (this.s.mode === 'games' || this.s.live.loading) { this.stopGame(); this.set({ mode: 'live' }); } else this.startLive('live');
  }

  async setVariant(v) {
    this.set({ live: { ...this.s.live, variant: v } }); this.saveSettings();
    if (this.s.live.running && !this.s.demo) {
      this.set({ live: { ...this.s.live, loading: true } });
      try { await this.engine.load(v === 'auto' ? this.profile.autoVariant : v); this.set({ live: { ...this.s.live, loading: false, activeVariant: this.engine.variant, delegate: this.engine.delegate } }); }
      catch (e) { this.set({ live: { ...this.s.live, loading: false } }); this.toast(e.message, 'error'); }
    }
  }
  /** Responsiveness menu: a preset, or one number (which makes the settings "custom"). Applies at once, also while tracking. */
  setContact(change) {
    const cur = this.s.live.contact;
    const contact = change.preset !== undefined ? contactPreset(change.preset) : contactValue(cur, change.key, change.value);
    this.set({ live: { ...this.s.live, contact } }); this.saveSettings();
    const rc = resolveContact(contact);
    this._filterOpts = rc.filter;
    this.filters.clear(); // new smoothing from the next frame on
    this.tracker?.setOptions(rc.tracker);
    this.log('contact-settings', contact);
  }
  setLive(patch) {
    this.set({ live: { ...this.s.live, ...patch } }); this.saveSettings();
    if (patch.tolCm !== undefined) this.tracker?.setOptions({ tolCm: patch.tolCm });
    if (patch.lightBoard !== undefined) this.kilterSink?.setEnabled(patch.lightBoard && this.s.live.running);
    if (patch.swapLR !== undefined) this.sideGuard = new SideGuard();
  }

  /**
   * Crop for the pose model. Small people vanish when the whole wall is squeezed into the detector input, so:
   * follow the climber with a tight crop while tracked; when lost, cycle through the wall and overlapping tiles.
   */
  _poseRoi() {
    const { width: W, height: H } = this.source, c = this.s.corners;
    const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]);
    const mx = (Math.max(...xs) - Math.min(...xs)) * 0.12, my = (Math.max(...ys) - Math.min(...ys)) * 0.1;
    const x0 = Math.max(0, Math.min(...xs) - mx), y0 = Math.max(0, Math.min(...ys) - my), x1 = Math.min(W, Math.max(...xs) + mx), y1 = Math.min(H, Math.max(...ys) + my);
    const wall = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    if (this.track && this._lost < 4) {
      const side = Math.min(Math.max(this.track.size * 1.7, Math.min(wall.w, wall.h) * 0.45), Math.max(wall.w, wall.h));
      const sw = Math.min(side * 1.0, W), sh = Math.min(side * 1.15, H);
      return { x: Math.max(0, Math.min(W - sw, this.track.cx * W - sw / 2)), y: Math.max(0, Math.min(H - sh, this.track.cy * H - sh / 2)), w: sw, h: sh, rot: this._rot || 0 };
    }
    // searching: whole wall, then overlapping tiles (every candidate is tried in all three rotations by _liveStep)
    const tw = wall.w * 0.62, th = wall.h * 0.62, centre = { x: wall.x + (wall.w - tw) / 2, y: wall.y + (wall.h - th) / 2, w: tw, h: th };
    const seq = [wall, centre, { x: wall.x, y: wall.y, w: tw, h: th }, { x: wall.x + wall.w - tw, y: wall.y, w: tw, h: th }, { x: wall.x, y: wall.y + wall.h - th, w: tw, h: th }, { x: wall.x + wall.w - tw, y: wall.y + wall.h - th, w: tw, h: th }];
    return { ...seq[(this._tile = ((this._tile ?? -1) + 1) % seq.length)], rot: 0 };
  }

  /** When hands/feet are poorly visible, occasionally test the other crop rotations and switch if one is clearly better. */
  _probeQuality(now, roi, pose) {
    if (!this.engine?.ensureProbe) return;
    const q = limbQuality(pose.lm);
    this._lowq = q < 0.55 ? (this._lowq || 0) + 1 : 0;
    if (this._lowq < 8 || now - (this._lastProbe || 0) < 700) return;
    this._lastProbe = now;
    this.engine.ensureProbe();
    let best = { rot: this._rot || 0, q };
    for (const rot of [0, 90, -90]) {
      if (rot === (this._rot || 0)) continue;
      const found = this.engine.detect(this.source.canvas, now, roi, rot, true);
      const pk = pickClimber(found, this.s.corners.map(([x, y]) => [x / this.source.width, y / this.source.height]), this.prevPerson);
      if (pk) { const qq = limbQuality(pk.pose.lm); if (qq > best.q + 0.12) best = { rot, q: qq }; }
    }
    if (best.rot !== (this._rot || 0)) { this._rot = best.rot; this.track = null; this._lost = 99; this._tile = -1; }
  }

  /**
   * Correct a limb point in wall coordinates. Parallax: the climber stands in front of the wall, so a close camera sees
   * the body pushed away from the point it looks at; pull points back towards that centre. Plus manual up-shifts.
   */
  _adjust(limb, x, y) {
    const { footUp, handUp } = this.s.live, px = this.pxPerCm;
    [x, y] = this._parallax(x, y);
    return [x, y - (limb.endsWith('F') ? footUp : handUp) * px];
  }
  /** The camera sees the body in front of the wall pushed away from the point it looks at: pull points back towards that centre. */
  _parallax(x, y) {
    const { parallax } = this.s.live;
    if (!(parallax > 0)) return [x, y];
    const c = this._viewCentre ??= this.imgToWall(this.source.width / 2, this.source.height / 2);
    return [c[0] + (x - c[0]) * (1 - parallax), c[1] + (y - c[1]) * (1 - parallax)];
  }

  _liveStep(now) {
    const { width: W, height: H } = this.source, c = this.s.corners;
    this._viewCentre = null;
    const searching = !(this.track && this._lost < 4);
    const roi = this._poseRoi();
    this.poseBusy = true;
    const t0 = performance.now();
    let poses = [];
    const quad = this.s.corners.map(([x, y]) => [x / W, y / H]);
    // stateless search over the three rotations; keeps the reading with the best visible hands/feet
    const searchRot = (r) => {
      let best = null;
      // every rotation costs one inference: on a slow machine only try the current one most of the time
      this._searchN = (this._searchN || 0) + 1;
      const rots = this.profile.searchRotations < 3 ? searchRotations(this.profile, this._searchN, this._rot || 0) : this._lat > 45 && this._searchN % 6 ? [this._rot || 0] : [0, 90, -90];
      for (const rot of rots) {
        const pk = pickClimber(this.engine.detect(this.source.canvas, now, r, rot, true), quad, this.prevPerson);
        if (pk) { const sc = limbQuality(pk.pose.lm) + pk.pose.lm.filter((q) => q.v > 0.3).length * 0.01 + (rot === (this._rot || 0) ? 0.1 : 0); // bias: do not flip rotation for small gains
          if (!best || sc > best.sc) best = { pose: pk.pose, sc }; }
      }
      return best ? [best.pose] : [];
    };
    try {
      if (searching && this.engine.probe) poses = searchRot(roi);
      else {
        poses = this.engine.detect(this.source.canvas, now, roi, roi.rot || 0, false);
        // the video tracker lost the climber: retry this very frame statelessly around the last position
        if (!poses.length && this.engine.probe) poses = searchRot(roi);
      }
    } catch (e) { console.warn('pose error', e); }
    const lat = performance.now() - t0;
    this.poseBusy = false;
    this._lat = this._lat ? this._lat * 0.9 + lat * 0.1 : lat;
    this.meter.add('pose', lat);
    if (this._lastStepAt) this.meter.add('frame', now - this._lastStepAt);
    this._lastStepAt = now;
    this._poseFrames++;
    const t = now - this.recorder.startedAt, toWall = (p) => this.imgToWall(p.x, p.y);
    const pick = pickClimber(poses, c.map(([x, y]) => [x / W, y / H]), this.prevPerson);
    let events = [], wallLimbs = { LH: null, RH: null, LF: null, RF: null }, skeleton = null;
    if (pick) {
      this.prevPerson = { cx: pick.cx, cy: pick.cy };
      this._rot = pick.pose.rot || 0;
      this._probeQuality(now, roi, pick.pose);
      { const vis = pick.pose.lm.filter((q) => q.v > 0.3), ys2 = vis.map((q) => q.y), xs2 = vis.map((q) => q.x); this.track = { cx: pick.cx, cy: pick.cy, size: Math.max(Math.max(...ys2) - Math.min(...ys2), Math.max(...xs2) - Math.min(...xs2)) * Math.max(W, H) }; this._lost = 0; }
      const lm = pick.pose.lm, auto = this.sideGuard.update(lm, this.s.live.facing), swap = this.s.demo ? false : auto !== this.s.live.swapLR;
      const raw = limbPoints(lm, W, H, { swap });
      for (const limb of LIMBS) {
        if (!raw[limb]) { for (let i = 0; i < 2; i++) this.filters.delete(limb + i); continue; }
        wallLimbs[limb] = raw[limb].map((p, i) => {
          const [wx, wy] = this._adjust(limb, ...toWall(p));
          let f = this.filters.get(limb + i); if (!f) { f = new OneEuro2D(this._filterOpts); this.filters.set(limb + i, f); }
          const [fx, fy] = f.filter(wx, wy, now / 1000);
          return { x: fx, y: fy };
        });
      }
      skeleton = lm.map((p) => { const [x, y] = toWall({ x: p.x * W, y: p.y * H }); return { x, y, v: p.v }; });
      events = this.tracker.update(now, wallLimbs);
    } else { this.prevPerson = null; this._lost = (this._lost ?? 0) + 1; if (this._lost >= 4) this.track = null; events = this.tracker.update(now, wallLimbs); }
    this.liveDraw = { skeleton, limbs: wallLimbs, contacts: this.tracker.contacts, person: !!pick };
    // the whole body for the games (wall px, parallax corrected, no hand/foot shifts): one entry per pose frame
    this.liveBody = { t: now, joints: skeleton ? skeleton.map((p) => { const [x, y] = this._parallax(p.x, p.y); return { x, y, v: p.v }; }) : null };
    if (events.length) {
      const byId = new Map(this.holds.map((h) => [h.id, h]));
      for (const e of events) { if (e.on && e.since != null) this.meter.add('hold', e.t - e.since); const h = byId.get(e.hold); this.bus.emit({ type: 'contact', t: now - this.recorder.startedAt, limb: e.limb, hold: h?.label ?? e.hold, holdId: e.hold, led: h?.led ?? null, on: e.on }); }
      const contacts = {};
      for (const [limb, id] of Object.entries(this.tracker.contacts)) { const h = id != null ? byId.get(id) : null; contacts[limb] = h ? { hold: h.label, holdId: h.id, led: h.led ?? null } : null; }
      this.bus.emit({ type: 'state', t, contacts });
    }
    // throttled UI update
    if (now - this._lastUi > 120) {
      const fps = Math.round((this._poseFrames * 1000) / (now - this._poseT)); if (now - this._poseT > 1000) { this._poseFrames = 0; this._poseT = now; }
      this._lastUi = now;
      if (this.profile.poseHz && fps) { const th = this.throttle.update(now, fps); if (th !== this.s.health.throttled) { this.set({ health: { ...this.s.health, throttled: th } }); this.log('device', { throttled: th, baselineFps: Math.round(this.throttle.baseline) }); if (th) this.toast('The phone is getting hot and slows down. Take the case off, give it air or a break.', 'error'); } }
      if (now - (this._enduranceAt || 0) > ENDURANCE_LOG_MS) this._logEndurance(now, fps);
      let timing = this.s.live.timing;
      if (now - this._timingAt > 1000) { this._timingAt = now; timing = { pose: this.meter.stats('pose')?.median ?? null, hold: this.meter.stats('hold')?.median ?? null, led: this.meter.stats('led')?.median ?? null }; }
      this.set({
        live: { ...this.s.live, fps: fps || this.s.live.fps, latency: Math.round(this._lat), timing, person: !!pick, contacts: { ...this.tracker.contacts } },
        session: { ...this.s.session, events: this.recorder.events.length, duration: t },
      });
    }
    // automatic model downgrade when the machine cannot keep up
    if (this.s.live.variant === 'auto' && this.engine.variant && this.engine.variant !== 'lite' && this.engine.variant !== 'demo') {
      this._slow = this._lat > 38 ? (this._slow || 0) + 1 : 0;
      if (this._slow > 45 && !this._switching) {
        this._switching = true;
        const next = VARIANTS[VARIANTS.indexOf(this.engine.variant) + 1];
        this.engine.load(next).then(() => { this.set({ live: { ...this.s.live, activeVariant: next } }); this.toast(`Switched to the ${next} pose model to keep the frame rate up.`); }).catch((e) => this.toast(`Could not switch pose model: ${e.message}`, 'error')).finally(() => { this._switching = false; this._slow = 0; this._lat = 0; });
      }
    }
  }

  // ---------- debug report ----------
  _gpuInfo() {
    if (this._gpu !== undefined) return this._gpu;
    try {
      const gl = document.createElement('canvas').getContext('webgl'), ext = gl?.getExtension('WEBGL_debug_renderer_info');
      this._gpu = gl ? { renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown', vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : 'unknown' } : null;
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch { this._gpu = null; }
    return this._gpu;
  }
  /** Downscaled JPEG data URL of the straightened wall (or null). */
  _debugImage(maxSide = 900) {
    let src = null;
    try {
      if (this.snapshotValid) src = this.snapshotBitmap;
      else if (this.source.active && this.Himg2wall) { const f = this._rectifyOnce(), c = document.createElement('canvas'); c.width = f.width; c.height = f.height; c.getContext('2d').putImageData(new ImageData(f.data, f.width, f.height), 0, 0); src = c; }
      if (!src) return null;
      const k = Math.min(1, maxSide / Math.max(src.width, src.height)), out = document.createElement('canvas');
      out.width = Math.round(src.width * k); out.height = Math.round(src.height * k);
      out.getContext('2d').drawImage(src, 0, 0, out.width, out.height);
      return out.toDataURL('image/jpeg', 0.8);
    } catch (e) { debugLog.warn('debug-image', e.message); return null; }
  }
  /**
   * Everything needed to understand a problem remotely: environment, settings, measured numbers, recent events.
   * Contains no personal data. The camera image is only included on request.
   */
  buildDebugReport({ includeImage = false } = {}) {
    const s = this.s, wall = this.wallDims, holds = this.holds.filter((h) => !h.ghost);
    const areas = holds.map((h) => h.area).sort((a, b) => a - b), q = (p) => (areas.length ? Math.round(areas[Math.min(areas.length - 1, Math.floor(areas.length * p))]) : null);
    const confBins = [0, 0, 0, 0, 0];
    for (const l of s.board.leds) confBins[Math.min(4, Math.floor(l.conf * 5))]++;
    const track = this.source.stream?.getVideoTracks?.()[0];
    const t = this.board?.t;
    return {
      format: 'bouldervision-debug', version: 1, createdAt: new Date().toISOString(),
      app: { version: pkg.version },
      environment: {
        health: s.health, deviceProfile: { choice: s.device.choice, id: this.profile.id, poseHz: this.profile.poseHz, screen: s.live.screen, lens: s.cam.lens, wakeLock: !!this._wakeLock },
        userAgent: navigator.userAgent, language: navigator.language, hardwareConcurrency: navigator.hardwareConcurrency, deviceMemoryGB: navigator.deviceMemory ?? null,
        screen: `${screen.width}x${screen.height}@${devicePixelRatio}`, secureContext: window.isSecureContext, online: navigator.onLine,
        gpu: this._gpuInfo(), webBluetooth: !!navigator.bluetooth, webSerial: 'serial' in navigator,
      },
      camera: { ...(({ kind, label, width, height, fps, rotation, mirror, locked, lockMsg, error }) => ({ kind, label, width, height, fps, rotation, mirror, locked, lockMsg, error }))(s.cam), trackSettings: track?.getSettings?.() ?? null, trackCapabilityKeys: track?.getCapabilities ? Object.keys(track.getCapabilities()) : null },
      wall: { widthM: s.wall.wm, heightM: s.wall.hm, pixels: `${wall.RW}x${wall.RH}`, pxPerCm: +wall.pxPerCm.toFixed(2), corners: s.corners },
      detection: {
        params: { sensitivity: s.detect.sensitivity, contrast: s.detect.contrast, minDiaCm: s.detect.minDia, maxDiaCm: s.detect.maxDia }, hasAnalysis: s.detect.hasAnalysis,
        candidates: this.seg?.candidates.length ?? null, medianDiaCm: this.seg ? +this.seg.medianDia.toFixed(1) : null, otsu: this.seg?.otsu ?? null, timings: this.timings ?? null,
        holds: { total: holds.length, auto: holds.filter((h) => h.source === 'auto').length, manual: holds.filter((h) => h.source === 'manual').length, ledMarkers: this.holds.filter((h) => h.ghost).length, withLed: holds.filter((h) => h.led != null).length },
        areaPx: { min: q(0), p25: q(0.25), median: q(0.5), p75: q(0.75), max: q(1) }, deletedCandidates: this.deleted.size,
      },
      board: {
        state: s.board.state, name: s.board.name, nick: s.board.nick || null, transport: t?.constructor?.name ?? null, ledRange: s.board.ledCount, ledsMapped: s.board.leds.length,
        confidenceHistogram: { '0-0.2': confBins[0], '0.2-0.4': confBins[1], '0.4-0.6': confBins[2], '0.6-0.8': confBins[3], '0.8-1': confBins[4] },
        lastScan: s.board.scan.result, bleChunkDelayMs: this.board?.delay ?? null, bleWithoutResponse: !t?.slow, lastLedUpdateMs: this.board?.lastMs ?? null,
        link: this.board?.link ?? null, linkStored: s.board.link, linkTest: s.board.linkTest.result, speed: s.board.speed.result, bleStats: this.board?.diag ?? null,
      },
      live: { running: s.live.running, variant: s.live.variant, activeVariant: s.live.activeVariant, delegate: s.live.delegate, fps: s.live.fps, latencyMs: s.live.latency, toleranceCm: s.live.tolCm, footUpCm: s.live.footUp, handUpCm: s.live.handUp, perspective: s.live.parallax, facing: s.live.facing, swapLR: s.live.swapLR, contactSettings: s.live.contact, latency: this.meter.snapshot(), session: s.session.summary },
      profile: { name: s.profileName, kilter: s.kilter, numbering: s.numbering, numberStart: s.numberStart, routes: s.routes.items.length },
      holds: holds.map((h) => ({ id: h.id, label: h.label, led: h.led ?? null, x: Math.round(h.cx), y: Math.round(h.cy), area: Math.round(h.area), source: h.source })),
      leds: s.board.leds.map((l) => ({ pos: l.pos, x: Math.round(l.x), y: Math.round(l.y), conf: +l.conf.toFixed(2) })),
      log: debugLog.entries,
      image: includeImage ? this._debugImage() : undefined,
    };
  }
  exportDebug({ includeImage = false } = {}) {
    const report = this.buildDebugReport({ includeImage });
    download(`bouldervision-debug-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`, JSON.stringify(report));
    this.toast('Debug report saved. Send the file to whoever is helping you.', 'ok');
  }

  // ---------- outputs ----------
  holdsMessage() {
    const { RW, RH, pxPerCm } = this.wallDims;
    return { type: 'holds', wall: { widthM: this.s.wall.wm, heightM: this.s.wall.hm }, leds: this.s.board.leds.map((l) => ({ led: l.pos, x: +(l.x / RW).toFixed(4), y: +(l.y / RH).toFixed(4) })), holds: this.holds.filter((h) => !h.ghost).map((h) => ({ id: h.id, label: h.label, led: h.led ?? null, x: +(h.cx / RW).toFixed(4), y: +(h.cy / RH).toFixed(4), xCm: Math.round(h.cx / pxPerCm), yCm: Math.round((RH - h.cy) / pxPerCm), diaCm: +h.diaCm?.toFixed(1) })) };
  }
  connectWs(url) {
    this.set({ outputs: { ...this.s.outputs, ws: { ...this.s.outputs.ws, url } } }); this.saveSettings();
    this.ws.connect(url, () => ({ type: 'hello', app: 'bouldervision', version: 1, ...this.holdsMessage() }));
  }
  disconnectWs() { this.ws.disconnect(); }
  async connectSerial() { try { await this.serial.connect(); } catch (e) { if (e.name !== 'NotFoundError') this.toast(e.message, 'error'); } }
  exportSession(kind) {
    const meta = { profile: this.s.profileName, holds: this.holdsMessage().holds };
    if (kind === 'csv') download('session.csv', this.recorder.toCSV(), 'text/csv'); else download('session.json', this.recorder.toJSON(meta));
  }
  exportHolds() { download(`${this.s.profileName.replace(/\W+/g, '_')}_holds.json`, JSON.stringify(this.holdsMessage(), null, 1)); }
  setReplay(t) { this.set({ session: { ...this.s.session, replayT: t } }); }
  replayContacts() { const t = this.s.session.replayT; return t == null ? null : this.recorder.contactsAt(t); }
  playReplay() {
    const dur = this.recorder.duration; if (!dur) return;
    let t = this.s.session.replayT == null || this.s.session.replayT >= dur ? 0 : this.s.session.replayT;
    this.set({ session: { ...this.s.session, playing: true, replayT: t } });
    const t0 = performance.now() - t;
    const tick = () => {
      if (!this.s.session.playing) return;
      t = performance.now() - t0;
      if (t >= dur) { this.set({ session: { ...this.s.session, replayT: dur, playing: false } }); return; }
      this.set({ session: { ...this.s.session, replayT: t } }); requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  pauseReplay() { this.set({ session: { ...this.s.session, playing: false } }); }

  // ---------- profiles ----------
  _profileData() {
    const s = this.s;
    return { id: s.profileId, name: s.profileName, kilter: s.kilter, wall: s.wall, corners: s.corners, fixedCamera: s.fixedCamera, camRotation: s.cam.rotation, camMirror: s.cam.mirror, holds: this.holds.map(({ cand, ...h }) => h), ignoredLeds: this.ignoredLeds, nextId: this.nextId, numbering: s.numbering, numberStart: s.numberStart, detect: { sensitivity: s.detect.sensitivity, contrast: s.detect.contrast, minDia: s.detect.minDia, maxDia: s.detect.maxDia, showUncertain: s.detect.showUncertain }, ledCount: s.board.ledCount, leds: s.board.leds, routes: s.routes.items, snapshot: this.snapshotBlob, holdCount: this.holds.filter((h) => !h.ghost).length };
  }
  saveSoon() { this.set({ saved: false }); clearTimeout(this._saveTimer); this._saveTimer = setTimeout(() => this.saveNow(), 700); }
  async saveNow() {
    if (!this.s.profileId) return;
    try { await profiles.saveProfile(this._profileData()); this.set({ saved: true, profiles: await profiles.listProfiles() }); localStorage.setItem('bv.lastProfile', this.s.profileId); }
    catch (e) { console.warn('save failed', e); }
  }
  async _applyProfile(p) {
    if (this.s.live.running || this.game) await this.stopLive(); // another wall: the tracker and a running game belong to the old holds
    this.holds = clone(p.holds || []); this.holds.forEach((h) => delete h.cand); this.suppress = []; this.ignoredLeds = p.ignoredLeds || []; this.nextId = p.nextId || this.holds.reduce((m, h) => Math.max(m, h.id), 0) + 1;
    this.history = []; this.future = []; this.analysis = null; this.seg = null; this.deleted = new Set(); this.peopleSegs = []; this._runId++; this.snapshot = null; this.snapshotBitmap = null; this.snapshotBlob = p.snapshot || null; this.snapKey = p.snapshot ? '*profile' : null;
    if (p.snapshot instanceof Blob) { const bmp = await createImageBitmap(p.snapshot); const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height; c.getContext('2d').drawImage(bmp, 0, 0); this.snapshotBitmap = c; }
    this.set({
      profileId: p.id, profileName: p.name, kilter: !!p.kilter, wall: p.wall || { wm: 3.6, hm: 3.6 }, fixedCamera: !!p.fixedCamera, corners: p.corners || this.s.corners, holds: this.holds, numbering: p.numbering || 'rows', numberStart: p.numberStart ?? 1, selected: null,
      cam: { ...this.s.cam, rotation: p.camRotation || 0, mirror: !!p.camMirror },
      detect: { ...this.s.detect, ...(p.detect || {}), hasAnalysis: false, busy: false, message: '' },
      routes: { items: p.routes || [], active: p.routes?.[0]?.id ?? null, brush: 'hand', sync: true }, show: { ...this.s.show, running: false }, kilterTab: 'test',
      board: { ...this.s.board, ledCount: Math.max(1024, p.ledCount || 0), leds: p.leds || [], scan: { ...this.s.board.scan, result: null, verify: null } },
      step: this.source.active ? (p.corners ? 'align' : 'align') : 'camera', mode: 'setup', saved: true, demo: false,
    });
    this.source.setOrientation({ rotation: this.s.cam.rotation, mirror: this.s.cam.mirror });
    this.history.push(this._snap());
    this.set({ canUndo: false, canRedo: false });
    this.board?.setKnownPositions((p.leds || []).map((l) => l.pos));
  }
  async loadProfile(id) { const p = await profiles.loadProfile(id); if (p) { await this._applyProfile(p); localStorage.setItem('bv.lastProfile', id); } }
  async newProfile(name = 'New wall', save = true) {
    const p = { id: profiles.newId(), name, kilter: false, wall: { wm: 3.6, hm: 3.6 }, corners: null, holds: [], leds: [], numbering: 'rows' };
    await this._applyProfile(p); this.set({ corners: this.source.width ? this.defaultCorners() : null });
    if (save) await this.saveNow();
  }
  async deleteProfile(id) {
    await profiles.deleteProfile(id);
    const list = await profiles.listProfiles(); this.set({ profiles: list });
    if (id === this.s.profileId) { if (list.length) await this.loadProfile(list[0].id); else await this.newProfile('My wall'); }
  }
  renameProfile(name) { this.set({ profileName: name || 'Wall' }); this.saveSoon(); }
  setKilter(on) { this.set({ kilter: on }); if (this.s.step === 'board' && !on) this.set({ step: 'ready' }); this.saveSoon(); }
  async exportProfileFile() { await this.saveNow(); download(`${this.s.profileName.replace(/\W+/g, '_')}.bvprofile.json`, await profiles.exportProfile(this._profileData())); }
  async importProfileFile(file) {
    try { const p = await profiles.importProfile(await file.text()); await profiles.saveProfile(p); this.set({ profiles: await profiles.listProfiles() }); await this.loadProfile(p.id); this.toast('Profile imported.', 'ok'); }
    catch (e) { this.toast(e.message, 'error'); }
  }

  // ---------- kilter extras: light show, routes, exports ----------
  setKilterTab(tab) {
    const prev = this.s.kilterTab;
    if (prev === tab) return;
    if (prev === 'show') this.stopShow();
    if (prev === 'test' || prev === 'route') this.lightsOff();
    this.set({ kilterTab: tab });
    if (tab === 'route' && this.s.routes.sync) this._sendRoute();
  }
  startShow(pattern) {
    if (this.tracking) return;
    this.lightsOff();
    this._showT0 = performance.now(); this._showById = new Map(this.holds.map((h) => [h.id, h]));
    this.set({ show: { ...this.s.show, running: true, pattern: pattern || this.s.show.pattern } });
  }
  async stopShow() {
    this.set({ show: { ...this.s.show, running: false } });
    this.showLit = null;
    await this._ledsOff();
  }
  setShow(patch) { this.set({ show: { ...this.s.show, ...patch } }); if (patch.pattern && this.s.show.running) this._showT0 = performance.now(); }
  _showTick(now) {
    const sh = this.s.show, t = ((now - this._showT0) / 1000) * sh.speed;
    this.showLit = showFrame(sh.pattern, t, this.holds.filter((h) => !h.ghost), this.wallDims);
    if (now - (this._showSent || 0) > GAME_LED_INTERVAL_MS) { this._showSent = now; this._pushLeds(this._litToLeds(this.showLit, this._showById)); }
  }
  /** Colours per hold -> LEDs (only holds with an LED; the brightest MAX_SHOW_LEDS, since Bluetooth is slow). */
  _litToLeds(lit, byId) {
    const leds = [];
    for (const [id, col] of lit) { const h = byId.get(id); if (h?.led != null) leds.push({ pos: h.led, r: col.r, g: col.g, b: col.b }); }
    if (leds.length > MAX_SHOW_LEDS) leds.sort((a, b) => Math.max(b.r, b.g, b.b) - Math.max(a.r, a.g, a.b)).length = MAX_SHOW_LEDS;
    return leds;
  }
  /**
   * Send a complete LED state to the board. Latest wins: while a frame is in flight only the newest pending state is kept,
   * so a slow Bluetooth link never builds up a queue and identical frames are not resent.
   */
  async _pushLeds(leds, { poseT = null } = {}) {
    if (!this.board?.connected) return;
    const sig = leds.map((l) => `${l.pos}:${l.r},${l.g},${l.b}`).sort().join('|');
    if (sig === this._ledSig && !this._ledNext) return;
    this._ledNext = { leds, sig, at: performance.now(), poseT };
    if (this._ledBusy) return;
    this._ledBusy = true;
    try {
      while (this._ledNext) {
        // at most one frame per LED_MIN_GAP_MS: changes in between are merged into the next frame (latest wins)
        const wait = (this._ledSentAt ?? -Infinity) + LED_MIN_GAP_MS - performance.now();
        if (wait > 0) await sleep(wait);
        const { leds: next, sig: nextSig, at, poseT: pt } = this._ledNext;
        this._ledSentAt = performance.now();
        this._ledNext = null;
        await this.board.setLeds(next);
        this._ledSig = nextSig;
        this.meter.add('ledFrame', performance.now() - at);
        this.meter.add('ledWrite', this.board.lastMs);
        if (Number.isFinite(pt) && pt > 0) this.meter.add('e2e', performance.now() - pt); // pose frame -> LEDs on the board
      }
    } catch (e) { this.log('led', `update failed: ${e.message}`); }
    finally { this._ledBusy = false; }
  }
  /**
   * Check the detection on the wall itself: detected holds light green, LEDs without a detected hold (the dashed markers
   * from the LED scan, usually a missed hold) light red. Band by band from top to bottom, at most WALL_SHOW_LEDS at once.
   */
  async showHoldsOnWall() {
    if (this.s.wallShow.running) { this._wallShowToken = null; return; }
    if (!this.board?.connected) { this.toast('Connect the board first.', 'error'); return; }
    const items = this.holds.filter((h) => h.led != null).map((h) => ({ pos: h.led, y: h.cy, miss: !!h.ghost }));
    if (!items.length) { this.toast('No LEDs mapped yet: scan the LEDs in the Board step first.', 'error'); return; }
    items.sort((a, b) => a.y - b.y);
    const bands = []; for (let i = 0; i < items.length; i += WALL_SHOW_LEDS) bands.push(items.slice(i, i + WALL_SHOW_LEDS));
    const token = (this._wallShowToken = {});
    this.set({ wallShow: { running: true, band: 0, bands: bands.length } });
    try {
      for (let b = 0; b < bands.length && this._wallShowToken === token; b++) {
        this.set({ wallShow: { running: true, band: b + 1, bands: bands.length } });
        await this._pushLeds(bands[b].map((l) => (l.miss ? { pos: l.pos, r: 255, g: 0, b: 0 } : { pos: l.pos, r: 0, g: 200, b: 0 })));
        for (let t = 0; t < WALL_SHOW_MS / 100 && this._wallShowToken === token; t++) await sleep(100);
      }
    } finally {
      if (this._wallShowToken === token) this._wallShowToken = null;
      this.set({ wallShow: { running: false, band: 0, bands: 0 } });
      await this._ledsOff();
    }
  }
  /** Everything off, and forget what we believed was lit. */
  async _ledsOff() {
    this._ledNext = null; this._ledSig = null;
    try { if (this.board?.connected) await this.board.allOff(); } catch (e) { this.log('led', `all off failed: ${e.message}`); }
  }

  // ---------- games (logic in gamesController.js) ----------
  selectGame(id) { this.games.select(id); }
  setGameOpts(patch) { this.games.setOpts(patch); }
  startGame(id) { return this.games.start(id); }
  startWallTest() { return this.games.startWallTest(); }
  stopGame(restoreSink) { return this.games.stop(restoreSink); }

  get activeRoute() { const r = this.s.routes; return r.items.find((i) => i.id === r.active) || null; }
  _setRoutes(patch) { this.set({ routes: { ...this.s.routes, ...patch } }); this.saveSoon(); }
  newRoute(name) {
    const items = this.s.routes.items, id = 'r' + Math.random().toString(36).slice(2, 8);
    this._setRoutes({ items: [...items, { id, name: name || `Route ${items.length + 1}`, roles: {} }], active: id });
  }
  selectRoute(id) { this._setRoutes({ active: id }); if (this.s.kilterTab === 'route' && this.s.routes.sync) this._sendRoute(); }
  deleteRoute(id) {
    const items = this.s.routes.items.filter((r) => r.id !== id);
    this._setRoutes({ items, active: this.s.routes.active === id ? items[0]?.id ?? null : this.s.routes.active });
    if (this.s.routes.sync) this._sendRoute();
  }
  renameRoute(name) { this._setRoutes({ items: this.s.routes.items.map((r) => (r.id === this.s.routes.active ? { ...r, name: name || r.name } : r)) }); }
  setBrush(brush) { this.set({ routes: { ...this.s.routes, brush } }); }
  setRouteSync(sync) { this.set({ routes: { ...this.s.routes, sync } }); if (sync) this._sendRoute(); else this.lightsOff(); }
  /** Roles are keyed by LED position: the physical identity of a hold on the board, stable across re-detection. */
  toggleRouteHold(holdId) {
    const h = this.holds.find((x) => x.id === holdId);
    if (!h || h.ghost) return;
    if (h.led == null) { this.toast('This hold has no LED yet. Scan the LEDs first.'); return; }
    if (!this.activeRoute) this.newRoute();
    const brush = this.s.routes.brush;
    this._setRoutes({ items: this.s.routes.items.map((r) => { if (r.id !== this.s.routes.active) return r; const roles = { ...r.roles }; if (roles[h.led] === brush) delete roles[h.led]; else roles[h.led] = brush; return { ...r, roles }; }) });
    if (this.s.routes.sync) this._sendRoute();
  }
  clearRoute() { if (!this.activeRoute) return; this._setRoutes({ items: this.s.routes.items.map((r) => (r.id === this.s.routes.active ? { ...r, roles: {} } : r)) }); if (this.s.routes.sync) this._sendRoute(); }
  _routeLeds() { const r = this.activeRoute; return r ? Object.entries(r.roles).map(([led, role]) => ({ pos: +led, r: ROLES[role].rgb[0], g: ROLES[role].rgb[1], b: ROLES[role].rgb[2] })) : []; }
  async _sendRoute() {
    if (!this.board?.connected) return;
    try { const leds = this._routeLeds(); if (leds.length) await this.board.setLeds(leds); else await this.board.allOff(); } catch (e) { this.toast(e.message, 'error'); }
  }
  exportRoutes() {
    const byLed = new Map(this.holds.filter((h) => h.led != null).map((h) => [h.led, h]));
    const routes = this.s.routes.items.map((r) => ({ name: r.name, holds: Object.entries(r.roles).map(([led, role]) => ({ led: +led, hold: byLed.get(+led)?.label ?? null, role })) }));
    download(`${this.s.profileName.replace(/\W+/g, '_')}_routes.json`, JSON.stringify({ format: 'bouldervision-routes', board: this.s.profileName, routes }, null, 1));
  }

  exportHoldsCsv() {
    const { RH, pxPerCm } = this.wallDims, rows = this.holds.filter((h) => !h.ghost).slice().sort((a, b) => (a.label ?? 0) - (b.label ?? 0));
    const csv = ['label,id,led,x_cm_from_left,y_cm_from_bottom,diameter_cm,origin', ...rows.map((h) => [h.label ?? '', h.id, h.led ?? '', (h.cx / pxPerCm).toFixed(1), ((RH - h.cy) / pxPerCm).toFixed(1), (h.diaCm || 0).toFixed(1), h.source].join(','))].join('\n');
    download(`${this.s.profileName.replace(/\W+/g, '_')}_holds.csv`, csv, 'text/csv');
  }
  /** PNG of the straightened wall with every hold outlined and numbered (and LED-only markers dashed). */
  async exportImage() {
    const { RW, RH } = this.wallDims, bar = 44, cv = document.createElement('canvas');
    cv.width = RW; cv.height = RH + bar;
    const g = cv.getContext('2d');
    g.fillStyle = '#0b0e12'; g.fillRect(0, 0, RW, RH + bar);
    try {
      if (this.snapshotValid) g.drawImage(this.snapshotBitmap, 0, 0, RW, RH);
      else if (this.source.active && this.Himg2wall) { const f = this._rectifyOnce(); g.putImageData(new ImageData(f.data, f.width, f.height), 0, 0); }
    } catch { /* export without background */ }
    g.lineJoin = 'round';
    for (const h of this.holds) {
      g.beginPath(); h.poly.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath();
      if (h.ghost) { g.setLineDash([5, 4]); g.strokeStyle = 'rgba(255,255,255,.6)'; g.lineWidth = 1.5; } else { g.setLineDash([]); g.strokeStyle = h.source === 'manual' ? '#a3e635' : '#38bdf8'; g.lineWidth = 2; }
      g.stroke(); g.setLineDash([]);
      if (!h.ghost && h.label != null) {
        const fs = Math.max(11, Math.min(20, Math.sqrt(h.area) * 0.5));
        g.font = `700 ${fs}px sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineWidth = 4; g.strokeStyle = 'rgba(0,0,0,.8)'; g.strokeText(String(h.label), h.cx, h.cy); g.fillStyle = '#fff'; g.fillText(String(h.label), h.cx, h.cy);
      }
    }
    g.fillStyle = '#12161c'; g.fillRect(0, RH, RW, bar);
    g.fillStyle = '#e8edf2'; g.font = '600 18px sans-serif'; g.textAlign = 'left'; g.textBaseline = 'middle';
    g.fillText(`${this.s.profileName}  ·  ${this.holds.filter((h) => !h.ghost).length} holds  ·  ${this.s.wall.wm} × ${this.s.wall.hm} m  ·  BoulderVision`, 14, RH + bar / 2);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
    downloadBlob(`${this.s.profileName.replace(/\W+/g, '_')}_holds.png`, blob);
  }

  // ---------- navigation ----------
  async goStep(step) {
    this.set({ step, mode: 'setup', selected: null });
    if (step === 'holds' && !this.holds.length && !this.analysis && this.Himg2wall && this.source.active && !this.s.detect.busy) this.runDetect();
  }
}

export const app = new App();
if (typeof window !== 'undefined') { window.__bv = app; app._PoseEngine = PoseEngine; } // handy for the e2e test and the diagnostics page
