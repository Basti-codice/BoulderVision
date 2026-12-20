// End-to-end check in real Chromium using the built-in demo world (no hardware needed).
//   npm run build && npx vite preview --port 4173 &   then   node tests/e2e/smoke.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = createRequire('/opt/node-tools/')('playwright')); }

const URL = process.env.URL || 'http://localhost:4173/';
const SHOTS = process.env.SHOTS || './e2e-shots';
fs.mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-fake-ui-for-media-stream'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 880 } });
const logs = [];
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => logs.push(`PAGEERROR: ${e.message}`));
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failed++; };
const shot = (n) => page.screenshot({ path: `${SHOTS}/${n}.png` });

await page.goto(URL);
await page.waitForSelector('.app');
await shot('01-start');

// --- demo start through the UI
await page.click('text=Demo');
await page.click('text=Start demo wall');
await page.waitForFunction(() => window.__bv.s.cam.status === 'on' && window.__bv.s.board.state === 'connected', null, { timeout: 15000 });
check('demo camera + board connected', true);
await page.waitForTimeout(500);
await shot('02-align-jittered');

// exact corners for ground-truth comparison
await page.evaluate(() => window.__bv.setCorners(window.__bv.world.corners.map((c) => c.slice())));
await page.waitForTimeout(300);
await shot('03-align-exact');

// --- hold detection through the UI
await page.click('text=Continue');
await page.waitForFunction(() => !window.__bv.s.detect.busy && window.__bv.holds.length > 0, null, { timeout: 60000 });
await page.waitForTimeout(500);
const det = await page.evaluate(() => {
  const a = window.__bv, w = a.world;
  const inside = (poly, x, y) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const found = a.holds.filter((h) => !h.ghost);
  let hit = 0; const used = new Set();
  for (const t of w.holds) { const i = found.findIndex((f, k) => !used.has(k) && inside(f.poly, t.x, t.y)); if (i >= 0) { used.add(i); hit++; } }
  return { truth: w.holds.length, found: found.length, recall: hit / w.holds.length, precision: used.size / found.length };
});
console.log('   detection', JSON.stringify(det));
check('hold recall >= 97%', det.recall >= 0.97);
check('hold precision >= 97%', det.precision >= 0.97);
await shot('04-holds');

// --- editing: select, remove, undo, add
const edit = await page.evaluate(() => {
  const a = window.__bv, n0 = a.holds.length, h = a.holds.find((x) => x.source === 'auto');
  a.select(h.id); a.removeIds([h.id]); const n1 = a.holds.length;
  a.undo(); const n2 = a.holds.length;
  a.removeIds([h.id]);
  const added = a.addAt(h.cx, h.cy); const n3 = a.holds.length;
  return { n0, n1, n2, n3, addedOk: !!added };
});
check('remove/undo/add', edit.n1 === edit.n0 - 1 && edit.n2 === edit.n0 && edit.n3 === edit.n0 && edit.addedOk, JSON.stringify(edit));

// --- state: delete everything, detect again (used to leave ~15 holds because deletions were remembered)
const del = await page.evaluate(async () => {
  const a = window.__bv, n0 = a.holds.filter((h) => !h.ghost).length;
  a.removeInRegion({ x0: -10, y0: -10, x1: 1e4, y1: 1e4 });
  const afterDelete = a.holds.length;
  a.setDetectParam({ sensitivity: 0.9 }); await new Promise((r) => setTimeout(r, 300)); // sliders must not resurrect deleted holds
  const afterSlider = a.holds.length;
  await a.runDetect();
  return { n0, afterDelete, afterSlider, n1: a.holds.filter((h) => !h.ghost).length };
});
console.log('   delete-all', JSON.stringify(del));
check('delete all stays empty while sliders move', del.afterDelete === 0 && del.afterSlider === 0);
check('detect after delete-all finds the same holds again', del.n1 >= del.n0 * 0.95, `${del.n1} vs ${del.n0}`);

// --- sliders: instant, monotone, stable ids, one undo entry per gesture
const sl = await page.evaluate(async () => {
  const a = window.__bv, wait = (ms) => new Promise((r) => setTimeout(r, ms));
  a.setDetectParam({ sensitivity: 0.5 }); await wait(250);
  const base = new Map(a.holds.filter((h) => !h.ghost && h.cand != null).map((h) => [h.cand, h.id]));
  const hist0 = a.history.length;
  a.setDetectParam({ sensitivity: 0.2 }); await wait(250); a.setDetectParam({ sensitivity: 0.3 }); await wait(250);
  const low = new Map(a.holds.filter((h) => !h.ghost && h.cand != null).map((h) => [h.cand, h.id]));
  a.setDetectParam({ sensitivity: 0.8 }); await wait(250);
  const high = new Map(a.holds.filter((h) => !h.ghost && h.cand != null).map((h) => [h.cand, h.id]));
  await wait(700);
  const sameIds = [...low].every(([c, id]) => !base.has(c) || base.get(c) === id) && [...base].every(([c, id]) => !high.has(c) || high.get(c) === id);
  const subset = [...low.keys()].every((c) => high.has(c));
  a.setDetectParam({ sensitivity: 0.5 }); await wait(700);
  return { base: base.size, low: low.size, high: high.size, sameIds, subset, historyAdded: a.history.length - hist0 };
});
console.log('   sliders', JSON.stringify(sl));
check('sensitivity is monotone (more sensitive = superset)', sl.subset && sl.low <= sl.base && sl.base <= sl.high);
check('hold ids stay stable while the slider moves', sl.sameIds);
check('slider gestures do not flood the undo history', sl.historyAdded <= 4, `+${sl.historyAdded}`);

