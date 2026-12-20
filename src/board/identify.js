// Which known board is this? Generic engine: candidates are LED maps in their own wall coordinates (saved profiles now, a
// catalogue later), the observation is a handful of LEDs that blinked in a coded pattern in front of the camera.
//
// Blink plan: one dark frame, one reference frame with K LEDs on (their spots are located there), then B code frames. Every
// LED gets a constant-weight binary code (w ones in B bits, w = B/2), lit in the code frames where its bit is 1. Reading a spot's
// bits in the B code frames tells which LED it is; a spot with the wrong weight is a disturbance and is dropped.
// All lengths inside are centimetres (candidate coordinates are divided by their pxPerCm).
import { ransacHomography, homographySign, findBlobs } from '../cv/register.js';
import { applyH, invert3 } from '../core/geometry.js';
import { boxMean } from '../cv/ledmap.js';

export const MIN_GAP_CM = 25;
export const MAX_PER_FRAME = 24;
export const ACCEPT = { minInliers: 8, maxRmsCm: 3, inlierCm: 4, missingWeight: 0.3, extraWeight: 1, minMargin: 3, marginFrac: 0.2 };

const choose = (n, k) => { let r = 1; for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i; return Math.round(r); };

/** Smallest B with enough constant-weight codes (weight B/2) for n LEDs: 24 LEDs -> B 7 (35 codes of weight 3). */
export function codeLength(n) { let B = 2; while (choose(B, B >> 1) < n) B++; return B; }

/** The first n codes of length B and weight B/2 as bit masks (bit k = lit in code frame k). */
export function codes(n, B) {
  const w = B >> 1, out = [];
  for (let m = 0; m < 1 << B && out.length < n; m++) { let c = 0, x = m; while (x) { c += x & 1; x >>= 1; } if (c === w) out.push(m); }
  return out;
}

const cmLeds = (c) => c.leds.map((l) => ({ pos: l.pos, x: l.x / c.pxPerCm, y: l.y / c.pxPerCm }));

/** How well two LED maps agree: most common positions fit one homography at ~1 cm. {common, inliers, rms (cm)} or null when they share too little. */
export function layoutFit(a, b) {
  const ma = new Map(cmLeds(a).map((l) => [l.pos, l])), pr = cmLeds(b).filter((l) => ma.has(l.pos));
  if (pr.length < 8 || pr.length < 0.5 * Math.min(a.leds.length, b.leds.length)) return null;
  const fit = ransacHomography(pr.map((l) => [l.x, l.y]), pr.map((l) => [ma.get(l.pos).x, ma.get(l.pos).y]), { thresh: 3, iters: 200, seed: 3, minInliers: 8 });
  return fit ? { common: pr.length, inliers: fit.inliers.length, rms: fit.rms } : null;
}
/** Do two LED maps describe the same layout (two boards of one model)? */
export function sameLayout(a, b) { const f = layoutFit(a, b); return !!f && f.inliers >= 0.8 * f.common; }

/**
 * Candidates from two sources. A saved profile whose LED map is the same layout as a catalogue board is that board: the catalogue
 * candidate wins (exact geometry, all LEDs) and carries `profiles` ([{id, name}], best fit first; two gym boards of one model give
 * two), so a profile and its catalogue board are never "ambiguous". Profiles that match no catalogue board stay candidates.
 */
export function mergeCandidates(profiles, catalog) {
  const attached = new Map(), rest = [];
  for (const p of profiles) {
    let best = null;
    for (const c of catalog) { const f = layoutFit(c, p); if (f && f.inliers >= 0.8 * f.common && (!best || f.inliers - f.rms > best.score)) best = { c, score: f.inliers - f.rms }; }
    if (!best) { rest.push(p); continue; }
    if (!attached.has(best.c.key)) attached.set(best.c.key, []);
    attached.get(best.c.key).push({ id: p.key, name: p.name, score: best.score });
  }
  return [...catalog.map((c) => (attached.has(c.key) ? { ...c, profiles: attached.get(c.key).sort((a, b) => b.score - a.score).map(({ id, name }) => ({ id, name })) } : c)), ...rest];
}

/**
 * Positions that tell candidates apart, spread over the board. Every probe LED should exist on every candidate (otherwise the
 * true board would lack LEDs to show); among those, the score is the share of candidate pairs it separates (a different place
 * after removing the common shift; pairs of identical layouts cannot be separated and do not count) plus a spread bonus.
 * Greedy, no two within `minGapCm` of each other in any candidate. With one candidate this is farthest-point sampling.
 */
