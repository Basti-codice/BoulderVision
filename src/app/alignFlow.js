// Camera registration with blinking LEDs, board recognition and the quick check before going live.
// Sub-controller like GamesController: the maths is in cv/register.js, board/alignplan.js and board/identify.js (pure, tested);
// this file only drives camera, board and store. Corners are never touched unless the result passes every check.
import { chromaGreen, spotSignal, findBlobs, windowSearch, ransacHomography, homographySign, wallCornersInImage } from '../cv/register.js';
import { pickAnchors, spreadOrder, packFrames, inView } from '../board/alignplan.js';
import { planBlinks, decodeBlinks, matchCandidates, mergeCandidates, MIN_GAP_CM } from '../board/identify.js';
import { applyH, invert3, isValidQuad } from '../core/geometry.js';
import { wallSize } from '../core/wall.js';
import { getBoardProfile, setBoardProfile } from '../board/nicknames.js';
import * as profiles from '../store/profiles.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GREEN = { r: 0, g: 255, b: 0 };
const SETTLE_MS = 450;            // BLE write + the camera's own delay until a lit LED is in the picture (wall tests: 100-400 ms)
const REFINE_LEDS = 48;           // known LEDs predicted and lit in stage 2
const MAX_LEDS_FRAME = 20;        // per frame: small power supplies, short Bluetooth frames
const REFINE_CM = 3;              // inlier distance of the final fit (wall cm)
const ACCEPT_RMS_CM = 3.5;        // worse than this: corners are left alone
const MIN_INLIERS = 8;
const DRIFT_WARN = 5;             // mean change of the dark frame (chroma levels) that means auto exposure moved
const QUICK_LEDS = 10;
const QUICK_OK_CM = 3;            // median error of the quick check above which the full alignment runs

/** Wall corners may lie outside the picture (a catalogue board adds a margin around its LEDs), but not absurdly far: that is a bad fit. */
const cornersNear = (c, w, h) => c.every(([x, y]) => x > -0.6 * w && x < 1.6 * w && y > -0.6 * h && y < 1.6 * h);
const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };

export class AlignFlow {
  constructor(app) { this.app = app; this.manual = false; this.trace = []; }

  // ---------- helpers ----------
  _al(p) { const a = this.app; a.set({ board: { ...a.s.board, align: { ...a.s.board.align, ...p } } }); }
  _recog(p) { const a = this.app; a.set({ board: { ...a.s.board, recog: { ...a.s.board.recog, ...p } } }); }
  _reg(p) { this.app.set({ reg: { ...this.app.s.reg, ...p } }); }
  /** One entry in the debug log ('align' section) and in the trace of the report (not clipped like the ring buffer). */
  log(data) { this.app.log('align', data); this.trace.push({ t: Math.round(performance.now()), ...(typeof data === 'object' ? data : { msg: data }) }); if (this.trace.length > 80) this.trace.shift(); }
  /** For the debug report: current state plus the frame-by-frame trace of the last runs. */
  report() { const s = this.app.s; return { reg: s.reg, align: { message: s.board.align.message, ok: s.board.align.ok }, recog: { status: s.board.recog.status, message: s.board.recog.message }, quickCheck: s.quickCheck, trace: this.trace }; }
  get ready() { const a = this.app; return !!a.board?.connected && a.s.board.leds.length >= 8 && a.source.active && a.source.kind !== 'image'; }

