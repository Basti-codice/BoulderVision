import test from 'node:test';
import assert from 'node:assert/strict';
import { rng, gauss } from './helpers.js';
import { makePack } from '../fixtures/synthpack.js';
import { applyH, solveHomography } from '../../src/core/geometry.js';
import { parsePack, summarizePack, parseBleName, kitName, candidateBoards, preferHint, wallRect, boardGeometry, boardState, candidateOf, profileOf, profileName, boardTitle, sizeShort, MARGIN_CM, RADIUS_CM } from '../../src/board/catalog.js';
import { planBlinks, matchCandidates, mergeCandidates } from '../../src/board/identify.js';

const pack = makePack(), byKey = (k) => pack.boards.find((b) => b.key === k);

test('parsePack: accepts the format, explains every wrong file', () => {
  assert.equal(parsePack(JSON.stringify(pack)).boards.length, 5);
  assert.equal(parsePack('\uFEFF' + JSON.stringify(pack)).boards.length, 5, 'byte order mark from an editor');
  assert.throws(() => parsePack('<html>'), /not board data/);
  assert.throws(() => parsePack('[1,2]'), /not board data/);
  assert.throws(() => parsePack({ format: 'other', version: 1 }), /not board data/);
  assert.throws(() => parsePack({ format: 'bouldervision-profile', version: 1 }), /profile/);
  assert.throws(() => parsePack({ ...pack, version: 2 }), /newer than the app/);
  assert.throws(() => parsePack({ ...pack, version: undefined }), /version/);
  assert.throws(() => parsePack({ ...pack, boards: [] }), /no boards/);
  assert.throws(() => parsePack({ ...pack, boards: [{ key: 'x', leds: [[1, 2]] }] }), /no boards/);
  assert.equal(parsePack({ ...pack, boards: [...pack.boards, { key: 'broken' }] }).boards.length, 5, 'a broken entry is dropped, the rest is kept');
});

test('summarizePack: counts per brand, the line shown after an import', () => {
  const s = summarizePack(parsePack(pack));
  assert.equal(s.total, 5); assert.equal(s.line, '5 boards (Kilter 4, Tension 1)'); assert.equal(s.builtAt, '2026-01-02T03:04:05+00:00');
});

test('Bluetooth name: brand restricts the candidates, the kit name only orders them', () => {
  assert.deepEqual(parseBleName('Kilter Board#123456@3'), { brand: 'kilter', serial: '123456', level: 3 });
  assert.deepEqual(parseBleName('Tension Board 222222'), { brand: 'tension', serial: '222222', level: null });
  assert.equal(parseBleName('Demo board').brand, null); assert.equal(parseBleName('So iLL Board#1234@3').brand, 'soill');
  assert.equal(kitName(pack, 'kilter', '123456'), 'Homewall'); assert.equal(kitName(pack, 'kilter', '999'), '');
  const cands = candidateBoards(pack, 'Kilter Board#123456@3');
  assert.deepEqual(cands.map((b) => b.key), ['kilter:s2:l8', 'kilter:s3:l8', 'kilter:s4:l8', 'kilter:s1:l1'], 'Homewall first, Original still a candidate');
  assert.equal(candidateBoards(pack, 'Kilter Board#654321@3')[0].key, 'kilter:s1:l1');
  assert.equal(candidateBoards(pack, 'Kilter Board#777777@3').length, 4); assert.equal(candidateBoards(pack, 'Tension Board#222222@3').length, 1);
  assert.equal(candidateBoards(pack, 'Mystery#1').length, 5, 'unknown brand: everything');
  assert.deepEqual(preferHint(pack.boards, '').map((b) => b.key), pack.boards.map((b) => b.key));
});