export function chooseProbeLeds(candidates, count = MAX_PER_FRAME, { minGapCm = MIN_GAP_CM } = {}) {
  const maps = candidates.map((c) => new Map(cmLeds(c).map((l) => [l.pos, l]))), C = candidates.length;
  const pairsList = [];
  for (let a = 0; a < C; a++) for (let b = a + 1; b < C; b++) if (!sameLayout(candidates[a], candidates[b])) pairsList.push([a, b]);
  const shift = new Map(pairsList.map(([a, b]) => { // median offset of common positions (the origin of a map is arbitrary)
    const dx = [], dy = [];
    for (const [p, l] of maps[a]) { const m = maps[b].get(p); if (m) { dx.push(m.x - l.x); dy.push(m.y - l.y); } }
    const med = (v) => (v.length ? v.sort((x, y) => x - y)[v.length >> 1] : 0);
    return [`${a},${b}`, [med(dx), med(dy)]];
  }));
  const all = new Set(); maps.forEach((m) => { for (const p of m.keys()) all.add(p); });
  const pool = [];
  for (const pos of all) {
    let sx = 0, sy = 0, k = 0;
    maps.forEach((m) => { const l = m.get(pos); if (l) { sx += l.x; sy += l.y; k++; } });
    let sep = 0;
    for (const [a, b] of pairsList) {
      const la = maps[a].get(pos), lb = maps[b].get(pos), [dx, dy] = shift.get(`${a},${b}`);
      if (!!la !== !!lb) sep += 0.5; else if (la && lb && Math.hypot(lb.x - la.x - dx, lb.y - la.y - dy) > 10) sep++;
    }
    pool.push({ pos, cover: k / C, disc: pairsList.length ? sep / pairsList.length : 0, x: sx / k, y: sy / k });
  }
  const gapOk = (pos) => maps.every((m) => { const l = m.get(pos); return !l || chosen.every((c) => { const o = m.get(c.pos); return !o || Math.hypot(o.x - l.x, o.y - l.y) >= minGapCm; }); });
  const chosen = [];
  while (chosen.length < count) {
    let best = null, bs = -Infinity;
    for (const c of pool) {
      if (chosen.includes(c) || !gapOk(c.pos)) continue;
      const near = chosen.length ? Math.min(...chosen.map((o) => Math.hypot(o.x - c.x, o.y - c.y))) : 100;
      const s = 2 * c.cover + 0.7 * c.disc + 0.8 * Math.min(1, near / 80);
      if (s > bs) { bs = s; best = c; }
    }
    if (!best) break;
    chosen.push(best);
  }
  return chosen.map((c) => c.pos);
}

/**
 * Frames to show: [{kind:'dark'}, {kind:'ref', positions}, {kind:'code', index, positions} x B] and the code of every LED.
 * `leds` (optional) forces the probe LEDs; otherwise they are chosen from the candidates.
 */
export function planBlinks(candidates, { count = MAX_PER_FRAME, minGapCm = MIN_GAP_CM, leds = null } = {}) {
  const positions = (leds || chooseProbeLeds(candidates, Math.min(count, MAX_PER_FRAME), { minGapCm })).slice(0, MAX_PER_FRAME);
  const B = codeLength(positions.length), cs = codes(positions.length, B);
  const probe = positions.map((pos, i) => ({ pos, code: cs[i] }));
  const frames = [{ kind: 'dark' }, { kind: 'ref', positions: positions.slice() }];
  for (let k = 0; k < B; k++) frames.push({ kind: 'code', index: k, positions: probe.filter((p) => (p.code >> k) & 1).map((p) => p.pos) });
  return { B, weight: B >> 1, leds: probe, frames };
}

/** Signal level of a spot in an image: the maximum of the lightly smoothed signal within r pixels of (x, y). */
function levelAt(sm, w, h, x, y, r) {
  let v = 0;
  for (let j = Math.max(0, Math.round(y - r)); j <= Math.min(h - 1, Math.round(y + r)); j++) for (let i = Math.max(0, Math.round(x - r)); i <= Math.min(w - 1, Math.round(x + r)); i++) if ((i - x) ** 2 + (j - y) ** 2 <= r * r && sm[j * w + i] > v) v = sm[j * w + i];
  return v;
}

