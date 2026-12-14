// Climbing games driven by the live body and hand/foot contacts. Pure logic: no DOM, no Bluetooth, deterministic with a seeded
// random generator, so every rule can be unit tested.
//
// A game sees the playable holds (wall pixels), the climber's body (BodyModel from ./body.js, may be null) and the hand/foot
// contacts ({LH,RH,LF,RF} -> hold id | null). update(now, ctx) advances it (ctx = {contacts, body, tracked}); output(now) says what
// the wall shows:
//   lit      Map holdId -> {r,g,b}       target holds / flashes (also drawn on screen)
//   flash    Map holdId -> {r,g,b}       the short feedback inside lit (a collected coin): it stays visible under a hand
//   zones    [{x0,y0,x1,y1,color}]       rectangles in wall px; every LED inside lights, bound to a hold or not (obstacles)
//   marks    [{x,y,r,color}]             round things in wall px; every LED within r lights (the chaser)
//   hud      {top, left, bottom}         status strips for the wall (see wallhud.js)
//   fx       {kind: 'countdown'|'go'|'sweep'|'lost', ...} | null
//   bodyTint {r,g,b} | null              the stick figure flashes in this colour (a hit)
// state(now) is the small summary for the screen HUD.
//
// All timing is GAME time: it stops while the climber is not tracked for longer than TRACKING_GRACE_MS (a lost pose must never
// cost a life). Which holds are "playable" (they have an LED, they are not part of the status strips) is decided by the caller: a
// hold without light would be an invisible target or trap.

import { GO_MS } from './wallhud.js';

/** Light colours (3-3-2 bit friendly on the LED board). */
export const COLORS = {
  coin: { r: 255, g: 200, b: 0 },
  coinSoon: { r: 255, g: 90, b: 0 },
  golden: { r: 255, g: 255, b: 255 },
  collected: { r: 0, g: 255, b: 0 },
  danger: { r: 255, g: 0, b: 0 },
  warn: { r: 110, g: 40, b: 0 },
  hit: { r: 255, g: 255, b: 255 },
  speed: { r: 0, g: 120, b: 255 },
  time: { r: 0, g: 255, b: 0 },
  timeLow: { r: 255, g: 200, b: 0 },
  record: { r: 0, g: 255, b: 0 },
  body: { r: 0, g: 48, b: 150 },         // the stick figure: dim blue (hands and feet keep cyan / orange on top)
  overlap: { r: 255, g: 255, b: 0 },     // a body LED inside an obstacle: you are touching it (yellow: distinct from red, hunter and hand colours on the 3-3-2 board)
  hunter: { r: 255, g: 0, b: 255 },
  hunterFrozen: { r: 90, g: 0, b: 110 },
  freeze: { r: 120, g: 255, b: 0 },      // lime: neither the green flash nor the cyan of a hand
  you: { r: 0, g: 80, b: 255 },          // Dodge: the holds your hands and feet are on (one colour for all four)
  countdown: { r: 255, g: 255, b: 255 },
  go: { r: 0, g: 255, b: 0 },
  paused: { r: 255, g: 150, b: 0 },      // the camera lost the climber: the game waits
};

/**
 * The games on offer. A game is a class below with start / update / output / state; this list is what the Games area
 * shows. unit: how the score is written (and what "best" means); options: which settings the game uses (see OPTIONS).
 */
export const GAMES = [
  { id: 'coins', title: 'Coins', unit: 'points', options: ['difficulty'], blurb: 'Grab the lit coin holds with your hands. Quick grabs build a combo (up to x3). 60 seconds.' },
  { id: 'dodge', title: 'Dodge', unit: 'seconds', noHud: true, options: ['difficulty', 'limbs'], blurb: 'Red blocks fall down the wall step by step; a new one waits dim orange at the top first. Keep your whole body out of them. Gaps are always wide enough for you. Corners amber: the camera lost you, the game waits.' },
  { id: 'chaser', title: 'Chaser', unit: 'seconds', options: ['difficulty'], blurb: 'A purple light hunts you across the wall and gets faster. Keep your whole body away from it; grab the green hold to freeze it for a few seconds.' },
];
/** Settings a game can ask for (GAMES[].options); the Games area draws them. */
export const OPTIONS = {
  difficulty: { id: 'difficulty', label: 'Difficulty', choices: [{ id: 'easy', title: 'Easy' }, { id: 'medium', title: 'Medium' }, { id: 'hard', title: 'Hard' }] },
  limbs: { id: 'limbs', label: 'Show the holds your hands and feet are on (blue)' },
};
export const DIFFICULTIES = OPTIONS.difficulty.choices;
/** Records are kept per game and difficulty. */
export const recordKey = (id, difficulty = 'medium') => `${id}:${difficulty}`;
/** "12 points" / "47 s" */
export const formatScore = (id, value) => { const g = GAMES.find((x) => x.id === id); return g?.unit === 'seconds' ? `${value} s` : `${value}`; };

const HAND_LIMBS = ['LH', 'RH'];
const LIMBS = ['LH', 'RH', 'LF', 'RF'];
const NO_CONTACTS = { LH: null, RH: null, LF: null, RF: null };

/** The game clock stops when the climber has not been tracked for this long. */
export const TRACKING_GRACE_MS = 1500;
/** A gap between two updates longer than this (hidden tab, stalled loop) does not count as game time. */
export const MAX_FRAME_GAP_MS = 250;

