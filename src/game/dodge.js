// Dodge (v3): red blocks fall down the wall, keep your body out of them.
//
// Built for a slow LED link and a climber who never looks at the phone:
//   - the wall shows only what matters: blocks (red, a new one violet at the top), your hands (cyan) and feet (orange),
//     a body part inside a block (yellow). No status strips, no effects while playing. At most ~16 LEDs per frame.
//   - the picture changes only on real events: blocks move in one common beat, a hand or foot LED only moves when the limb
//     is clearly nearer to another LED (hysteresis), so pose jitter never costs a Bluetooth frame.
//   - it starts with a readiness check (the game only counts once the camera sees you and the pipeline is fast enough),
//     pauses on its own when you are lost or the app was interrupted, and resumes with a short freeze, never with a jump.
//   - problems are reported as `state().problem` codes; the caller speaks them (see gamesController).
//
// Pure logic: no DOM, no Bluetooth, no camera. Coordinates are straightened-wall px (x right, y down).

/** Light colours, chosen to stay distinct on the board's 3-3-2 bit colours. */
export const DODGE_COLORS = Object.freeze({
  block: { r: 255, g: 0, b: 0 },
  warn: { r: 160, g: 0, b: 255 },         // a new block waiting at the top: violet (the old dim orange was not seen on the wall, and orange = feet)
  hit: { r: 255, g: 255, b: 255 },        // the block that just cost a life
  hand: { r: 0, g: 255, b: 255 },
  foot: { r: 255, g: 140, b: 0 },
  touch: { r: 255, g: 255, b: 0 },        // a hand or foot inside a falling block
  ready: { r: 60, g: 60, b: 60 },         // readiness check: one dim dot in the middle
  countdown: { r: 255, g: 255, b: 255 },
  go: { r: 0, g: 255, b: 0 },
  paused: { r: 255, g: 150, b: 0 },       // the four corners: the game waits
  over: { r: 255, g: 0, b: 0 },
  record: { r: 0, g: 255, b: 0 },
});

export const DODGE_LEVELS = Object.freeze({
  // stepMs: one LED row per step, from startStepMs to minStepMs over rampS seconds; blocks: how many fall at once
  easy:   { lives: 5, startStepMs: 1000, minStepMs: 700, startBlocks: 2, maxBlocks: 4, spawnMs: 2600, minSpawnMs: 1700, aim: 0.35, graceMs: 450, rampS: 150 },
  medium: { lives: 3, startStepMs: 850,  minStepMs: 560, startBlocks: 2, maxBlocks: 5, spawnMs: 2200, minSpawnMs: 1300, aim: 0.45, graceMs: 350, rampS: 150 },
  hard:   { lives: 3, startStepMs: 700,  minStepMs: 450, startBlocks: 3, maxBlocks: 6, spawnMs: 1800, minSpawnMs: 1000, aim: 0.55, graceMs: 250, rampS: 120 },
});

