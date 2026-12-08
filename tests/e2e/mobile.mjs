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
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-fake-ui-for-media-stream'] });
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
await page.evaluate(() => window.__bv.goStep('holds')); // the stacked desktop layout covers buttons on a phone: the phone layout comes in phase 2
await page.waitForFunction(() => !window.__bv.s.detect.busy && window.__bv.holds.length > 0, null, { timeout: 90000 });
check('holds detected', true, String(await page.evaluate(() => window.__bv.holds.length)));

// live tracking in wall mode
await page.evaluate(() => window.__bv.startLive('live'));
await page.waitForFunction(() => window.__bv.s.live.running, null, { timeout: 30000 });
await page.waitForTimeout(4000);
const live = await page.evaluate(() => ({ fps: window.__bv.s.live.fps, person: window.__bv.s.live.person, stage: document.querySelector('[data-mode]')?.dataset.mode }));
console.log('   live', JSON.stringify(live));
check('wall screen instead of the camera picture', live.stage === 'wallscreen');
check('pose rate capped near 20 per second', live.fps > 0 && live.fps <= 22, `${live.fps} fps`);
check('climber tracked', live.person);
await shot('02-wallscreen');
await page.evaluate(() => window.__bv.setLive({ screen: 'camera' })); // the header button is covered on a phone until the phone layout (phase 2)
await page.waitForTimeout(500);
check('camera picture on request', await page.evaluate(() => document.querySelector('[data-mode]')?.dataset.mode) === 'wall');
await shot('03-camera');
await page.evaluate(() => window.__bv.stopLive());

console.log('\nconsole errors:', logs.length ? '\n' + logs.slice(0, 10).join('\n') : 'none');
check('no page errors', !logs.some((l) => l.startsWith('PAGEERROR')));
await browser.close();
process.exit(failed ? 1 : 0);