/** Per difficulty. Medium is the reference. */
const COINS_LEVELS = {
  easy:   { duration: 60_000, simultaneous: 3, ttl: 18_000, reachMinCm: 25, reachMaxCm: 80,  comboWindow: 10_000 },
  medium: { duration: 60_000, simultaneous: 2, ttl: 14_000, reachMinCm: 35, reachMaxCm: 110, comboWindow: 8_000 },
  hard:   { duration: 60_000, simultaneous: 2, ttl: 9_000,  reachMinCm: 45, reachMaxCm: 150, comboWindow: 6_000 },
};
const COINS = {
  countdown: 2_000,         // ms of "get ready" before the first coin
  comboMax: 3,
  goldenEvery: 5,           // every 5th coin is worth more
  goldenValue: 3,
  flash: 450,               // ms a collected hold stays green
  soonMs: 3_000,            // a coin changes colour this long before it disappears
};

/**
 * Dodge. Single blocks (a couple of LEDs wide, one LED row high) fall down the wall in steps, all in the same beat: the wall
 * only needs a new picture when they step, which a slow Bluetooth link can keep up with. A new block first waits dim in the
 * top row (warning), then falls red. Blocks never leave a gap narrower than the body: two blocks that are on the climber at the
 * same time either overlap or leave room for the whole body. The climber's whole body counts; a hit is judged on the block
 * positions the wall shows.
 */
const DODGE_LEVELS = {
  // stepMs: one LED row down per step, from startStepMs to minStepMs over rampS seconds; blocks: how many fall at once (grows the same way)
  easy:   { lives: 5, startStepMs: 1000, minStepMs: 700, startBlocks: 2, maxBlocks: 4, spawnMs: 2600, minSpawnMs: 1700, blockLeds: 2, aim: 0.35, graceMs: 450, rampS: 150 },
  medium: { lives: 3, startStepMs: 850,  minStepMs: 560, startBlocks: 2, maxBlocks: 5, spawnMs: 2200, minSpawnMs: 1300, blockLeds: 2, aim: 0.45, graceMs: 350, rampS: 150 },
  hard:   { lives: 3, startStepMs: 700,  minStepMs: 450, startBlocks: 3, maxBlocks: 6, spawnMs: 1800, minSpawnMs: 1000, blockLeds: 2, aim: 0.55, graceMs: 250, rampS: 120 },
};
const DODGE = {
  countdown: 3_000,
  warnSteps: 3,             // a new block waits this many steps in the top row before it falls
  invulnerableMs: 1_500,    // after a hit nothing else can cost a life for this long
  hitFlash: 700,
  bodyCm: 70,               // body width assumed until the pose says otherwise
  maxBodyCm: 160,
  gapMarginCm: 30,          // a gap between blocks is either closed or at least body + this
  shrinkCm: 3,
  comfortCmS: 15,           // sideways speed a climber manages without hurrying (reachability of a free gap)
  reactS: 0.8,              // time to notice a new block              // a body part has to be this far inside a block to count (the edges of a cell are fuzzy)
  pitchCm: 17,              // LED spacing assumed without an LED map (screen only)
};

/** LED rows of the playing field for Dodge: [{y, leds:[{pos, x}]}] top to bottom; without a map, a virtual grid (pos null). */
export function dodgeGrid(wall) {
  const f = wall.field ?? { x0: 0, y0: 0, x1: wall.RW, y1: wall.RH };
  const rows = (wall.ledRows || []).map((r) => ({ y: r.reduce((t, l) => t + l.y, 0) / r.length, leds: r.filter((l) => l.x >= f.x0 && l.x <= f.x1).map((l) => ({ pos: l.pos, x: l.x })) }))
    .filter((r) => r.leds.length && r.y >= f.y0 && r.y <= f.y1);
  if (rows.length >= 4) return { rows, pitchX: wall.colPitchPx || DODGE.pitchCm * wall.pxPerCm, pitchY: wall.rowPitchPx || DODGE.pitchCm * wall.pxPerCm, mapped: true };
  const p = DODGE.pitchCm * wall.pxPerCm, out = [];
  for (let y = f.y0 + p / 2; y <= f.y1; y += p) { const leds = []; for (let x = f.x0 + p / 2; x <= f.x1; x += p) leds.push({ pos: null, x }); out.push({ y, leds }); }
  return { rows: out, pitchX: p, pitchY: p, mapped: false };
}

/**
 * Chaser. The hunter flies towards the body centre; reaching the core of the body (torso, head) costs a life, then it restarts far
 * away and rests. It pauses for a moment every few seconds, which is the climber's chance to get away, and a green hold freezes it.
 * Its top speed stays below what a climber can keep up for a while (a hand-to-hand move of 60-80 cm takes 1.5-3 s).
 */
const CHASER_LEVELS = {
  easy:   { lives: 5, startSpeedCm: 4,   speedGainCm: 0.06, maxSpeedCm: 9,  catchCm: 9,  graceMs: 300, freezeMs: 5_000, dashMs: 5_000, pauseMs: 1_500 },
  medium: { lives: 3, startSpeedCm: 5,   speedGainCm: 0.09, maxSpeedCm: 12, catchCm: 10, graceMs: 250, freezeMs: 4_000, dashMs: 5_000, pauseMs: 1_200 },
  hard:   { lives: 3, startSpeedCm: 6.5, speedGainCm: 0.12, maxSpeedCm: 16, catchCm: 12, graceMs: 200, freezeMs: 3_000, dashMs: 5_000, pauseMs: 1_000 },
};
const CHASER = {
  countdown: 3_000,
  invulnerableMs: 2_500,    // after a catch the hunter restarts far away and rests this long
  spawnRestMs: 1_500,
  hitFlash: 600,
  secondsPerTick: 10,
  pickupEveryMs: 12_000,    // a freeze hold appears this often (when none is lit)
  pickupTtlMs: 14_000,
  pickupReachMinCm: 40,
  pickupReachMaxCm: 120,
  catchKinds: ['torso', 'head'],  // a trailing foot or hand cannot be caught: the climber can always get the legs out of the way
};

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Updates are called as update(now, {contacts, body, tracked}); a bare contacts object is accepted too. */
const contextOf = (arg) => (arg && 'contacts' in arg ? { contacts: arg.contacts ?? NO_CONTACTS, body: arg.body ?? null, tracked: arg.tracked ?? true } : { contacts: arg ?? NO_CONTACTS, body: null, tracked: true });