/**
 * Read the blink code. `ref` and `codes[k]` are spot signals (spotSignal() output) of the reference frame and of code frame k.
 * Returns {obs: [{pos, x, y, peak}], stats} with image coordinates; spots whose code is not part of the plan are counted and dropped.
 */
export function decodeBlinks(plan, ref, codeFrames, w, h, blobOpts = {}) {
  const stats = {}, blobs = findBlobs(ref, w, h, blobOpts, stats), byCode = new Map(plan.leds.map((l) => [l.code, l.pos]));
  const smRef = boxMean(ref, w, h, 1), sms = codeFrames.map((s) => boxMean(s, w, h, 1));
  const found = new Map(), res = { blobs: blobs.length, wide: stats.rejectedWide, badWeight: 0, unknown: 0, duplicate: 0 };
  for (const b of blobs) {
    const r = Math.max(3, Math.sqrt(b.area / Math.PI) * 1.3), r0 = levelAt(smRef, w, h, b.x, b.y, r);
    let code = 0, ones = 0;
    sms.forEach((sm, k) => { if (levelAt(sm, w, h, b.x, b.y, r) > 0.45 * r0) { code |= 1 << k; ones++; } });
    if (ones !== plan.weight) { res.badWeight++; continue; }
    const pos = byCode.get(code);
    if (pos == null) { res.unknown++; continue; }
    const old = found.get(pos);
    if (old) { res.duplicate++; if (old.peak >= b.peak) continue; }
    found.set(pos, { pos, x: b.x, y: b.y, peak: b.peak });
  }
  res.decoded = found.size;
  return { obs: [...found.values()], stats: res };
}

/**
 * Fit one candidate: homography image -> candidate cm over the decoded LEDs it knows, then score.
 * `lit` = every position that was lit (to count LEDs that should be in view but were not seen).
 */
export function fitCandidate(cand, obs, lit, w, h, { inlierCm = ACCEPT.inlierCm, seed = 1 } = {}) {
  const map = new Map(cmLeds(cand).map((l) => [l.pos, l])), pairs = obs.filter((o) => map.has(o.pos));
  const base = { key: cand.key, name: cand.name, known: pairs.length, inliers: 0, rms: Infinity, missing: 0, extras: obs.length, score: -Infinity, H: null, mirrored: false };
  if (pairs.length < 4) return base;
  const fit = ransacHomography(pairs.map((o) => [o.x, o.y]), pairs.map((o) => [map.get(o.pos).x, map.get(o.pos).y]), { thresh: inlierCm, seed, minInliers: 4 });
  if (!fit) return base;
  const inl = new Set(fit.inliers.map((i) => pairs[i].pos)), seen = new Set(obs.map((o) => o.pos)), Hi = invert3(fit.H);
  let missing = 0;
  if (Hi) for (const pos of lit) {
    const l = map.get(pos); if (!l || seen.has(pos)) continue;
    const [px, py] = applyH(Hi, l.x, l.y), m = 0.02 * w;
    if (px >= m && px <= w - m && py >= m && py <= h - m) missing++;
  }
  const extras = obs.length - inl.size, inliers = inl.size;
  const cx = pairs.reduce((s, o) => s + o.x, 0) / pairs.length, cy = pairs.reduce((s, o) => s + o.y, 0) / pairs.length;
  return { ...base, inliers, rms: fit.rms, missing, extras, score: inliers - ACCEPT.missingWeight * missing - ACCEPT.extraWeight * extras, H: fit.H, mirrored: homographySign(fit.H, cx, cy) < 0 };
}

/**
 * Decide between candidates. status 'match' (one clear winner), 'ambiguous' (several fit about equally well: `matches`) or 'none'.
 */
export function matchCandidates(candidates, obs, lit, w, h, opts = {}) {
  const fits = candidates.map((c) => fitCandidate(c, obs, lit, w, h, opts)).sort((a, b) => b.score - a.score);
  const ok = (f) => f.inliers >= ACCEPT.minInliers && f.rms <= ACCEPT.maxRmsCm;
  const best = fits[0];
  if (!best || !ok(best)) return { status: 'none', best: best || null, matches: [], fits };
  const margin = Math.max(ACCEPT.minMargin, ACCEPT.marginFrac * best.score);
  const close = fits.filter((f) => ok(f) && best.score - f.score < margin);
  return close.length > 1 ? { status: 'ambiguous', best, matches: close, fits } : { status: 'match', best, matches: [best], fits };
}