test('names: result card title and profile name', () => {
  const b = byKey('kilter:s2:l8');
  assert.equal(boardTitle(b), 'Kilter Homewall 10x12 Full Ride'); assert.equal(sizeShort(b), '10x12'); assert.equal(sizeShort(byKey('tension:s1:l9')), '12x12');
  assert.equal(profileName(b, { nick: 'Left', bleName: 'Kilter Board#123456@3' }), 'Left · Homewall 10x12');
  assert.equal(profileName(b, { bleName: 'Kilter Board#123456@3' }), 'Kilter Board · Homewall 10x12');
  assert.equal(profileName(b, {}), 'Kilter · Homewall 10x12');
});

test('wall rectangle: bounding box of the LED holes plus 20 cm left/right/top and 10 cm bottom', () => {
  const b = byKey('kilter:s2:l8'), r = wallRect(b), xs = b.leds.map((l) => l[2]), ys = b.leds.map((l) => l[3]);
  assert.ok(Math.abs(r.x0 - (Math.min(...xs) - 20 / 2.54)) < 1e-9); assert.ok(Math.abs(r.x1 - (Math.max(...xs) + 20 / 2.54)) < 1e-9);
  assert.ok(Math.abs(r.y1 - (Math.max(...ys) + 20 / 2.54)) < 1e-9); assert.ok(Math.abs(r.y0 - (Math.min(...ys) - 10 / 2.54)) < 1e-9);
  assert.deepEqual(MARGIN_CM, { l: 20, r: 20, t: 20, b: 10 });
  const g = boardGeometry(b);
  assert.ok(Math.abs(g.wm * 100 - (r.x1 - r.x0) * 2.54) < 0.6 && Math.abs(g.hm * 100 - (r.y1 - r.y0) * 2.54) < 0.6);
  // y is flipped: the highest hole is nearest the top (small y), the lowest nearest the bottom; the margins show in wall px
  const top = b.leds.reduce((m, l) => (l[3] > m[3] ? l : m)), bot = b.leds.reduce((m, l) => (l[3] < m[3] ? l : m));
  assert.ok(Math.abs(g.toWall(top[2], top[3])[1] - 20 * g.pxPerCm) < 1), assert.ok(Math.abs(g.toWall(bot[2], bot[3])[1] - (g.RH - 10 * g.pxPerCm)) < 1);
  assert.ok(g.toWall(r.x0, r.y1)[0] === 0 && Math.abs(g.toWall(r.x1, r.y0)[0] - g.RW) < 1);
});

test('boardState: one hold per hole, LEDs in wall px with true distances, ids stable across set choices', () => {
  const b = byKey('kilter:s2:l8'), st = boardState(b), g = boardGeometry(b);
  assert.equal(st.holds.length, b.leds.length); assert.equal(st.leds.length, b.leds.length); assert.equal(st.holds.filter((h) => h.ghost).length, 0);
  assert.equal(st.ledCount, Math.max(...b.leds.map((l) => l[0])) + 1);
  const [a, c] = [b.leds[3], b.leds[40]], la = st.leds[3], lc = st.leds[40];
  assert.ok(Math.abs(Math.hypot(la.x - lc.x, la.y - lc.y) / st.dims.pxPerCm - Math.hypot(a[2] - c[2], a[3] - c[3]) * 2.54) < 0.05, 'wall px / pxPerCm = real cm');
  assert.deepEqual([la.x, la.y], g.toWall(a[2], a[3]).map((v) => v)); assert.equal(st.holds[3].led, a[0]);
  const hold = st.holds[3]; assert.ok(hold.poly.length >= 8 && Math.abs(hold.cx - la.x) < 1e-9 && hold.source === 'catalog' && hold.diaCm > 7.9 && hold.diaCm < 8.1, 'default 4 cm radius');
  const only = boardState(b, { sets: [26] }), ids = new Map(st.holds.map((h) => [h.hole, h.id])), ghosts = only.holds.filter((h) => h.ghost);
  assert.ok(ghosts.length > 100 && ghosts.length < only.holds.length - 100); assert.ok(only.holds.every((h) => h.id === ids.get(h.hole)), 'hold ids do not depend on the sets');
  assert.equal(only.leds.length, st.leds.length, 'ghost holes keep their LED: still usable for alignment');
  const set26 = new Set(b.placements.filter((p) => p[2] === 26).map((p) => p[1])); assert.ok(only.holds.every((h) => !!h.ghost === !set26.has(h.hole)));
  assert.equal(only.activeHolds, only.holds.length - ghosts.length);
  const gone = boardState(b, { missing: [st.holds[7].hole] }); assert.equal(gone.holds.filter((h) => h.ghost).length, 1); assert.ok(gone.holds[7].ghost);
});