/** Base class: game clock, countdown, phases, shared helpers. */
class Game {
  /**
   * @param {{id:number, cx:number, cy:number}[]} holds playable holds with a position (wall px)
   * @param {{RW:number, RH:number, pxPerCm:number, field?:{x0,y0,x1,y1}, rowPitchPx?:number, colPitchPx?:number}} wall
   *   field: the part of the wall the game plays in (not the status strips); pitches: LED spacing in px (0 / missing: unknown)
   * @param {() => number} rand uniform random in [0,1)
   */
  constructor(holds, wall, rand) {
    if (!(wall.pxPerCm > 0)) throw new Error('A game needs the wall scale (pxPerCm)');
    this.holds = holds;
    this.byId = new Map(holds.map((h) => [h.id, h]));
    this.wall = wall;
    this.field = wall.field ?? { x0: 0, y0: 0, x1: wall.RW, y1: wall.RH };
    this.rand = rand;
    this.phase = 'ready';   // 'ready' -> 'running' -> 'over'
    this.t = 0;             // game time (ms)
    this.lastNow = null;
    this.lostSince = null;
    this.paused = false;    // the climber is not tracked: the clock is stopped
    this.runStart = null;   // game time the run began
    this.overAt = null;
    this.score = 0;
    this.record = false;    // set by the caller when the final score beats the best (changes the game-over effect)
    this.prev = { LH: null, RH: null, LF: null, RF: null };
  }
  get over() { return this.phase === 'over'; }
  /** Does the wall show the climber's stick figure? (costs LEDs: only where the body matters) */
  get showsBody() { return false; }
  /** Does the game need the body model (pauses when the torso is lost)? Otherwise "a person is seen" is enough. */
  get needsBody() { return false; }
  cm(px) { return px / this.wall.pxPerCm; }
  px(cm) { return cm * this.wall.pxPerCm; }
  start(now) { this.lastNow = now; this.t = 0; this.phase = 'ready'; }
  /** Advance the game clock by the real time since the last call, unless tracking has been lost for a while. Returns the game dt (ms). */
  advance(now, tracked) {
    const gap = this.lastNow == null ? 0 : Math.max(0, now - this.lastNow), dt = gap > MAX_FRAME_GAP_MS ? 0 : gap;
    this.lastNow = now;
    if (tracked) this.lostSince = null; else this.lostSince ??= now;
    this.paused = this.phase !== 'over' && !tracked && now - this.lostSince > TRACKING_GRACE_MS; // the game-over sweep always finishes
    if (!this.paused) this.t += dt;
    return this.paused ? 0 : dt;
  }
  finish() { this.phase = 'over'; this.overAt = this.t; }
  /** Holds that are touched right now. */
  held(contacts) { return new Set(LIMBS.map((l) => contacts[l]).filter((id) => id != null)); }
  /** Limbs that grabbed a hold since the previous update: [{limb, holdId}]. */
  grabs(contacts) {
    const out = [];
    for (const l of LIMBS) if (contacts[l] != null && contacts[l] !== this.prev[l]) out.push({ limb: l, holdId: contacts[l] });
    return out;
  }
  remember(contacts) { for (const l of LIMBS) this.prev[l] = contacts[l] ?? null; }
  /** A playable hold at a reachable distance from the hands (or from the middle of the wall when nothing is held), not in `taken`. */
  pickHold(contacts, taken, minCm, maxCm, around = null) {
    const hands = HAND_LIMBS.map((l) => this.byId.get(contacts[l])).filter(Boolean);
    const ref = hands.length
      ? { x: hands.reduce((s, h) => s + h.cx, 0) / hands.length, y: hands.reduce((s, h) => s + h.cy, 0) / hands.length }
      : around ?? { x: this.wall.RW / 2, y: this.wall.RH * 0.55 };
    const free = this.holds.filter((h) => !taken.has(h.id));
    const reachable = free.filter((h) => { const d = this.cm(dist(ref, { x: h.cx, y: h.cy })); return d >= minCm && d <= maxCm; });
    const pool = reachable.length ? reachable : free;
    return pool.length ? pool[Math.floor(this.rand() * pool.length)] : null;
  }
  /** Effect for the wall: tracking lost, countdown while getting ready, a green flash at the start, a sweep at the end. */
  effect(countdownMs, goMs = GO_MS) {
    if (this.paused && this.phase !== 'over') return { kind: 'lost' };
    if (this.phase === 'ready') return { kind: 'countdown', n: Math.max(1, Math.ceil((countdownMs - this.t) / 1000)) };
    if (this.phase === 'running' && this.t - this.runStart < goMs) return { kind: 'go' };
    if (this.phase === 'over') return { kind: 'sweep', color: this.record ? COLORS.record : this.sweepColor, t: Math.max(0, (this.t - this.overAt) / 1000) };
    return null;
  }
  countdownLeft(countdownMs) { return this.phase === 'ready' ? Math.max(0, Math.ceil((countdownMs - this.t) / 1000)) : 0; }
}

