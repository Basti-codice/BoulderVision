// The Games area's logic: which holds a game may use, starting and stopping, one tick per frame that turns the game's
// output into LEDs (and the on-screen mirror), records. The rules of a game are in src/game/games.js, how things are drawn
// on the LED field in src/game/wallhud.js; this file is only the glue to the app (tracker, board, state).

import { createGame, GAMES, OPTIONS, COLORS, recordKey } from '../game/games.js';
/** While a game runs, one log line per this many ms (pose rate, body seen, wall delay): the next wall test shows what was slow. */
const GAME_LOG_MS = 10_000;
import { BodyModel } from '../game/body.js';
import { WallTest } from '../game/walltest.js';
import { buildLayout, composeWall, isReserved } from '../game/wallhud.js';
import { LIMB_COLORS } from '../outputs/sinks.js';
import { rng } from '../core/rng.js';
import { gameSoundEvents, gameSpeech, resultText, SPEECH_REPEAT_MS } from '../game/sound.js';

const BEST_KEY = 'bv.game.best';
const OPTS_KEY = 'bv.game.opts';
/** Settings saved before version 2 had the status strips on by default: they cost too much Bluetooth time, so those start off. */
const OPTS_VERSION = 2;
const UI_INTERVAL_MS = 200;      // how often the screen HUD state is refreshed
const MIN_PLAYABLE_HOLDS = 8;
const NO_CONTACTS = { LH: null, RH: null, LF: null, RF: null };
/** Feet first, so that a hand and a foot on the same hold show the hand colour. */
const LIMB_ORDER = ['LF', 'RF', 'LH', 'RH'];

export class GamesController {
  constructor(app) {
    this.app = app;
    this.layout = null;          // LED field of the running game (null: screen only)
    this.hud = false;            // status strips on?
    this.byId = new Map();       // playable holds by id
    this.holdsById = new Map();  // all holds by id (to find the LED under a limb)
    this.ledAt = new Map();      // LED position -> {x, y}
    this.overSeen = false;
    this.uiAt = 0;
    this.body = null;            // the climber's body of the running game (BodyModel)
    this.bodyT = -1;             // time of the pose frame the body was last updated with
    this.boneLeds = null;        // LED positions of the stick figure for that pose frame
    this.boneRadiusPx = 0;
    this.prevState = null;       // game state of the last sound check (sounds fire on changes)
  }

  /** Stored records and settings into the state. Records of the old format ({coins: 12}) count as "medium". */
  load() {
    const a = this.app;
    const best = {};
    let opts = {};
    try {
      for (const [k, v] of Object.entries(JSON.parse(localStorage.getItem(BEST_KEY) || '{}'))) if (Number.isFinite(v)) best[k.includes(':') ? k : recordKey(k, 'medium')] = v;
      opts = JSON.parse(localStorage.getItem(OPTS_KEY) || '{}');
    } catch { /* corrupt storage: start fresh */ }
    const difficulty = OPTIONS.difficulty.choices.some((c) => c.id === opts.difficulty) ? opts.difficulty : a.s.game.opts.difficulty;
    const def = a.s.game.opts;
    a.set({ game: { ...a.s.game, best, opts: { difficulty, hud: opts.v >= OPTS_VERSION ? opts.hud ?? def.hud : def.hud, limbs: opts.limbs ?? def.limbs ?? true, sound: opts.sound ?? def.sound, volume: Number.isFinite(opts.volume) ? Math.min(1, Math.max(0, opts.volume)) : def.volume } } });
    this._applySound();
  }

  select(id) { if (!this.app.s.game.active && GAMES.some((g) => g.id === id)) this.app.set({ game: { ...this.app.s.game, id } }); }

  setOpts(patch) {
    const a = this.app;
    const opts = { ...a.s.game.opts };
    // sound can change any time; the rules only between games
    if (patch.sound !== undefined) opts.sound = !!patch.sound;
    if (patch.volume !== undefined && Number.isFinite(patch.volume)) opts.volume = Math.min(1, Math.max(0, patch.volume));
    if (a.s.game.active) { patch = {}; }
    if (patch.difficulty !== undefined && OPTIONS.difficulty.choices.some((c) => c.id === patch.difficulty)) opts.difficulty = patch.difficulty;
    if (patch.hud !== undefined) opts.hud = !!patch.hud;
    if (patch.limbs !== undefined) opts.limbs = !!patch.limbs;
    a.set({ game: { ...a.s.game, opts } });
    try { localStorage.setItem(OPTS_KEY, JSON.stringify({ ...opts, v: OPTS_VERSION })); } catch { /* storage unavailable */ }
    this._applySound();
    if (opts.sound && a.sound) { a.sound.unlock(); if (patch.sound) a.sound.play('tick'); } // a sample beep when it is switched on (also unlocks audio)
  }
  _applySound() { const o = this.app.s.game.opts, snd = this.app.sound; if (!snd) return; snd.enabled = !!o.sound; snd.volume = o.volume ?? 0.7; }

