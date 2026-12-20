import { html, render } from 'htm/preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import { app, store } from '../app/controller.js';
import { S, Section, Btn, Slider, Seg, RealignBtn } from './kit.js';
import { ResponseMenu } from './response.js';
import { GamesPanel, GamesRight, GameHud } from './games.js';
import { isLiveMode } from '../app/modes.js';
import { Stage, LIMB_COL } from './stage.js';
import { NUMBERING_MODES } from '../core/numbering.js';
import { BleTransport } from '../board/aurora.js';
import { boardLabel } from '../board/nicknames.js';
import { SerialSink } from '../outputs/sinks.js';
import { SHOWS, ROLES } from '../outputs/lightshow.js';

const STEPS = [
  { id: 'camera', label: 'Camera' }, { id: 'align', label: 'Align' }, { id: 'holds', label: 'Holds' },
  { id: 'board', label: 'Board', kilter: true }, { id: 'ready', label: 'Go live' },
];

/** Step order. Kilter on a phone connects the board right after the camera: the app recognises it and aligns itself, so Align and Holds are usually already done. */
const stepList = (st) => {
  const list = STEPS.filter((s) => !s.kilter || st.kilter);
  if (!(st.kilter && st.device.id === 'mobile')) return list;
  const by = Object.fromEntries(list.map((s) => [s.id, s]));
  return ['camera', 'board', 'align', 'holds', 'ready'].map((id) => by[id]);
};
const nextStep = (st, id) => { const l = stepList(st), i = l.findIndex((s) => s.id === id); return (l[i + 1] || l[i]).id; };

/** Text/number field that keeps what you type; the value is applied on Enter or when the field loses focus. */
function EditField({ value, onCommit, type = 'text', ...rest }) {
  const [text, setText] = useState(String(value ?? ''));
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setText(String(value ?? '')); }, [value]);
  const commit = () => { focused.current = false; if (text !== String(value ?? '')) onCommit(type === 'number' ? +text : text); };
  return html`<input type=${type} value=${text} ...${rest} onFocus=${() => { focused.current = true; }} onInput=${(e) => setText(e.target.value)} onBlur=${commit} onKeyDown=${(e) => { if (e.key === 'Enter') e.target.blur(); }} />`;
}
const Dot = ({ state }) => html`<i class=${`dot ${state}`}></i>`;

// ---------- header ----------
function Chip({ state, label, detail }) { return html`<div class="chip"><${Dot} state=${state} /><span>${label}</span>${detail && html`<em>${detail}</em>`}</div>`; }

function Header() {
  const st = S((s) => s);
  const cam = st.cam, live = st.live, b = st.board;
  const camState = cam.status === 'on' ? 'ok' : cam.status === 'starting' ? 'warn' : cam.status === 'error' ? 'bad' : 'off';
  const boardState = b.state === 'connected' ? 'ok' : b.state === 'connecting' ? 'warn' : 'off';
  const poseState = live.running ? 'ok' : live.loading ? 'warn' : 'off';
  const badge = isLiveMode(st) ? (live.running ? (st.mode === 'games' ? 'GAMES' : 'LIVE') : 'REVIEW') : st.step === 'holds' ? 'EDIT' : 'SETUP';
  return html`<header class="top">
    <div class="brand"><svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 20 L10 7 L14 14 L17 9 L21 20 Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg><span>BoulderVision</span></div>
    <${ProfileMenu} />
    <label class="switch" title="Adds the LED board step and live LED output"><input type="checkbox" checked=${st.kilter} onChange=${(e) => app.setKilter(e.target.checked)} /><span class="sw"></span><span>Kilter mode</span></label>
    <div class="grow"></div>
    <div class="chips">
      <${Chip} state=${camState} label="Camera" detail=${cam.status === 'on' ? `${cam.width}×${cam.height}${cam.fps ? ` · ${cam.fps} fps` : ''}` : ''} />
      <${Chip} state=${poseState} label="Pose" detail=${live.running ? `${live.activeVariant} · ${live.fps} fps · ${live.latency} ms` : live.loading ? 'loading…' : ''} />
      ${st.kilter && html`<${Chip} state=${boardState} label="Board" detail=${b.state === 'connected' ? b.nick || b.name : ''} />`}
    </div>
    ${st.update && !live.running && html`<button class="btn primary" title="A new version is installed: load it now" onClick=${() => app.applyUpdate()}>Update</button>`}
    ${live.running && html`<button class="btn ghost" title="Wall mode: black screen, the wall shows everything (faster, saves battery)" onClick=${() => app.setLive({ screen: live.screen === 'wall' ? 'camera' : 'wall' })}>${live.screen === 'wall' ? 'Show camera' : 'Wall mode'}</button>`}
    <button class=${`btn ghost ${st.keepAwake ? (st.awake ? 'on' : 'warn-t') : ''}`} title=${st.keepAwake ? (st.awake ? 'The screen stays on (tap to allow it to turn off)' : 'Switched on, but the browser does not keep the screen on right now') : 'The screen may turn off: that stops the camera and the games (tap to keep it on)'} onClick=${() => app.setKeepAwake(!st.keepAwake)}>${st.keepAwake ? (st.awake ? '☀ Screen on' : '☀ Screen on?') : '☾ Screen may sleep'}</button>
    ${st.device.id === 'mobile' && html`<button class="btn ghost" title="Fullscreen also locks the screen orientation while tracking" onClick=${() => app.toggleFullscreen()}>${st.fullscreen ? 'Exit fullscreen' : 'Fullscreen'}</button>`}
    <div class=${`badge ${badge.toLowerCase()}`}>${(badge === 'LIVE' || badge === 'GAMES') && html`<i></i>`}${badge}</div>
    <div class="tabs"><button class=${st.mode === 'setup' ? 'on' : ''} onClick=${() => app.leaveLive()}>Setup</button><button class=${st.mode === 'live' ? 'on' : ''} onClick=${() => app.openLive()}>Live</button><button class=${st.mode === 'games' ? 'on' : ''} onClick=${() => app.openGames()}>Games</button></div>
  </header>`;
}

function ProfileMenu() {
  const st = S((s) => s);
  const [open, setOpen] = useState(false);
  const fileRef = useRef();
  useEffect(() => { const f = (e) => { if (!e.target.closest?.('.pm')) setOpen(false); }; window.addEventListener('pointerdown', f); return () => window.removeEventListener('pointerdown', f); }, []);
  return html`<div class="pm">
    <button class="btn ghost" onClick=${() => setOpen(!open)}>${st.profileName}<small>${st.saved ? 'saved' : 'saving…'}</small> ▾</button>
    ${open && html`<div class="menu">
      <label class="field"><span>Board name</span><${EditField} value=${st.profileName} onCommit=${(v) => app.renameProfile(v)} /></label>
      <div class="menu-list">${st.profiles.map((p) => html`<div class=${`menu-item ${p.id === st.profileId ? 'on' : ''}`}><button onClick=${() => { app.loadProfile(p.id); setOpen(false); }}>${p.name}<small>${p.holdCount || 0} holds</small></button>${st.profiles.length > 1 && html`<button class="x" title="Delete" onClick=${() => confirm(`Delete "${p.name}"?`) && app.deleteProfile(p.id)}>✕</button>`}</div>`)}</div>
      <${BoardDataCard} compact=${true} />
      <div class="menu-actions">
        <${Btn} onClick=${() => { app.newProfile('New wall'); setOpen(false); }}>New board<//>
        <${Btn} onClick=${() => app.exportProfileFile()}>Export<//>
        <${Btn} onClick=${() => fileRef.current.click()}>Import<//>
        <input ref=${fileRef} type="file" accept=".json" hidden onChange=${(e) => { app.importProfileFile(e.target.files[0]); setOpen(false); }} />
      </div></div>`}
  </div>`;
}