/** Collect lit coin holds with a hand. */
export class CoinGame extends Game {
  constructor(holds, wall, rand, difficulty = 'medium') {
    super(holds, wall, rand);
    this.difficulty = COINS_LEVELS[difficulty] ? difficulty : 'medium';
    this.cfg = { ...COINS, ...COINS_LEVELS[this.difficulty] };
    this.sweepColor = COLORS.coin;
    this.coins = [];        // {holdId, spawnedAt, value}
    this.flashes = [];      // {holdId, until}
    this.collected = 0;     // coins picked up
    this.spawned = 0;       // coins that appeared (for the golden rhythm)
    this.combo = 1;
    this.lastGrab = -Infinity;
  }

  update(now, arg) {
    const { contacts, tracked } = contextOf(arg);
    this.advance(now, tracked);
    const t = this.t;
    if (this.phase === 'ready' && t >= this.cfg.countdown) { this.phase = 'running'; this.runStart = t; }
    if (this.phase === 'running' && !this.paused) {
      if (t - this.runStart >= this.cfg.duration) this.finish();
      else {
        this.coins = this.coins.filter((c) => t - c.spawnedAt < this.cfg.ttl);
        if (this.combo > 1 && t - this.lastGrab > this.cfg.comboWindow) this.combo = 1;   // the combo runs out when nothing was grabbed for a while
        for (const g of this.grabs(contacts)) {
          if (!HAND_LIMBS.includes(g.limb)) continue;
          const i = this.coins.findIndex((c) => c.holdId === g.holdId);
          if (i < 0) continue;
          const [coin] = this.coins.splice(i, 1);
          this.combo = t - this.lastGrab <= this.cfg.comboWindow ? Math.min(this.cfg.comboMax, this.combo + 1) : 1;
          this.lastGrab = t;
          this.score += coin.value * this.combo;
          this.collected++;
          this.flashes.push({ holdId: coin.holdId, until: t + this.cfg.flash });
        }
        while (this.coins.length < this.cfg.simultaneous) {
          const taken = new Set([...this.coins.map((c) => c.holdId), ...this.held(contacts)]);
          const h = this.pickHold(contacts, taken, this.cfg.reachMinCm, this.cfg.reachMaxCm);
          if (!h) break;
          this.spawned++;
          this.coins.push({ holdId: h.id, spawnedAt: t, value: this.spawned % this.cfg.goldenEvery === 0 ? this.cfg.goldenValue : 1 });
        }
      }
    }
    this.flashes = this.flashes.filter((f) => f.until > t);
    this.remember(contacts);
  }

  /** Short feedback that must stay visible even under a hand: a collected coin flashes green. */
  get flashLit() {
    const m = new Map();
    if (this.phase === 'running') for (const f of this.flashes) m.set(f.holdId, COLORS.collected);
    return m;
  }

  get lit() {
    const m = new Map();
    if (this.phase !== 'running') return m;
    for (const c of this.coins) {
      const soon = this.t - c.spawnedAt > this.cfg.ttl - this.cfg.soonMs;
      m.set(c.holdId, c.value > 1 ? COLORS.golden : soon ? COLORS.coinSoon : COLORS.coin);
    }
    for (const f of this.flashes) m.set(f.holdId, COLORS.collected);
    return m;
  }

  _left() { return this.phase === 'ready' ? this.cfg.duration : this.phase === 'over' ? 0 : Math.max(0, this.cfg.duration - (this.t - this.runStart)); }

  output() {
    const frac = this._left() / this.cfg.duration;
    return {
      lit: this.lit,
      flash: this.flashLit,
      zones: [], marks: [], bodyTint: null,
      hud: {
        top: { kind: 'bar', value: frac, color: frac > 0.5 ? COLORS.time : frac > 0.2 ? COLORS.timeLow : COLORS.danger },
        left: { kind: 'count', n: this.combo, color: COLORS.coin },
        bottom: { kind: 'ticks', count: this.score },
      },
      fx: this.effect(this.cfg.countdown),
    };
  }

  state() {
    return { phase: this.phase, paused: this.paused, score: this.score, combo: this.combo, collected: this.collected, secondsLeft: Math.ceil(this._left() / 1000), countdown: this.countdownLeft(this.cfg.countdown) };
  }
}

/** Single blocks fall in steps; any body part in a red block (after a short grace) costs a life. */
export class DodgeGame extends Game {
  constructor(holds, wall, rand, difficulty = 'medium') {
    super(holds, wall, rand);
    this.difficulty = DODGE_LEVELS[difficulty] ? difficulty : 'medium';
    this.cfg = { ...DODGE, ...DODGE_LEVELS[this.difficulty] };
    this.sweepColor = COLORS.danger;
    this.grid = dodgeGrid(wall);
    this.lives = this.cfg.lives;
    this.blocks = [];        // {id, row, cx (px), w (px), waitSteps (>0: warning in the top row), hitUntil}
    this.nextId = 1;
    this.nextStepAt = 0;
    this.nextSpawnAt = 0;
    this.inBlockSince = null;
    this.invulnerableUntil = -Infinity;
    this.hitUntil = -Infinity;
    this.survived = 0;       // seconds
    this.bodyCm = this.cfg.bodyCm;
    this.seen = false;       // body tracked in the last update (screen: "the camera sees you")
    this.steps = 0;
  }

  get needsBody() { return true; }
  /** 0 at the start, 1 after rampS seconds. */
  get ramp() { return clamp(this.survived / this.cfg.rampS, 0, 1); }
  stepMs() { return Math.round(this.cfg.startStepMs + (this.cfg.minStepMs - this.cfg.startStepMs) * this.ramp); }
  /** Falling speed in cm/s (screen and log only). */
  speedCm() { return this.cm(this.grid.pitchY) / (this.stepMs() / 1000); }
  maxBlocks() { return Math.round(this.cfg.startBlocks + (this.cfg.maxBlocks - this.cfg.startBlocks) * this.ramp); }
  spawnMs() { return this.cfg.spawnMs + (this.cfg.minSpawnMs - this.cfg.spawnMs) * this.ramp; }
  get blockW() { return this.cfg.blockLeds * this.grid.pitchX; }
  get rowsN() { return this.grid.rows.length; }

