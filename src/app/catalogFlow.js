// The board catalogue in the app: import / remove the pack, turn a catalogue board into a saved profile, sets and "missing" holds.
// Sub-controller like AlignFlow; the model is pure (board/catalog.js, tested), storage is store/catalog.js.
import { parsePack, summarizePack, candidateBoards, candidateOf, boardState, profileOf, profileName, boardTitle, productTitle, allSetIds, BRANDS } from '../board/catalog.js';
import * as packStore from '../store/catalog.js';
import * as profiles from '../store/profiles.js';

const MAX_FILE_BYTES = 40e6; // the real pack is ~0.5 MB: anything far bigger is not it

export class CatalogFlow {
  constructor(app) { this.app = app; this.pack = null; this._cands = new Map(); }

  _set(p) { const a = this.app; a.set({ pack: { ...a.s.pack, ...p } }); }
  get has() { return !!this.pack; }
  board(key) { return this.pack?.boards.find((b) => b.key === key) || null; }

  // ---------- the pack ----------
  /** At start: the stored pack, if any (a broken store is not an error for the person: the app works without). */
  async load() {
    try {
      const rec = await packStore.loadPack();
      if (rec) this._use(rec.pack, rec.importedAt);
    } catch (e) { this.app.log('catalog', { loadFailed: e.message }); }
    this._set({ ready: true });
  }
  _use(pack, importedAt) { this.pack = pack; this._cands.clear(); this._set({ summary: summarizePack(pack), importedAt, error: '', message: '' }); }

  /** Import a picked or dropped file. Never throws: the result is in state.pack (message / error) and a toast. */
  async importFile(file) {
    this._set({ busy: true, error: '', message: '' });
    try {
      if (!file) throw new Error('No file chosen.');
      if (file.size > MAX_FILE_BYTES) throw new Error('This file is far too big for board data. Choose the file "boulder-boards.bvboards.json".');
      const pack = parsePack(await file.text());
      await packStore.savePack(pack); // replaces an earlier import
      this._use(pack, Date.now());
      const message = `Imported ${this.app.s.pack.summary.line}`;
      this._set({ message, busy: false }); this.app.toast(message, 'ok'); this.app.log('catalog', { imported: pack.boards.length, name: file.name });
      return true;
    } catch (e) {
      this._set({ busy: false, error: e.message }); this.app.toast(e.message, 'error'); this.app.log('catalog', { importFailed: e.message });
      return false;
    }
  }
  async remove() {
    try { await packStore.clearPack(); } catch (e) { this.app.log('catalog', { removeFailed: e.message }); }
    this.pack = null; this._cands.clear(); this._set({ summary: null, importedAt: 0, message: 'Board data removed.', error: '' });
  }

  // ---------- recognition candidates and manual choice ----------
  /** Catalogue boards that may be the connected board (brand from its Bluetooth name restricts, kit name orders). */
  candidates(bleName) {
    if (!this.pack) return [];
    return candidateBoards(this.pack, bleName).map((b) => { let c = this._cands.get(b.key); if (!c) this._cands.set(b.key, (c = candidateOf(b))); return c; });
  }
  /** Products with their sizes for the manual choice: [{id, brand, name, boards: [{key, title, size, leds}]}], the connected board's brand first. */
  products(bleName = '') {
    if (!this.pack) return [];
    const order = new Map(candidateBoards(this.pack, bleName).map((b, i) => [b.key, i])), by = new Map();
    for (const b of this.pack.boards) {
      const id = `${b.boardType}|${b.product?.name}`;
      if (!by.has(id)) by.set(id, { id, brand: BRANDS[b.boardType] || b.boardType, name: productTitle(b), rank: Infinity, boards: [] });
      const g = by.get(id); g.rank = Math.min(g.rank, order.get(b.key) ?? 1e6);
      g.boards.push({ key: b.key, title: boardTitle(b), layout: b.layout?.name || '', leds: b.leds.length });
    }
    return [...by.values()].sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  }

