// The Games area: choose a game, settings, start/stop, the wall check, records, and the on-screen game HUD.
// New games are added in src/game/games.js (GAMES list + a class); this file draws whatever the list contains.
import { html } from 'htm/preact';
import { app } from '../app/controller.js';
import { S, Section, Btn, Seg, Slider, RealignBtn } from './kit.js';
import { ResponseMenu } from './response.js';
import { LIMB_COL } from './stage.js';
import { GAMES, OPTIONS, recordKey, formatScore } from '../game/games.js';

const mmss = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
const DIFFICULTY_TITLE = Object.fromEntries(OPTIONS.difficulty.choices.map((c) => [c.id, c.title]));

export function GamesPanel() {
  const st = S((s) => s), l = st.live, g = st.game, connected = st.board.state === 'connected';
  const game = GAMES.find((x) => x.id === g.id) || GAMES[0], playing = g.active;
  const best = (id) => g.best[recordKey(id, g.opts.difficulty)] || 0;
  const phone = st.device.id === 'mobile';
  return html`<div class="step-body">
    ${phone && l.running && html`<div class="game-action">${playing
      ? html`<${Btn} kind="danger wide big" onClick=${() => app.stopGame()}>Stop ${g.current === 'walltest' ? 'the test' : (GAMES.find((x) => x.id === g.current)?.title || '')}<//>`
      : html`<${Btn} kind="primary wide big" onClick=${() => app.startGame()}>Start ${game.title} · ${DIFFICULTY_TITLE[g.opts.difficulty]}<//>`}</div>`}
    ${l.loading ? html`<div class="note warn">Loading the pose model…</div>`
      : !l.running ? html`<div class="note warn">Tracking is off: games use the hand and foot contacts.</div><${Btn} kind="primary wide big" onClick=${() => app.goLive('games')}>Start tracking<//>`
      : html`<div class=${`note ${l.person ? 'ok' : 'warn'}`}>${l.person ? 'Climber tracked' : 'No climber detected'}</div>`}
    ${l.error && html`<div class="note bad">${l.error}</div>`}
    ${st.kilter && connected && st.board.leds.length >= 8 && !playing && html`<${RealignBtn} />`}
    <${Section} title="Choose a game" hint="Everything a game needs lights up on the wall itself. The phone only starts and stops it: put it down and climb.">
      <div class="game-list">${GAMES.map((x) => html`<button class=${`game-card ${g.id === x.id ? 'on' : ''}`} disabled=${playing} onClick=${() => app.selectGame(x.id)}><b>${x.title}</b><span>${x.blurb}</span><em>Best (${DIFFICULTY_TITLE[g.opts.difficulty]}): ${formatScore(x.id, best(x.id))}</em></button>`)}</div>
    <//>
    <${Section} title=${`${game.title} settings`}>
      ${game.options.map((id) => OPTIONS[id]).map((o) => (o.choices
        ? html`<div class="field"><span>${o.label}</span></div><${Seg} value=${g.opts[o.id]} onChange=${(v) => !playing && app.setGameOpts({ [o.id]: v })} options=${o.choices.map((c) => ({ id: c.id, label: c.title }))} />`
        : html`<label class="check"><input type="checkbox" checked=${g.opts[o.id] !== false} disabled=${playing} onChange=${(e) => app.setGameOpts({ [o.id]: e.target.checked })} /><span>${o.label}</span></label>`))}
      ${!game.noHud && html`<label class="check"><input type="checkbox" checked=${g.opts.hud} disabled=${playing} onChange=${(e) => app.setGameOpts({ hud: e.target.checked })} /><span>Show time, lives and score on the wall</span></label>
      <p class="hint">Uses the top row (time / lives), the left column (combo / speed) and the bottom row (score) of the LEDs; the holds on them are not part of the game.</p>`}
      ${playing ? html`<${Btn} kind="danger wide" onClick=${() => app.stopGame()}>Stop<//>` : html`<${Btn} kind="primary wide" disabled=${!l.running} onClick=${() => app.startGame()}>Start ${game.title}<//>`}
      ${playing ? html`<p class="hint">${g.info.onWall ? `On the wall · ${g.info.playable} playable holds${g.info.hud ? ' · status on the edges' : ''}` : 'Screen only: connect the board and scan the LEDs to play on the wall.'}</p>` : !connected && html`<p class="hint">Board not connected: the game runs on screen only.</p>`}
    <//>
    <${Section} title="Sound" hint="Beeps for the countdown, hits, coins, tracking lost and game over, the result spoken at the end, and an alarm when the board connection drops (the wall goes dark then).">
      <label class="check"><input type="checkbox" checked=${g.opts.sound} onChange=${(e) => app.setGameOpts({ sound: e.target.checked })} /><span>Sound on</span></label>
      ${g.opts.sound && html`<${Slider} label="Volume" value=${g.opts.volume} min=${0.1} max=${1} step=${0.1} fmt=${(v) => `${Math.round(v * 100)}%`} onInput=${(v) => app.setGameOpts({ volume: v })} />`}
    <//>
    <${Section} title="Wall check" hint="Plays every display once (countdown, bars, lives, time, score, game over) so you can see on the wall what a game shows. No climbing needed.">
      ${playing && g.current === 'walltest' ? html`<${Btn} kind="danger wide" onClick=${() => app.stopGame()}>Stop the test<//>` : html`<${Btn} kind="wide" disabled=${playing || !connected} onClick=${() => app.startWallTest()}>Test the wall display<//>`}
      ${!connected && html`<p class="hint">Connect the board in Setup → Board first.</p>`}
    <//>
    <${Section} title="Tracking"><${ResponseMenu} /><//>
  </div>`;
}

export function GamesRight() {
  const st = S((s) => s), l = st.live, g = st.game, byId = new Map(st.holds.map((h) => [h.id, h]));
  const limbNames = { LH: 'Left hand', RH: 'Right hand', LF: 'Left foot', RF: 'Right foot' };
  return html`<div class="step-body">
    <${Section} title="Contacts">${['LH', 'RH', 'LF', 'RF'].map((k) => { const id = l.contacts[k], h = id != null ? byId.get(id) : null; return html`<div class="contact"><i style=${{ background: LIMB_COL[k] }}></i><span>${limbNames[k]}</span><b>${h ? `#${h.label ?? h.id}` : '–'}</b>${h?.led != null && html`<small>LED ${h.led}</small>`}</div>`; })}<//>
    <${Section} title="Records" hint="Best score per game and difficulty, kept in this browser.">
      <div class="card">${GAMES.map((x) => html`<div class="rec-game"><b>${x.title}</b>${OPTIONS.difficulty.choices.map((c) => html`<div class="kv"><span>${c.title}</span><b>${formatScore(x.id, g.best[recordKey(x.id, c.id)] || 0)}</b></div>`)}</div>`)}</div>
    <//>
  </div>`;
}

/** Score, time and lives on screen (the wall shows the same with LEDs). */
export function GameHud() {
  const g = S((s) => s.game);
  if (!g.active || !g.state) return null;
  const st = g.state, id = g.current, over = st.phase === 'over', best = g.best[recordKey(id, g.opts.difficulty)] || 0;
  let line;
  if (id === 'walltest') line = over ? html`<b>Wall test</b><span>Done</span>` : html`<b>Wall test</b><span>Watch the wall</span><span>${mmss(st.secondsLeft)}</span>`;
  else if (st.phase === 'check') line = html`<b>Getting ready</b><span>${{ notSeen: 'The camera does not see you yet: step fully into view.', slowPose: 'Pose detection is slow right now.', slowWall: 'The wall responds slowly right now.' }[st.problem] || 'Stand in front of the wall: the game starts once the camera sees you.'}</span>`;
  else if (st.paused && !over) line = st.pauseReason === 'interrupted' ? html`<b>Paused</b><span>The app was interrupted (screen off or another app). Keep the screen on; the game goes on when it sees you.</span>` : html`<b>Tracking lost</b><span>The game is paused until the camera sees the climber again (the wall corners light amber)</span>`;
  else if (st.phase === 'ready') line = html`<b>Get ready</b><span class="big">${st.countdown}</span>`;
  else if (id === 'coins') line = over ? html`<b>Time is up</b><span class="big">${st.score}</span><span>coins score · best ${best}</span>` : html`<b>Coins</b><span class="big">${st.score}</span><span>${st.combo > 1 ? `combo ×${st.combo}` : ''}</span><span>${mmss(st.secondsLeft)}</span>`;
  else if (id === 'chaser') line = over ? html`<b>Caught</b><span class="big">${st.score} s</span><span>survived · best ${best} s</span>` : html`<b>Chaser</b><span class="big">${st.score} s</span><span class="hearts">${'♥'.repeat(st.lives)}${'♡'.repeat(Math.max(0, st.maxLives - st.lives))}</span>${st.frozen ? html`<span>frozen</span>` : ''}`;
  else line = over ? html`<b>Game over</b><span class="big">${st.score} s</span><span>survived · best ${best} s</span>` : html`<b>Dodge</b><span class="big">${st.score} s</span><span class="hearts">${'♥'.repeat(st.lives)}${'♡'.repeat(Math.max(0, st.maxLives - st.lives))}</span><span class=${st.seen ? 'ok-t' : 'warn-t'}>${st.seen ? 'Camera sees you' : 'Camera does not see you'}</span>`;
  const again = () => (id === 'walltest' ? app.startWallTest() : app.startGame(id));
  return html`<div class=${`game-hud ${over ? 'over' : ''}`}>${line}${over && html`<span class="hud-btns"><button class="btn primary" onClick=${again}>${id === 'walltest' ? 'Run again' : 'Play again'}</button><button class="btn" onClick=${() => app.stopGame()}>Close</button></span>`}</div>`;
}