  /** Average of n fresh camera frames as one chroma channel (G - (R+B)/2): all a green LED needs, 4x less memory than RGBA. */
  async _grab(n, w, h) {
    const src = this.app.source, acc = new Float32Array(w * h);
    for (let k = 0; k < n; k++) {
      await this.app._waitFrames(2);
      if (src.width !== w || src.height !== h) throw new Error('The camera picture changed size during the alignment. Try again.');
      const c = chromaGreen(src.ctx.getImageData(0, 0, w, h).data);
      for (let i = 0; i < acc.length; i++) acc[i] += c[i];
    }
    if (n > 1) for (let i = 0; i < acc.length; i++) acc[i] /= n;
    return acc;
  }
  async _show(positions) { await this.app.board.setLeds(positions.map((pos) => ({ pos, ...GREEN }))); await sleep(SETTLE_MS); }
  async _dark(w, h, n = 3) { await this.app.board.allOff(); await sleep(500); return this._grab(n, w, h); }
  /** Image pixels per wall pixel around (x, y) for the wall -> image map Hi (to turn a wall radius into a search radius). */
  _scaleAt(Hi, x, y) { const a = applyH(Hi, x, y), b = applyH(Hi, x + 20, y), c = applyH(Hi, x, y + 20); return (Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.hypot(c[0] - a[0], c[1] - a[1])) / 40; }
  async _lockCamera() { if (this.app.s.cam.kind === 'camera') { const r = await this.app.lockCamera(true); if (!r.ok) this.log({ lock: r.reason }); } }
  /** Mean absolute change between two dark frames: the camera's auto exposure moving during the flow shows up here. */
  _drift(a, b) { let s = 0, n = 0; for (let i = 0; i < a.length; i += 13) { s += Math.abs(a[i] - b[i]); n++; } return s / n; }