  /**
   * What a game may use. With an LED map only holds that have an LED are playable (a hold without light would be an
   * invisible coin or trap), and with the status strips on, the strips' LEDs are not. Without any LED map every hold is
   * (screen only).
   */
  plan({ hud = this.app.s.game.opts.hud } = {}) {
    const a = this.app, holds = a.holds.filter((h) => !h.ghost), mapped = holds.some((h) => h.led != null);
    const layout = a.s.board.leds.length ? buildLayout(a.s.board.leds, a.wallDims.pxPerCm) : null;
    const onWall = !!(a.board?.connected && mapped);
    const strips = onWall && hud && !!layout?.hud;
    const playable = mapped ? holds.filter((h) => h.led != null && !(strips && isReserved(layout, h.led))) : holds;
    const wall = { ...a.wallDims, ...this._field(playable, layout, strips), ledRows: layout ? layout.rows.map((r) => r.filter((l) => !(strips && isReserved(layout, l.pos)))).filter((r) => r.length) : null };
    return { holds: playable, layout: onWall ? layout : null, hud: strips, onWall, wall };
  }

  /**
   * Where a game plays: the box around the playable holds (half an LED spacing wider), without the status strips; plus the LED
   * spacing in px (the games size obstacles and lights by it). Without any holds the whole wall.
   */
  _field(playable, layout, strips) {
    const a = this.app, rowPitchPx = layout?.pitchY || 0, colPitchPx = layout?.pitchX || 0;
    const pts = layout && strips ? layout.leds.filter((l) => !layout.hudPos.has(l.pos)) : playable.map((h) => ({ x: h.cx, y: h.cy }));
    if (pts.length < 4) return { field: { x0: 0, y0: 0, x1: a.wallDims.RW, y1: a.wallDims.RH }, rowPitchPx, colPitchPx };
    const mx = (colPitchPx || a.wallDims.pxPerCm * 14) / 2, my = (rowPitchPx || a.wallDims.pxPerCm * 14) / 2;
    return { field: { x0: Math.min(...pts.map((p) => p.x)) - mx, x1: Math.max(...pts.map((p) => p.x)) + mx, y0: Math.min(...pts.map((p) => p.y)) - my, y1: Math.max(...pts.map((p) => p.y)) + my }, rowPitchPx, colPitchPx };
  }

  _begin(game, plan, id) {
    const a = this.app;
    this.layout = plan.layout; this.hud = plan.hud;
    this.byId = new Map(plan.holds.map((h) => [h.id, h]));
    this.holdsById = new Map(a.holds.map((h) => [h.id, h]));
    this.ledAt = new Map(a.s.board.leds.map((l) => [l.pos, l]));
    this.overSeen = false;
    this.body = new BodyModel({ pxPerCm: a.wallDims.pxPerCm }); this.bodyT = -1; this.boneLeds = null;
    this.boneRadiusPx = 0.55 * Math.min(plan.wall.colPitchPx || Infinity, plan.wall.rowPitchPx || Infinity);
    if (!Number.isFinite(this.boneRadiusPx) || this.boneRadiusPx <= 0) this.boneRadiusPx = a.wallDims.pxPerCm * 8;
    a.game = game;
    this.prevState = null;
    a.sound?.unlock(); // starting is a tap: the moment browsers allow audio
    game.start(performance.now());
    a.kilterSink?.setEnabled(false); // the game draws the hands and feet itself, on top of its own lights
    a.set({ game: { ...a.s.game, active: true, current: id, state: game.state(performance.now()), info: { onWall: plan.onWall, hud: plan.hud, playable: plan.holds.length } } });
  }

  /**
   * How late the wall shows a frame: measured while playing (ledFrame) when there is enough of it, else the one-time link
   * test, else a guess for the safe settings. Feeds the grace times (games.js lagBonusMs).
   */
  wallLagMs() {
    const a = this.app, live = a.meter?.stats('ledFrame');
    if (live && live.n >= 20) return live.median;
    if (a.s.board.link?.msPerFrame != null) return a.s.board.link.msPerFrame;
    return a.board?.link?.mode === 'safe' || !a.board ? 150 : 100;
  }