// --- new photo: old detection must not be shown or reused
await page.click('.step:has-text("Camera")');
await page.click('.seg button:has-text("Photo")');
await page.setInputFiles('input[type=file][accept="video/*,image/*"]', new globalThis.URL('../fixtures/dense-wall.jpg', import.meta.url).pathname);
await page.waitForFunction(() => window.__bv.s.cam.kind === 'image', null, { timeout: 15000 });
const np = await page.evaluate(() => { const a = window.__bv; return { holds: a.holds.filter((h) => !h.ghost).length, analysis: !!a.analysis, hasAnalysis: a.s.detect.hasAnalysis, snapValid: a.snapshotValid, w: a.source.width, corners: a.s.corners.map((c) => c.map(Math.round)) }; });
console.log('   new photo', JSON.stringify(np));
check('new photo: old analysis, snapshot and holds are dropped', np.holds === 0 && !np.analysis && !np.hasAnalysis && !np.snapValid);
check('new photo: corners restart inside the new picture', np.w === 800 && np.corners.every(([x, y]) => x >= 0 && x <= 800 && y >= 0 && y <= 800));
await shot('04b-new-photo');
const dn = await page.evaluate(async () => {
  const a = window.__bv; a.set({ wall: { wm: 3.6, hm: 3.6 } });
  a.setCorners([[0, 0], [800, 0], [800, 800], [0, 800]]);
  await a.runDetect();
  const hs = a.holds.filter((h) => !h.ghost), nested = hs.filter((x, i) => hs.some((y, j) => j !== i && y.area > x.area && y.poly.some(() => false))).length;
  return { n: hs.length, hasAnalysis: a.s.detect.hasAnalysis, snapValid: a.snapshotValid };
});
console.log('   detect on new photo', JSON.stringify(dn));
check('detect on the new photo works (dense wall, ~490 holds)', dn.n > 440 && dn.n < 560 && dn.hasAnalysis && dn.snapValid, `${dn.n} holds`);

// fixed mount: loading the same photo again keeps corners and holds
const fx = await page.evaluate(async () => {
  const a = window.__bv; a.setFixedCamera(true);
  return { before: { n: a.holds.filter((h) => !h.ghost).length, corners: JSON.stringify(a.s.corners) } };
});
await page.evaluate(() => { document.querySelector('input[type=file][accept="video/*,image/*"]').value = ''; }); // same file again must fire change
await page.setInputFiles('input[type=file][accept="video/*,image/*"]', new globalThis.URL('../fixtures/dense-wall.jpg', import.meta.url).pathname);
await page.waitForFunction((id) => window.__bv.sourceId > id, await page.evaluate(() => window.__bv.sourceId), { timeout: 15000 });
const fx2 = await page.evaluate(() => { const a = window.__bv; return { n: a.holds.filter((h) => !h.ghost).length, corners: JSON.stringify(a.s.corners), analysis: !!a.analysis }; });
check('fixed mount: same photo again keeps holds and corners', fx2.n === fx.before.n && fx2.corners === fx.before.corners && !fx2.analysis, `${fx.before.n} -> ${fx2.n}`);
await page.evaluate(() => window.__bv.setFixedCamera(false));

// back to the demo wall for the remaining checks
await page.evaluate(async () => { const a = window.__bv; await a.startDemo(); a.setCorners(a.world.corners.map((c) => c.slice())); await a.runDetect(); });
await page.waitForFunction(() => window.__bv.holds.length > 150, null, { timeout: 60000 });

// --- LED scan through the UI
await page.click('.step:has-text("Board")');
// typing into the LED range field must not be reset by re-renders (camera fps updates every second)
const rangeInput = page.locator('input[type=number][min="16"]');
await rangeInput.click(); await rangeInput.fill(''); await rangeInput.pressSequentially('1100', { delay: 400 });
check('range field keeps typed text while the UI re-renders', (await rangeInput.inputValue()) === '1100');
await page.keyboard.press('Enter');
check('range value applied on Enter', (await page.evaluate(() => window.__bv.s.board.ledCount)) === 1100);
await page.evaluate(() => window.__bv.setLedCount(1024));
await page.evaluate(() => { window.__maxLit = 0; window.__litTimer = setInterval(() => { window.__maxLit = Math.max(window.__maxLit, window.__bv.world.lit.size); }, 20); });
await page.click('button.btn:has-text("Scan LEDs")');
await page.waitForFunction(() => !window.__bv.s.board.scan.running && window.__bv.s.board.leds.length > 0, null, { timeout: 120000 });
const scan = await page.evaluate(() => {
  const a = window.__bv, w = a.world, truth = new Map(w.leds.map((l) => [l.pos, l]));
  let ok = 0, bad = 0;
  for (const l of a.s.board.leds) { const t = truth.get(l.pos); if (t && Math.hypot(t.x - l.x, t.y - l.y) < 12) ok++; else bad++; }
  const r = a.s.board.scan.result;
  return { truth: w.leds.length, found: a.s.board.leds.length, ok, bad, verify: [r.verifyOk, r.verifyBad], matchedHolds: a.holds.filter((h) => h.led != null && !h.ghost).length, ghosts: a.holds.filter((h) => h.ghost).length, empty: w.empty.length };
});
scan.maxLit = await page.evaluate(() => { clearInterval(window.__litTimer); return window.__maxLit; });
scan.labels = await page.evaluate(() => { const l = window.__bv.holds.filter((h) => !h.ghost).map((h) => h.label).sort((a, b) => a - b); return { n: l.length, first: l[0], last: l.at(-1), gaps: l.some((v, i) => v !== l[0] + i) }; });
console.log('   scan', JSON.stringify(scan));
check('scan never lights more than 40 LEDs at once', scan.maxLit <= 40, `max ${scan.maxLit}`);
check('hold numbers are consecutive from 1', scan.labels.first === 1 && scan.labels.last === scan.labels.n && !scan.labels.gaps, JSON.stringify(scan.labels));
check('LED scan: >= 97% located within 12 px', scan.ok / scan.truth >= 0.97 && scan.bad <= 6);
check('LED scan: verification clean', scan.verify[1] <= 1);
check('LEDs bound to holds', scan.matchedHolds >= scan.truth - scan.empty - 6);
await shot('05-board');

// incremental pass: forget 40 LEDs, "Scan missing holds" finds them again and never lights the kept ones
const inc = await page.evaluate(async () => {
  const a = window.__bv, all = a.s.board.leds, drop = new Set(all.filter((_, i) => i % 7 === 3).slice(0, 40).map((l) => l.pos));
  a.set({ board: { ...a.s.board, leds: all.filter((l) => !drop.has(l.pos)) } }); a._rebind();
  const keptPos = new Set(a.s.board.leds.map((l) => l.pos)); let litKept = 0, maxLit = 0;
  const timer = setInterval(() => { for (const p of a.world.lit.keys()) if (keptPos.has(p)) litKept++; maxLit = Math.max(maxLit, a.world.lit.size); }, 20);
  window.__incTimer = timer; window.__inc = () => ({ litKept, maxLit, dropped: drop.size, before: all.length, kept: keptPos.size });
  return true;
});
await page.click('button.btn:has-text("Scan missing holds")');
await page.waitForFunction(() => !window.__bv.s.board.scan.running && window.__bv.s.board.scan.result, null, { timeout: 120000 });
const incR = await page.evaluate(() => { clearInterval(window.__incTimer); const a = window.__bv, r = a.s.board.scan.result; return { ...window.__inc(), after: a.s.board.leds.length, mode: r.mode, added: r.added }; });
console.log('   incremental', JSON.stringify(incR));
check('incremental scan: keeps old LEDs, finds the missing ones', inc && incR.mode === 'missing' && incR.after >= incR.before - 2 && incR.added >= incR.dropped - 2, JSON.stringify(incR));
check('incremental scan: kept LEDs stay dark', incR.litKept === 0, JSON.stringify(incR));