export const DODGE_CFG = Object.freeze({
  blockCols: 2,             // a block is two LED columns wide, one row high
  warnSteps: 3,             // a new block waits this many steps in the top row before it falls
  invulnerableMs: 1_500,    // after a hit nothing else costs a life for this long
  hitFlashMs: 700,
  bodyCm: 70,               // body width assumed until the pose measures it
  maxBodyCm: 160,
  gapMarginCm: 30,          // a gap between blocks is either closed or at least body + this
  shrinkCm: 3,              // a body part must be this far inside a block to count
  comfortCmS: 15,           // sideways speed a climber manages without hurrying
  reactS: 0.8,              // time to notice a new block
  pitchCm: 17,              // LED spacing assumed without an LED map (screen only)
  // readiness check and pauses
  checkSeenMs: 2_000,       // the body must be seen this long without a break before the countdown
  checkMaxMs: 15_000,       // a slow pipeline is reported, and after this long the game starts anyway
  countdownMs: 3_000,
  goMs: 700,
  lostGraceMs: 1_500,       // the body may be lost this long before the game pauses
  interruptMs: 500,         // a gap between two updates longer than this = the app was interrupted (screen off, other app)
  resumeFreezeMs: 1_500,    // after a pause the blocks stand still this long before they move again
  // limbs: a limb moves to another LED only when that one is nearer by this share of the LED spacing
  limbHysteresis: 0.25,
  limbMaxDist: 1.2,         // ... and the limb is within this many LED spacings of it (else it is not shown)
  // pipeline health (ms / fps): worse than this is reported in the readiness check
  minPoseFps: 8,
  maxWallMs: 400,
  sweepRowMs: 110,
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const LIMBS = ['LH', 'RH', 'LF', 'RF'];

/** LED rows of the playing field: [{y, leds:[{pos, x}]}] top to bottom; without a map, a virtual grid (pos null). */
export function dodgeGrid(wall) {
  const f = wall.field ?? { x0: 0, y0: 0, x1: wall.RW, y1: wall.RH };
  const rows = (wall.ledRows || []).map((r) => ({ y: r.reduce((t, l) => t + l.y, 0) / r.length, leds: r.filter((l) => l.x >= f.x0 && l.x <= f.x1).map((l) => ({ pos: l.pos, x: l.x, y: l.y ?? null })) }))
    .filter((r) => r.leds.length && r.y >= f.y0 && r.y <= f.y1);
  for (const r of rows) for (const l of r.leds) l.y ??= r.y;
  if (rows.length >= 4) return { rows, pitchX: wall.colPitchPx || DODGE_CFG.pitchCm * wall.pxPerCm, pitchY: wall.rowPitchPx || DODGE_CFG.pitchCm * wall.pxPerCm, mapped: true };
  const p = DODGE_CFG.pitchCm * wall.pxPerCm, out = [];
  for (let y = f.y0 + p / 2; y <= f.y1; y += p) { const leds = []; for (let x = f.x0 + p / 2; x <= f.x1; x += p) leds.push({ pos: null, x, y }); out.push({ y, leds }); }
  return { rows: out, pitchX: p, pitchY: p, mapped: false };
}

/**
 * Hands and feet as single LEDs: the LED nearest the limb's point, kept until another LED is clearly nearer. Pure apart from
 * its memory of the last choice per limb.
 */
export class LimbLeds {
  constructor(leds, pitchPx, { hysteresis = DODGE_CFG.limbHysteresis, maxDist = DODGE_CFG.limbMaxDist } = {}) {
    this.leds = leds.filter((l) => l.pos != null);
    this.margin = hysteresis * pitchPx;
    this.maxD = maxDist * pitchPx;
    this.cur = { LH: null, RH: null, LF: null, RF: null };
  }
  /** @param {{LH?: {x,y}[]|null, ...}} limbs points per limb (wall px); the first point is the contact point. @returns {{LH: led|null, ...}} */
  update(limbs) {
    for (const k of LIMBS) {
      const p = limbs?.[k]?.[0];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) { this.cur[k] = null; continue; }
      let best = null, bd = Infinity;
      for (const l of this.leds) { const d = Math.hypot(l.x - p.x, l.y - p.y); if (d < bd) { bd = d; best = l; } }
      if (!best || bd > this.maxD) { this.cur[k] = null; continue; }
      const old = this.cur[k];
      if (old && old !== best && Math.hypot(old.x - p.x, old.y - p.y) - bd < this.margin && Math.hypot(old.x - p.x, old.y - p.y) <= this.maxD) continue; // not clearly nearer: stay
      this.cur[k] = best;
    }
    return this.cur;
  }
}

/**
 * Phases: 'check' (readiness) -> 'ready' (3-2-1) -> 'running' -> 'over'. `paused` can be set in 'running' (and stops the clock).
 * update(now, ctx) with ctx = {body, limbs, tracked, health:{poseFps, wallMs}}; output(now) gives the LEDs; state(now) the
 * screen / sound / speech state.
 */
export class DodgeGame {
  constructor(holds, wall, rand, difficulty = 'medium') {
    if (!(wall.pxPerCm > 0)) throw new Error('A game needs the wall scale (pxPerCm)');
    this.id = 'dodge';
    this.holds = holds;
    this.wall = wall;
    this.field = wall.field ?? { x0: 0, y0: 0, x1: wall.RW, y1: wall.RH };
    this.rand = rand;
    this.difficulty = DODGE_LEVELS[difficulty] ? difficulty : 'medium';
    this.cfg = { ...DODGE_CFG, ...DODGE_LEVELS[this.difficulty] };
    this.grid = dodgeGrid(wall);
    this.cols = Math.max(this.cfg.blockCols + 1, Math.round((this.field.x1 - this.field.x0) / this.grid.pitchX));
    this.colW = (this.field.x1 - this.field.x0) / this.cols;
    this.limbLeds = new LimbLeds(this.grid.rows.flatMap((r) => r.leds), Math.min(this.grid.pitchX, this.grid.pitchY));
    this.phase = 'check';
    this.paused = false;
    this.pauseReason = null;    // 'lost' | 'interrupted'
    this.problem = null;        // readiness / pause problem for speech: 'notSeen' | 'slowPose' | 'slowWall' | 'interrupted'
    this.t = 0;                 // game time (ms): runs only while 'running' and not paused or frozen
    this.lastNow = null;
    this.phaseAt = 0;           // real time the current phase began
    this.seenSince = null;
    this.lostSince = null;
    this.frozenUntil = -Infinity; // real time: blocks stand still after a pause
    this.lives = this.cfg.lives;
    this.blocks = [];           // {id, row, col (left column), waitSteps, hitUntil}
    this.nextId = 1;
    this.nextStepAt = 0;
    this.nextSpawnAt = 0;
    this.inBlockSince = null;
    this.invulnerableUntil = -Infinity;
    this.score = 0;
    this.record = false;
    this.overAt = null;
    this.bodyCm = this.cfg.bodyCm;
    this.seen = false;
    this.limbs = { LH: null, RH: null, LF: null, RF: null };
    this.interruptions = 0;
    this.startedSlow = false;
  }

  get over() { return this.phase === 'over'; }
  get needsBody() { return true; }
  get showsBody() { return false; }
  get rowsN() { return this.grid.rows.length; }
  /** 0 at the start, 1 after rampS seconds of play. */
  get ramp() { return clamp(this.t / 1000 / this.cfg.rampS, 0, 1); }
  stepMs() { return Math.round(this.cfg.startStepMs + (this.cfg.minStepMs - this.cfg.startStepMs) * this.ramp); }
  speedCm() { return this.grid.pitchY / this.wall.pxPerCm / (this.stepMs() / 1000); }
  maxBlocks() { return Math.round(this.cfg.startBlocks + (this.cfg.maxBlocks - this.cfg.startBlocks) * this.ramp); }
  spawnMs() { return this.cfg.spawnMs + (this.cfg.minSpawnMs - this.cfg.spawnMs) * this.ramp; }
  px(cm) { return cm * this.wall.pxPerCm; }
  cm(px) { return px / this.wall.pxPerCm; }

  start(now) { this.lastNow = now; this.phase = 'check'; this.phaseAt = now; }
  _to(phase, now) { this.phase = phase; this.phaseAt = now; }
  finish(now = this.lastNow) { this.phase = 'over'; this.overAt = now; this.paused = false; }

  // ---------- geometry ----------
  /** Rectangle a block covers on the wall (what the wall shows is what counts). */
  rectOf(b) {
    const r = this.grid.rows[b.row], h = this.grid.pitchY / 2;
    return { x0: this.field.x0 + b.col * this.colW, x1: this.field.x0 + (b.col + this.cfg.blockCols) * this.colW, y0: r.y - h, y1: r.y + h };
  }
  /** LEDs of a block: those of its row inside its columns (at least the nearest one). */
  ledsOf(b) {
    const r = this.rectOf(b), leds = this.grid.rows[b.row].leds, inside = leds.filter((l) => l.x >= r.x0 && l.x < r.x1);
    if (inside.length) return inside;
    const cx = (r.x0 + r.x1) / 2;
    return [leds.reduce((best, l) => (Math.abs(l.x - cx) < Math.abs(best.x - cx) ? l : best))];
  }
  rowAt(y) { let best = 0; this.grid.rows.forEach((r, i) => { if (Math.abs(r.y - y) < Math.abs(this.grid.rows[best].y - y)) best = i; }); return best; }
  colAt(x) { return clamp(Math.floor((x - this.field.x0) / this.colW), 0, this.cols - 1); }
  /** Columns a body-wide gap needs. */
  get needCols() { return Math.ceil(this.px(clamp(this.bodyCm, this.cfg.bodyCm, this.cfg.maxBodyCm) + this.cfg.gapMarginCm) / this.colW); }
  _vrow(b) { return b.row - b.waitSteps; }

  /**
   * Free column runs [from, to) left by these blocks. A gap at the field edge counts like any other.
   */
  _runs(blocks) {
    const taken = new Array(this.cols).fill(false);
    for (const b of blocks) for (let i = 0; i < this.cfg.blockCols; i++) taken[b.col + i] = true;
    const runs = []; let start = null;
    for (let c = 0; c <= this.cols; c++) {
      const free = c < this.cols && !taken[c];
      if (free && start == null) start = c;
      if (!free && start != null) { runs.push([start, c]); start = null; }
    }
    return runs;
  }
  /** Blocks on the climber at one moment are those within one body height (in rows). Every such band must leave every gap
   *  between two blocks either closed or body-wide, and at least one body-wide gap. */
  _bandOk(blocks) {
    const runs = this._runs(blocks), need = this.needCols;
    return !runs.some(([a, b]) => a > 0 && b < this.cols && b - a < need) && runs.some(([a, b]) => b - a >= need);
  }
  get bodyRows() { return Math.max(2, Math.ceil(this.px(170) / this.grid.pitchY)); }
  /** Every distinct band (window of bodyRows rows) that contains the virtual row v, with the blocks in it. */
  _bandsAround(blocks, v) {
    const n = this.bodyRows, edges = new Set([v - n, v]);
    for (const b of blocks) { const r = this._vrow(b); if (r >= v - n && r <= v) edges.add(r); if (r >= v && r <= v + n) edges.add(r - n); }
    return [...edges].map((s) => blocks.filter((b) => this._vrow(b) >= s && this._vrow(b) <= s + n));
  }

  /**
   * Is a new block at column `col` fair? All blocks move in one beat, so their distances in rows never change: every band of
   * one body height that will contain the new block must stay fair (see _bandOk), and the climber must be able to reach a
   * body-wide gap before the new block arrives.
   */
  fair(col, body = null) {
    const nb = { col, row: 0, waitSteps: this.cfg.warnSteps }, all = [...this.blocks, nb];
    for (const band of this._bandsAround(all, this._vrow(nb))) if (band.includes(nb) && !this._bandOk(band)) return false;
    if (!body?.centre) return true;
    const near = all.filter((b) => Math.abs(this._vrow(b) - this._vrow(nb)) <= this.bodyRows), need = this.needCols;
    const wide = this._runs(near).filter(([a, b]) => b - a >= need);
    const rowsToBody = Math.max(0, this.rowAt(body.bounds?.y0 ?? body.centre.y)) + this.cfg.warnSteps;
    const reachCols = (this.px(this.cfg.comfortCmS) * Math.max(0, (rowsToBody * this.stepMs()) / 1000 - this.cfg.reactS)) / this.colW;
    const x = (body.centre.x - this.field.x0) / this.colW, bw = (body.bounds ? body.bounds.x1 - body.bounds.x0 : this.px(this.bodyCm)) / 2 / this.colW;
    // falling blocks on the body right now are walls: the climber cannot cross them before they have passed below
    const top = this.rowAt(body.bounds?.y0 ?? body.centre.y), bottom = this.rowAt(body.bounds?.y1 ?? body.centre.y);
    const walls = this.blocks.filter((b) => b.waitSteps === 0 && b.row >= top - 1 && b.row <= bottom).map((b) => [b.col, b.col + this.cfg.blockCols]);
    return wide.some(([a, b]) => {
      const tx = clamp(x, a + need / 2, b - need / 2);
      if (Math.abs(tx - x) > reachCols) return false;
      const lo = Math.min(x, tx) - bw, hi = Math.max(x, tx) + bw;
      return !walls.some(([w0, w1]) => w1 > lo && w0 < hi && !(w1 > x - bw && w0 < x + bw));
    });
  }

  /** A new block in the top row: often above the climber, never unfair, never right on top of a climber up high. */
  _spawn(body) {
    const maxCol = this.cols - this.cfg.blockCols, topRow = body?.bounds ? this.rowAt(body.bounds.y0) : this.rowsN;
    const tooHigh = topRow <= this.cfg.warnSteps + 2;
    for (let attempt = 0; attempt < 12; attempt++) {
      let col;
      if (body?.centre && !tooHigh && this.rand() < this.cfg.aim) col = this.colAt(body.centre.x + (this.rand() * 2 - 1) * this.px(this.bodyCm) * 0.6) - Math.floor(this.cfg.blockCols / 2);
      else col = Math.floor(this.rand() * (maxCol + 1));
      col = clamp(col, 0, maxCol);
      if (tooHigh && body?.bounds) { const r = this.rectOf({ row: 0, col }); if (r.x1 > body.bounds.x0 - this.px(25) && r.x0 < body.bounds.x1 + this.px(25)) continue; }
      if (this.blocks.some((b) => b.waitSteps > 0 && Math.abs(b.col - col) < this.cfg.blockCols * 1.5)) continue; // two warnings side by side read as one
      if (!this.fair(col, body)) continue;
      this.blocks.push({ id: this.nextId++, row: 0, col, waitSteps: this.cfg.warnSteps, hitUntil: -Infinity });
      return true;
    }
    return false;
  }

  _step() {
    for (const b of this.blocks) { if (b.waitSteps > 0) b.waitSteps--; else b.row++; }
    this.blocks = this.blocks.filter((b) => b.row < this.rowsN);
  }

  /** The falling block the body is in, or null. Without a body model, the hand and foot LEDs count. */
  _hitBlock(body) {
    const falling = this.blocks.filter((b) => b.waitSteps === 0);
    if (body?.tracked && body.hitsRect) return falling.find((b) => body.hitsRect(this.rectOf(b), this.cfg.shrinkCm).hit) ?? null;
    for (const l of Object.values(this.limbs)) {
      if (!l) continue;
      const b = falling.find((x) => { const r = this.rectOf(x); return l.x >= r.x0 && l.x <= r.x1 && l.y >= r.y0 && l.y <= r.y1; });
      if (b) return b;
    }
    return null;
  }

  // ---------- the loop ----------
  /** What is wrong with the pipeline right now (null: fine or not measured yet). */
  _pipelineProblem(health) {
    if (!health) return null;
    if (Number.isFinite(health.poseFps) && health.poseFps > 0 && health.poseFps < this.cfg.minPoseFps) return 'slowPose';
    if (Number.isFinite(health.wallMs) && health.wallMs > this.cfg.maxWallMs) return 'slowWall';
    return null;
  }

  update(now, ctx = {}) {
    const gap = this.lastNow == null ? 0 : Math.max(0, now - this.lastNow);
    this.lastNow = now;
    const body = ctx.body ?? null, tracked = !!ctx.tracked && !!body;
    this.seen = tracked;
    if (body?.bounds) this.bodyCm = clamp(this.cm(body.bounds.x1 - body.bounds.x0), this.cfg.bodyCm, this.cfg.maxBodyCm);
    this.limbs = this.limbLeds.update(tracked ? ctx.limbs : null);
    if (tracked) { this.lostSince = null; this.seenSince ??= now; } else { this.seenSince = null; this.lostSince ??= now; }

    if (this.phase === 'check') {
      const problem = !tracked ? 'notSeen' : this._pipelineProblem(ctx.health);
      this.problem = now - this.phaseAt > 3_000 ? problem : null; // give the pipeline a moment before complaining
      const seenLongEnough = tracked && now - this.seenSince >= this.cfg.checkSeenMs;
      const giveUpWaiting = now - this.phaseAt >= this.cfg.checkMaxMs && problem !== 'notSeen';
      if (seenLongEnough && (!problem || giveUpWaiting)) { this.startedSlow = !!problem; this.problem = null; this._to('ready', now); }
      return;
    }
    if (this.phase === 'ready') {
      if (now - this.phaseAt >= this.cfg.countdownMs) { this._to('running', now); this.t = 0; this.nextStepAt = this.stepMs(); this.nextSpawnAt = 0; }
      return;
    }
    if (this.phase !== 'running') return;

    // pauses: lost for a while, or the app did not run (screen off, other app, stalled loop)
    if (gap > this.cfg.interruptMs) { this.paused = true; this.pauseReason = 'interrupted'; this.problem = 'interrupted'; this.interruptions++; }
    else if (!tracked && now - this.lostSince > this.cfg.lostGraceMs) { if (!this.paused) { this.paused = true; this.pauseReason = 'lost'; } this.problem = 'notSeen'; }
    if (this.paused) {
      if (tracked && gap <= this.cfg.interruptMs) { this.paused = false; this.pauseReason = null; this.problem = null; this.frozenUntil = now + this.cfg.resumeFreezeMs; this.inBlockSince = null; }
      return;
    }
    if (now < this.frozenUntil) return; // resuming: the blocks stand still so you can find your place again

    const dt = gap;
    this.t += dt;
    const t = this.t;
    while (t >= this.nextStepAt) { this._step(); this.nextStepAt += this.stepMs(); }
    if (t >= this.nextSpawnAt) {
      if (this.blocks.length < this.maxBlocks()) this._spawn(tracked ? body : null);
      this.nextSpawnAt = t + this.spawnMs();
    }
    const hit = this._hitBlock(tracked ? body : null);
    if (hit && t >= this.invulnerableUntil) {
      this.inBlockSince ??= t;
      if (t - this.inBlockSince >= this.cfg.graceMs) {
        this.lives--;
        hit.hitUntil = t + this.cfg.hitFlashMs;
        this.invulnerableUntil = t + this.cfg.invulnerableMs;
        this.inBlockSince = null;
        if (this.lives <= 0) this.finish(now);
      }
    } else if (!hit) this.inBlockSince = null;
    this.score = Math.floor(t / 1000);
  }

  // ---------- output ----------
  colorOf(b) { return this.t < b.hitUntil ? DODGE_COLORS.hit : b.waitSteps > 0 ? DODGE_COLORS.warn : DODGE_COLORS.block; }

  _centreLeds(n) {
    const row = this.grid.rows[Math.floor(this.rowsN / 2)], cx = (this.field.x0 + this.field.x1) / 2;
    return [...row.leds].sort((a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx)).slice(0, n);
  }
  _cornerLeds() {
    const top = this.grid.rows[0].leds, bottom = this.grid.rows[this.rowsN - 1].leds;
    return [top[0], top[top.length - 1], bottom[0], bottom[bottom.length - 1]];
  }

  /** The wall picture: [{pos, color}], few LEDs, highest priority first (an LED is only drawn once). */
  wallLeds(now = this.lastNow) {
    const out = new Map(), put = (l, c) => { if (l?.pos != null && !out.has(l.pos)) out.set(l.pos, c); };
    const limbs = () => { for (const k of ['LH', 'RH', 'LF', 'RF']) put(this.limbs[k], k[1] === 'H' ? DODGE_COLORS.hand : DODGE_COLORS.foot); };
    if (this.phase === 'over') {
      const row = Math.floor((now - this.overAt) / this.cfg.sweepRowMs);
      if (row < this.rowsN) for (const l of this.grid.rows[row].leds.filter((_, i) => i % 2 === 0)) put(l, this.record ? DODGE_COLORS.record : DODGE_COLORS.over);
    } else if (this.phase === 'check') {
      for (const l of this._centreLeds(1)) put(l, DODGE_COLORS.ready);
      limbs();
    } else if (this.phase === 'ready') {
      const n = Math.max(1, Math.ceil((this.cfg.countdownMs - (now - this.phaseAt)) / 1000));
      for (const l of this._centreLeds(n)) put(l, DODGE_COLORS.countdown);
      limbs();
    } else if (this.paused) {
      for (const l of this._cornerLeds()) put(l, DODGE_COLORS.paused);
      limbs();
    } else {
      if (now - this.phaseAt < this.cfg.goMs) for (const l of this._centreLeds(3)) put(l, DODGE_COLORS.go);
      const falling = this.blocks.filter((b) => b.waitSteps === 0);
      // a hand or foot inside a falling block turns yellow: you see what touches before it costs a life
      for (const k of ['LH', 'RH', 'LF', 'RF']) {
        const l = this.limbs[k];
        if (l && falling.some((b) => { const r = this.rectOf(b); return l.x >= r.x0 && l.x < r.x1 && Math.abs(l.y - this.grid.rows[b.row].y) <= this.grid.pitchY / 2; })) put(l, DODGE_COLORS.touch);
      }
      for (const b of this.blocks) if (this.t < b.hitUntil) for (const l of this.ledsOf(b)) put(l, DODGE_COLORS.hit);
      limbs();
      for (const b of this.blocks) for (const l of this.ledsOf(b)) put(l, this.colorOf(b));
    }
    return [...out].map(([pos, color]) => ({ pos, color }));
  }

  /** Holds under a block (the screen mirror without an LED map). */
  get lit() {
    const m = new Map();
    if (this.phase !== 'running') return m;
    for (const b of this.blocks) { const r = this.rectOf(b), c = this.colorOf(b); for (const h of this.holds) if (!m.has(h.id) && h.cx >= r.x0 && h.cx <= r.x1 && h.cy >= r.y0 && h.cy <= r.y1) m.set(h.id, c); }
    return m;
  }

  output(now = this.lastNow) {
    return {
      lit: this.lit, wallLit: new Map(), flash: new Map(),
      leds: this.wallLeds(now),
      zones: [], marks: [],
      screenZones: this.phase === 'running' ? this.blocks.map((b) => ({ ...this.rectOf(b), color: this.colorOf(b) })) : [],
      limbs: false,             // the game draws hands and feet itself (from the pose, not from hold contacts)
      bodyTint: null, hud: null, fx: null,
    };
  }

  state(now = this.lastNow) {
    const countdown = this.phase === 'ready' ? Math.max(1, Math.ceil((this.cfg.countdownMs - (now - this.phaseAt)) / 1000)) : 0;
    return { phase: this.phase, paused: this.paused, pauseReason: this.pauseReason, problem: this.problem, score: this.score, lives: this.lives, maxLives: this.cfg.lives, countdown, speedCm: Math.round(this.speedCm()), blocks: this.blocks.length, seen: this.seen, startedSlow: this.startedSlow, interruptions: this.interruptions };
  }
}