// ---------- left panel: setup steps ----------
function Stepper() {
  const st = S((s) => s);
  const nHolds = st.holds.filter((h) => !h.ghost).length;
  const saved = st.reg.state === 'aligned' && st.reg.fromSaved; // set up from a saved board: nothing left to do in Align and Holds
  const done = { camera: st.cam.status === 'on', align: !!st.corners && st.cam.status === 'on', holds: nHolds > 0, board: st.board.leds.length > 0, ready: false };
  const meta = { camera: st.cam.status === 'on' ? st.cam.label.slice(0, 22) : 'choose source', align: saved ? 'from saved board' : st.reg.state === 'aligned' ? `LEDs, ${st.reg.rmsCm.toFixed(1)} cm` : st.corners ? `${st.wall.wm}×${st.wall.hm} m` : 'mark corners', holds: saved && nHolds ? 'from saved board' : nHolds ? `${nHolds} holds` : 'detect', board: st.board.leds.length ? `${st.board.leds.length} LEDs` : st.board.state === 'connected' ? 'scan LEDs' : 'connect', ready: 'start' };
  const steps = stepList(st);
  return html`<nav class="steps">${steps.map((s, i) => html`<button class=${`step ${st.step === s.id && st.mode === 'setup' ? 'on' : ''} ${done[s.id] ? 'done' : ''}`} onClick=${() => app.goStep(s.id)}><span class="num">${done[s.id] ? '✓' : i + 1}</span><span class="lbl"><b>${s.label}</b><small>${meta[s.id]}</small></span></button>`)}</nav>`;
}

function NextBtn({ to, from, label = 'Continue', disabled }) { const st = S((s) => s); return html`<${Btn} kind="primary wide" disabled=${disabled} onClick=${() => app.goStep(to || nextStep(st, from))}>${label} →<//>`; }

