// Board catalogue: pure model from a board pack entry (hole geometry in inches, y UP) to what BoulderVision works with
// (wall rectangle in metres, holds and LED map in wall pixels, y DOWN). The pack file is imported by the person once; this
// module never touches storage, camera or the board, so it is fully unit-tested.
import { wallSize } from '../core/wall.js';
import { ellipsePolygon } from '../core/geometry.js';

export const PACK_FORMAT = 'bv-boards';
export const PACK_VERSION = 1;
const IN = 2.54;
/** The wall rectangle is the bounding box of all LED holes plus this much on each side (cm): the camera must also see a hand that
 *  swings out at the side or the top. The LEDs are not the board's corners, so there is no hard edge to respect. */
export const MARGIN_CM = { l: 20, r: 20, t: 20, b: 10 };
/** Hold radius by set (cm). A circle is enough: contact only needs "which hold is the hand on". */
export const RADIUS_CM = { screw: 3, bolt: 5, other: 4 };
const HOLE_ID_BASE = 5e8; // hold id of a hole without placement: far above placement ids and below the 1e9 + position of led-only holds

export const BRANDS = { kilter: 'Kilter', tension: 'Tension', grasshopper: 'Grasshopper', decoy: 'Decoy', soill: 'So iLL', touchstone: 'Touchstone' };

// ---------- the pack file ----------
const isBoard = (b) => b && typeof b.key === 'string' && typeof b.boardType === 'string' && Array.isArray(b.leds) && b.leds.length >= 8
  && b.leds.slice(0, 5).every((l) => Array.isArray(l) && l.length >= 4 && l.slice(0, 4).every(Number.isFinite)) && b.edges && Array.isArray(b.sets || []);

/**
 * Parse and check a board pack (text or already parsed). Throws an Error with a message meant for the person: they may have
 * picked any file. Boards that do not look like boards are dropped; no usable board at all is an error.
 */
export function parsePack(input) {
  let o = input;
  if (typeof input === 'string') {
    try { o = JSON.parse(input.replace(/^\uFEFF/, '')); } catch { throw new Error('This file is not board data (it could not be read). Choose the file "boulder-boards.bvboards.json" that came with the app.'); }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('This file is not board data. Choose the file "boulder-boards.bvboards.json".');
  if (o.format === 'bouldervision-profile') throw new Error('This is a saved board profile, not board data. Profiles are imported in the profile menu.');
  if (o.format !== PACK_FORMAT) throw new Error('This file is not board data. Choose the file "boulder-boards.bvboards.json".');
  if (!(o.version >= 1)) throw new Error('The board data file has no version number and cannot be used.');
  if (o.version > PACK_VERSION) throw new Error('This board data file is newer than the app. Update the app (reload the page) and try again.');
  const boards = (Array.isArray(o.boards) ? o.boards : []).filter(isBoard);
  if (!boards.length) throw new Error('The board data file contains no boards.');
  return { format: PACK_FORMAT, version: o.version, source: o.source || {}, kits: Array.isArray(o.kits) ? o.kits.filter((k) => Array.isArray(k) && k.length >= 3) : [], boards };
}

/** Counts per brand and the line shown after an import: "Imported 43 boards (Kilter 16, Tension 15, ...)". */
export function summarizePack(pack) {
  const count = {};
  for (const b of pack.boards) count[b.boardType] = (count[b.boardType] || 0) + 1;
  const byType = Object.entries(count).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([type, n]) => ({ type, name: BRANDS[type] || type, n }));
  const builtAt = pack.source?.builtAt || pack.source?.meta?.catalogueBuiltAt || '';
  return { total: pack.boards.length, byType, builtAt, line: `${pack.boards.length} board${pack.boards.length === 1 ? '' : 's'} (${byType.map((t) => `${t.name} ${t.n}`).join(', ')})` };
}

// ---------- names ----------
/** Bluetooth name such as "Kilter Board#751215@3" -> {brand: 'kilter' | null, serial, level}. Unknown brand -> null (all boards stay candidates). */
export function parseBleName(name = '') {
  const n = String(name), low = n.toLowerCase().replace(/[\s_-]+/g, '');
  const brand = Object.keys(BRANDS).find((k) => low.startsWith(k)) || null;
  const m = /#\s*(\d{3,})(?:\s*@\s*(\d+))?/.exec(n) || /(\d{5,})/.exec(n);
  return { brand, serial: m ? m[1] : '', level: m?.[2] ? +m[2] : null };
}