  start(id = this.app.s.game.id) {
    const a = this.app;
    if (!a.tracking || !a.tracker) { a.toast('Start tracking first: games use the climber\'s hand and foot contacts.'); return; }
    const plan = this.plan(GAMES.find((x) => x.id === id)?.noHud ? { hud: false } : undefined);
    if (plan.holds.length < MIN_PLAYABLE_HOLDS) { a.toast('Too few playable holds. Scan the LEDs first so the holds have lights.', 'error'); return; }
    this.stop(false);
    const { difficulty } = a.s.game.opts;
    const lagMs = plan.onWall ? this.wallLagMs() : 0;
    const game = createGame(id, plan.holds, plan.wall, rng((Date.now() ^ (performance.now() * 1000)) >>> 0), difficulty, { lagMs });
    this._begin(game, plan, id);
    a.throttle?.reset(); // the pose rate drops a little when a game starts: that is not the phone overheating
    this._stats = { at: performance.now(), frames: 0, seen: 0, leds: 0, sent: 0 };
    a.log('game', { start: id, difficulty, playable: plan.holds.length, onWall: plan.onWall, hud: plan.hud, wallLagMs: lagMs, graceBonusMs: game.lagBonusMs });
    // without a board the game still runs, but only on screen: say so, it looks the same on the phone
    if (!plan.onWall) a.toast(a.board?.connected ? 'No LED map: this game only shows on screen. Scan the LEDs in the Board step.' : 'The board is not connected: this game only shows on screen. Connect it in the Board step (needs Chrome).', 'error');
  }

  /** Plays every display once (no contacts needed): the quick way to check what the wall shows. */
  startWallTest() {
    const a = this.app, plan = this.plan({ hud: true });
    if (!plan.onWall) { a.toast('Connect the board and scan the LEDs first: the test shows on the wall.', 'error'); return; }
    this.stop(false);
    this._begin(new WallTest(plan.holds, plan.wall), plan, 'walltest');
    a.log('game', { start: 'walltest', onWall: true, hud: plan.hud });
  }

  async stop(restoreSink = true) {
    const a = this.app;
    if (!a.game) return;
    a.game = null; a.showLit = null; a.showZones = null; a.showMarks = null; a.showLeds = null; this.layout = null;
    a.set({ game: { ...a.s.game, active: false, current: null, state: null } });
    await a._ledsOff();
    if (restoreSink && !a.game && a.s.live.running) a.kilterSink?.setEnabled(a.s.live.lightBoard && !!a.board?.connected);
  }

  _holdLeds(map) {
    const out = [];
    for (const [id, color] of map || []) { const h = this.byId.get(id); if (h?.led != null) out.push({ pos: h.led, color }); }
    return out;
  }

  /** The holds the hands and feet are on, in the limb colours: what the system believes, visible on the wall at all times. */
  _limbLeds(color = null) {
    const t = this.app.tracker;
    if (!t) return [];
    const m = new Map();
    for (const limb of LIMB_ORDER) {
      const h = this.holdsById.get(t.contacts[limb]);
      if (h?.led == null) continue;
      const [r, g, b] = LIMB_COLORS[limb];
      m.set(h.led, { pos: h.led, color: color ?? { r, g, b } });
    }
    return [...m.values()];
  }