  /** The rectangle a block covers on the wall (where it is shown). */
  rectOf(b) {
    const r = this.grid.rows[b.row], h = this.grid.pitchY / 2;
    return { x0: b.cx - b.w / 2, x1: b.cx + b.w / 2, y0: r.y - h, y1: r.y + h };
  }
  /** LEDs of a block: those of its row within its width (at least the nearest one). */
  ledsOf(b) {
    const leds = this.grid.rows[b.row].leds, half = b.w / 2 + 0.2 * this.grid.pitchX;
    const inside = leds.filter((l) => Math.abs(l.x - b.cx) <= half);
    if (inside.length) return inside;
    return [leds.reduce((best, l) => (Math.abs(l.x - b.cx) < Math.abs(best.x - b.cx) ? l : best))];
  }
  /** Row of the LED grid nearest to y (px). */
  rowAt(y) {
    let best = 0;
    this.grid.rows.forEach((r, i) => { if (Math.abs(r.y - y) < Math.abs(this.grid.rows[best].y - y)) best = i; });
    return best;
  }

  /** Body width the gaps are made for: the measured one, within limits. */
  get needPx() { return this.px(clamp(this.bodyCm, this.cfg.bodyCm, this.cfg.maxBodyCm) + this.cfg.gapMarginCm); }