// click-to-light test
const lit = await page.evaluate(async () => { const a = window.__bv, h = a.holds.find((x) => x.led != null && !x.ghost); await a.testHold(h.id); const on = [...a.world.lit.keys()]; await a.lightsOff(); return { led: h.led, on, off: [...a.world.lit.keys()] }; });
check('click-to-light', lit.on.length === 1 && lit.on[0] === lit.led && lit.off.length === 0, JSON.stringify(lit));

// own board name (kept per device id) and the Identify blink
await page.fill('input[placeholder="e.g. Kilter left"]', 'Kilter links');
await page.keyboard.press('Enter');
await page.waitForFunction(() => window.__bv.s.board.nick === 'Kilter links', null, { timeout: 3000 }).catch(() => {});
const nick = await page.evaluate(() => ({ nick: window.__bv.s.board.nick, stored: JSON.parse(localStorage.getItem('bv.boardNames') || '{}').demo?.nick, chip: document.querySelector('.chips')?.textContent || '', card: document.querySelector('.step-body .card')?.textContent || '' }));
check('board name stored per device id and shown', nick.nick === 'Kilter links' && nick.stored === 'Kilter links' && nick.chip.includes('Kilter links') && nick.card.includes('Kilter links (Demo board)'), JSON.stringify(nick));
const ident = await page.evaluate(async () => {
  const a = window.__bv, seen = new Set(); let max = 0;
  const t = setInterval(() => { max = Math.max(max, a.world.lit.size); for (const p of a.world.lit.keys()) seen.add(p); }, 20);
  const run = a.identifyBoard(); await new Promise((r) => setTimeout(r, 50)); const busy = a.s.board.identifying; await run; clearInterval(t);
  return { busy, max, n: seen.size, after: a.world.lit.size, done: !a.s.board.identifying };
});
check('identify blinks the corners and leaves the wall dark', ident.busy && ident.done && ident.max === 12 && ident.after === 0, JSON.stringify(ident));
await shot('05b-board-name');
// saved list + "Chrome gave this board a new id": the person picks which saved board it is
const claim = await page.evaluate(async () => {
  const a = window.__bv, all = JSON.parse(localStorage.getItem('bv.boardNames'));
  all.old2 = { nick: 'Kilter rechts', name: 'Demo board' };
  all.old1 = all.demo; delete all.demo;
  localStorage.setItem('bv.boardNames', JSON.stringify(all));
  a.refreshSavedBoards();
  await a.board.reconnect();
  await new Promise((r) => setTimeout(r, 100));
  const before = { nick: a.s.board.nick, choices: a.s.board.choices.map((c) => c.nick), list: document.querySelectorAll('.saved-boards .menu-item').length, note: !!document.querySelector('.board-id .note.warn') };
  a.claimBoard('old1');
  await new Promise((r) => setTimeout(r, 100));
  return { before, nick: a.s.board.nick, choices: a.s.board.choices.length, saved: a.s.board.saved.map((b) => b.id + ':' + b.nick), on: document.querySelector('.saved-boards .menu-item.on')?.textContent || '' };
});
check('new id: saved boards offered, claim restores the name', claim.before.nick === '' && claim.before.choices.join() === 'Kilter links,Kilter rechts' && claim.before.list === 2 && claim.before.note && claim.nick === 'Kilter links' && claim.choices === 0 && claim.saved.join() === 'demo:Kilter links,old2:Kilter rechts' && claim.on.includes('connected'), JSON.stringify(claim));
await shot('05c-saved-boards');

// check the detection on the wall: detected holds green, LEDs without a hold red, band by band, then dark
const ws = await page.evaluate(async () => {
  const a = window.__bv, run = a.showHoldsOnWall();
  await new Promise((r) => setTimeout(r, 600));
  const first = [...a.world.lit.values()], state = { ...a.s.wallShow };
  await a.showHoldsOnWall(); await run; // second call stops it
  await new Promise((r) => setTimeout(r, 300));
  return { n: first.length, bands: state.bands, running: state.running, after: a.world.lit.size, stopped: !a.s.wallShow.running };
});
check('check on the wall: first band lit, at most 60 LEDs, dark after stop', ws.running && ws.n > 0 && ws.n <= 60 && ws.bands >= 1 && ws.after === 0 && ws.stopped, JSON.stringify(ws));

// one-time Bluetooth link test through the UI (the demo board replaces frames and takes any packet size)
await page.click('button.btn:has-text("Test the link")');
await page.waitForFunction(() => window.__bv.s.board.linkTest.running, null, { timeout: 5000 }).catch(() => {});
await page.waitForFunction(() => !window.__bv.s.board.linkTest.running, null, { timeout: 120000 });
const link = await page.evaluate(() => ({ stored: window.__bv.s.board.link, res: window.__bv.s.board.linkTest.result, msg: window.__bv.s.board.linkTest.message, board: window.__bv.board.link, lit: window.__bv.world.lit.size, saved: localStorage.getItem('bv.link:id:demo') }));
console.log('   link', JSON.stringify({ ...link.res, steps: link.res?.steps?.length }), link.msg);
check('link test: demo board replaces frames, big packets, no pause', link.res?.mode === 'replace' && link.res.chunk >= 120 && link.res.delay === 0 && link.res.visible >= 40, JSON.stringify(link.board));
check('link test: settings in use, stored per board, wall dark', link.board.mode === 'replace' && JSON.parse(link.saved || 'null')?.mode === 'replace' && link.lit === 0);
await page.click('button.btn:has-text("Measure wall speed")');
await page.waitForFunction(() => window.__bv.s.board.speed.result || (!window.__bv.s.board.speed.running && window.__bv.s.board.speed.message), null, { timeout: 60000 });
const speed = await page.evaluate(() => window.__bv.s.board.speed);
console.log('   speed', JSON.stringify(speed.result), speed.message);
check('wall speed measured, LED seen on camera', speed.result?.fps > 0 && speed.result.seen?.medianMs > 0 && speed.result.seen.medianMs < 1000, JSON.stringify(speed.result?.seen));
await shot('05b-link');