  // ---------- full alignment ----------
  /**
   * Stage 1: ~6 anchor LEDs one at a time (nothing is known about the picture yet) -> coarse homography.
   * Stage 2: ~48 more known LEDs, predicted by it, lit in 2-3 frames with no two closer than 25 cm; each frame searches a window
   * around every prediction and refits, so later frames use a better prediction. A hand or a person hides some LEDs and
   * produces false spots, which is why many LEDs are used and the fit is RANSAC instead of the four corners.
   * Returns {ok, message, ...numbers}; sets the corners only when ok.
   */
  async run({ fromSaved = false } = {}) {
    const app = this.app, leds = app.s.board.leds, { RW, RH, pxPerCm } = app.wallDims, t0 = performance.now();
    if (!app.board?.connected || leds.length < 8) { const message = 'Needs a connected board and a finished LED scan.'; app.toast(message, 'error'); return { ok: false, message }; }
    if (!app.source.active || app.source.kind === 'image') { const message = 'Start the camera first: a photo cannot show the LEDs.'; app.toast(message, 'error'); return { ok: false, message }; }
    const w = app.source.width, h = app.source.height, step = (message) => this._al({ running: true, message });
    this._al({ running: true, message: 'Locking the camera…', ok: null });
    const rec = { start: true, leds: leds.length, image: `${w}x${h}`, wall: `${RW}x${RH}`, fromSaved };
    try {
      await this._lockCamera();
      const dark0 = await this._dark(w, h);

      // stage 1: anchors, one LED per frame
      const anchors = pickAnchors(leds, RW, RH), src = [], dst = [], stat = [];
      for (let k = 0; k < anchors.length; k++) {
        step(`Finding the board: LED ${k + 1} of ${anchors.length}…`);
        await this._show([anchors[k].pos]);
        const st = {}, blobs = findBlobs(spotSignal(await this._grab(2, w, h), dark0, w, h), w, h, {}, st);
        stat.push(blobs.length); if (blobs[0]) { src.push([blobs[0].x, blobs[0].y]); dst.push([anchors[k].x, anchors[k].y]); }
        this.log({ stage: 1, frame: k, lit: 1, spots: blobs.length, wide: st.rejectedWide, thr: +st.thr.toFixed(1), ms: Math.round(performance.now() - t0) });
      }
      await app.board.allOff();
      if (src.length < 4) throw new Error(`Saw only ${src.length} of ${anchors.length} reference LEDs. Make sure the whole board is in the camera picture and the lights are on.`);
      const coarse = ransacHomography(src, dst, { thresh: 15 * pxPerCm, minInliers: src.length >= 5 ? 5 : 4, seed: 11 });
      if (!coarse) throw new Error('The reference LEDs do not form a consistent picture. Hold the phone still and keep people away from the board.');
      let pairsS = coarse.inliers.map((i) => src[i]), pairsD = coarse.inliers.map((i) => dst[i]), fit = coarse;
      this.log({ stage: 1, done: true, found: src.length, inliers: coarse.inliers.length, rmsCm: +(coarse.rms / pxPerCm).toFixed(2) });

      // stage 2: predicted LEDs in a few frames
      const used = new Set(anchors.map((l) => l.pos));
      let Hi = invert3(coarse.H);
      const pool = inView(leds.filter((l) => !used.has(l.pos)), (x, y) => applyH(Hi, x, y), w, h);
      const order = spreadOrder(pool, REFINE_LEDS, anchors), frames = packFrames(order, { minGap: MIN_GAP_CM * pxPerCm, maxPerFrame: MAX_LEDS_FRAME, maxFrames: 3 });
      let seenTotal = 0, litTotal = 0;
      for (let f = 0; f < frames.length; f++) {
        step(`Checking ${order.length} more LEDs: frame ${f + 1} of ${frames.length}…`);
        await this._show(frames[f].map((l) => l.pos));
        const st = {}, blobs = findBlobs(spotSignal(await this._grab(2, w, h), dark0, w, h), w, h, {}, st);
        Hi = invert3(fit.H);
        const rCm = Math.max(6, Math.min(14, 3 * fit.rms / pxPerCm + 3)), preds = frames[f].map((l) => applyH(Hi, l.x, l.y));
        const found = windowSearch(blobs, preds, frames[f].map((l) => rCm * pxPerCm * this._scaleAt(Hi, l.x, l.y)));
        let n = 0; found.forEach((m, i) => { if (m) { pairsS.push([m.x, m.y]); pairsD.push([frames[f][i].x, frames[f][i].y]); n++; } });
        seenTotal += n; litTotal += frames[f].length;
        const nf = ransacHomography(pairsS, pairsD, { thresh: REFINE_CM * pxPerCm, minInliers: 4, seed: 21 + f });
        if (nf) fit = nf;
        this.log({ stage: 2, frame: f, lit: frames[f].length, spots: blobs.length, wide: st.rejectedWide, matched: n, searchCm: +rCm.toFixed(1), inliers: fit.inliers.length, of: pairsS.length, rmsCm: +(fit.rms / pxPerCm).toFixed(2), ms: Math.round(performance.now() - t0) });
      }
      await app.board.allOff(); await sleep(300);
      const dark1 = await this._grab(2, w, h), drift = this._drift(dark0, dark1);

      // verdict
      const inl = fit.inliers.length, rmsCm = fit.rms / pxPerCm;
      let cx = 0, cy = 0; for (const i of fit.inliers) { cx += pairsS[i][0]; cy += pairsS[i][1]; } cx /= inl; cy /= inl;
      let H = fit.H, mirrored = homographySign(H, cx, cy) < 0;
      if (mirrored) { // the picture is mirrored relative to the board: fit again on the flipped points and flip the camera setting
        const f2 = ransacHomography(pairsS.map(([x, y]) => [w - x, y]), pairsD, { thresh: REFINE_CM * pxPerCm, minInliers: 4, seed: 31 });
        if (!f2) throw new Error('The picture is mirrored and could not be corrected. Switch the Mirror setting in the Camera step and try again.');
        H = f2.H;
      }
      const corners = wallCornersInImage(H, 0, 0, RW, RH);
      const summary = { done: true, found: seenTotal, lit: litTotal, inliers: inl, of: pairsS.length, rmsCm: +rmsCm.toFixed(2), mirrored, drift: +drift.toFixed(2), exposureLocked: app.s.cam.locked, ms: Math.round(performance.now() - t0) };
      this.log({ ...rec, ...summary, corners: corners?.map((p) => p.map(Math.round)) });
      if (inl < MIN_INLIERS) throw new Error(`Only ${inl} LEDs agree (need ${MIN_INLIERS}). Keep the board free of people and try again.${drift > DRIFT_WARN ? ' The camera exposure changed during the alignment: lock it in the Camera step.' : ''}`);
      if (rmsCm > ACCEPT_RMS_CM) throw new Error(`The LEDs do not line up well enough (error ${rmsCm.toFixed(1)} cm). Check the camera picture and try again.${drift > DRIFT_WARN ? ' The camera exposure changed during the alignment.' : ''}`);
      if (!corners || !isValidQuad(corners) || !cornersNear(corners, w, h)) throw new Error('The alignment result is not plausible. Align the corners manually.');
      if (mirrored) app.setOrientation({ mirror: !app.s.cam.mirror });
      app.setCorners(corners, { fromAlign: true });
      const message = `Aligned with ${inl} LEDs (error ${rmsCm.toFixed(1)} cm)${mirrored ? ', picture mirrored' : ''}${drift > DRIFT_WARN ? ' - exposure moved, check the result' : ''}.`;
      this._al({ running: false, message, ok: true, rmsCm, inliers: inl });
      this._reg({ state: 'aligned', fromSaved, rmsCm, inliers: inl, at: Date.now() });
      app.toast(message, 'ok');
      this.remember();
      return { ok: true, message, inliers: inl, rmsCm, mirrored, corners };
    } catch (e) {
      try { await app.board.allOff(); } catch { /* ignore */ }
      this.log({ failed: e.message, ms: Math.round(performance.now() - t0) });
      this._al({ running: false, message: e.message, ok: false }); this._reg({ state: 'failed', fromSaved });
      app.toast(e.message, 'error');
      return { ok: false, message: e.message };
    }
  }