/** The product name of the kit with this serial in the pack ('' when unknown): "Homewall" for 751215. */
export function kitName(pack, brand, serial) {
  if (!serial) return '';
  const k = (pack.kits || []).find((x) => x[1] === serial && (!brand || x[0] === brand));
  return k ? String(k[2]) : '';
}

/** "Kilter Board Homewall" -> "Kilter Homewall"; "7x10 Full Ride LED Kit" -> "7x10 Full Ride". */
export const productTitle = (b) => (b.product?.name || BRANDS[b.boardType] || b.boardType).replace(/\bBoard\b\s*/i, '').replace(/\s+/g, ' ').trim() || BRANDS[b.boardType];
export const sizeTitle = (b) => (b.size?.name || '').replace(/\s*LED Kit\s*$/i, '').replace(/\s+/g, ' ').trim();
/** Name for a result card: "Kilter Homewall 10x12 Full Ride". */
export const boardTitle = (b) => `${productTitle(b)} ${sizeTitle(b)}`.trim();
/** Short size for a profile name: "10x12", falls back to the whole size name. */
export function sizeShort(b) { const s = sizeTitle(b), m = /(\d+)\s*(?:x|high x)\s*(\d+)/i.exec(s); return m ? `${m[1]}x${m[2]}` : s; }

/** Product titles that contain every word of the kit hint ("Homewall") come first; nothing is ever excluded. */
export function preferHint(boards, hint) {
  const words = String(hint || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !['board', 'kilter', 'tension', 'left', 'right'].includes(w));
  if (!words.length) return boards.slice();
  const score = (b) => { const t = `${b.product?.name || ''} ${b.layout?.name || ''}`.toLowerCase(); return words.filter((w) => t.includes(w)).length; };
  return boards.map((b, i) => ({ b, i, s: score(b) })).sort((x, y) => y.s - x.s || x.i - y.i).map((x) => x.b);
}

/** Boards that may be the one in front of the camera: the brand of the Bluetooth name restricts, the kit hint only orders. */
export function candidateBoards(pack, bleName) {
  const { brand, serial } = parseBleName(bleName);
  const list = brand ? pack.boards.filter((b) => b.boardType === brand) : pack.boards;
  return preferHint(list.length ? list : pack.boards, kitName(pack, brand, serial));
}

// ---------- geometry ----------
/** Wall rectangle in inches (y up) around all LED holes. */
export function wallRect(board, margin = MARGIN_CM) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const l of board.leds) { if (l[2] < x0) x0 = l[2]; if (l[2] > x1) x1 = l[2]; if (l[3] < y0) y0 = l[3]; if (l[3] > y1) y1 = l[3]; }
  const u = board.unitCm || IN;
  return { x0: x0 - margin.l / u, x1: x1 + margin.r / u, y0: y0 - margin.b / u, y1: y1 + margin.t / u, unitCm: u };
}

/** Wall size in metres, wall pixel frame (RW x RH, pxPerCm from wallSize) and the inches -> wall px map (y flipped). */
export function boardGeometry(board, margin = MARGIN_CM) {
  const r = wallRect(board, margin), wm = Math.round((r.x1 - r.x0) * r.unitCm) / 100, hm = Math.round((r.y1 - r.y0) * r.unitCm) / 100;
  const dims = wallSize(wm, hm), k = dims.pxPerCm * r.unitCm; // wall px per inch
  return { wm, hm, ...dims, rect: r, toWall: (x, y) => [(x - r.x0) * k, (r.y1 - y) * k] };
}

// ---------- sets and holds ----------
export const allSetIds = (board) => (board.sets || []).map((s) => s.id);

/** Radius in cm of a hold on this hole: Kilter Original screw-ons 3, bolt-ons 5, everything else 4. */
function holdRadiusCm(board, setNames) {
  if (board.boardType !== 'kilter' || !/original/i.test(board.product?.name || '')) return RADIUS_CM.other;
  const r = [...setNames].map((n) => (/screw/i.test(n) ? RADIUS_CM.screw : /bolt/i.test(n) ? RADIUS_CM.bolt : RADIUS_CM.other));
  return r.length ? Math.max(...r) : RADIUS_CM.other;
}