test('hold radius: Kilter Original bolt-ons 5 cm, screw-ons 3 cm, everything else 4 cm', () => {
  const o = byKey('kilter:s1:l1'), st = boardState(o), pc = st.dims.pxPerCm, setOf = new Map(o.placements.map((p) => [p[1], p[2]]));
  for (const h of st.holds) { const want = setOf.get(h.hole) === 1 ? RADIUS_CM.bolt : RADIUS_CM.screw; assert.ok(Math.abs(h.diaCm - 2 * want) < 1e-9, `${h.hole}`); assert.ok(Math.abs(h.area - Math.PI * (want * pc) ** 2) < 1e-6); }
  assert.ok(boardState(byKey('tension:s1:l9')).holds.every((h) => Math.abs(h.diaCm - 8) < 1e-9));
  assert.ok(boardState(byKey('kilter:s4:l8')).holds.every((h) => Math.abs(h.diaCm - 8) < 1e-9));
});

test('a hole without placement is a ghost only when the board has placements at all', () => {
  const b = JSON.parse(JSON.stringify(byKey('tension:s1:l9'))), hole = b.leds[5][1];
  b.placements = b.placements.filter((p) => p[1] !== hole);
  const st = boardState(b); assert.deepEqual(st.holds.filter((h) => h.ghost).map((h) => h.hole), [hole]); assert.equal(st.holds.find((h) => h.hole === hole).id, 5e8 + hole);
  assert.equal(boardState({ ...b, placements: [] }).holds.filter((h) => h.ghost).length, 0);
});

test('profileOf: what the app saves for a catalogue board', () => {
  const b = byKey('kilter:s2:l8'), p = profileOf(b, { id: 'p1', name: 'Left · Homewall 10x12', sets: [26], missing: [3000] });
  assert.equal(p.id, 'p1'); assert.equal(p.kilter, true); assert.equal(p.corners, null); assert.equal(p.leds.length, b.leds.length); assert.equal(p.ledCount, 1024);
  assert.deepEqual(p.catalog, { key: 'kilter:s2:l8', sets: [26], missing: [3000] }); assert.equal(p.holdCount, p.holds.filter((h) => !h.ghost).length);
  assert.ok(p.nextId > Math.max(...p.holds.map((h) => h.id)));
});

// ---------- recognition against the catalogue ----------
const W = 1920, H = 1080;
function camera(r) {
  const th = (r() - 0.5) * 0.5, s = 2.2 + r() * 0.6, tx = 300 + r() * 300, ty = 60 + r() * 60, persp = (r() - 0.5) * 0.0003;
  const f = (x, y) => { const X = x * s, Y = y * s, u = X * Math.cos(th) - Y * Math.sin(th) + tx, v = X * Math.sin(th) + Y * Math.cos(th) + ty, w = 1 + persp * u; return [u / w, v / w]; };
  const P = [], Q = []; for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) { P.push([i * 70, j * 70]); Q.push(f(i * 70, j * 70)); }
  return solveHomography(P, Q);
}
function observe(plan, truth, Hc, r, { drop = 0.15, fakes = 2, noise = 0.8 } = {}) {
  const map = new Map(truth.leds.map((l) => [l.pos, l])), obs = [];
  for (const l of plan.leds) { const m = map.get(l.pos); if (!m || r() < drop) continue; const [x, y] = applyH(Hc, m.x / truth.pxPerCm, m.y / truth.pxPerCm); if (x > 5 && x < W - 5 && y > 5 && y < H - 5) obs.push({ pos: l.pos, x: x + gauss(r) * noise, y: y + gauss(r) * noise }); }
  for (let k = 0; k < fakes; k++) obs.push({ pos: plan.leds[Math.floor(r() * plan.leds.length)].pos, x: r() * W, y: r() * H });
  return [...new Map(obs.map((o) => [o.pos, o])).values()];
}

