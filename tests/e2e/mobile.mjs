// End-to-end check of the phone profile: Pixel 7 emulation (touch, small screen, Android user agent) with the demo world.
//   npm run build && npx vite preview --port 4173 &   then   node tests/e2e/mobile.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
let pw;
try { pw = require('playwright'); } catch { pw = createRequire('/opt/node-tools/')('playwright'); }
const { chromium, devices } = pw;

const URL = process.env.URL || 'http://localhost:4173/';
const SHOTS = process.env.SHOTS || './e2e-shots';
fs.mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const ctx = await browser.newContext({ ...devices['Pixel 7'] });
const page = await ctx.newPage();
const logs = [];
page.on('console', (m) => { if (m.type() === 'error') logs.push(`${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => logs.push(`PAGEERROR: ${e.message}`));
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failed++; };
const shot = (n) => page.screenshot({ path: `${SHOTS}/m${n}.png` });

await page.goto(URL);
await page.waitForFunction(() => window.__bv?.s.ready, null, { timeout: 15000 });
const prof = await page.evaluate(() => ({ device: window.__bv.s.device, res: window.__bv.s.cam.res, lens: window.__bv.s.cam.lens, screen: window.__bv.s.live.screen, profile: window.__bv.profile }));
console.log('   profile', JSON.stringify(prof));
check('phone detected', prof.device.id === 'mobile');
check('phone defaults: 720p, back camera, wall screen', prof.res === 720 && prof.lens === 'back' && prof.screen === 'wall');
check('front/back switch shown', await page.locator('text=Front camera').count() > 0);
await shot('01-start');

// demo wall, exact corners, hold detection
await page.click('text=Demo');
await page.click('text=Start demo wall');
await page.waitForFunction(() => window.__bv.s.cam.status === 'on', null, { timeout: 15000 });
await page.evaluate(() => window.__bv.setCorners(window.__bv.world.corners.map((c) => c.slice())));
// arrow pad: pick a corner, one tap = one camera pixel, then put the exact corners back
await page.click('button.btn:has-text("Bottom right")');
const c0 = await page.evaluate(() => window.__bv.s.corners[2].slice());
await page.locator('.dpad .right').tap(); await page.locator('.dpad .up').tap();
const c1 = await page.evaluate(() => ({ c: window.__bv.s.corners[2].slice(), sel: window.__bv.s.ui.corner }));
check('arrow pad nudges the chosen corner by one pixel', c1.sel === 2 && Math.abs(c1.c[0] - c0[0] - 1) < 0.01 && Math.abs(c1.c[1] - c0[1] + 1) < 0.01, JSON.stringify({ c0, c1 }));
await shot('02b-nudge');
await page.evaluate(() => window.__bv.setCorners(window.__bv.world.corners.map((c) => c.slice())));
await shot('02-align');
await page.click('text=Continue');
await page.waitForFunction(() => !window.__bv.s.detect.busy && window.__bv.holds.length > 0, null, { timeout: 90000 });
const det = await page.evaluate(() => ({ n: window.__bv.holds.length, worker: window.__bv.timings?.worker }));
check('holds detected (in a worker)', det.n > 50 && det.worker === true, JSON.stringify(det));
check('phone hold tools shown', await page.locator('.phone-tools').count() === 1);
await shot('03-holds');

// touch editing: the screen position of a hold, then real taps
const screenOf = (id) => page.evaluate((hid) => {
  const st = window.__stage, h = window.__bv.holds.find((x) => x.id === hid), v = st.view('wall'), r = st.el.getBoundingClientRect();
  const [x, y] = st.toScreen(v, h.cx, h.cy); return { x: r.left + x, y: r.top + y };
}, id);
const target = await page.evaluate(() => { const hs = window.__bv.holds.filter((h) => !h.ghost).sort((a, b) => Math.abs(a.cy - 500) - Math.abs(b.cy - 500)); return hs[0].id; });
await page.click('.phone-tools button:has-text("Remove")');
const n0 = await page.evaluate(() => window.__bv.holds.length);
let pt = await screenOf(target);
await page.touchscreen.tap(pt.x, pt.y);
await page.waitForTimeout(200);
const n1 = await page.evaluate(() => window.__bv.holds.length);
check('tap removes a hold', n1 === n0 - 1 && !(await page.evaluate((id) => window.__bv.holds.some((h) => h.id === id), target)));
await page.click('.phone-tools button[aria-label="Undo"]');
check('undo button brings it back', await page.evaluate(() => window.__bv.holds.length) === n0);
// two-finger zoom with synthetic touch pointers (Playwright taps with one finger only)
const zoom = await page.evaluate(async () => {
  const st = window.__stage, el = st.el, r = el.getBoundingClientRect(), k0 = st.view('wall').k, cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const ev = (type, id, x, y) => el.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, isPrimary: id === 11 }));
  ev('pointerdown', 11, cx - 30, cy); ev('pointerdown', 12, cx + 30, cy);
  for (let i = 1; i <= 5; i++) { ev('pointermove', 11, cx - 30 - i * 20, cy); ev('pointermove', 12, cx + 30 + i * 20, cy); await new Promise((q) => setTimeout(q, 16)); }
  ev('pointerup', 11, cx - 130, cy); ev('pointerup', 12, cx + 130, cy);
  return { k0, k1: st.view('wall').k, holds: window.__bv.holds.length };
});
check('pinch zooms in and edits nothing', zoom.k1 > zoom.k0 * 3 && zoom.holds === n0, JSON.stringify(zoom));
await shot('04-zoomed');
await page.click('.phone-tools button[aria-label="Fit to view"]');

// Kilter quick start on the phone: the Board step comes right after Camera; one tap aligns with the LEDs; then "Go live"
check('phone + Kilter: step order Camera, Board, Align, Holds, Go live', (await page.locator('.steps .step b').allTextContents()).join(',') === 'Camera,Board,Align,Holds,Go live');
await page.evaluate(() => { const a = window.__bv, t = a.world.corners; a.set({ board: { ...a.s.board, leds: a.world.leds.map((l) => ({ pos: l.pos, x: l.x, y: l.y, conf: 1 })) } }); a.setCorners(t.map(([x, y], i) => [x + [30, -28, 24, -26][i], y + [-20, 24, 26, -22][i]])); a.set({ reg: { ...a.s.reg, state: 'none' } }); });
await page.click('.steps .step:has-text("Board")');
await page.waitForSelector('.quick');
check('Board step offers "Align with LEDs" as the big button', (await page.textContent('.quick .btn.big')).includes('Align with LEDs'));
await shot('02c-quickstart');
await page.click('.quick .btn.big');
await page.waitForFunction(() => window.__bv.s.reg.state === 'aligned', null, { timeout: 60000 });
const qs = await page.evaluate(() => ({ err: Math.max(...window.__bv.s.corners.map((p, i) => Math.hypot(p[0] - window.__bv.world.corners[i][0], p[1] - window.__bv.world.corners[i][1]))), big: document.querySelector('.quick .btn.big')?.textContent, manual: [...document.querySelectorAll('.quick .linkbtn')].map((b) => b.textContent) }));
console.log('   quick start', JSON.stringify(qs));
check('one tap aligned the corners (< 4 px), Go live and "Set up manually" are offered', qs.err < 4 && qs.big === 'Go live' && qs.manual.includes('Set up manually'));
await shot('02d-golive');
await page.click('.quick .btn.big');
await page.waitForFunction(() => window.__bv.s.live.running, null, { timeout: 60000 });
check('Go live starts tracking (quick check passed silently)', await page.evaluate(() => window.__bv.s.reg.state === 'aligned' && window.__bv.s.live.running));
check('live panel has a Re-align button', await page.locator('button:has-text("Re-align with LEDs")').count() === 1);
await page.evaluate(() => window.__bv.stopLive());

// live tracking in wall mode
await page.evaluate(() => window.__bv.startLive('live'));
await page.waitForFunction(() => window.__bv.s.live.running, null, { timeout: 30000 });
await page.waitForTimeout(4000);
const live = await page.evaluate(() => ({ fps: window.__bv.s.live.fps, person: window.__bv.s.live.person, stage: document.querySelector('[data-mode]')?.dataset.mode }));
console.log('   live', JSON.stringify(live));
check('wall screen instead of the camera picture', live.stage === 'wallscreen');
check('pose rate capped near 20 per second', live.fps > 0 && live.fps <= 22, `${live.fps} fps`);
check('climber tracked', live.person);
await shot('05-wallscreen');
await page.click('text=Show camera');
await page.waitForTimeout(500);
check('camera picture on request', await page.evaluate(() => document.querySelector('[data-mode]')?.dataset.mode) === 'wall');
await shot('06-camera');
// games on the phone: the big start button at the top of the sheet, sound unlocked by that tap
await page.click('.tabs button:has-text("Games")');
await page.waitForSelector('.game-action button');
check('big start button on top', (await page.textContent('.game-action button')).startsWith('Start'));
await page.click('.game-action button');
await page.waitForFunction(() => window.__bv.s.game.active, null, { timeout: 5000 });
await page.waitForTimeout(1500);
const gs = await page.evaluate(() => ({ phase: window.__bv.s.game.state?.phase, audio: window.__bv.sound.ctx?.state ?? null, btn: document.querySelector('.game-action button')?.textContent }));
console.log('   game', JSON.stringify(gs));
check('game runs, audio unlocked, button turns into Stop', !!gs.phase && gs.audio === 'running' && gs.btn.startsWith('Stop'));
await shot('07-game');
await page.click('.game-action button');
check('stop button ends the game', await page.evaluate(() => !window.__bv.s.game.active));
await page.evaluate(() => window.__bv.stopLive());

// board data on the phone: a file button (no drop zone), import, "Recognise this board" finds the demo board in it, then Go live
await page.click('.tabs button:has-text("Setup")');
await page.evaluate(() => { localStorage.removeItem('bv.boardProfiles'); const a = window.__bv; a.set({ demo: true, board: { ...a.s.board, leds: [] } }); a.holds = a.holds.filter((h) => h.source !== 'led'); a.set({ reg: { ...a.s.reg, state: 'none' } }); a.setCorners(a.world.corners.map(([x, y], i) => [x + [30, -26, 22, -24][i], y + [-18, 22, 24, -20][i]]), { fromAlign: true }); });
await page.click('.steps .step:has-text("Board")');
await page.waitForSelector('[data-testid=board-data]');
check('phone: board data card has a file button and no drop zone', await page.evaluate(() => { const d = document.querySelector('.drop-hint'); return !d || getComputedStyle(d).display === 'none'; }) && (await page.locator('[data-testid=board-data] button:has-text("Choose file")').count()) === 1);
await page.setInputFiles('[data-testid=board-data-file]', { name: 'boulder-boards.bvboards.json', mimeType: 'application/octet-stream', buffer: Buffer.from(JSON.stringify(await page.evaluate(() => window.__bv.world.makePack()))) });
await page.waitForFunction(() => window.__bv.s.pack.summary, null, { timeout: 5000 });
await shot('09-board-data');
await page.waitForFunction(() => [...document.querySelectorAll('.quick .btn.big')].some((b) => /Recognise|Align/.test(b.textContent)), null, { timeout: 5000 });
await page.evaluate(() => { const a = window.__bv; a.set({ board: { ...a.s.board, leds: [] } }); }); // no LED map: the big button is "Recognise this board"
await page.waitForFunction(() => document.querySelector('.quick .btn.big')?.textContent.includes('Recognise'), null, { timeout: 5000 });
await page.click('.quick .btn.big');
await page.waitForFunction(() => window.__bv.s.reg.state === 'aligned' && window.__bv.s.catalogBoard, null, { timeout: 90000 });
const mc = await page.evaluate(() => { const a = window.__bv, truth = a.world.catalogCorners(a.catalog.board('kilter:s901:l901')); return { key: a.s.catalogBoard.key, err: Math.max(...a.s.corners.map((p, i) => Math.hypot(p[0] - truth[i][0], p[1] - truth[i][1]))), card: document.querySelector('.quick').textContent, big: document.querySelector('.quick .btn.big')?.textContent }; });
console.log('   phone catalogue', JSON.stringify(mc));
check('phone: recognised from the board data, aligned on its LEDs, result card with Go live', mc.key === 'kilter:s901:l901' && mc.err < 4 && mc.big === 'Go live' && /aligned on \d+ LEDs, error/.test(mc.card) && /Sets: all/.test(mc.card), JSON.stringify(mc));
await shot('09b-catalogue-result');
await page.evaluate(() => window.__bv.set({ demo: true }));
await page.click('.quick .btn.big');
await page.waitForFunction(() => window.__bv.s.live.running, null, { timeout: 60000 });
check('phone: Go live from the catalogue result', true);
await page.evaluate(() => window.__bv.stopLive());

// full-resolution capture for detection: a (fake) camera at 720p switches to 1080p for the photo and back, corners restored exactly
const hr = await page.evaluate(async () => {
  const a = window.__bv;
  await a.useCamera('');
  const w0 = a.source.width, corners = [[w0 * 0.2, 80], [w0 * 0.8, 80], [w0 * 0.8, 640], [w0 * 0.2, 640]];
  a.setCorners(corners);
  const widths = []; const t = setInterval(() => widths.push(a.source.width), 30);
  await a.runDetect();
  clearInterval(t);
  return { w0, max: Math.max(...widths), w1: a.source.width, same: JSON.stringify(a.s.corners) === JSON.stringify(corners), kind: a.source.kind, msg: a.s.detect.message };
});
console.log('   full-res capture', JSON.stringify(hr));
check('detection photo in 1080p, back to 720p, corners unchanged', hr.kind === 'camera' && hr.w0 === 1280 && hr.max === 1920 && hr.w1 === 1280 && hr.same);

// offline: after the first visit the app starts without network (service worker + precache)
await page.waitForFunction(() => navigator.serviceWorker?.controller || navigator.serviceWorker?.ready.then(() => true), null, { timeout: 60000 });
await page.evaluate(() => navigator.serviceWorker.ready);
await page.reload(); await page.waitForFunction(() => window.__bv?.s.ready, null, { timeout: 15000 });
await page.waitForFunction(async () => { const ks = await caches.keys(); if (!ks.length) return false; const c = await caches.open(ks[0]); return !!(await c.match('models/pose_lite.task')); }, null, { timeout: 120000, polling: 1000 });
const manifest = await page.evaluate(async () => { const l = document.querySelector('link[rel=manifest]'); const m = await (await fetch(l.href)).json(); return { display: m.display, icons: m.icons.map((i) => i.sizes) }; });
check('installable: manifest with fullscreen and 192/512 icons', manifest.display === 'fullscreen' && manifest.icons.includes('192x192') && manifest.icons.includes('512x512'));
await ctx.setOffline(true);
await page.reload();
const off = await page.waitForFunction(() => window.__bv?.s.ready, null, { timeout: 20000 }).then(() => true, () => false);
check('starts offline after the first visit', off);
if (off) {
  await page.click('.seg button:text-is("Demo")'); await page.click('text=Start demo wall'); // (not text=Demo: the profile is named after the demo board now)
  check('demo wall runs offline', await page.waitForFunction(() => window.__bv.s.cam.status === 'on', null, { timeout: 15000 }).then(() => true, () => false));
  const lite = await page.evaluate(async () => (await fetch('models/pose_lite.task')).ok);
  check('lite pose model available offline', lite);
}
await ctx.setOffline(false);
await shot('08-offline');

// a new deployment must reach the phone: the version list is never answered from the store, so the Update button shows
const DIST = process.env.DIST || './dist';
const stored = await page.evaluate(async () => { for (const k of await caches.keys()) { const c = await caches.open(k); for (const r of await c.keys()) if (r.url.includes('precache.json')) return true; } return false; });
check('version list is not stored by the service worker', !stored);

// "Screen stays on": on by default on a phone, a header button switches it, the choice is saved
const awake = await page.evaluate(async () => {
  const a = window.__bv, before = a.s.keepAwake, btn = [...document.querySelectorAll('header button')].find((b) => /Screen/.test(b.textContent));
  btn?.click(); await new Promise((r) => setTimeout(r, 300));
  const off = { keep: a.s.keepAwake, saved: JSON.parse(localStorage.getItem('bv.settings')).keepAwake, label: btn?.textContent };
  btn?.click(); await new Promise((r) => setTimeout(r, 300));
  return { before, off, after: a.s.keepAwake, label: btn?.textContent };
});
check('screen-on button: on by default on a phone, switches off and on, saved', awake.before === true && awake.off.keep === false && awake.off.saved === false && awake.after === true && /Screen/.test(awake.label), JSON.stringify(awake));
if (fs.existsSync(`${DIST}/precache.json`)) {
  const orig = fs.readFileSync(`${DIST}/precache.json`, 'utf8');
  fs.writeFileSync(`${DIST}/precache.json`, JSON.stringify({ ...JSON.parse(orig), version: 'e2e-next' }));
  try {
    await page.reload(); await page.waitForFunction(() => window.__bv?.s.ready, null, { timeout: 15000 });
    check('new deployment shows the Update button', await page.waitForFunction(() => window.__bv.s.update, null, { timeout: 60000 }).then(() => true, () => false));
  } finally { fs.writeFileSync(`${DIST}/precache.json`, orig); }
}

console.log('\nconsole errors:', logs.length ? '\n' + logs.slice(0, 10).join('\n') : 'none');
check('no page errors', !logs.some((l) => l.startsWith('PAGEERROR')));
await browser.close();
process.exit(failed ? 1 : 0);