  /**
   * Before going live: ~10 known LEDs in ONE frame, compared with where the current corners predict them. Fast (about 3 s) and
   * silent when all is well; a median error above 3 cm (phone nudged, tripod knocked) runs the full alignment. Never blocks:
   * an inconclusive check (few spots seen) is logged and ignored.
   */
  async quickCheck() {
    const app = this.app, H = app.Himg2wall, leds = app.s.board.leds;
    if (!this.ready || !H || app.s.reg.state !== 'aligned') return { ok: true, skipped: true };
    const { pxPerCm } = app.wallDims, w = app.source.width, h = app.source.height, t0 = performance.now();
    const Hi = invert3(H), pool = inView(leds, (x, y) => applyH(Hi, x, y), w, h, 0.06 * w);
    const [frame] = packFrames(spreadOrder(pool, QUICK_LEDS * 2), { minGap: MIN_GAP_CM * pxPerCm, maxPerFrame: QUICK_LEDS, maxFrames: 1 });
    if (!frame || frame.length < 6) return { ok: true, skipped: true };
    try {
      await this._lockCamera();
      const dark = await this._dark(w, h, 2);
      await this._show(frame.map((l) => l.pos));
      const blobs = findBlobs(spotSignal(await this._grab(2, w, h), dark, w, h), w, h);
      await app.board.allOff();
      const found = windowSearch(blobs, frame.map((l) => applyH(Hi, l.x, l.y)), frame.map((l) => 10 * pxPerCm * this._scaleAt(Hi, l.x, l.y)));
      const errs = []; found.forEach((m, i) => { if (m) { const [x, y] = applyH(H, m.x, m.y); errs.push(Math.hypot(x - frame[i].x, y - frame[i].y) / pxPerCm); } });
      const med = median(errs), conclusive = errs.length >= Math.max(5, frame.length / 2), ok = !conclusive || med <= QUICK_OK_CM;
      this.log({ quick: true, lit: frame.length, seen: errs.length, medianCm: conclusive ? +med.toFixed(2) : null, ok, ms: Math.round(performance.now() - t0) });
      return { ok, medianCm: med, seen: errs.length, conclusive };
    } catch (e) { try { await app.board.allOff(); } catch { /* ignore */ } this.log({ quick: true, failed: e.message }); return { ok: true, skipped: true }; }
  }