test('recognition: catalogue boards of one brand are told apart through random cameras', () => {
  const cands = candidateBoards(pack, 'Kilter Board#123456@3').map((b) => candidateOf(b)), plan = planBlinks(cands);
  assert.equal(plan.leds.length, 24);
  let ok = 0, n = 0;
  for (let t = 0; t < 16; t++) {
    const r = rng(40 + t), truth = cands[t % cands.length], obs = observe(plan, truth, camera(r), r, { drop: 0.05 + 0.3 * r() });
    const res = matchCandidates(cands, obs, plan.leds.map((l) => l.pos), W, H);
    n++; if (res.status === 'match' && res.best.key === truth.key) ok++;
    assert.ok(!(res.status === 'match' && res.best.key !== truth.key), 'never a wrong board');
    assert.notEqual(res.status, 'ambiguous', `ambiguous ${res.matches?.map((m) => m.key)}`);
  }
  assert.ok(ok >= 14, `${ok}/${n}`);
});

test('a saved profile and its catalogue board are one candidate, never ambiguous; other profiles stay', () => {
  const b = byKey('kilter:s2:l8'), cat = candidateOf(b), r = rng(3);
  const profile = { key: 'pA', name: 'Left board', pxPerCm: 3, leds: cat.leds.filter(() => r() > 0.1).map((l) => ({ pos: l.pos, x: l.x / cat.pxPerCm * 3 + 11 + gauss(r) * 2, y: l.y / cat.pxPerCm * 3 + 7 + gauss(r) * 2 })) };
  const twin = { ...profile, key: 'pB', name: 'Right board' }, other = { key: 'pC', name: 'Else', pxPerCm: 3, leds: candidateOf(byKey('kilter:s4:l8')).leds.map((l) => ({ ...l, x: l.x / 2.4 * 3 })) };
  const merged = mergeCandidates([profile, twin, other], [cat, candidateOf(byKey('kilter:s1:l1'))]);
  assert.deepEqual(merged.map((c) => c.key), ['kilter:s2:l8', 'kilter:s1:l1', 'pC'], 'profiles of the same layout disappear into the catalogue board');
  assert.deepEqual(merged[0].profiles.map((p) => p.name).sort(), ['Left board', 'Right board']);
  const plan = planBlinks(merged), rr = rng(9), obs = observe(plan, cat, camera(rr), rr, { drop: 0.1 }), res = matchCandidates(merged, obs, plan.leds.map((l) => l.pos), W, H);
  assert.equal(res.status, 'match'); assert.equal(res.best.key, 'kilter:s2:l8');
});

test('warpCPU: wall corners outside the picture stay transparent instead of smearing the edge pixels', async () => {
  const { warpCPU } = await import('../../src/core/warp.js');
  const { wallHomography, isValidQuad } = await import('../../src/core/geometry.js');
  const w = 200, h = 100, data = new Uint8ClampedArray(w * h * 4).fill(180);
  const quad = [[-40, -20], [230, -10], [240, 120], [-30, 110]]; // all four corners outside the 200 x 100 picture
  assert.ok(isValidQuad(quad));
  const H = wallHomography(quad, 270, 130), out = warpCPU({ data, width: w, height: h }, H, 270, 130), a = (x, y) => out.data[(y * 270 + x) * 4 + 3];
  assert.equal(a(2, 2), 0); assert.equal(a(267, 127), 0); assert.equal(a(135, 65), 255);
  assert.ok(out.data[(65 * 270 + 135) * 4] === 180);
});