function CameraStep() {
  const st = S((s) => s);
  const cam = st.cam;
  const [tab, setTab] = useState('cam');
  const fileRef = useRef();
  const insecure = !window.isSecureContext;
  return html`<div class="step-body">
    ${insecure && html`<div class="note warn">Camera and Bluetooth need HTTPS or localhost. This page is served insecurely.</div>`}
    <${Seg} value=${tab} onChange=${setTab} options=${[{ id: 'cam', label: 'Camera' }, { id: 'file', label: 'Photo / video' }, { id: 'demo', label: 'Demo' }]} />
    ${tab === 'cam' && html`<div>
      <p class="hint">Any device that shows up as a camera works: USB webcams, a phone with a webcam app (Iriun Webcam, DroidCam, Camo, Windows 11 Phone Link), Continuity Camera, OBS Virtual Camera.</p>
      ${st.device.id === 'mobile' && html`<${Seg} value=${cam.deviceId ? '' : cam.lens} onChange=${(v) => app.setLens(v)} options=${[{ id: 'back', label: 'Back camera' }, { id: 'front', label: 'Front camera' }]} />`}
      <label class="field"><span>Camera</span><select value=${cam.deviceId} onChange=${(e) => app.useCamera(e.target.value)}><option value="">Default camera</option>${cam.devices.map((d) => html`<option value=${d.id}>${d.label}</option>`)}</select></label>
      <label class="field"><span>Resolution</span><select value=${cam.res} onChange=${(e) => app.setRes(+e.target.value)}><option value="720">720p (fast)</option><option value="1080">1080p (recommended)</option><option value="2160">4K (if supported)</option></select></label>
      <${Btn} kind="primary wide" onClick=${() => app.useCamera()}>${cam.kind === 'camera' ? 'Restart camera' : 'Start camera'}<//>
    </div>`}
    ${tab === 'file' && html`<div><p class="hint">Use a video or photo of the wall instead of a live camera. Great for trying the app away from the gym.</p><${Btn} kind="primary wide" onClick=${() => fileRef.current.click()}>Choose video or photo…<//><input ref=${fileRef} type="file" accept="video/*,image/*" hidden onChange=${(e) => e.target.files[0] && app.useFile(e.target.files[0])} /></div>`}
    ${tab === 'demo' && html`<div><p class="hint">A simulated wall with a virtual LED board and a virtual climber. Walks through the complete workflow without any hardware.</p><${Btn} kind="primary wide" onClick=${() => app.startDemo()}>Start demo wall<//></div>`}
    ${cam.error && html`<div class="note bad">${cam.error}</div>`}
    <${Section} title="Device" hint="Phone: light pose model, 720p, 20 pose frames per second, black screen while tracking, display kept on. Applies from the next start of tracking.">
      <${Seg} value=${st.device.choice} onChange=${(v) => app.setDevice(v)} options=${[{ id: 'auto', label: `Auto (${st.device.id === 'mobile' ? 'phone' : 'PC'})` }, { id: 'pc', label: 'PC' }, { id: 'mobile', label: 'Phone' }]} />
    <//>
    <${Section} title="Camera mount">
      <label class="check"><input type="checkbox" checked=${st.fixedCamera} onChange=${(e) => app.setFixedCamera(e.target.checked)} /><span>Fixed mount (tripod stays put)</span></label>
      <p class="hint">On: corners and holds are kept when you load another picture, so a re-detect refines them. Off: every new photo or video starts a fresh setup.</p>
    <//>
    ${cam.status === 'on' && html`<${Section} title="Image">
      <div class="row"><${Btn} onClick=${() => app.setOrientation({ rotation: (cam.rotation + 90) % 360 })}>Rotate 90° ↻<//><${Btn} kind=${cam.mirror ? 'active' : ''} onClick=${() => app.setOrientation({ mirror: !cam.mirror })}>Mirror<//></div>
      ${cam.kind === 'camera' && html`<label class="check"><input type="checkbox" checked=${cam.locked} onChange=${(e) => app.lockCamera(e.target.checked)} /><span>Lock exposure / white balance / focus</span></label>`}
      ${cam.lockMsg && html`<p class="hint">${cam.lockMsg}</p>`}
      <p class="hint">Put the tripod in front of the wall so the whole board is in view. Straight-on is best, but slightly off-centre is fine: the next step straightens it.</p>
    <//>`}
    <${NextBtn} from="camera" disabled=${cam.status !== 'on'} />
  </div>`;
}

const CORNER_LABELS = ['Top left', 'Top right', 'Bottom right', 'Bottom left'];
/** Arrow pad for the selected corner. Hold an arrow to repeat; after a second it moves 3 px per step. */
function NudgePad({ corner }) {
  const timer = useRef(null);
  const stop = () => { clearTimeout(timer.current); timer.current = null; };
  useEffect(() => stop, []);
  const start = (dx, dy) => (e) => {
    e.preventDefault(); stop();
    const t0 = performance.now();
    app.nudgeCorner(dx, dy);
    const again = () => { const k = performance.now() - t0 > 1400 ? 3 : 1; app.nudgeCorner(dx * k, dy * k); timer.current = setTimeout(again, 70); };
    timer.current = setTimeout(again, 420);
  };
  const arrow = (dx, dy, label, cls) => html`<button class=${`btn nudge ${cls}`} aria-label=${label} onPointerDown=${start(dx, dy)} onPointerUp=${stop} onPointerLeave=${stop} onPointerCancel=${stop} onContextMenu=${(e) => e.preventDefault()}>${label}</button>`;
  return html`<div class="nudge-wrap">
    <div class="nudge-corners">${CORNER_LABELS.map((l, i) => html`<${Btn} kind=${i === corner ? 'active' : ''} onClick=${() => app.selectCorner(i)}>${l}<//>`)}</div>
    <div class="dpad">${arrow(0, -1, '↑', 'up')}${arrow(-1, 0, '←', 'left')}${arrow(1, 0, '→', 'right')}${arrow(0, 1, '↓', 'down')}</div>
  </div>`;
}

function AlignStep() {
  const st = S((s) => s);
  const [w, setW] = useState(st.wall.wm), [h, setH] = useState(st.wall.hm);
  useEffect(() => { setW(st.wall.wm); setH(st.wall.hm); }, [st.wall.wm, st.wall.hm, st.profileId]);
  const canAuto = st.kilter && st.board.leds.length >= 8 && st.board.state === 'connected';
  return html`<div class="step-body">
    ${st.kilter && html`<${Section} title="Align with the board LEDs" hint="Flashes known LEDs, finds them in the camera picture and sets the corners itself. No dragging. Needs a finished LED scan; keep people out of the way for a few seconds.">
      <${AlignButton} />
      ${!canAuto && html`<p class="hint">${st.board.state !== 'connected' ? 'Connect the board first (Board step).' : 'Scan the LEDs first (Board step).'}</p>`}
    <//>`}
    <${Section} title="Mark the wall corners" hint="Drag the four handles onto the corners of the climbing surface. Zoom with the wheel. Hold the handle for a magnified loupe; the arrow pad below (or the arrow keys) nudges the selected corner. The small preview shows the straightened wall: the grid lines should run exactly along rows and columns of holds.">
      <div class="row"><${Btn} onClick=${() => app.setCorners(app.defaultCorners())}>Reset corners<//><${Btn} kind=${st.ui.grid ? 'active' : ''} onClick=${() => app.setUi({ grid: !st.ui.grid })}>Grid<//></div>
    <//>
    ${st.corners && html`<${Section} title="Fine-tune a corner" hint="Pick a corner (or touch its handle), then tap the arrows: one camera pixel per tap, hold to keep moving. A magnifier shows the corner while you nudge.">
      <${NudgePad} corner=${st.ui.corner ?? 0} />
    <//>`}
    <${Section} title="Wall size" hint="Real size of the climbing surface. Used to convert pixels to centimetres (hold size filters, contact tolerance).">
      <div class="row2">
        <label class="field"><span>Width (m)</span><input type="number" step="0.1" min="0.5" max="20" value=${w} onInput=${(e) => { setW(e.target.value); app.setWall({ wm: +e.target.value }); }} /></label>
        <label class="field"><span>Height (m)</span><input type="number" step="0.1" min="0.5" max="20" value=${h} onInput=${(e) => { setH(e.target.value); app.setWall({ hm: +e.target.value }); }} /></label>
      </div>
      <div class="row"><${Btn} onClick=${() => app.setWall({ wm: 3.6, hm: 3.6 })}>12×12 ft<//><${Btn} onClick=${() => app.setWall({ wm: 2.4, hm: 3.6 })}>8×12 ft<//><${Btn} onClick=${() => app.setWall({ wm: 3, hm: 3 })}>3×3 m<//></div>
    <//>
    <${NextBtn} from="align" disabled=${!st.corners} />
  </div>`;
}

function HoldsStep() {
  const st = S((s) => s);
  const d = st.detect, n = st.holds.filter((h) => !h.ghost).length, can = d.hasAnalysis && !d.busy;
  const tools = [{ id: 'select', label: 'Select', title: 'V: select, move, reshape' }, { id: 'add', label: 'Add', title: 'A: click a hold, or drag an area to search it' }, { id: 'remove', label: 'Remove', title: 'X: click a hold, or drag over false detections' }];
  const hints = { select: 'Click a hold to select it. Drag it to move; drag a white corner to reshape. Delete removes it.', add: 'Click on a hold to add it (the edge is found automatically). Drag a rectangle to search that area more eagerly.', remove: 'Click a false detection to remove it, or drag a rectangle over several.' };
  return html`<div class="step-body">
    <${Btn} kind="primary wide" disabled=${d.busy} onClick=${() => app.runDetect()}>${d.busy ? 'Working…' : n && d.hasAnalysis ? 'Detect again' : 'Detect holds'}<//>
    ${d.message && html`<p class="hint center">${d.message}</p>`}
    <${Section} title="Detection filters" hint=${can ? '' : 'Press "Detect holds" on the current photo to use the sliders.'}>
      <${Slider} disabled=${!can} label="Sensitivity" value=${d.sensitivity} min=${0} max=${1} step=${0.01} fmt=${(v) => `${Math.round(v * 100)}%`} lo="fewer holds" hi="more holds" onInput=${(v) => app.setDetectParam({ sensitivity: v })} />
      <${Slider} disabled=${!can} label="Edge contrast" value=${d.contrast} min=${0} max=${1} step=${0.01} fmt=${(v) => (v === 0 ? 'off' : `${Math.round(v * 100)}%`)} lo="off" hi="only sharply outlined" onInput=${(v) => app.setDetectParam({ contrast: v })} />
      <${Slider} disabled=${!can} label="Ignore smaller than" value=${d.minDia} min=${0} max=${10} step=${0.5} fmt=${(v) => (v === 0 ? `Auto (${d.effMin || '–'} cm)` : `${v} cm`)} lo="auto: relative to typical hold" onInput=${(v) => app.setDetectParam({ minDia: v })} />
      <label class=${`check ${can ? '' : 'off'}`}><input type="checkbox" disabled=${!can} checked=${d.showUncertain} onChange=${(e) => app.setDetectParam({ showUncertain: e.target.checked })} /><span>Also show uncertain holds (amber)</span></label>
      <${Slider} disabled=${!can} label="Ignore larger than" value=${d.maxDia} min=${10} max=${60} step=${1} fmt=${(v) => `${v} cm`} onInput=${(v) => app.setDetectParam({ maxDia: v })} />
    <//>
    <${Section} title="Clean up" right=${html`<span class="undo"><button disabled=${!st.canUndo} onClick=${() => app.undo()} title="Ctrl+Z">↶</button><button disabled=${!st.canRedo} onClick=${() => app.redo()} title="Ctrl+Y">↷</button></span>`}>
      <${Seg} value=${st.tool} onChange=${(t) => app.setTool(t)} options=${tools} />
      <p class="hint">${hints[st.tool]}</p>
      ${st.kilter && html`<${Btn} kind=${st.wallShow.running ? 'active' : ''} disabled=${st.board.state !== 'connected'} title="Detected holds light green, LEDs without a detected hold (usually a missed hold) light red, band by band" onClick=${() => app.showHoldsOnWall()}>${st.wallShow.running ? `Stop (band ${st.wallShow.band} of ${st.wallShow.bands})` : 'Check on the wall'}<//>`}
      ${st.kilter && st.wallShow.running && html`<p class="hint">Green: detected. Red: an LED without a detected hold, most likely a missed hold. Add it with the Add tool.</p>`}
      <div class="row"><${Btn} disabled=${!n} onClick=${() => confirm(`Remove all ${n} holds?`) && app.clearHolds()}>Clear all<//><${Btn} disabled=${!can} title="Drop manual edits and deletions" onClick=${() => app.resetToAuto()}>Reset to auto<//></div>
    <//>
    <${Section} title="Numbering">
      <label class="field"><select value=${st.numbering} onChange=${(e) => app.setNumbering(e.target.value)}>${NUMBERING_MODES.filter((m) => m.id !== 'led' || st.kilter).map((m) => html`<option value=${m.id}>${m.label}</option>`)}</select></label>
      <div class="row2"><span class="hint" style="align-self:center">Start counting at</span><${Seg} value=${String(st.numberStart)} onChange=${(v) => app.setNumberStart(+v)} options=${[{ id: '0', label: '0' }, { id: '1', label: '1' }]} /></div>
      <p class="hint">Numbers always run without gaps up to ${n ? n - 1 + st.numberStart : '–'}.</p>
      <label class="check"><input type="checkbox" checked=${st.ui.labels} onChange=${(e) => app.setUi({ labels: e.target.checked })} /><span>Show numbers</span></label>
    <//>
    <${NextBtn} from="holds" disabled=${!n} />
    <${ExportCard} />
  </div>`;
}

function ExportCard() {
  const st = S((s) => s);
  const n = st.holds.filter((h) => !h.ghost).length;
  return html`<${Section} title="Export" hint="Save this board: the wall, every marked hold with its number and LED. The board file can be re-imported from the profile menu.">
    <div class="row"><${Btn} disabled=${!n} onClick=${() => app.exportImage()}>Image (PNG)<//><${Btn} disabled=${!n} onClick=${() => app.exportHoldsCsv()}>Hold list (CSV)<//></div>
    <div class="row"><${Btn} disabled=${!n} onClick=${() => app.exportHolds()}>Hold map (JSON)<//><${Btn} onClick=${() => app.exportProfileFile()}>Board file<//></div>
  <//>`;
}