// --- exports
const [dl1] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => window.__bv.exportHoldsCsv())]);
const csv = fs.readFileSync(await dl1.path(), 'utf8').trim().split('\n');
const nHolds = await page.evaluate(() => window.__bv.holds.filter((h) => !h.ghost).length);
check('CSV export has a row per hold', csv.length === nHolds + 1 && csv[0].startsWith('label,id,led'), `${csv.length - 1} rows, header: ${csv[0].slice(0, 30)}`);
const [dl2] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => window.__bv.exportImage())]);
const png = fs.readFileSync(await dl2.path());
check('PNG export is a valid image', png.length > 5000 && png.slice(1, 4).toString() === 'PNG', `${png.length} bytes`);
fs.writeFileSync(`${SHOTS}/export.png`, png);
const [dl3] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => window.__bv.exportProfileFile())]);
const prof = JSON.parse(fs.readFileSync(await dl3.path(), 'utf8'));
check('board file contains holds, LEDs, wall', prof.format === 'bouldervision-profile' && prof.holds.length >= nHolds && prof.leds.length > 100 && prof.wall.wm > 0, `${prof.holds.length} holds, ${prof.leds.length} LEDs`);

// --- route builder lights the right LEDs in the right colours
const route = await page.evaluate(async () => {
  const a = window.__bv; a.setKilterTab('route');
  const hs = a.holds.filter((h) => h.led != null && !h.ghost).slice(0, 4);
  const roles = ['start', 'hand', 'foot', 'finish'];
  for (let i = 0; i < 4; i++) { a.setBrush(roles[i]); a.toggleRouteHold(hs[i].id); }
  await new Promise((r) => setTimeout(r, 600));
  const lit = Object.fromEntries(a.world.lit); const expect = hs.map((h) => h.led);
  const out = { expect, lit: expect.map((l) => lit[l]), size: a.world.lit.size };
  a.clearRoute(); await new Promise((r) => setTimeout(r, 600)); out.afterClear = a.world.lit.size;
  return out;
});
console.log('   route', JSON.stringify(route));
check('route: 4 LEDs lit in role colours', route.size === 4 && route.lit.every((c) => c !== undefined && c !== 0) && new Set(route.lit).size === 4);
check('route: cleared', route.afterClear === 0);

// --- light show
const show = await page.evaluate(async () => {
  const a = window.__bv; a.setKilterTab('show'); a.startShow('rainbow'); await new Promise((r) => setTimeout(r, 900));
  const n = a.world.lit.size, preview = a.showLit?.size || 0; await a.stopShow(); await new Promise((r) => setTimeout(r, 300));
  return { n, preview, after: a.world.lit.size };
});
console.log('   show', JSON.stringify(show));
check('light show plays on the board (capped) and in the preview', show.n > 5 && show.n <= 36 && show.preview > 20);
check('light show stops and clears', show.after === 0);
await page.evaluate(() => { const a = window.__bv; a.setKilterTab('route'); a.setBrush('hand'); const hs = a.holds.filter((h) => h.led != null && !h.ghost); [10, 11, 12, 30, 31, 55, 80].forEach((i, k) => { a.setBrush(['start', 'hand', 'hand', 'foot', 'foot', 'hand', 'finish'][k]); a.toggleRouteHold(hs[i].id); }); a.startShow('sparkle'); });
await page.waitForTimeout(700); await shot('05b-route-show');
await page.evaluate(async () => { const a = window.__bv; await a.stopShow(); a.clearRoute(); a.setKilterTab('test'); await a.lightsOff(); });

// --- auto-align: jitter corners then recover from LEDs
const al = await page.evaluate(async () => {
  const a = window.__bv, truth = a.world.corners;
  a.setCorners(truth.map(([x, y], i) => [x + [25, -30, 20, -22][i], y + [-18, 22, 25, -20][i]]));
  await a.autoAlign();
  const c = a.s.corners; return { err: Math.max(...c.map((p, i) => Math.hypot(p[0] - truth[i][0], p[1] - truth[i][1]))), msg: a.s.board.align.message };
});
console.log('   align', JSON.stringify(al));
check('auto-align within 4 px', al.err < 4);

check('align result is stored: aligned with LEDs, many LEDs, small error', await page.evaluate(() => { const r = window.__bv.s.reg; return r.state === 'aligned' && r.inliers >= 30 && r.rmsCm < 1.5; }));
const alog = await page.evaluate(() => { const rep = window.__bv.buildDebugReport({}); return (rep.log || rep.entries || []).filter((e) => e.kind === 'align').length; });
check('debug log has align entries', alog >= 8, `${alog}`);
check('PC step order unchanged (camera, align, holds, board, go live)', (await page.locator('.steps .step b').allTextContents()).join(',') === 'Camera,Align,Holds,Board,Go live');

// --- quick check before going live: silent when aligned, full re-align when the camera moved
const qc = await page.evaluate(async () => {
  const a = window.__bv, truth = a.world.corners, out = {};
  await a._exclusive(async () => { out.good = await a.align.quickCheck(); });
  a.setCorners(truth.map(([x, y], i) => [x + [14, -12, 10, -9][i], y + [-10, 12, 9, -11][i]]), { fromAlign: true }); // looks aligned but is off by ~15 px (~9 cm)
  await a._exclusive(async () => { out.bad = await a.align.quickCheck(); });
  a.set({ quickCheck: true });
  await a.align.goLive('live'); await a.stopLive();
  out.after = Math.max(...a.s.corners.map((p, i) => Math.hypot(p[0] - truth[i][0], p[1] - truth[i][1])));
  return out;
});
console.log('   quick check', JSON.stringify({ good: qc.good, bad: { ok: qc.bad.ok, medianCm: qc.bad.medianCm, seen: qc.bad.seen }, after: qc.after }));
check('quick check: aligned board passes', qc.good.ok && qc.good.medianCm < 2, `${qc.good.medianCm}`);
check('quick check: moved camera fails the check, go live re-aligns first', !qc.bad.ok && qc.after < 4, `${qc.after}`);