  // ---------- recognition ----------
  /**
   * Candidates for identify.js: catalogue boards of the connected board's brand (if board data is imported) plus saved profiles with
   * an LED map. A profile of the same layout as a catalogue board folds into it (see mergeCandidates): the catalogue wins, the name stays.
   */
  async candidates() {
    const own = [];
    for (const p of await profiles.ledMaps()) own.push({ key: p.id, name: p.name, leds: p.leds, pxPerCm: wallSize(p.wall?.wm || 3.6, p.wall?.hm || 3.6).pxPerCm });
    const cat = this.app.catalog.candidates(this.app.s.board.name);
    return cat.length ? mergeCandidates(own, cat) : own;
  }

  /** Blink a coded set of LEDs and find which candidate board shows it. Returns {status, best, matches, ...}. */
  async recognise() {
    const app = this.app, t0 = performance.now(), cands = await this.candidates();
    this.cands = cands;
    if (!cands.length) return { status: 'none', message: 'No saved board has an LED map yet.' };
    const w = app.source.width, h = app.source.height, plan = planBlinks(cands), step = (message) => this._recog({ running: true, message });
    try {
      await this._lockCamera();
      step('Looking at the board…');
      const dark = await this._dark(w, h);
      await this._show(plan.frames[1].positions);
      const ref = spotSignal(await this._grab(3, w, h), dark, w, h), codeSigs = [];
      for (const f of plan.frames.slice(2)) {
        step(`Reading the board: pattern ${f.index + 1} of ${plan.B}…`);
        await this._show(f.positions);
        codeSigs.push(spotSignal(await this._grab(2, w, h), dark, w, h));
      }
      await app.board.allOff();
      const { obs, stats } = decodeBlinks(plan, ref, codeSigs, w, h);
      const res = matchCandidates(cands, obs, plan.leds.map((l) => l.pos), w, h);
      this.log({ recognise: true, candidates: cands.length, probe: plan.leds.length, frames: plan.frames.length, ...stats, status: res.status, fits: res.fits.map((f) => ({ name: f.name, known: f.known, inliers: f.inliers, rms: +f.rms.toFixed(2), score: +f.score.toFixed(1), mirrored: f.mirrored })), ms: Math.round(performance.now() - t0) });
      return { ...res, observed: obs.length };
    } catch (e) { try { await app.board.allOff(); } catch { /* ignore */ } this.log({ recognise: true, failed: e.message }); return { status: 'none', message: e.message }; }
  }

  /** Profile remembered for the connected board (by device id, else by the serial in its Bluetooth name) if it still exists. */
  rememberedProfile() {
    const t = this.app.board?.t; if (!t) return '';
    const id = getBoardProfile(t.id, t.name);
    return id && this.app.s.profiles.some((p) => p.id === id) ? id : '';
  }
  /** Remember that the connected board belongs to the loaded profile (only called after the camera confirmed it). */
  remember() {
    const a = this.app, t = a.board?.t;
    if (!t || !a.s.profileId || a.s.board.leds.length < 8 || !a.board.connected) return;
    setBoardProfile(t.id, t.name, a.s.profileId);
  }

  /**
   * Board connected in Kilter mode: remembered profile or recognition, then the alignment. One call, no taps.
   * On any failure the person lands in the normal manual flow with a clear message.
   */
  async autoSetup() {
    const a = this.app;
    if (!a.board?.connected) return;
    if (!(a.source.active && a.source.kind !== 'image')) { this._recog({ status: 'idle', message: 'Start the camera to set up this board automatically.' }); return; }
    await a._exclusive(async () => {
      this.manual = false;
      this._recog({ running: true, status: 'running', message: 'Recognising the board…', choices: [] });
      let key = this.rememberedProfile(), via = key ? 'remembered' : '';
      if (!key) {
        const res = await this.recognise();
        if (res.status === 'match' && this._candidate(res.best.key)?.catalog) { this._recog({ running: false, status: 'match', message: '', choices: [] }); await this._enterCatalog(this._candidate(res.best.key), 'camera'); return; }
        if (res.status === 'match') { key = res.best.key; via = 'camera'; }
        else if (res.status === 'ambiguous') { this._recog({ running: false, status: 'ambiguous', message: 'Several boards look the same from here. Which one is this?', choices: res.matches.map((m) => ({ key: m.key, name: m.name })) }); return; }
        else { this._recog({ running: false, status: 'none', message: 'Not recognised - set up manually.' }); a.toast('Not recognised - set up manually.'); return; }
      }
      this._recog({ running: false, status: 'match', message: '', choices: [] });
      await this._enter(key, via);
    });
  }
  /** Ambiguous result: the person picked one. */
  pick(key) {
    return this.app._exclusive(async () => {
      this._recog({ running: false, status: 'match', message: '', choices: [] });
      const c = this._candidate(key);
      if (c?.catalog) await this._enterCatalog(c, 'picked'); else await this._enter(key, 'picked');
    });
  }
  _candidate(key) { return this.cands?.find((c) => c.key === key) || null; }