function RoutePanel() {
  const st = S((s) => s);
  const r = st.routes, active = r.items.find((i) => i.id === r.active), count = active ? Object.keys(active.roles).length : 0;
  const counts = {}; if (active) for (const role of Object.values(active.roles)) counts[role] = (counts[role] || 0) + 1;
  return html`<div class="sec">
    <p class="hint">Pick a role, then click holds in the wall view. Click again to remove. The board shows the route live, like the Kilter app.</p>
    <div class="roles">${Object.entries(ROLES).map(([k, v]) => html`<button class=${r.brush === k ? 'on' : ''} style=${{ '--c': v.css }} onClick=${() => app.setBrush(k)}><i></i>${v.label}${counts[k] ? html`<b>${counts[k]}</b>` : ''}</button>`)}</div>
    <div class="row"><select value=${r.active || ''} onChange=${(e) => app.selectRoute(e.target.value)} style="flex:1">${r.items.length ? r.items.map((i) => html`<option value=${i.id}>${i.name}</option>`) : html`<option value="">No route yet</option>`}</select><${Btn} onClick=${() => app.newRoute()}>New<//></div>
    ${active && html`<label class="field"><span>Name</span><${EditField} value=${active.name} onCommit=${(v) => app.renameRoute(v)} /></label>`}
    <label class="check"><input type="checkbox" checked=${r.sync} onChange=${(e) => app.setRouteSync(e.target.checked)} /><span>Light the route on the board while editing</span></label>
    <div class="row"><${Btn} disabled=${!count} onClick=${() => app.clearRoute()}>Clear<//><${Btn} disabled=${!active} kind="danger" onClick=${() => confirm('Delete this route?') && app.deleteRoute(active.id)}>Delete<//><${Btn} disabled=${!r.items.length} onClick=${() => app.exportRoutes()}>Export<//></div>
  </div>`;
}