// --- recognition: a second saved board with another layout; the camera tells them apart, the choice is remembered
const rec = await page.evaluate(async () => {
  const a = window.__bv, truth = a.world.corners, out = {};
  await a.saveNow(); const origId = a.s.profileId, origLeds = a.s.board.leds.length;
  await a.newProfile('Other wall', false);
  const r = (() => { let s = 5; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; })();
  a.set({ board: { ...a.s.board, leds: a.world.leds.map((l) => ({ pos: l.pos, x: Math.max(5, l.x + (r() - 0.5) * 70), y: Math.max(5, l.y + (r() - 0.5) * 70), conf: 1 })) } });
  await a.saveNow(); const otherId = a.s.profileId;
  Object.assign(out, { origId, otherId, origLeds });
  localStorage.removeItem('bv.boardProfiles');
  a.setCorners(truth.map(([x, y], i) => [x + [35, -30, 28, -32][i], y + [-26, 31, 30, -28][i]]), { fromAlign: true });
  await a.align.autoSetup();                                  // the loaded profile ("Other wall") is wrong: recognition must find the original
  out.byCamera = { id: a.s.profileId, recog: a.s.board.recog.status, reg: a.s.reg.state, fromSaved: a.s.reg.fromSaved, err: Math.max(...a.s.corners.map((p, i) => Math.hypot(p[0] - truth[i][0], p[1] - truth[i][1]))), step: a.s.step };
  out.remembered = a.align.rememberedProfile();
  await a.loadProfile(otherId); a.setCorners(a.defaultCorners(), { fromAlign: true });
  const n0 = (window.__bv.buildDebugReport({}).log || []).filter((e) => e.kind === 'align' && /recognise/.test(String(e.data))).length;
  await a.align.autoSetup();                                  // now remembered: no blink-code recognition needed
  const n1 = (window.__bv.buildDebugReport({}).log || []).filter((e) => e.kind === 'align' && /recognise/.test(String(e.data))).length;
  out.byMemory = { id: a.s.profileId, reg: a.s.reg.state, recogRuns: n1 - n0 };
  // a board nobody saved: only unrelated layouts are candidates
  const real = a.align.candidates.bind(a.align);
  a.align.candidates = async () => [{ key: 'x', name: 'Elsewhere', pxPerCm: 1000 / 360, leds: a.world.leds.map((l) => ({ pos: (l.pos * 7) % 500, x: l.x, y: l.y })) }, { key: 'y', name: 'Else', pxPerCm: 1000 / 360, leds: a.world.leds.map((l) => ({ pos: l.pos, x: l.x + (r() - 0.5) * 90, y: l.y + (r() - 0.5) * 90 })) }];
  localStorage.removeItem('bv.boardProfiles'); const before = a.s.profileId; a.set({ reg: { ...a.s.reg, state: 'none' } });
  await a.align.autoSetup();
  out.unknown = { recog: a.s.board.recog.status, msg: a.s.board.recog.message, kept: a.s.profileId === before, reg: a.s.reg.state };
  a.align.candidates = real;
  await a.loadProfile(origId); a.set({ step: 'align', demo: true }); // loading a profile leaves demo mode: the rest of this test is still the demo
  out.restored = a.s.board.leds.length === origLeds;
  return out;
});
console.log('   recognition', JSON.stringify(rec));
check('recognition by blink codes finds the original board among two saved ones', rec.byCamera.id === rec.origId && rec.byCamera.recog === 'match' && rec.byCamera.reg === 'aligned' && rec.byCamera.fromSaved && rec.byCamera.err < 4, JSON.stringify(rec.byCamera));
check('recognised board is remembered; next time no recognition is needed', rec.remembered === rec.origId && rec.byMemory.id === rec.origId && rec.byMemory.reg === 'aligned' && rec.byMemory.recogRuns === 0, JSON.stringify(rec.byMemory));
check('unknown board: "Not recognised - set up manually", profile and flow untouched', rec.unknown.recog === 'none' && /Not recognised/.test(rec.unknown.msg) && rec.unknown.kept && rec.unknown.reg !== 'aligned', JSON.stringify(rec.unknown));
check('original profile restored', rec.restored);