  // ---------- a board becomes the loaded profile ----------
  /** For the store: what the person sees and edits about the catalogue board of the loaded profile (null when it is no catalogue profile). */
  describe(meta) {
    if (!meta?.key) return null;
    const b = this.board(meta.key), on = new Set(meta.sets || []);
    return { key: meta.key, title: b ? boardTitle(b) : meta.key, ledCount: b ? b.leds.length : 0, sets: [...on], missing: [...(meta.missing || [])], setList: (b?.sets || []).map((s) => ({ id: s.id, name: s.name, on: on.has(s.id) })), known: !!b };
  }

  /**
   * Make the catalogue board the loaded profile. `profiles` = saved profiles of the same layout (best first): the remembered one, else
   * the best, keeps its id and name, so the person's own naming survives; otherwise a new profile "Left · Homewall 10x12" is made.
   * The camera orientation and corners of the moment are kept (the alignment runs next). Returns the profile id.
   */
  async enter(key, { profiles: same = [] } = {}) {
    const a = this.app, board = this.board(key);
    if (!board) throw new Error('This board is not in the board data.');
    const rem = a.align.rememberedProfile(), pick = same.find((p) => p.id === rem) || same[0];
    const old = pick ? await profiles.loadProfile(pick.id) : null, keep = old?.catalog?.key === key ? old.catalog : null;
    const sets = keep?.sets || allSetIds(board), missing = keep?.missing || [];
    const name = old?.name || profileName(board, { nick: a.s.board.nick, bleName: a.s.board.name });
    const blank = !old && !a.holds.length && !a.s.board.leds.length && !a.s.catalogBoard; // the empty "My wall" a fresh install starts with: use it instead of leaving it behind
    const p = { ...profileOf(board, { id: old?.id || (blank && a.s.profileId) || profiles.newId(), name, sets, missing }), camRotation: a.s.cam.rotation, camMirror: a.s.cam.mirror, corners: a.s.corners };
    await profiles.saveProfile(p);
    await a._applyProfile(p);
    a.set({ profiles: await profiles.listProfiles() }); localStorage.setItem('bv.lastProfile', p.id);
    a.log('catalog', { entered: key, profile: name, reused: !!old, holds: p.holdCount, leds: p.leds.length });
    return p.id;
  }

  // ---------- sets and missing holds ----------
  _apply(sets, missing) {
    const a = this.app, cur = a.s.catalogBoard, board = cur && this.board(cur.key);
    if (!board) return;
    const ghost = new Map(boardState(board, { sets, missing }).holds.map((h) => [h.hole, !!h.ghost]));
    for (const h of a.holds) if (h.source === 'catalog') h.ghost = ghost.get(h.hole) ?? h.ghost;
    a.set({ catalogBoard: this.describe({ key: cur.key, sets, missing }) });
    a._renumber(); a.commit();
  }
  /** Turn a set on or off (at least one stays on). */
  toggleSet(id) {
    const cur = this.app.s.catalogBoard; if (!cur) return;
    const sets = cur.sets.includes(id) ? cur.sets.filter((s) => s !== id) : [...cur.sets, id];
    if (sets.length) this._apply(sets, cur.missing);
  }
  /** The hold is not mounted (or mounted again): it no longer counts for contact. */
  setMissing(holdId, missing) {
    const a = this.app, cur = a.s.catalogBoard, h = a.holds.find((x) => x.id === holdId);
    if (!cur || !h || h.source !== 'catalog') return false;
    const set = new Set(cur.missing); if (missing) set.add(h.hole); else set.delete(h.hole);
    this._apply(cur.sets, [...set]);
    return true;
  }
  toggleMissing(holdId) {
    const h = this.app.holds.find((x) => x.id === holdId), cur = this.app.s.catalogBoard;
    return h && cur ? this.setMissing(holdId, !cur.missing.includes(h.hole)) : false;
  }
}