  /**
   * Would a block at cx (virtual row rowOffset) leave a gap narrower than the body next to a block it shares the climber with? All
   * blocks move in the same beat, so their distance in rows never changes: blocks less than a body height apart can be on the
   * climber together. Their spans must leave every gap either closed or body-wide, and at least one body-wide gap.
   */
  _pinches(cx, rowOffset, bodyRows, body = null) {
    const w = this.blockW, need = this.needPx, f = this.field;
    const near = this.blocks.filter((b) => Math.abs(this._vrow(b) - rowOffset) <= bodyRows);
    // every neighbour on its own: overlapping (one obstacle) or a body-wide gap, never a gap that only looks passable
    for (const b of near) { const g = Math.abs(b.cx - cx) - (b.w + w) / 2; if (g > 0 && g < need) return true; }
    const spans = [...near.map((b) => [b.cx - b.w / 2, b.cx + b.w / 2]), [cx - w / 2, cx + w / 2]].sort((a, b) => a[0] - b[0]);
    // merge overlapping spans; every gap between two of them must be 0 (closed) or >= need, and one free gap must fit the body
    const merged = [];
    for (const s of spans) { const last = merged[merged.length - 1]; if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]); else merged.push([...s]); }
    const free = [[f.x0, merged[0][0]], ...merged.slice(1).map((m, i) => [merged[i][1], m[0]]), [merged[merged.length - 1][1], f.x1]].filter(([a, b]) => b - a >= need);
    if (!free.length) return true;
    if (!body?.centre) return false;
    // the climber must be able to get into a free gap before the new block reaches them: reach = comfortable speed x time left
    const rowsToBody = Math.max(0, this.rowAt(body.bounds?.y0 ?? body.centre.y)) + this.cfg.warnSteps;
    const reach = this.px(this.cfg.comfortCmS) * Math.max(0, (rowsToBody * this.stepMs()) / 1000 - this.cfg.reactS);
    const x = body.centre.x, half = need / 2, bw = (body.bounds ? body.bounds.x1 - body.bounds.x0 : this.px(this.bodyCm)) / 2;
    // blocks on the body right now are walls: the climber cannot cross them before they have passed below
    const top = this.rowAt(body.bounds?.y0 ?? body.centre.y), bottom = this.rowAt(body.bounds?.y1 ?? body.centre.y);
    const walls = this.blocks.filter((b) => b.waitSteps === 0 && b.row >= top - 1 && b.row <= bottom);
    return !free.some(([a, b]) => {
      const tx = clamp(x, a + half, b - half);
      if (Math.abs(tx - x) > reach) return false;
      const lo = Math.min(x, tx) - bw, hi = Math.max(x, tx) + bw;
      return !walls.some((wb) => wb.cx + wb.w / 2 > lo && wb.cx - wb.w / 2 < hi && !(wb.cx + wb.w / 2 > x - bw && wb.cx - wb.w / 2 < x + bw));
    });
  }
  /** Row counted on one line for all blocks: a waiting block is above the top row by its remaining steps. Every step adds 1 to all. */
  _vrow(b) { return b.row - b.waitSteps; }

  /** A new block in the top row: often above the climber (that is the game), never a pinch, never right on top of a climber up high. */
  _spawn(body) {
    const f = this.field, w = this.blockW, bodyRows = Math.max(2, Math.ceil(this.px(170) / this.grid.pitchY));
    const topRow = body?.bounds ? this.rowAt(body.bounds.y0) : this.rowsN;
    const tooHigh = topRow <= this.cfg.warnSteps + 2; // the climber is near the top: a block above them would arrive with no time to react
    for (let attempt = 0; attempt < 12; attempt++) {
      let cx;
      if (body?.centre && !tooHigh && this.rand() < this.cfg.aim) cx = body.centre.x + (this.rand() * 2 - 1) * this.px(this.bodyCm) * 0.6;
      else cx = f.x0 + w / 2 + this.rand() * (f.x1 - f.x0 - w);
      cx = clamp(cx, f.x0 + w / 2, f.x1 - w / 2);
      if (tooHigh && body?.bounds && cx + w / 2 > body.bounds.x0 - this.px(25) && cx - w / 2 < body.bounds.x1 + this.px(25)) continue;
      if (this.blocks.some((b) => b.waitSteps > 0 && Math.abs(b.cx - cx) < w * 1.5)) continue; // two warnings side by side read as one
      if (this._pinches(cx, -this.cfg.warnSteps, bodyRows, body)) continue;
      this.blocks.push({ id: this.nextId++, row: 0, cx, w, waitSteps: this.cfg.warnSteps, hitUntil: -Infinity });
      return true;
    }
    return false;
  }

  /** One beat: waiting blocks count down, falling ones move a row; blocks below the last row are gone. */
  _step() {
    this.steps++;
    for (const b of this.blocks) { if (b.waitSteps > 0) b.waitSteps--; else b.row++; }
    this.blocks = this.blocks.filter((b) => b.row < this.rowsN);
  }

  /** Falling blocks whose rectangle a body part is in (well inside, see shrinkCm). */
  _hitBlock(ctx) {
    const falling = this.blocks.filter((b) => b.waitSteps === 0);
    if (ctx.body?.tracked) return falling.find((b) => ctx.body.hitsRect(this.rectOf(b), this.cfg.shrinkCm).hit) ?? null;
    for (const id of this.held(ctx.contacts)) {
      const h = this.byId.get(id);
      if (!h) continue;
      const b = falling.find((x) => { const r = this.rectOf(x); return h.cx >= r.x0 && h.cx <= r.x1 && h.cy >= r.y0 && h.cy <= r.y1; });
      if (b) return b;
    }
    return null;
  }

  update(now, arg) {
    const ctx = contextOf(arg), t = (this.advance(now, ctx.tracked), this.t);
    this.seen = !!ctx.body?.tracked;
    if (ctx.body?.bounds) this.bodyCm = clamp(this.cm(ctx.body.bounds.x1 - ctx.body.bounds.x0), this.cfg.bodyCm, this.cfg.maxBodyCm);
    if (this.phase === 'ready' && t >= this.cfg.countdown) { this.phase = 'running'; this.runStart = t; this.nextStepAt = t + this.stepMs(); this.nextSpawnAt = t; }
    if (this.phase === 'running' && !this.paused) {
      this.survived = (t - this.runStart) / 1000;
      while (t >= this.nextStepAt) { this._step(); this.nextStepAt += this.stepMs(); }
      if (t >= this.nextSpawnAt) {
        if (this.blocks.length < this.maxBlocks()) this._spawn(ctx.body?.tracked ? ctx.body : null);
        this.nextSpawnAt = t + this.spawnMs();
      }
      const hit = this._hitBlock(ctx);
      if (hit && t >= this.invulnerableUntil) {
        this.inBlockSince ??= t;
        if (t - this.inBlockSince >= this.cfg.graceMs) {
          this.lives--;
          hit.hitUntil = t + this.cfg.hitFlash;
          this.invulnerableUntil = t + this.cfg.invulnerableMs;
          this.hitUntil = t + this.cfg.hitFlash;
          this.inBlockSince = null;
          if (this.lives <= 0) this.finish();
        }
      } else if (!hit) this.inBlockSince = null;
      this.score = Math.floor(this.survived);
    }
    this.remember(ctx.contacts);
  }

  /** Colour of a block right now. */
  colorOf(b) { return this.t < b.hitUntil ? COLORS.hit : b.waitSteps > 0 ? COLORS.warn : COLORS.danger; }

  /** Holds under a block (screen without an LED map). */
  get lit() {
    const m = new Map();
    if (this.phase !== 'running') return m;
    for (const b of this.blocks) { const r = this.rectOf(b), c = this.colorOf(b); for (const h of this.holds) if (!m.has(h.id) && h.cx >= r.x0 && h.cx <= r.x1 && h.cy >= r.y0 && h.cy <= r.y1) m.set(h.id, c); }
    return m;
  }

  /** The middle row's LEDs nearest the centre (countdown dots, go flash). */
  _centreLeds(n) {
    const row = this.grid.rows[Math.floor(this.rowsN / 2)], cx = (this.field.x0 + this.field.x1) / 2;
    return [...row.leds].sort((a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx)).slice(0, n).sort((a, b) => a.x - b.x);
  }
  /** The outermost LEDs of the field (top/bottom row ends): the "pause" signal. */
  _cornerLeds() {
    const top = this.grid.rows[0].leds, bottom = this.grid.rows[this.rowsN - 1].leds;
    return [top[0], top[top.length - 1], bottom[0], bottom[bottom.length - 1]];
  }

  /**
   * What the wall shows, as LEDs: few and steady. Countdown: 3/2/1 white dots in the middle; start: a short green flash; running:
   * the blocks; paused (camera lost the climber): the four corners amber; over: a red line running down, then dark.
   */
  wallLeds() {
    const out = [], put = (leds, c) => { for (const l of leds) if (l.pos != null) out.push({ pos: l.pos, color: c }); };
    if (this.phase === 'ready') { put(this._centreLeds(this.countdownLeft(this.cfg.countdown) || 1), COLORS.countdown); return out; }
    if (this.phase === 'over') {
      const row = Math.floor((this.t - this.overAt) / 110);
      if (row < this.rowsN) put(this.grid.rows[row].leds.filter((_, i) => i % 2 === 0), this.record ? COLORS.record : COLORS.danger);
      return out;
    }
    if (this.paused) { put(this._cornerLeds(), COLORS.paused); return out; }
    if (this.t - this.runStart < GO_MS) put(this._centreLeds(5), COLORS.go);
    for (const b of this.blocks) put(this.ledsOf(b), this.colorOf(b));
    return out;
  }

  output() {
    const running = this.phase === 'running' && !this.paused;
    return {
      lit: this.lit,
      wallLit: new Map(),
      flash: new Map(),
      leds: this.wallLeds(),
      zones: [], marks: [],
      screenZones: this.phase === 'running' ? this.blocks.map((b) => ({ ...this.rectOf(b), color: this.colorOf(b) })) : [],
      limbs: running,          // hands and feet on the wall only while playing
      limbColor: COLORS.you,
      bodyTint: null,
      hud: null,
      fx: null,
    };
  }

  state() {
    return { phase: this.phase, paused: this.paused, score: this.score, lives: this.lives, maxLives: this.cfg.lives, countdown: this.countdownLeft(this.cfg.countdown), speedCm: Math.round(this.speedCm()), blocks: this.blocks.length, seen: this.seen };
  }
}