// --- live
await page.click('.step:has-text("Go live")');
await page.click('text=Start live tracking');
await page.waitForFunction(() => window.__bv.s.live.running, null, { timeout: 30000 });
await page.evaluate(() => window.__bv.setLive({ lightBoard: true }));
const samples = [];
for (let i = 0; i < 24; i++) {
  await page.waitForTimeout(450);
  samples.push(await page.evaluate(() => {
    const a = window.__bv, w = a.world, t = w.time(performance.now()), exp = w.expectedContacts(t), got = a.tracker.contacts;
    const inside = (poly, x, y) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
    const res = {};
    for (const l of ['LH', 'RH', 'LF', 'RF']) {
      const wh = exp[l] != null ? w.holds.find((h) => h.id === exp[l]) : null;
      const gh = got[l] != null ? a.holds.find((h) => h.id === got[l]) : null;
      res[l] = { exp: !!wh, got: !!gh, same: !!(wh && gh && inside(gh.poly, wh.x, wh.y)) };
    }
    return { res, lit: [...w.lit.keys()], contacts: got };
  }));
  if (i === 6) await shot('06-live');
}
let agree = 0, total = 0, wrong = 0;
for (const s of samples) for (const l of Object.values(s.res)) { if (l.exp && l.got) { total++; if (l.same) agree++; else wrong++; } }
console.log(`   live: ${agree}/${total} limb samples on the right hold, ${wrong} on a wrong hold`);
check('live: contacts found', total >= 20);
check('live: >= 90% correct hold when in contact', agree / Math.max(1, total) >= 0.9);
check('live: board LEDs follow contacts', samples.some((s) => s.lit.length >= 3));
// --- games (use the live contacts; everything is shown on the wall: targets, obstacles, countdown, status strips)
const games = await page.evaluate(async () => {
  const a = window.__bv, wait = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
  a.setLive({ lightBoard: false }); await wait(500); // hand/foot lighting resumes after a game, so switch it off to see only the game
  a.setGameOpts({ hud: true, difficulty: 'medium' });
  a.startGame('coins'); await wait(700);
  out.countdown = { fx: a.game.output(performance.now()).fx?.kind, board: a.world.lit.size };
  await wait(3100);
  out.coins = { phase: a.game.state(performance.now()).phase, coins: a.game.coins.length, screen: a.showLit?.size ?? 0, board: a.world.lit.size, hud: a.s.game.active, onWall: a.s.game.info.onWall, hudOn: a.s.game.info.hud, playable: a.s.game.info.playable, dots: a.showLeds?.length ?? 0 };
  await a.stopGame(); await wait(700);
  out.afterStop = a.world.lit.size;
  a.setGameOpts({ hud: false });
  a.startGame('coins'); await wait(3800);
  out.coinsNoHud = { board: a.world.lit.size, coins: a.game.coins.length };
  await a.stopGame(); await wait(500);
  a.setGameOpts({ hud: true });
  a.startGame('dodge'); await wait(1000);
  out.dodgeCheck = { phase: a.game.state().phase, board: a.world.lit.size };
  for (let i = 0; i < 60 && a.game.state().phase === 'check'; i++) await wait(100); // readiness check: the demo climber is seen
  await wait(1200);
  out.dodgeCountdown = { phase: a.game.state().phase, dots: a.game.wallLeds().filter((l) => l.color.r === 255 && l.color.g === 255 && l.color.b === 255).length };
  await wait(6800);
  const blockLeds = new Set(a.game.blocks.flatMap((b) => a.game.ledsOf(b).map((l) => l.pos)));
  out.dodge = { phase: a.game.state().phase, blocks: a.game.blocks.length, zones: a.showZones?.length ?? 0, board: a.world.lit.size, blockLeds: blockLeds.size, onWall: [...blockLeds].filter((p) => a.world.lit.has(p)).length, seen: a.game.state().seen, lives: a.game.lives };
  return out;
});
await shot('06c-dodge-on-wall');
games.afterStop2 = await page.evaluate(async () => { const a = window.__bv; await a.stopGame(); await new Promise((r) => setTimeout(r, 700)); return a.world.lit.size; });
const chase = await page.evaluate(async () => {
  const a = window.__bv, wait = (ms) => new Promise((r) => setTimeout(r, ms));
  a.startGame('chaser'); await wait(6000);
  const g = a.game, out = { phase: g.state().phase, hunter: !!g.hunter, marks: g.output().marks.length, board: a.world.lit.size, lives: g.lives };
  await a.stopGame(); await wait(600);
  out.after = a.world.lit.size;
  return out;
});
console.log('   chaser', JSON.stringify(chase));
check('chaser game: the hunter is a light on the wall, everything off afterwards', chase.phase === 'running' && chase.hunter && chase.marks === 1 && chase.board >= 10 && chase.after === 0, JSON.stringify(chase));
console.log('   games', JSON.stringify(games));
check('game countdown is shown on the wall (every second LED of one row)', games.countdown.fx === 'countdown' && games.countdown.board >= 5 && games.countdown.board <= 16, JSON.stringify(games.countdown));
check('coins game: coins plus the status strips on the wall', games.coins.phase === 'running' && games.coins.coins === 2 && games.coins.screen === 2 && games.coins.onWall && games.coins.hudOn && games.coins.board >= 10 && games.coins.board <= 72 && games.coins.dots >= games.coins.board - 2, JSON.stringify(games.coins));
check('coins game without status strips: the coins and the limbs only', games.coinsNoHud.board >= 1 && games.coinsNoHud.board <= 7, JSON.stringify(games.coinsNoHud));
check('dodge game: readiness check (one dot plus hands and feet), 3-2-1 countdown dots, then falling blocks on the wall, few LEDs, the climber seen', games.dodgeCheck.phase === 'check' && games.dodgeCheck.board >= 1 && games.dodgeCheck.board <= 5 && games.dodgeCountdown.phase === 'ready' && games.dodgeCountdown.dots >= 1 && games.dodgeCountdown.dots <= 3 && games.dodge.phase === 'running' && games.dodge.blocks >= 1 && games.dodge.zones === games.dodge.blocks && games.dodge.onWall >= games.dodge.blockLeds - 1 && games.dodge.board <= 16 && games.dodge.seen, JSON.stringify({ check: games.dodgeCheck, countdown: games.dodgeCountdown, ...games.dodge }));
check('stopping a game switches the board off', games.afterStop === 0 && games.afterStop2 === 0);
await shot('06b-game');
// --- games area (own mode), wall test, responsiveness menu, latency stats
await page.click('.tabs button:has-text("Games")');
await page.waitForSelector('.game-card');
const area = await page.evaluate(async () => {
  const a = window.__bv, wait = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
  out.mode = a.s.mode; out.tracking = a.tracking; out.cards = document.querySelectorAll('.game-card').length;
  a.startWallTest(); await wait(1500);
  out.test = { active: a.s.game.active, current: a.s.game.current, board: a.world.lit.size, fx: a.game?.output(performance.now()).fx?.kind };
  await a.stopGame(); await wait(600);
  out.afterTest = a.world.lit.size;
  a.setContact({ preset: 'fast' });
  out.fast = { onMs: a.tracker.opt.onMs, preset: a.s.live.contact.preset };
  a.setContact({ key: 'holdMs', value: 45 });
  out.custom = { onMs: a.tracker.opt.onMs, preset: a.s.live.contact.preset };
  a.setContact({ preset: 'balanced' });
  await wait(1200);
  const rep = a.buildDebugReport();
  out.latency = Object.keys(rep.live.latency); out.contactSettings = rep.live.contactSettings.preset;
  return out;
});
console.log('   games area', JSON.stringify(area));
check('games area: own mode with tracking and the game cards', area.mode === 'games' && area.tracking && area.cards >= 2);
check('wall test lights the wall without climbing and switches it off', area.test.active && area.test.current === 'walltest' && area.test.board >= 5 && area.afterTest === 0, JSON.stringify(area.test));
check('responsiveness: preset and single values reach the tracker', area.fast.onMs === 30 && area.fast.preset === 'fast' && area.custom.onMs === 45 && area.custom.preset === 'custom');
check('latency stats are in the debug report', ['pose', 'frame'].every((k) => area.latency.includes(k)) && area.contactSettings === 'balanced', JSON.stringify(area.latency));
await shot('06d-games-area');
await page.click('.tabs button:has-text("Live")');


const sum = await page.evaluate(async () => { const a = window.__bv; await a.stopLive(); return { events: a.recorder.events.length, lit: [...a.world.lit.keys()].length, summary: a.s.session.summary }; });
console.log('   session', JSON.stringify(sum));
check('events recorded', sum.events >= 10);
check('board dark after stop', sum.lit === 0);
await shot('07-review');

// --- debug report (button in the footer)
const [dlDbg] = await Promise.all([page.waitForEvent('download'), page.click('button:has-text("Save debug report")')]);
const dbg = JSON.parse(fs.readFileSync(await dlDbg.path(), 'utf8'));
check('debug report has environment, detection, board and log', dbg.format === 'bouldervision-debug' && dbg.environment.userAgent && dbg.detection.holds.total > 100 && dbg.board.ledsMapped > 100 && dbg.log.length > 5 && Array.isArray(dbg.holds), `${dbg.holds.length} holds, ${dbg.log.length} log entries`);
check('debug report has no camera image by default', dbg.image === undefined);
const withImg = await page.evaluate(() => window.__bv.buildDebugReport({ includeImage: true }));
check('debug report can include a camera image', typeof withImg.image === 'string' && withImg.image.startsWith('data:image/jpeg'), `${withImg.image?.length} chars`);
check('log captured detection and scan events', dbg.log.some((e) => e.kind === 'detect') && dbg.log.some((e) => e.kind === 'scan'));
check('debug report has the link settings, speed and endurance lines', dbg.board.link?.mode === 'replace' && dbg.board.speed?.fps > 0 && dbg.board.bleStats?.frames > 0 && dbg.log.some((e) => e.kind === 'endurance'));