/**
 * Holds, LEDs and wall of a catalogue board for the chosen sets (default all). One hold per LED hole; its id is the smallest
 * placement id of the hole (independent of the chosen sets, so ids stay stable when sets change). A hole whose placements are all in
 * deselected sets (or that has none while the board has placements) is a ghost, as is a hole the person marked `missing` (no hold
 * mounted): no contact, but its LED is still known for alignment.
 */
export function boardState(board, { sets = null, missing = [], margin = MARGIN_CM } = {}) {
  const g = boardGeometry(board, margin), on = new Set(sets || allSetIds(board)), gone = new Set(missing), pc = g.pxPerCm, setName = new Map((board.sets || []).map((s) => [s.id, s.name]));
  const byHole = new Map(); // holeId -> [[placementId, setId]]
  for (const [pid, hole, set] of board.placements || []) { if (!byHole.has(hole)) byHole.set(hole, []); byHole.get(hole).push([pid, set]); }
  const havePlacements = byHole.size > 0, holds = [], leds = [], seen = new Set();
  for (const [pos, hole, x, y] of board.leds) {
    const [px, py] = g.toWall(x, y);
    leds.push({ pos, x: px, y: py, conf: 1 });
    if (seen.has(hole)) continue; // a second LED at the same hole: the first one is the hold's
    seen.add(hole);
    const pl = byHole.get(hole) || [], active = pl.filter(([, s]) => on.has(s));
    const ghost = gone.has(hole) || (havePlacements && !active.length), r = holdRadiusCm(board, new Set((active.length ? active : pl).map(([, s]) => setName.get(s) || ''))) * pc;
    const id = pl.length ? Math.min(...pl.map((p) => p[0])) : HOLE_ID_BASE + hole;
    holds.push({ id, cx: px, cy: py, poly: ellipsePolygon(px, py, r, r, 12), area: Math.PI * r * r, solidity: 1, diaCm: (2 * r) / pc, confidence: 1, source: 'catalog', led: pos, hole, ...(ghost ? { ghost: true } : {}) });
  }
  const ledCount = Math.max(...board.leds.map((l) => l[0])) + 1;
  return { wall: { wm: g.wm, hm: g.hm }, dims: { RW: g.RW, RH: g.RH, pxPerCm: pc }, holds, leds, ledCount, sets: [...on], activeHolds: holds.filter((h) => !h.ghost).length };
}

/** The catalogue board as a recognition candidate (identify.js): LED map in wall px with its own pxPerCm; `profile` = saved profile of the same layout. */
export function candidateOf(board, { margin = MARGIN_CM } = {}) {
  const st = boardState(board, { margin });
  return { key: board.key, name: boardTitle(board), leds: st.leds.map(({ pos, x, y }) => ({ pos, x, y })), pxPerCm: st.dims.pxPerCm, catalog: true };
}

/** Profile (what the app saves) for a catalogue board; `corners`/`snapshot` come later from the alignment. */
export function profileOf(board, { id, name, sets = null, missing = [] } = {}) {
  const st = boardState(board, { sets, missing });
  return {
    id, name: name || boardTitle(board), kilter: true, wall: st.wall, corners: null, fixedCamera: false,
    holds: st.holds, ignoredLeds: [], nextId: Math.max(...st.holds.map((h) => h.id).filter((i) => i < 1e9), 0) + 1, numbering: 'rows', numberStart: 1,
    ledCount: Math.max(1024, st.ledCount), leds: st.leds, routes: [], holdCount: st.activeHolds,
    catalog: { key: board.key, sets: st.sets, missing: [...missing] },
  };
}

/** Name of an automatically created profile: "Left · Homewall 10x12" (own board name or the Bluetooth name, then the size). */
export function profileName(board, { nick = '', bleName = '' } = {}) {
  const who = (nick || String(bleName).replace(/#.*$/, '').trim() || BRANDS[board.boardType] || '').trim();
  const what = `${productTitle(board).replace(/^(Kilter|Tension)\s+/i, '')} ${sizeShort(board)}`.trim();
  return who ? `${who} · ${what}` : what;
}