/** A light hunts the climber; any body part it reaches (for a moment) costs a life; a green hold freezes it. */
export class ChaserGame extends Game {
  constructor(holds, wall, rand, difficulty = 'medium') {
    super(holds, wall, rand);
    this.difficulty = CHASER_LEVELS[difficulty] ? difficulty : 'medium';
    this.cfg = { ...CHASER, ...CHASER_LEVELS[this.difficulty] };
    this.sweepColor = COLORS.hunter;
    this.lives = this.cfg.lives;
    this.hunter = null;         // {x, y} in wall px, once running
    this.restUntil = -Infinity; // it rests (spawn, after a catch, a short breather, a freeze) until this game time
    this.nextBreakAt = Infinity;
    this.frozenByPickup = false;
    this.invulnerableUntil = -Infinity;
    this.hitUntil = -Infinity;
    this.inRangeSince = null;
    this.pickup = null;         // {holdId, spawnedAt}
    this.nextPickupAt = 0;
    this.flashes = [];
    this.freezes = 0;
    this.survived = 0;
  }

  /** No stick figure on the wall: it was ~30 LEDs that changed with every pose frame and kept the slow link busy. */
  get showsBody() { return false; }
  get needsBody() { return true; }
  speedCm() { return Math.min(this.cfg.maxSpeedCm, this.cfg.startSpeedCm + this.cfg.speedGainCm * this.survived); }
  get _pitch() { return Math.max(this.wall.rowPitchPx || 0, this.wall.colPitchPx || 0); }
  /** Radius of the hunter's light: with 0.9 x the LED spacing at least one LED of a lattice is always within it (the worst case is 0.71). */
  get markRadiusPx() { return Math.max(this.px(8), 0.9 * this._pitch); }