// --- board data (catalogue): import through the file input, recognise the demo board from it, align on its exact LED positions,
// go live; sets, missing holds, a pack that does not know the wall (not recognised), manual choice, corners outside the picture
await page.click('.tabs button:has-text("Setup")');
await page.evaluate(async () => { const a = window.__bv; for (const p of [...a.s.profiles]) await a.deleteProfile(p.id); localStorage.removeItem('bv.boardProfiles'); a.setKilter(true); a.set({ step: 'board' }); });
await page.waitForSelector('[data-testid=board-data]');
const bd0 = await page.evaluate(() => ({ hint: document.querySelector('.quick')?.textContent.includes('Import board data'), drop: !!document.querySelector('.drop-hint') }));
check('no board data yet: hint to import it, drop zone shown on the card', bd0.hint && bd0.drop, JSON.stringify(bd0));
await page.setInputFiles('[data-testid=board-data-file]', { name: 'notes.txt', mimeType: 'application/octet-stream', buffer: Buffer.from('hello world') });
await page.waitForSelector('.dropzone .note.bad');
check('wrong file: clear error, nothing imported', (await page.textContent('.dropzone .note.bad')).includes('not board data') && (await page.evaluate(() => window.__bv.s.pack.summary)) === null);
await page.setInputFiles('[data-testid=board-data-file]', { name: 'x.bvboards.json', mimeType: 'application/octet-stream', buffer: Buffer.from(JSON.stringify(await page.evaluate(() => window.__bv.world.makePack()))) });
await page.waitForFunction(() => window.__bv.s.pack.summary, null, { timeout: 5000 });
check('import: "Imported 2 boards (Kilter 2)" with date', await page.evaluate(() => /Imported 2 boards \(Kilter 2\)/.test(document.querySelector('[data-testid=board-data]').textContent)), await page.textContent('[data-testid=board-data]'));
const dbPersist = await page.evaluate(() => new Promise((res) => { const r = indexedDB.open('bv-catalog', 1); r.onsuccess = () => { const g = r.result.transaction('pack').objectStore('pack').get('pack'); g.onsuccess = () => res(g.result?.pack?.boards?.length); }; r.onerror = () => res(-1); }));
check('pack is stored in its own database (bv-catalog)', dbPersist === 2, `${dbPersist}`);
await shot('08-board-data');

const cat = await page.evaluate(async () => {
  const a = window.__bv, w = a.world, truth0 = w.corners, out = {};
  a.setCorners(truth0.map(([x, y], i) => [x + [35, -30, 28, -32][i], y + [-26, 31, 30, -28][i]]), { fromAlign: true }); a.set({ reg: { ...a.s.reg, state: 'none' } });
  await a.align.autoSetup();
  const cb = a.s.catalogBoard, board = a.catalog.board('kilter:s901:l901'), truth = w.catalogCorners(board);
  out.recog = { status: a.s.board.recog.status, key: cb?.key, name: a.s.profileName, reg: a.s.reg.state, step: a.s.step, ledCount: cb?.ledCount, sets: cb?.sets, holds: a.holds.length, real: a.holds.filter((h) => !h.ghost).length, worldHolds: w.holds.length, leds: a.s.board.leds.length };
  out.err = Math.max(...a.s.corners.map((p, i) => Math.hypot(p[0] - truth[i][0], p[1] - truth[i][1])));
  out.wall = { ...a.s.wall }; out.remembered = !!a.align.rememberedProfile(); out.profiles = a.s.profiles.length;
  return out;
});
console.log('   catalogue recognition', JSON.stringify(cat));
check('catalogue: demo board recognised from the imported data, profile created and aligned on its exact LEDs', cat.recog.key === 'kilter:s901:l901' && cat.recog.reg === 'aligned' && cat.err < 4 && cat.recog.real === cat.recog.worldHolds && cat.recog.holds === cat.recog.leds && cat.profiles === 1 && cat.remembered && /· Demo 15x14$/.test(cat.recog.name), JSON.stringify(cat.recog) + ' err ' + cat.err);
const card = await page.evaluate(() => document.querySelector('.quick')?.textContent || '');
check('result card: board name, LED count, aligned on N LEDs, sets chip, Go live, Set up manually', /Kilter Demo 15x14 Full Ride · \d+ LEDs · aligned on \d+ LEDs, error [\d.]+ cm/.test(card) && /Sets: all/.test(card) && /Go live/.test(card) && /Set up manually/.test(card), card);
await shot('09-catalogue-result');

const sets = await page.evaluate(async () => {
  const a = window.__bv, n0 = a.holds.filter((h) => !h.ghost).length, out = { n0 };
  a.catalog.toggleSet(92); out.mainOnly = a.holds.filter((h) => !h.ghost).length; out.chip = a.s.catalogBoard.setList.map((x) => x.on);
  const odd = a.holds.find((h) => h.ghost && h.led % 2 === 1); out.ghostKeepsLed = !!odd && a.s.board.leds.some((l) => l.pos === odd.led);
  a.catalog.toggleSet(92); out.back = a.holds.filter((h) => !h.ghost).length;
  const h = a.holds.find((x) => !x.ghost); a.tapHold(h.id); out.missing = { ghost: a.holds.find((x) => x.id === h.id).ghost, listed: a.s.catalogBoard.missing.length, n: a.holds.filter((x) => !x.ghost).length };
  await a.saveNow();
  a.undo(); out.undo = { ghost: !!a.holds.find((x) => x.id === h.id).ghost, listed: a.s.catalogBoard.missing.length };
  a.removeIds([h.id]); out.removed = { still: a.holds.some((x) => x.id === h.id), ghost: a.holds.find((x) => x.id === h.id).ghost };
  a.tapHold(h.id); out.again = a.holds.find((x) => x.id === h.id).ghost;
  const before = JSON.stringify(a.holds.find((x) => x.id === h.id).poly); a.editHold(h.id, (x) => { x.poly = []; }); out.immovable = before === JSON.stringify(a.holds.find((x) => x.id === h.id).poly);
  return out;
});
console.log('   sets / missing', JSON.stringify(sets));
check('sets: switching one off ghosts its holds (LED still known), back on restores', sets.mainOnly < sets.n0 && sets.mainOnly > 20 && sets.chip.join() === 'true,false' && sets.ghostKeepsLed && sets.back === sets.n0, JSON.stringify(sets));
check('tap marks a hold missing (undo works), delete only marks it, catalogue holds cannot be edited', sets.missing.ghost && sets.missing.listed === 1 && sets.missing.n === sets.n0 - 1 && !sets.undo.ghost && sets.undo.listed === 0 && sets.removed.still && sets.removed.ghost && sets.again === false && sets.immovable, JSON.stringify(sets));