  _finish(g) {
    const a = this.app;
    this.overSeen = true;
    if (g.practice) return;
    const id = a.s.game.current, key = recordKey(id, a.s.game.opts.difficulty), best = a.s.game.best;
    if (g.score > (best[key] || 0)) {
      g.record = true;
      const next = { ...best, [key]: g.score };
      a.set({ game: { ...a.s.game, best: next } });
      try { localStorage.setItem(BEST_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
    }
    a.log('game', { over: id, difficulty: a.s.game.opts.difficulty, score: g.score, record: g.record });
  }

  /** Beeps for what changed since the last check, and the spoken result once a real game is over. */
  _sounds(g, st) {
    const a = this.app, id = a.s.game.current, events = gameSoundEvents(this.prevState, st, { id, record: g.record });
    const lang = (typeof navigator !== 'undefined' && navigator.language) || 'en', now = performance.now();
    // a problem that flickers (fps around the limit) must not be said again and again: the same text waits SPEECH_REPEAT_MS
    const text = gameSpeech(this.prevState, st, lang, now - (this.saidAt ?? -Infinity));
    if (text && !(text === this.saidText && now - this.saidAt < SPEECH_REPEAT_MS)) { this.saidAt = now; this.saidText = text; setTimeout(() => a.sound?.say(text, lang), events.length ? 400 : 0); a.log('game', { said: st.problem || 'info', text }); } // after the beep
    this.prevState = st;
    for (const e of events) a.sound?.play(e);
    if (!g.practice && (events.includes('over') || events.includes('record'))) {
      const lang = (typeof navigator !== 'undefined' && navigator.language) || 'en';
      setTimeout(() => a.sound?.say(resultText(id, st.score, g.record, lang), lang), 1400); // after the jingle
    }
  }

  /** A log line every GAME_LOG_MS: pose frames per second, how often the body was seen, LEDs per frame, wall delay. */
  _logStats(now, leds, body) {
    const st = this._stats, a = this.app;
    if (!st) return;
    st.frames++; st.leds += leds; if (body) st.seen++;
    if (now - st.at < GAME_LOG_MS) return;
    const m = (k) => { const v = a.meter?.stats(k); return v ? Math.round(v.median) : null; };
    const p = (k) => { const v = a.meter?.stats(k); return v ? { median: Math.round(v.median), p95: Math.round(v.p95) } : null; };
    a.log('game', { id: a.s.game.current, poseFps: a.s.live.fps, bodySeenPct: Math.round((100 * st.seen) / st.frames), ledsPerFrame: Math.round(st.leds / st.frames), ledFrameMs: m('ledFrame'), ledWriteMs: m('ledWrite'), poseToWallMs: p('e2e'), ble: a.board?.diag ?? null, poseMs: m('pose'), throttled: a.s.health?.throttled ?? null, state: a.game?.state?.(now) });
    this._stats = { at: now, frames: 0, seen: 0, leds: 0 };
  }

  /** How the pipeline does right now, for a game's readiness check: pose rate and the time a frame takes to the wall. */
  _health() {
    const a = this.app, wall = a.meter?.stats('ledFrame');
    return { poseFps: a.s.live.fps ?? null, wallMs: wall && wall.n >= 5 ? wall.median : null };
  }

  /** One frame: advance the game, build what the wall shows, send it, refresh the screen. */
  tick(now) {
    const a = this.app, g = a.game;
    if (!g) return;
    const lb = a.liveBody;
    if (lb && lb.t !== this.bodyT) { this.bodyT = lb.t; this.body.update(lb.t, lb.joints); this.boneLeds = null; } // one body update per pose frame
    // the body counts only while its torso is really known right now (trackedAt, not "the model was updated once"); games that only
    // use the hands (Coins) are happy with "a person is seen"
    const bodyNow = a.tracking && this.body.trackedAt(now) && this.body.centre ? this.body : null;
    const tracked = a.tracking ? (g.needsBody ? !!bodyNow : !!bodyNow || !!a.liveDraw?.person) : true;
    g.update(now, { contacts: a.tracker?.contacts ?? NO_CONTACTS, body: bodyNow, tracked, limbs: a.liveDraw?.limbs ?? null, health: this._health() });
    if (g.over && !this.overSeen) this._finish(g);
    const out = g.output(now);
    let body;
    if (g.showsBody && this.layout && bodyNow) {
      this.boneLeds ??= this.body.boneLeds(this.layout.leds, this.boneRadiusPx);
      body = { leds: this.boneLeds, color: out.bodyTint ?? COLORS.body, overlapColor: COLORS.overlap };
    }
    // no phone warnings on the wall during a game: a lit LED there is read as part of the game (the phone says it instead)
    const limbs = out.limbs !== false && a.s.game.opts.limbs !== false ? this._limbLeds(out.limbColor) : [];
    const frame = composeWall(this.layout, { status: out.status ?? null, flashLeds: this._holdLeds(out.flash), gameLeds: out.leds, limbLeds: limbs, holdLeds: this._holdLeds(out.wallLit ?? out.lit), marks: out.marks, zones: out.zones, body, hud: out.hud, fx: out.fx }, { hudOn: this.hud });
    a.showLit = out.lit; a.showZones = out.screenZones ?? out.zones; a.showMarks = out.marks;
    a.showLeds = frame.map((l) => ({ ...l, x: this.ledAt.get(l.pos)?.x, y: this.ledAt.get(l.pos)?.y })).filter((l) => l.x != null);
    a._pushLeds(frame, { poseT: this.bodyT }); // latest wins: a slow link never queues frames, identical frames are not resent; poseT: for the pose -> wall time
    this._logStats(now, frame.length, bodyNow);
    if (now - this.uiAt >= UI_INTERVAL_MS || g.over) {
      this.uiAt = now;
      const st = g.state(now);
      this._sounds(g, st);
      a.set({ game: { ...a.s.game, state: st } });
    }
  }
}