  /** Start position: the corner of the field (or its top middle) furthest from the climber, half an LED spacing inside so it always lights an LED. */
  _spawnPoint(ref) {
    const f = this.field, inset = this._pitch / 2;
    const x0 = f.x0 + inset, x1 = f.x1 - inset, y0 = f.y0 + inset, y1 = f.y1 - inset;
    const spots = [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x0, y: y1 }, { x: x1, y: y1 }, { x: (x0 + x1) / 2, y: y0 }];
    const from = ref ?? { x: (f.x0 + f.x1) / 2, y: (f.y0 + f.y1) / 2 };
    return spots.reduce((best, s) => (dist(s, from) > dist(best, from) ? s : best));
  }

  /** Distance (px) from the hunter to the core of the climber's body; falls back to the hands' and feet's holds without a body. */
  _distanceToClimber(ctx) {
    if (ctx.body?.tracked) return ctx.body.distanceTo(this.hunter, this.cfg.catchKinds);
    let d = Infinity;
    for (const id of this.held(ctx.contacts)) { const h = this.byId.get(id); if (h) d = Math.min(d, dist(this.hunter, { x: h.cx, y: h.cy })); }
    return d;
  }
  _climberCentre(ctx) {
    if (ctx.body?.tracked && ctx.body.centre) return ctx.body.centre;
    const hs = [...this.held(ctx.contacts)].map((id) => this.byId.get(id)).filter(Boolean);
    return hs.length ? { x: hs.reduce((s, h) => s + h.cx, 0) / hs.length, y: hs.reduce((s, h) => s + h.cy, 0) / hs.length } : null;
  }

  update(now, arg) {
    const ctx = contextOf(arg), dt = this.advance(now, ctx.tracked) / 1000, t = this.t;
    if (this.phase === 'ready' && t >= this.cfg.countdown) { this.phase = 'running'; this.runStart = t; this.nextPickupAt = t + 4_000; }
    if (this.phase === 'running' && !this.paused) {
      this.survived = (t - this.runStart) / 1000;
      const centre = this._climberCentre(ctx);
      if (!this.hunter && centre) { this.hunter = this._spawnPoint(centre); this.restUntil = t + this.cfg.spawnRestMs; this.nextBreakAt = this.restUntil + this.cfg.dashMs; }
      if (this.hunter) {
        if (t >= this.restUntil) this.frozenByPickup = false;
        if (t >= this.nextBreakAt && t >= this.restUntil) { this.restUntil = t + this.cfg.pauseMs; this.nextBreakAt = this.restUntil + this.cfg.dashMs; } // a breather: the climber's chance to get away
        if (centre && t >= this.restUntil) {          // hunt: straight at the climber, never outside the field
          const step = this.px(this.speedCm()) * dt, d = dist(this.hunter, centre);
          if (d > 1e-6) { const k = Math.min(1, step / d); this.hunter = { x: this.hunter.x + (centre.x - this.hunter.x) * k, y: this.hunter.y + (centre.y - this.hunter.y) * k }; }
          this.hunter = { x: clamp(this.hunter.x, this.field.x0, this.field.x1), y: clamp(this.hunter.y, this.field.y0, this.field.y1) };
        }
        const near = this._distanceToClimber(ctx) <= this.px(this.cfg.catchCm);
        if (t < this.invulnerableUntil || t < this.restUntil) this.inRangeSince = null;     // the grace time starts when it can catch again
        else if (near) {
          this.inRangeSince ??= t;
          if (t - this.inRangeSince >= this.cfg.graceMs) this._caught(centre);
        } else this.inRangeSince = null;
      }
      this._pickups(t, ctx, centre);
      this.score = Math.floor(this.survived);
    }
    this.flashes = this.flashes.filter((f) => f.until > t);
    this.remember(ctx.contacts);
  }

  _caught(centre) {
    const t = this.t;
    this.lives--;
    this.hitUntil = t + this.cfg.hitFlash;
    this.invulnerableUntil = t + this.cfg.invulnerableMs;
    this.restUntil = t + this.cfg.invulnerableMs;
    this.nextBreakAt = this.restUntil + this.cfg.dashMs;
    this.inRangeSince = null;
    this.hunter = this._spawnPoint(centre);
    if (this.lives <= 0) this.finish();
  }

  /** A freeze hold appears now and then (near the climber); any limb on it freezes the hunter. */
  _pickups(t, ctx, centre) {
    if (this.pickup && t - this.pickup.spawnedAt > this.cfg.pickupTtlMs) { this.pickup = null; this.nextPickupAt = t + 3_000; }
    if (!this.pickup && t >= this.nextPickupAt) {
      const h = this.pickHold(ctx.contacts, this.held(ctx.contacts), this.cfg.pickupReachMinCm, this.cfg.pickupReachMaxCm, centre);
      if (h) this.pickup = { holdId: h.id, spawnedAt: t };
    }
    if (this.pickup) {
      for (const g of this.grabs(ctx.contacts)) {
        if (g.holdId !== this.pickup.holdId) continue;
        this.flashes.push({ holdId: g.holdId, until: t + 450 });
        this.pickup = null; this.nextPickupAt = t + this.cfg.pickupEveryMs; this.freezes++;
        this.restUntil = Math.max(this.restUntil, t + this.cfg.freezeMs); this.frozenByPickup = true;
        this.nextBreakAt = Math.max(this.nextBreakAt, this.restUntil + this.cfg.dashMs);
        break;
      }
    }
  }

  get flashLit() {
    const m = new Map();
    if (this.phase === 'running') for (const f of this.flashes) m.set(f.holdId, COLORS.collected);
    return m;
  }
  get lit() {
    const m = new Map();
    if (this.phase !== 'running') return m;
    if (this.pickup) m.set(this.pickup.holdId, COLORS.freeze);
    for (const f of this.flashes) m.set(f.holdId, COLORS.collected);
    return m;
  }
  get resting() { return this.phase === 'running' && this.t < this.restUntil; }

  output() {
    const marks = [];
    // one LED (the nearest): it only changes when the hunter really moved on by an LED, which costs one small frame
    if (this.phase === 'running' && this.hunter) marks.push({ x: this.hunter.x, y: this.hunter.y, r: this.markRadiusPx, color: this.resting ? COLORS.hunterFrozen : COLORS.hunter, one: true });
    return {
      lit: this.lit,
      flash: this.flashLit,
      zones: [], marks,
      bodyTint: this.t < this.hitUntil ? COLORS.hit : null,
      limbColor: this.t < this.hitUntil ? COLORS.hit : null,  // caught: the held holds flash white (there is no stick figure to tint)
      hud: {
        top: { kind: 'segments', count: this.cfg.lives, lit: this.lives, color: COLORS.danger },
        bottom: { kind: 'ticks', count: Math.floor(this.survived / this.cfg.secondsPerTick) },
      },
      fx: this.effect(this.cfg.countdown),
    };
  }

  state() {
    return { phase: this.phase, paused: this.paused, score: this.score, lives: this.lives, maxLives: this.cfg.lives, countdown: this.countdownLeft(this.cfg.countdown), speedCm: Math.round(this.speedCm()), frozen: this.frozenByPickup && this.resting };
  }
}

/**
 * The grace times above were set for a wall that shows a frame about REFERENCE_LAG_MS after the game decided it. A slower
 * link shows a block or the hunter later, so the climber gets the difference on top (capped): fair, not easier.
 */
export const REFERENCE_LAG_MS = 100;
export const MAX_LAG_BONUS_MS = 400;
export function lagBonusMs(lagMs) { return Number.isFinite(lagMs) ? Math.round(Math.min(MAX_LAG_BONUS_MS, Math.max(0, lagMs - REFERENCE_LAG_MS))) : 0; }

/** @param {'coins'|'dodge'|'chaser'} id @param {'easy'|'medium'|'hard'} [difficulty] @param {{lagMs?: number}} [opts] measured wall delay */
export function createGame(id, holds, wall, rand, difficulty = 'medium', { lagMs = 0 } = {}) {
  let g;
  if (id === 'coins') g = new CoinGame(holds, wall, rand, difficulty);
  else if (id === 'dodge') g = new DodgeGame(holds, wall, rand, difficulty);
  else if (id === 'chaser') g = new ChaserGame(holds, wall, rand, difficulty);
  else throw new Error(`Unknown game "${id}"`);
  g.lagBonusMs = lagBonusMs(lagMs);
  if (g.cfg.graceMs != null) g.cfg.graceMs += g.lagBonusMs;
  return g;
}