  /** A catalogue board is the one in front of the camera (recognised, picked or chosen by hand): make it the profile, then align on its exact LED positions. */
  async _enterCatalog(cand, via) {
    const a = this.app;
    await a.catalog.enter(cand.key, { profiles: cand.profiles || [] });
    this.log({ catalog: cand.key, via, profile: a.s.profileName });
    a.set({ step: 'board' });
    const r = await this.run({ fromSaved: true });
    if (r.ok) { this.remember(); this._recog({ message: `${a.s.profileName} - ready` }); } else this._recog({ status: 'idle', message: '' });
    return r;
  }
  /** "Choose board manually": the person names the board model; no recognition, the same alignment follows. */
  chooseBoard(key) {
    const a = this.app;
    if (!a.catalog.board(key)) return Promise.resolve();
    return a._exclusive(async () => {
      this.manual = false;
      this._recog({ running: false, status: 'match', message: '', choices: [] });
      this.cands = [{ key, catalog: true, profiles: [] }];
      if (!this.ready) { await a.catalog.enter(key); a.set({ step: 'board' }); a.toast('Board set. Connect the board and start the camera, then press Align.'); return; }
      await this._enterCatalog(this.cands[0], 'manual');
    });
  }

  async _enter(key, via) {
    const a = this.app;
    if (key !== a.s.profileId) await a.loadProfile(key);
    this.log({ profile: a.s.profileName, via });
    a.set({ step: 'board' });
    const r = await this.run({ fromSaved: true });
    if (r.ok) { this.remember(); this._recog({ message: `${a.s.profileName} - ready` }); } else this._recog({ status: 'idle', message: '' });
  }

  /** Board connected (status event): start the automatic setup in Kilter mode on a real camera. */
  onConnected() {
    const a = this.app;
    if (!a.s.kilter || a.s.demo || a.tracking || a._reconnecting || this._pending) return;
    this._pending = setTimeout(() => { this._pending = null; this.autoSetup().catch((e) => { this.log({ autoSetup: e.message }); }); }, 400);
  }

  // ---------- live / games ----------
  /** One tap re-align while tracking: tracking pauses, the alignment runs, tracking resumes in the same view. */
  async realign() {
    const a = this.app, mode = a.s.mode, was = a.tracking;
    if (was) await a.stopLive();
    await a._exclusive(async () => { await this.run({ fromSaved: a.s.reg.fromSaved }); });
    if (was && a.s.reg.state === 'aligned') await a.startLive(mode);
  }
  /** Go live with the optional quick check first. */
  async goLive(mode = 'live') {
    const a = this.app;
    if (a.s.quickCheck && this.ready && a.s.reg.state === 'aligned') {
      await a._exclusive(async () => {
        this._al({ running: true, message: 'Checking the alignment…' });
        const q = await this.quickCheck();
        if (q.ok) { this._al({ running: false, message: '' }); return; }
        this._al({ message: `Camera moved (${q.medianCm.toFixed(1)} cm): aligning again…` });
        await this.run({ fromSaved: a.s.reg.fromSaved });
      });
    }
    return a.startLive(mode);
  }
}
