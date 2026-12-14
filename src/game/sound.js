// Sound for the games: short synthesised beeps (Web Audio, no files) and a spoken result. A second channel next to the
// wall: the climber never has to look at the phone, and a Bluetooth drop (the wall goes dark) is still noticed.
// gameSoundEvents is pure (unit tested); Sound talks to the browser.

/**
 * What to play between two game states (the objects games return from state(now)). prev may be null (first frame).
 * @returns {string[]} 'tick' | 'go' | 'coin' | 'hit' | 'lost' | 'back' | 'over' | 'record'
 */
export function gameSoundEvents(prev, cur, { id = '', record = false } = {}) {
  if (!cur) return [];
  const out = [];
  if (cur.phase === 'ready' && cur.countdown > 0 && cur.countdown !== prev?.countdown) out.push('tick');
  if (prev?.phase === 'ready' && cur.phase === 'running') out.push('go');
  if (prev && cur.phase !== 'over') {
    if (cur.paused && !prev.paused) out.push('lost');
    else if (!cur.paused && prev.paused) out.push('back');
    if (cur.lives != null && prev.lives != null && cur.lives < prev.lives) out.push('hit');
    if (id === 'coins' && cur.score > prev.score) out.push('coin');
  }
  if (prev && prev.phase !== 'over' && cur.phase === 'over') out.push(record ? 'record' : 'over');
  return out;
}

/** The spoken result, in German or English (the browser language decides). */
export function resultText(id, score, record, lang = 'en') {
  const de = lang.toLowerCase().startsWith('de');
  const unit = id === 'coins' ? (de ? 'Punkte' : 'points') : de ? 'Sekunden' : 'seconds';
  const head = record ? (de ? 'Neuer Rekord!' : 'New record!') : de ? 'Spiel vorbei.' : 'Game over.';
  return `${head} ${score} ${unit}.`;
}

const SPEECH = {
  notSeen: ['Die Kamera sieht dich nicht. Stell dich ganz ins Bild.', 'The camera cannot see you. Step fully into view.'],
  slowPose: ['Die Erkennung ist gerade zu langsam.', 'The pose detection is too slow right now.'],
  slowWall: ['Die Wand reagiert gerade zu langsam.', 'The wall is responding too slowly right now.'],
  interrupted: ['Pause. Die App war unterbrochen. Lass das Display an.', 'Paused. The app was interrupted. Keep the screen on.'],
  startedSlow: ['Es ist langsam, das Spiel startet trotzdem.', 'It is slow, the game starts anyway.'],
};
/** How often a problem that persists is said again (ms). */
export const SPEECH_REPEAT_MS = 12_000;
/**
 * What to say between two game states (the climber does not look at the phone): a new problem (readiness check, pause),
 * a slow start, the lives left after a hit. Returns the text or null. `sinceSaidMs`: time since the current problem was last said.
 */
export function gameSpeech(prev, cur, lang = 'en', sinceSaidMs = Infinity) {
  if (!cur) return null;
  const de = lang.toLowerCase().startsWith('de'), pick = (k) => SPEECH[k][de ? 0 : 1];
  if (cur.problem && SPEECH[cur.problem] && (cur.problem !== prev?.problem || sinceSaidMs >= SPEECH_REPEAT_MS)) return pick(cur.problem);
  if (prev?.phase === 'check' && cur.phase === 'ready' && cur.startedSlow) return pick('startedSlow');
  if (prev && cur.phase === 'running' && cur.lives != null && prev.lives != null && cur.lives < prev.lives && cur.lives > 0) {
    return de ? `Noch ${cur.lives} Leben.` : `${cur.lives} ${cur.lives === 1 ? 'life' : 'lives'} left.`;
  }
  return null;
}

// [frequency Hz, duration s, start offset s, wave] per note
const TONES = {
  tick: [[660, 0.12, 0, 'sine']],
  go: [[990, 0.35, 0, 'sine']],
  coin: [[1320, 0.07, 0, 'square'], [1760, 0.1, 0.07, 'square']],
  hit: [[180, 0.28, 0, 'sawtooth']],
  lost: [[440, 0.15, 0, 'triangle'], [330, 0.2, 0.15, 'triangle']],
  back: [[330, 0.12, 0, 'triangle'], [495, 0.15, 0.12, 'triangle']],
  over: [[523, 0.18, 0, 'triangle'], [392, 0.18, 0.18, 'triangle'], [262, 0.4, 0.36, 'triangle']],
  record: [[523, 0.14, 0, 'square'], [659, 0.14, 0.14, 'square'], [784, 0.14, 0.28, 'square'], [1047, 0.45, 0.42, 'square']],
  alarm: [[880, 0.2, 0, 'square'], [440, 0.2, 0.25, 'square'], [880, 0.2, 0.5, 'square'], [440, 0.2, 0.75, 'square']],
};

export class Sound {
  constructor() { this.enabled = true; this.volume = 0.7; this.ctx = null; }
  /** Browsers only allow audio after a tap: call this from a click handler (e.g. the start button). */
  unlock() {
    if (!this.enabled) return;
    try {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) return;
      this.ctx ??= new AC();
      if (this.ctx.state === 'suspended') this.ctx.resume();
    } catch { this.ctx = null; }
  }
  play(name) {
    const notes = TONES[name];
    if (!this.enabled || !notes || !this.ctx || this.ctx.state !== 'running') return;
    const t0 = this.ctx.currentTime + 0.01, gainMax = 0.25 * this.volume;
    for (const [f, d, at, wave] of notes) {
      const o = this.ctx.createOscillator(), g = this.ctx.createGain();
      o.type = wave; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + at);
      g.gain.exponentialRampToValueAtTime(gainMax, t0 + at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + d);
      o.connect(g).connect(this.ctx.destination);
      o.start(t0 + at); o.stop(t0 + at + d + 0.02);
    }
  }
  say(text, lang) {
    if (!this.enabled || !globalThis.speechSynthesis || !globalThis.SpeechSynthesisUtterance) return;
    try { const u = new SpeechSynthesisUtterance(text); u.lang = lang; u.volume = this.volume; speechSynthesis.cancel(); speechSynthesis.speak(u); } catch { /* no voice */ }
  }
}