function ShowPanel() {
  const st = S((s) => s);
  const sh = st.show, connected = st.board.state === 'connected';
  return html`<div class="sec">
    <p class="hint">Plays on the board and in the wall view, so you can try it without a board too. Bluetooth is slow, so the board shows the 36 brightest LEDs per frame.</p>
    <label class="field"><span>Pattern</span><select value=${sh.pattern} onChange=${(e) => app.setShow({ pattern: e.target.value })}>${SHOWS.map((x) => html`<option value=${x.id}>${x.label}</option>`)}</select></label>
    <${Slider} label="Speed" value=${sh.speed} min=${0.3} max=${3} step=${0.1} fmt=${(v) => `${v.toFixed(1)}×`} onInput=${(v) => app.setShow({ speed: v })} />
    ${sh.running ? html`<${Btn} kind="danger wide" onClick=${() => app.stopShow()}>Stop<//>` : html`<${Btn} kind="primary wide" disabled=${!st.holds.length} onClick=${() => app.startShow()}>Play${connected ? ' on board' : ''}<//>`}
    <div class="legend"><span><i style="background:#2aa3ff"></i>hands</span><span><i style="background:#ffa31a"></i>feet</span><span><i style="background:#22e06b"></i>start</span><span><i style="background:#f046ff"></i>finish</span></div>
  </div>`;
}

const MODE_TEXT = { safe: 'safe mode (works on every board)', replace: 'the board replaces frames', merge: 'the board merges frames' };
/** One-time Bluetooth link test per board, and a speed measurement for the wall tests. */
function LinkSection() {
  const st = S((s) => s);
  const b = st.board, lt = b.linkTest, sp = b.speed, connected = b.state === 'connected', link = b.link, res = lt.result, busy = b.scan.running || b.align.running || lt.running || sp.running;
  const mapped = st.holds.filter((h) => !h.ghost && h.led != null).length;
  return html`<${Section} title="Bluetooth speed" hint="Run the link test once per board: the camera checks which faster settings the board handles. Needs the LED scan, a free wall and a still camera. About a minute.">
    <div class="card">${link
      ? html`<div><b>Tested ${new Date(link.testedAt).toLocaleDateString()}:</b> ${MODE_TEXT[link.mode]}, packets ${link.chunk} bytes, pause ${link.delay} ms${link.msPerFrame != null ? `, ${link.msPerFrame} ms per frame` : ''}</div>`
      : html`<span class="warn-t">Not tested yet: the safe settings are used (slow, but always correct).</span>`}</div>
    ${lt.running
      ? html`<div class="progress"><div style=${{ width: `${Math.round(lt.progress * 100)}%` }}></div></div><p class="hint center">${lt.message}</p><${Btn} kind="wide" onClick=${() => app.cancelLinkTest()}>Cancel<//>`
      : html`<${Btn} kind="primary wide" disabled=${!connected || busy || mapped < 8} onClick=${() => app.testBoardLink()}>${link ? 'Test the link again' : 'Test the link (once per board)'}<//>`}
    ${!lt.running && connected && mapped < 8 && html`<p class="hint">Scan the LEDs below first.</p>`}
    ${!lt.running && lt.message && !res && html`<p class="hint center">${lt.message}</p>`}
    ${res && html`<div class="card"><div><b>Result:</b> ${MODE_TEXT[res.mode]}, largest packet ${res.chunk} bytes, pause ${res.delay} ms (${res.visible} LEDs checked on camera)</div>
      ${res.mode === 'safe' && html`<div class="warn-t">Replace or merge could not be told apart: the safe mode stays on. Check that nobody stands in front of the wall and test again.</div>`}</div>`}
    <div class="row">
      <${Btn} disabled=${!connected || busy} onClick=${() => app.measureWallSpeed()}>${sp.running ? 'Measuring…' : 'Measure wall speed'}<//>
      ${link && html`<${Btn} disabled=${busy} onClick=${() => app.resetBoardLink()}>Back to safe settings<//>`}
    </div>
    ${sp.running && sp.message && html`<p class="hint center">${sp.message}</p>`}
    ${sp.result && html`<div class="card"><div><b>${sp.result.fps} frames/s</b> to the wall, ${sp.result.medianMs} ms per frame (slowest 5%: ${sp.result.p95Ms} ms), ${sp.result.ledsPerFrame} LEDs</div>
      ${sp.result.seen && (sp.result.seen.error ? html`<div class="hint">LED on camera: ${sp.result.seen.error}</div>` : html`<div>LED seen by the camera after <b>${sp.result.seen.medianMs} ms</b> (${sp.result.seen.minMs} to ${sp.result.seen.maxMs} ms, includes the camera's own delay)</div>`)}
      <div class="hint">Settings: ${MODE_TEXT[sp.result.link.mode]}, ${sp.result.link.chunk} bytes, ${sp.result.link.delay} ms.</div></div>`}
  <//>`;
}

/** Own name + blink test for the connected board, so several boards with look-alike names can be told apart. */
function BoardIdentity() {
  const b = S((s) => s.board);
  return html`<div class="board-id">
    ${!b.nick && b.choices.length > 0 && html`<div class="note warn">Chrome gives this board a new ID, but its Bluetooth name matches ${b.choices.length === 1 ? 'a saved board' : 'several saved boards'}. Which one is it? Not sure: press Identify first.
      <div class="row">${b.choices.map((c) => html`<${Btn} onClick=${() => app.claimBoard(c.id)}>${c.nick}<//>`)}</div></div>`}
    ${!b.nick && !b.choices.length && html`<p class="note">New board? Press <b>Identify</b> to see which wall it is, then give it a name. The app shows that name from now on.</p>`}
    <label class="field"><span>Your name for this board</span><${EditField} value=${b.nick} maxlength="40" placeholder="e.g. Kilter left" onCommit=${(v) => app.renameBoard(v)} /></label>
    <div class="row"><${Btn} disabled=${b.identifying} onClick=${() => app.identifyBoard()}>${b.identifying ? 'Blinking…' : 'Identify'}<//>
      <span class="hint">${b.leds.length >= 12 ? 'The four corners' : 'LEDs across the wall'} blink cyan/magenta for about 2 s.</span></div>
    <p class="hint">If someone is using this board with the Kilter app, their route lights go out and they have to send it again.</p>
  </div>`;
}

/** Saved boards by their own name: one tap connects (without Chrome's picker where Chrome allows it). */
function SavedBoards() {
  const b = S((s) => s.board);
  useEffect(() => { app.refreshSavedBoards(); }, []);
  if (!b.saved.length) return null;
  const busy = b.state === 'connecting';
  return html`<div class="saved-boards">
    ${b.saved.map((x) => { const on = b.state === 'connected' && b.id === x.id; return html`<div class=${`menu-item ${on ? 'on' : ''}`}>
      <button disabled=${busy || on} onClick=${() => app.connectSaved(x.id)}>${x.nick}<small>${on ? 'connected' : x.name}</small></button>
      <button class="x" title="Forget this name" onClick=${() => confirm(`Forget "${x.nick}"?`) && app.forgetSavedBoard(x.id)}>✕</button></div>`; })}
    ${!b.direct && BleTransport.supported() && html`<p class="hint">Chrome still shows its list, with the name under the board's own name. To connect with one tap, enable chrome://flags/#enable-web-bluetooth-new-permissions-backend and restart Chrome.</p>`}
  </div>`;
}

/** One big tap: LEDs blink, the app finds them in the camera picture and sets the corners. */
function AlignButton({ label = 'Align with LEDs' }) {
  const st = S((s) => s), b = st.board, al = b.align;
  const can = b.state === 'connected' && b.leds.length >= 8 && st.cam.status === 'on' && st.cam.kind !== 'image';
  return html`<div class="align-btn"><${Btn} kind="primary wide big" disabled=${!can || al.running || b.scan.running || b.recog.running} onClick=${() => app.autoAlign()}>${al.running ? 'Aligning…' : label}<//>
    ${al.message && html`<p class=${`hint center ${al.ok === false ? 'warn-t' : al.ok ? 'ok-t' : ''}`}>${al.message}</p>`}</div>`;
}


// ---------- board data (the imported board pack) and catalogue boards ----------
const fmtDate = (v) => { const d = new Date(v); return Number.isNaN(+d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); };

/** Pick a board model by hand: product, then size. For boards that are not recognised but are standard ones. */
function ManualPick() {
  const st = S((s) => s), [open, setOpen] = useState(false), [prod, setProd] = useState('');
  const list = app.catalog.products(st.board.name), cur = list.find((p) => p.id === prod) || list[0], can = st.cam.status === 'on' && st.cam.kind !== 'image' && st.board.state === 'connected';
  if (!open) return html`<${Btn} kind="wide" onClick=${() => setOpen(true)}>Choose board manually<//>`;
  return html`<div class="card manual-pick"><b>Which board is it?</b>
    <label class="field"><span>Model</span><select value=${cur.id} onChange=${(e) => setProd(e.target.value)}>${list.map((p) => html`<option value=${p.id}>${p.brand === p.name.split(' ')[0] ? p.name : `${p.brand} ${p.name}`}</option>`)}</select></label>
    <div class="size-list">${cur.boards.map((b) => html`<button class="btn" disabled=${st.board.align.running || st.board.recog.running} onClick=${() => { setOpen(false); app.align.chooseBoard(b.key); }}>${b.title.replace(cur.name, '').trim() || b.title}<small>${b.leds} LEDs</small></button>`)}</div>
    ${!can && html`<p class="hint">The board is set up right away. Connect the board and start the camera to align it.</p>`}
    <button class="linkbtn" onClick=${() => setOpen(false)}>Cancel</button></div>`;
}

/**
 * Import card. PC: drop the file anywhere on the card. Phone: the file button (Android may call the file application/json or
 * octet-stream, so no MIME filter beyond the extensions: the content is checked, not the name).
 */
function BoardDataCard({ compact = false }) {
  const st = S((s) => s), pk = st.pack, [over, setOver] = useState(false), ref = useRef();
  const take = (f) => { if (f) app.catalog.importFile(f); };
  const has = !!pk.summary;
  return html`<div class=${`card dropzone ${over ? 'over' : ''}`} data-testid="board-data"
      onDragOver=${(e) => { e.preventDefault(); setOver(true); }} onDragLeave=${() => setOver(false)} onDrop=${(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer?.files?.[0]); }}>
    <b>Board data</b>
    ${has ? html`<div class="ok-t">${pk.summary.line}</div><small class="hint">${[pk.importedAt && `imported ${fmtDate(pk.importedAt)}`, pk.summary.builtAt && `data from ${fmtDate(pk.summary.builtAt)}`].filter(Boolean).join(' · ')}</small>`
      : html`<p class="hint">With board data the app recognises any Kilter or Tension board by itself, without scanning it. Import the file "boulder-boards.bvboards.json" once.</p>`}
    ${pk.message && html`<div class="note ok">${pk.message}</div>`}${pk.error && html`<div class="note bad">${pk.error}</div>`}
    ${!compact && html`<div class="drop-hint">Drop the file here</div>`}
    <${Btn} kind=${has ? 'wide' : 'primary wide'} disabled=${pk.busy} onClick=${() => ref.current.click()}>${pk.busy ? 'Reading…' : has ? 'Replace file…' : 'Choose file…'}<//>
    <input ref=${ref} type="file" accept=".json,.bvboards.json,application/json,application/octet-stream,text/plain" hidden data-testid="board-data-file" onChange=${(e) => { take(e.target.files[0]); e.target.value = ''; }} />
    ${has && !compact && html`<${ManualPick} />`}
    ${has && html`<div class="row between"><span></span><button class="linkbtn" onClick=${() => confirm('Remove the board data? Saved boards stay.') && app.catalog.remove()}>Remove board data</button></div>`}
  </div>`;
}

/** Sets of the catalogue board in use (Mainline, Auxiliary, ...): one tap opens the list, one tap per set. */
function SetsChip({ cb }) {
  const [open, setOpen] = useState(false), names = cb.setList.filter((x) => x.on).map((x) => x.name);
  if (!cb.setList.length) return null;
  return html`<div class="sets"><button class="chip-btn" onClick=${() => setOpen(!open)}>Sets: ${cb.setList.every((x) => x.on) ? 'all' : names.join(' + ')} ▾</button>
    ${open && html`<div class="set-list">${cb.setList.map((x) => html`<label class="check"><input type="checkbox" checked=${x.on} disabled=${x.on && names.length === 1} onChange=${() => app.catalog.toggleSet(x.id)} /><span>${x.name}</span></label>`)}
      <p class="hint">Holds of sets that are switched off are ignored. Tap a hold in the Holds step to mark it missing.</p></div>`}</div>`;
}

/**
 * Top of the Board step in Kilter mode: connect -> the app recognises the board and aligns the camera by itself -> Go live.
 * Anything that does not work lands in the normal manual steps with a clear message.
 */
function QuickStart() {
  const st = S((s) => s), b = st.board, rc = b.recog, rg = st.reg, connected = b.state === 'connected';
  const n = st.holds.filter((h) => !h.ghost).length, camOn = st.cam.status === 'on' && st.cam.kind !== 'image';
  const aligned = connected && rg.state === 'aligned' && n > 0, haveLeds = b.leds.length >= 8;
  const nextManual = nextStep(st, 'board'), cb = st.catalogBoard;
  return html`<div class="quick">
    ${!camOn && html`<div class="note warn">Start the camera first (Camera step): the board is found with the camera.</div>`}
    ${connected && rc.running && html`<div class="note"><b>${rc.message}</b></div>`}
    ${rc.status === 'ambiguous' && html`<div class="note warn">${rc.message}<div class="row">${rc.choices.map((c) => html`<${Btn} kind="primary" onClick=${() => app.align.pick(c.key)}>${c.name}<//>`)}</div></div>`}
    ${rc.status === 'none' && html`<div class="note warn">${rc.message}</div>`}
    ${aligned && html`<${Btn} kind="primary wide big" onClick=${() => app.goLive()}>Go live<//>
      ${cb ? html`<p class="hint center"><b>${cb.title}</b> · ${cb.ledCount} LEDs · aligned on ${rg.inliers} LEDs, error ${rg.rmsCm.toFixed(1)} cm<br/>${st.profileName}</p><${SetsChip} cb=${cb} />`
        : html`<p class="hint center">${st.profileName} · ${rg.fromSaved ? 'from saved board · ' : ''}aligned with ${rg.inliers} LEDs (error ${rg.rmsCm.toFixed(1)} cm)</p>`}
      ${b.align.running && html`<p class="hint center">${b.align.message}</p>`}`}
    ${connected && !aligned && !rc.running && haveLeds && html`<${AlignButton} />`}
    ${connected && !aligned && !rc.running && !haveLeds && html`<${Btn} kind="primary wide big" disabled=${!camOn || b.scan.running} onClick=${() => app.align.autoSetup()}>Recognise this board<//>`}
    ${connected && !aligned && !rc.running && !st.pack.summary && st.pack.ready && html`<p class="hint center">Import board data (below) to recognise any Kilter or Tension board.</p>`}
    ${b.align.running && !aligned && html`<p class="hint center">${b.align.message}</p>`}
    ${connected && (aligned || haveLeds || rc.status === 'none') && html`<div class="row between"><button class="linkbtn" onClick=${() => app.goStep(aligned ? 'align' : nextManual)}>Set up manually</button>${aligned && html`<${RealignBtn} label="Align again" />`}</div>`}
  </div>`;
}

function BoardStep() {
  const st = S((s) => s);
  const b = st.board, sc = b.scan, connected = b.state === 'connected', res = sc.result;
  const openHolds = st.holds.filter((h) => !h.ghost && h.led == null).length;
  return html`<div class="step-body">
    ${!BleTransport.supported() && !st.demo && html`<div class="note bad">Web Bluetooth is not available in this browser. Use Chrome or Edge.</div>`}
    <${Section} title="Connection">
      <div class="card row between"><div><${Dot} state=${connected ? 'ok' : b.state === 'connecting' ? 'warn' : 'off'} /> ${connected ? boardLabel(b.nick, b.name) : b.state === 'connecting' ? 'Connecting…' : 'Not connected'}</div>
      ${connected ? html`<${Btn} onClick=${() => app.disconnectBoard()}>Disconnect<//>` : html`<${Btn} kind="primary" onClick=${() => app.connectBoard()}>Connect board<//>`}</div>
      ${st.kilter && html`<${QuickStart} />`}
      ${st.kilter && html`<${BoardDataCard} />`}
      ${connected && html`<${BoardIdentity} />`}
      <${SavedBoards} />
    <//>
    <${LinkSection} />
    <${Section} title="Find LED positions" hint="Every LED lights in a coded pattern while the camera watches. This assigns each hold its LED and takes about a minute. Keep the wall free of people.">
      <label class="field"><span>LED positions to test: 0 to ${b.ledCount - 1}</span><${EditField} type="number" min="16" max="4096" value=${b.ledCount} onCommit=${(v) => app.setLedCount(v)} /></label>
      <p class="hint">The default covers every Kilter board. Only raise it if the scan reports LEDs near the end of the range. About ${Math.round(2 * Math.ceil(Math.sqrt(b.ledCount)) * 0.9)} seconds.</p>
      ${sc.running ? html`<div class="progress"><div style=${{ width: `${Math.round(sc.progress * 100)}%` }}></div></div><p class="hint center">${sc.message}</p><${Btn} kind="wide" onClick=${() => app.cancelScan()}>Cancel<//>` : b.leds.length ? html`<${Btn} kind="primary wide" disabled=${!connected || b.align.running} onClick=${() => app.scanLeds('missing')}>Scan missing holds${openHolds ? ` (${openHolds})` : ''}<//>
        <p class="hint">Keeps the ${b.leds.length} LEDs already found and only looks for the rest. Run it again until nothing new turns up.</p>
        <${Btn} kind="wide" disabled=${!connected || b.align.running} onClick=${() => app.scanLeds('fresh')}>Start over (forget all LEDs)<//>` : html`<${Btn} kind="primary wide" disabled=${!connected || b.align.running} onClick=${() => app.scanLeds('fresh')}>Scan LEDs<//>`}
      ${!sc.running && sc.message && !res && html`<p class="hint center">${sc.message}</p>`}
      ${res && html`<div class="card">${res.mode === 'missing' && html`<div><b>+${res.added} new</b> in this pass (${res.kept} kept)</div>`}<b>${res.matched} holds matched to an LED</b> · ${res.found} LEDs located (highest position ${res.maxPos})
        <div class=${res.unverified === 0 ? 'ok-t' : 'warn-t'}>${res.verifyOk} of ${res.verifyOk + res.verifyBad} ${res.mode === 'missing' ? 'new' : 'mapped'} LEDs confirmed one by one${res.unverified ? `; ${res.unverified} could not be confirmed and were left out` : ''}</div>
        ${res.probed > 0 && html`<div class="hint">${res.probed} holds were matched by targeted checks after the patterns.</div>`}
        ${res.unassigned > 0 && html`<div class="warn-t">${res.unassigned} holds have no LED yet (empty hole, dark LED, or not recognised). "Scan missing holds" looks for them again.</div>`}
        ${(res.shiftPx?.[0] || res.shiftPx?.[1]) && html`<div class="hint">The camera had moved since the holds were detected: hold outlines were shifted by ${res.shiftPx[0]}, ${res.shiftPx[1]} px.</div>`}
        ${res.maxPos > res.range - Math.ceil(Math.sqrt(res.range)) && html`<div class="warn-t">LEDs found at the very end of the range: raise the range above and scan again.</div>`}
        ${res.uncertain > 0 && html`<div class="warn-t">${res.uncertain} with low confidence (amber dots).</div>`}
        ${st.holds.some((h) => h.ghost) && html`<div class="hint">${st.holds.filter((h) => h.ghost).length} LEDs have no detected hold. They show as dashed circles; use "Add" in Holds if one is real.</div>`}</div>`}
    <//>
    <${Section} title="Use the board">
      <${Seg} value=${st.kilterTab} onChange=${(t) => app.setKilterTab(t)} options=${[{ id: 'test', label: 'Light test' }, { id: 'route', label: 'Routes' }, { id: 'show', label: 'Light show' }]} />
      ${st.kilterTab === 'test' && html`<div><p class="hint">Click any hold in the wall view: its LED lights up on the board. This is the quickest way to confirm the mapping.</p><${Btn} disabled=${!connected} onClick=${() => app.lightsOff()}>All lights off<//></div>`}
      ${st.kilterTab === 'route' && html`<${RoutePanel} />`}
      ${st.kilterTab === 'show' && html`<${ShowPanel} />`}
    <//>
    <${ExportCard} />
    <${NextBtn} from="board" />
  </div>`;
}

function ReadyStep() {
  const st = S((s) => s);
  const n = st.holds.filter((h) => !h.ghost).length;
  const items = [
    { ok: st.cam.status === 'on', t: 'Camera', d: st.cam.status === 'on' ? st.cam.label : 'No camera running' },
    { ok: !!st.corners, t: 'Wall alignment', d: st.corners ? `${st.wall.wm} × ${st.wall.hm} m` : 'Corners not marked' },
    { ok: n > 0, t: 'Holds', d: n ? `${n} holds` : 'None detected' },
    ...(st.kilter ? [{ ok: st.board.state === 'connected', t: 'Board', d: st.board.state === 'connected' ? `${boardLabel(st.board.nick, st.board.name)} · ${st.board.leds.length} LEDs mapped` : 'Not connected (live view still works)', soft: true }] : []),
  ];
  const ready = items.every((i) => i.ok || i.soft);
  return html`<div class="step-body">
    <${Section} title="Ready check">${items.map((i) => html`<div class="check-row"><${Dot} state=${i.ok ? 'ok' : i.soft ? 'warn' : 'bad'} /><div><b>${i.t}</b><small>${i.d}</small></div></div>`)}<//>
    <p class="hint">Only one person at a time is tracked. Stand clear of the wall until the skeleton locks on, then climb.</p>
    <${Btn} kind="primary wide big" disabled=${!ready} onClick=${() => app.goLive()}>Start live tracking<//>
    ${st.kilter && st.board.state === 'connected' && st.board.leds.length >= 8 && html`<label class="check"><input type="checkbox" checked=${st.quickCheck} onChange=${(e) => app.setQuickCheck(e.target.checked)} /><span>Check the alignment first (about 3 s)</span></label><${RealignBtn} />
      ${st.board.align.running && html`<p class="hint center">${st.board.align.message}</p>`}`}
    <${ExportCard} />
  </div>`;
}

// ---------- left panel: live ----------
function LivePanel() {
  const st = S((s) => s);
  const l = st.live, connected = st.board.state === 'connected';
  return html`<div class="step-body">
    ${l.running || l.loading ? html`<${Btn} kind="danger wide big" onClick=${() => app.stopLive()}>${l.loading ? 'Loading model…' : 'Stop'}<//>` : html`<${Btn} kind="primary wide big" onClick=${() => app.startLive()}>Start again<//><${Btn} kind="wide" onClick=${() => app.leaveLive()}>Back to setup<//>`}
    ${l.running && html`<div class=${`note ${l.person ? 'ok' : 'warn'}`}>${l.person ? 'Climber tracked' : 'No climber detected'}</div>`}
    ${st.kilter && connected && st.board.leds.length >= 8 && html`<${RealignBtn} />`}
    ${l.error && html`<div class="note bad">${l.error}</div>`}
    <${Section} title="Tracking">
      <label class="field"><span>Pose model</span><select value=${l.variant} onChange=${(e) => app.setVariant(e.target.value)} disabled=${st.demo}><option value="auto">Auto (best that runs smoothly)</option><option value="heavy">Heavy · most accurate</option><option value="full">Full · balanced</option><option value="lite">Lite · fastest</option></select></label>
      ${l.running && html`<p class="hint">Running: ${l.activeVariant} (${l.delegate}) · ${l.fps} fps · ${l.latency} ms per frame</p>`}
      <${ResponseMenu} />
      <${Slider} label="Contact tolerance" value=${l.tolCm} min=${0.5} max=${6} step=${0.5} fmt=${(v) => `${v} cm`} lo="strict" hi="forgiving" onInput=${(v) => app.setLive({ tolCm: v })} />
      <${Slider} label="Feet: shift up" value=${l.footUp} min=${-30} max=${40} step=${1} fmt=${(v) => `${v > 0 ? '+' : ''}${v} cm`} lo="lower" hi="higher" onInput=${(v) => app.setLive({ footUp: v })} />
      <${Slider} label="Hands: shift up" value=${l.handUp} min=${-30} max=${40} step=${1} fmt=${(v) => `${v > 0 ? '+' : ''}${v} cm`} onInput=${(v) => app.setLive({ handUp: v })} />
      <${Slider} label="Perspective correction" value=${l.parallax} min=${0} max=${0.4} step=${0.01} fmt=${(v) => `${Math.round(v * 100)}%`} lo="off" hi="camera very close" onInput=${(v) => app.setLive({ parallax: v })} />
      <p class="hint">If hands or feet light the wrong hold: adjust while the climber holds still on a known hold. Raise the perspective correction when the camera is close to the wall and the error grows towards the edges.</p>
      <label class="field"><span>Climber faces</span><select value=${l.facing} onChange=${(e) => app.setLive({ facing: e.target.value })}><option value="wall">The wall (camera behind)</option><option value="camera">The camera</option></select></label>
      <label class="check"><input type="checkbox" checked=${l.swapLR} onChange=${(e) => app.setLive({ swapLR: e.target.checked })} /><span>Swap left / right</span></label>
    <//>
    ${st.kilter && html`<${Section} title="Board output">
      <label class="check"><input type="checkbox" checked=${l.lightBoard} disabled=${!connected} onChange=${(e) => app.setLive({ lightBoard: e.target.checked })} /><span>Light the holds hands and feet are on</span></label>
      ${!connected && html`<p class="hint">Connect the board in the Setup → Board step first.</p>`}
      <div class="legend"><span><i style="background:#00ffff"></i>hands</span><span><i style="background:#ff8c00"></i>feet</span></div>
    <//>`}
  </div>`;
}

// ---------- right panel ----------
function Inspector() {
  const st = S((s) => s);
  const h = st.selected != null ? st.holds.find((x) => x.id === st.selected) : null;
  const holds = st.holds.filter((x) => !x.ghost), auto = holds.filter((x) => x.source === 'auto').length;
  return html`<div class="step-body">
    ${st.step === 'holds' && html`<${Section} title="Selected hold">
      ${h ? html`<div class="card"><div class="kv"><span>Number</span><b>${h.label ?? '–'}</b></div><div class="kv"><span>Size</span><b>${(h.diaCm || 0).toFixed(1)} cm</b></div>${h.led != null && html`<div class="kv"><span>LED</span><b>${h.led}</b></div>`}<div class="kv"><span>Origin</span><b>${h.ghost ? 'LED only' : h.source}</b></div></div>
        ${h.source === 'catalog' ? html`<${Btn} kind="wide" onClick=${() => app.catalog.toggleMissing(h.id)}>${st.catalogBoard?.missing.includes(h.hole) ? 'Hold is there again' : 'No hold here (missing)'}<//><p class="hint">Tapping a hold toggles this. The LED stays usable for alignment.</p>`
        : html`<div class="row"><${Btn} onClick=${() => app.scaleHold(h.id, 1.1)}>Grow<//><${Btn} onClick=${() => app.scaleHold(h.id, 0.9)}>Shrink<//><${Btn} kind="danger" onClick=${() => app.removeIds([h.id])}>Delete<//></div>
        ${h.ghost && html`<${Btn} kind="wide" onClick=${() => app.setHoldGhost(h.id, false)}>Treat as a hold<//>`}`}` : html`<p class="hint">Nothing selected.</p>`}
    <//>`}
    <${Section} title="Overview"><div class="card"><div class="kv"><span>Holds</span><b>${holds.length}</b></div><div class="kv"><span>Auto-detected</span><b>${auto}</b></div><div class="kv"><span>Added / edited</span><b>${holds.length - auto}</b></div>${st.kilter && html`<div class="kv"><span>With LED</span><b>${holds.filter((x) => x.led != null).length}</b></div>`}</div><//>
    ${st.step === 'holds' && html`<div class="legend col"><span><i style="background:#38bdf8"></i>detected</span><span><i style="background:#a3e635"></i>added / edited</span>${st.kilter && html`<span><i class="dash"></i>LED without hold</span>`}</div><p class="hint">Wheel: zoom · Right-drag or Space-drag: pan · Double-click: fit.</p>`}
    ${st.step === 'align' && html`<p class="hint">Tip: the outer edge of the first and last row of holds should sit just inside the grid border in the preview.</p>`}
  </div>`;
}

function LiveRight() {
  const st = S((s) => s);
  const l = st.live, ses = st.session, o = st.outputs, byId = new Map(st.holds.map((h) => [h.id, h]));
  const [wsUrl, setWsUrl] = useState(o.ws.url);
  const dur = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  const limbNames = { LH: 'Left hand', RH: 'Right hand', LF: 'Left foot', RF: 'Right foot' };
  const replayContacts = ses.replayT != null ? app.replayContacts() : null;
  return html`<div class="step-body">
    <${Section} title="Contacts">${['LH', 'RH', 'LF', 'RF'].map((k) => { const id = replayContacts ? replayContacts[k]?.holdId : l.contacts[k], h = id != null ? byId.get(id) : null; return html`<div class="contact"><i style=${{ background: LIMB_COL[k] }}></i><span>${limbNames[k]}</span><b>${h ? `#${h.label}` : '–'}</b>${h?.led != null && html`<small>LED ${h.led}</small>`}</div>`; })}<//>
    <${Section} title="Session" right=${ses.recording && html`<span class="rec">● REC</span>`}>
      <div class="card"><div class="kv"><span>Time</span><b>${dur(ses.duration)}</b></div><div class="kv"><span>Contact events</span><b>${ses.events}</b></div>
      ${ses.summary && html`<div class="kv"><span>Holds used</span><b>${ses.summary.holds}</b></div><div class="kv"><span>Hand moves</span><b>${ses.summary.handMoves}</b></div><div class="kv"><span>Foot moves</span><b>${ses.summary.footMoves}</b></div>`}</div>
      ${!l.running && ses.events > 0 && html`<div class="replay"><button class="btn" onClick=${() => (ses.playing ? app.pauseReplay() : app.playReplay())}>${ses.playing ? 'Pause' : 'Replay'}</button><input type="range" min="0" max=${Math.round(ses.duration)} value=${Math.round(ses.replayT ?? 0)} onInput=${(e) => app.setReplay(+e.target.value)} /></div>
        <div class="row"><${Btn} onClick=${() => app.exportSession('json')}>Export JSON<//><${Btn} onClick=${() => app.exportSession('csv')}>Export CSV<//></div>`}
    <//>
    <${Section} title="Send to other devices" hint="Every contact change is sent as an event. Format: see docs/OUTPUT-API.md.">
      <label class="field"><span>WebSocket</span><input class="mono small" value=${wsUrl} onInput=${(e) => setWsUrl(e.target.value)} placeholder="ws://192.168.1.50:8765" /></label>
      <div class="row between"><span class="hint"><${Dot} state=${o.ws.state === 'connected' ? 'ok' : o.ws.state === 'off' ? 'off' : 'warn'} /> ${o.ws.state}</span>${o.ws.state === 'off' ? html`<${Btn} onClick=${() => app.connectWs(wsUrl)}>Connect<//>` : html`<${Btn} onClick=${() => app.disconnectWs()}>Disconnect<//>`}</div>
      <div class="row between"><span class="hint"><${Dot} state=${o.serial.state === 'connected' ? 'ok' : 'off'} /> Serial (Arduino)</span>${o.serial.state === 'connected' ? html`<${Btn} onClick=${() => app.serial.disconnect()}>Disconnect<//>` : html`<${Btn} disabled=${!SerialSink.supported()} title=${SerialSink.supported() ? '' : 'Web Serial needs Chrome or Edge'} onClick=${() => app.connectSerial()}>Connect<//>`}</div>
      <${Btn} onClick=${() => app.exportHolds()}>Export hold map (JSON)<//>
    <//>
  </div>`;
}

// ---------- stage ----------
function StageView() {
  const ref = useRef(), stageRef = useRef();
  const st = S((s) => s);
  useEffect(() => { const sg = new Stage(ref.current, app, store); stageRef.current = sg; window.__stage = sg; return () => sg.destroy(); }, []);
  const none = !st.cam.status || st.cam.status === 'off';
  const live = isLiveMode(st) && st.live.running;
  const hints = { camera: 'Choose a camera source on the left.', align: 'Drag the corner handles onto the wall corners.', holds: '', board: 'Click a hold to light its LED.', ready: '' };
  return html`<main class=${`stage ${live ? 'is-live' : ''}`}>
    <div class="canvas-host" ref=${ref}></div>
    ${none && !app.snapshotBitmap && html`<div class="empty"><svg viewBox="0 0 24 24" width="44" height="44"><path d="M3 20 L10 7 L14 14 L17 9 L21 20 Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><h2>Point a camera at the wall</h2><p>Pick a camera source on the left. No hardware at hand? Try the demo wall.</p></div>`}
    ${live && !st.live.person && html`<div class="toast-top">No climber detected</div>`}
    ${st.mode === 'setup' && hints[st.step] && !none && st.device.id !== 'mobile' && html`<div class="hintbar">${hints[st.step]}</div>`}
    <div class="vtools"><button title="Fit to view" onClick=${() => stageRef.current?.fit()}>⤢</button>${st.step !== 'align' && html`<button class=${st.ui.labels ? 'on' : ''} title="Hold numbers" onClick=${() => app.setUi({ labels: !st.ui.labels })}>#</button>`}</div>
    ${live && html`<div class="live-pill"><i></i>LIVE</div>`}
    <${GameHud} />
    ${st.device.id === 'mobile' && st.mode === 'setup' && st.step === 'holds' && (!none || app.snapshotBitmap) && html`<${PhoneHoldTools} stageRef=${stageRef} />`}
  </main>`;
}

/** Phone: the hold tools float over the picture, in thumb reach. Tap acts, drag pans, two fingers zoom, long press = area. */
function PhoneHoldTools({ stageRef }) {
  const st = S((s) => s);
  const tools = [{ id: 'select', label: 'Select' }, { id: 'add', label: 'Add' }, { id: 'remove', label: 'Remove' }];
  const tip = { select: 'Tap a hold to select it, drag it to move. Two fingers zoom.', add: 'Tap a hold to add it. Hold your finger down, then drag, to search an area.', remove: 'Tap a hold to remove it. Hold your finger down, then drag, for an area.' }[st.tool];
  return html`<div class="phone-tools">
    <p>${tip}</p>
    <div class="bar">
      ${tools.map((t) => html`<button class=${st.tool === t.id ? `on ${t.id}` : ''} onClick=${() => app.setTool(t.id)}>${t.label}</button>`)}
      <span class="sep"></span>
      <button disabled=${!st.canUndo} aria-label="Undo" onClick=${() => app.undo()}>↶</button>
      <button disabled=${!st.canRedo} aria-label="Redo" onClick=${() => app.redo()}>↷</button>
      <button aria-label="Fit to view" onClick=${() => stageRef.current?.fit()}>⤢</button>
    </div>
  </div>`;
}

function Toast() {
  const t = S((s) => s.toast);
  return t ? html`<div class=${`toast ${t.kind}`}>${t.msg}</div>` : null;
}

let _webgl;
const hasWebGL = () => (_webgl ??= !!document.createElement('canvas').getContext('webgl')); // probe once: every probe would allocate a GL context

function Diagnostics() {
  const st = S((s) => s);
  const [open, setOpen] = useState(false), [withImage, setWithImage] = useState(false);
  const info = { secureContext: window.isSecureContext, webgl: hasWebGL(), webBluetooth: BleTransport.supported(), webSerial: SerialSink.supported(), camera: st.cam.label, frame: `${st.cam.width}x${st.cam.height}@${st.cam.fps}`, pose: `${st.live.activeVariant || '-'} / ${st.live.delegate || '-'}`, poseFps: st.live.fps, poseLatencyMs: st.live.latency, board: st.board.state, ledUpdateMs: app.board?.lastMs ?? '-', bleWrite: app.board?.t?.slow ? 'with response (fast write resting after errors)' : 'without response (fast)', holds: st.holds.length, leds: st.board.leds.length, userAgent: navigator.userAgent };
  return html`<div class="diag">
    <div class="diag-row"><button class="linkbtn" onClick=${() => setOpen(!open)}>Diagnostics</button><button class="btn small-btn" onClick=${() => app.exportDebug({ includeImage: withImage })}>Save debug report</button></div>
    <label class="check small"><input type="checkbox" checked=${withImage} onChange=${(e) => setWithImage(e.target.checked)} /><span>include a camera image</span></label>
    ${open && html`<pre>${Object.entries(info).map(([k, v]) => `${k}: ${v}`).join('\n')}</pre>`}
  </div>`;
}

export function Root() {
  const st = S((s) => s);
  const leftRef = useRef();
  useEffect(() => { if (leftRef.current) leftRef.current.scrollTop = 0; }, [st.step, st.mode]); // a new step starts at its top, not where the last one was scrolled to
  if (!st.ready) return html`<div class="boot">Loading…</div>`;
  const Step = { camera: CameraStep, align: AlignStep, holds: HoldsStep, board: BoardStep, ready: ReadyStep }[st.step] || CameraStep;
  const phone = st.device.id === 'mobile', sheetMin = phone && st.ui.sheet === 'min';
  const right = st.mode === 'live' ? html`<${LiveRight} />` : st.mode === 'games' ? html`<${GamesRight} />` : html`<${Inspector} />`;
  // phone: the stage fills the screen, the controls live in one scrolling sheet below (or beside it in landscape); the
  // right-hand panel moves into that sheet
  return html`<div class=${`app ${phone ? 'phone' : ''} ${sheetMin ? 'sheet-min' : ''}`}>
    <${Header} />
    <div class="main">
      <aside class="panel left" ref=${leftRef}>
        ${phone && html`<button class="sheet-handle" aria-label=${sheetMin ? 'Show controls' : 'Hide controls'} onClick=${() => app.setUi({ sheet: sheetMin ? 'open' : 'min' })}><i></i><span>${sheetMin ? 'Show controls' : 'Hide controls'}</span></button>`}
        ${st.mode === 'live' ? html`<${LivePanel} />` : st.mode === 'games' ? html`<${GamesPanel} />` : html`<${Stepper} /><${Step} />`}
        ${phone && html`<div class="phone-right">${right}</div>`}
        <${Diagnostics} />
      </aside>
      <${StageView} />
      ${!phone && html`<aside class="panel right">${right}</aside>`}
    </div>
    <${Toast} />
  </div>`;
}

export function mount(el) { render(html`<${Root} />`, el); }