// go live on the catalogue profile: contacts land on the right catalogue hold (circles on the LED position, so by LED number)
await page.evaluate(() => { window.__bv.set({ demo: true }); }); // loading a profile leaves demo mode (the pose engine would be the real one)
await page.evaluate(() => window.__bv.align.goLive('live'));
await page.waitForFunction(() => window.__bv.s.live.running, null, { timeout: 40000 });
const csamples = [];
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(450);
  csamples.push(await page.evaluate(() => { const a = window.__bv, w = a.world, exp = w.expectedContacts(w.time(performance.now())), got = a.tracker.contacts, res = {}; for (const l of ['LH', 'RH', 'LF', 'RF']) { const wh = exp[l] != null ? w.holds.find((h) => h.id === exp[l]) : null, gh = got[l] != null ? a.holds.find((h) => h.id === got[l]) : null; res[l] = { exp: !!wh, got: !!gh, same: !!(wh && gh && wh.led === gh.led) }; } return res; }));
}
let cAgree = 0, cTotal = 0; for (const sm of csamples) for (const l of Object.values(sm)) if (l.exp && l.got) { cTotal++; if (l.same) cAgree++; }
console.log(`   live on catalogue holds: ${cAgree}/${cTotal}`);
check('catalogue profile: live tracking finds the right holds', cTotal >= 15 && cAgree / cTotal >= 0.85, `${cAgree}/${cTotal}`);
await page.evaluate(() => window.__bv.stopLive());

// corners outside the camera picture: the maths uses the true corners, the warp is transparent outside
const outside = await page.evaluate(() => {
  const a = window.__bv, keep = a.s.corners.map((p) => p.slice()), W = a.source.width, H = a.source.height;
  a.setCorners([[-90, -40], [keep[1][0], keep[1][1]], [keep[2][0], keep[2][1]], [keep[3][0], keep[3][1]]], { fromAlign: true });
  const f = a._rectifyOnce(), at = (x, y) => f.data[(y * f.width + x) * 4 + 3], ok = !!a.Himg2wall, r = { valid: ok, cornerAlpha: at(2, 2), centreAlpha: at(f.width >> 1, f.height >> 1), W, H, corner: a.s.corners[0] };
  a.nudgeCorner(-3000, 0); r.nudged = a.s.corners[(a.s.ui.corner ?? 0)][0];
  a.setCorners(keep, { fromAlign: true });
  return r;
});
check('corner outside the picture: homography valid, outside area transparent, nudge cannot fling it away', outside.valid && outside.cornerAlpha === 0 && outside.centreAlpha === 255 && outside.nudged >= -outside.W, JSON.stringify(outside));

// a pack that does not know this wall: "Not recognised", flow untouched; then the manual choice from the card
const nope = await page.evaluate(async () => {
  const a = window.__bv, out = {};
  for (const p of [...a.s.profiles]) await a.deleteProfile(p.id); localStorage.removeItem('bv.boardProfiles'); a.setKilter(true);
  a.set({ step: 'board', reg: { ...a.s.reg, state: 'none' } });
  return out;
});
await page.setInputFiles('[data-testid=board-data-file]', { name: 'other.bvboards.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(await page.evaluate(() => window.__bv.world.makePack({ withDemo: false })))) });
await page.waitForFunction(() => /Imported 1 board /.test(window.__bv.s.pack.message), null, { timeout: 5000 });
const unk = await page.evaluate(async () => {
  const a = window.__bv, before = a.s.profileId; a.setCorners(a.world.corners.map(([x, y], i) => [x + [20, -20, 16, -18][i], y + [-15, 16, 15, -14][i]]), { fromAlign: true }); a.set({ reg: { ...a.s.reg, state: 'none' } });
  await a.align.autoSetup();
  return { recog: a.s.board.recog.status, msg: a.s.board.recog.message, kept: a.s.profileId === before, reg: a.s.reg.state, cb: a.s.catalogBoard };
});
check('pack without this wall: "Not recognised - set up manually", profile and flow untouched', unk.recog === 'none' && /Not recognised/.test(unk.msg) && unk.kept && unk.reg !== 'aligned' && !unk.cb, JSON.stringify(unk));
await page.setInputFiles('[data-testid=board-data-file]', { name: 'x.bvboards.json', mimeType: 'application/octet-stream', buffer: Buffer.from(JSON.stringify(await page.evaluate(() => window.__bv.world.makePack()))) });
await page.waitForFunction(() => /Imported 2 boards/.test(window.__bv.s.pack.message), null, { timeout: 5000 });
await page.click('button:has-text("Choose board manually")');
await page.waitForSelector('.manual-pick .size-list .btn');
await page.locator('.manual-pick .size-list .btn:has-text("15x14 Full Ride")').click();
await page.waitForFunction(() => window.__bv.s.reg.state === 'aligned' && window.__bv.s.catalogBoard?.key === 'kilter:s901:l901', null, { timeout: 60000 });
const man = await page.evaluate(() => ({ err: Math.max(...window.__bv.s.corners.map((p, i) => Math.hypot(p[0] - window.__bv.world.catalogCorners(window.__bv.catalog.board('kilter:s901:l901'))[i][0], p[1] - window.__bv.world.catalogCorners(window.__bv.catalog.board('kilter:s901:l901'))[i][1]))), name: window.__bv.s.profileName }));
check('manual choice: pick product and size, then aligned on its LEDs', man.err < 4, JSON.stringify(man));
await page.evaluate(async () => { await window.__bv.catalog.remove(); });
check('remove board data', await page.evaluate(() => window.__bv.s.pack.summary === null && !window.__bv.catalog.has));

console.log('\nconsole warnings/errors:', logs.length ? '\n' + logs.slice(0, 10).join('\n') : 'none');
await browser.close();
process.exit(failed ? 1 : 0);
