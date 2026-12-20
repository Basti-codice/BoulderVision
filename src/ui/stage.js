// The centre stage: camera view or straightened wall, overlays, and all pointer interaction.
import { isLiveMode } from '../app/modes.js';
import { Warper } from '../core/warp.js';
import { applyH, invert3, pointInPolygon } from '../core/geometry.js';
import { SKELETON } from '../pose/pose.js';
import { DEFAULT_MIN_CONFIDENCE } from '../cv/holds.js';

import { ROLES } from '../outputs/lightshow.js';
const ROLE_CSS = Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [k, v.css]));
export const LIMB_COL = { LH: '#38bdf8', RH: '#f472b6', LF: '#34d399', RF: '#fbbf24' };
const CORNER_NAMES = ['TL', 'TR', 'BR', 'BL'];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export class Stage {
  constructor(el, app, store) {
    this.el = el; this.app = app; this.store = store;
    const mk = (cls) => { const c = document.createElement('canvas'); c.className = cls; el.appendChild(c); return c; };
    this.raw = mk('cv raw'); this.gl = mk('cv gl'); this.ov = mk('cv ov');
    this.pip = document.createElement('div'); this.pip.className = 'pip';
    this.pipCanvas = document.createElement('canvas'); this.pip.appendChild(this.pipCanvas);
    this.pipGrid = document.createElement('div'); this.pipGrid.className = 'pipgrid'; this.pip.appendChild(this.pipGrid);
    el.appendChild(this.pip);
    this.rctx = this.raw.getContext('2d'); this.octx = this.ov.getContext('2d');
    try { this.warper = new Warper(this.gl); } catch { this.warper = { ok: false }; }
    try { this.pipWarper = new Warper(this.pipCanvas); } catch { this.pipWarper = { ok: false }; }
    this.views = { raw: { k: 1, tx: 0, ty: 0, user: false, key: '' }, wall: { k: 1, tx: 0, ty: 0, user: false, key: '' } };
    this.w = 0; this.h = 0; this.dpr = 1;
    this.drag = null; this.hover = null; this.selCorner = null; this.rect = null; this.space = false; this.mouse = null; this.running = true;
    this.touches = new Map(); this.pinch = null; this.loupe = null; this._press = null; // touch: fingers down, two-finger zoom, magnifier, long-press timer
    this._bind();
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(el);
    this.resize();
    const loop = () => { if (!this.running) return; this.draw(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }
  destroy() { this.running = false; this.ro.disconnect(); this._unbind?.(); this.el.innerHTML = ''; }

  resize() {
    const r = this.el.getBoundingClientRect();
    this.w = Math.max(10, r.width); this.h = Math.max(10, r.height); this.dpr = Math.min(2, window.devicePixelRatio || 1);
    for (const c of [this.raw, this.gl, this.ov]) { c.style.width = this.w + 'px'; c.style.height = this.h + 'px'; }
    this.raw.width = this.ov.width = Math.round(this.w * this.dpr); this.raw.height = this.ov.height = Math.round(this.h * this.dpr);
    this.views.raw.user = this.views.wall.user = false;
  }

  // ---------- mode & view ----------
  mode(s) {
    const app = this.app;
    const rawStep = s.mode === 'setup' && (s.step === 'camera' || s.step === 'align');
    if (app.source.active && (rawStep || !app.Himg2wall)) return 'raw';
    if (app.source.active) return 'wall';
    if (app.snapshotValid && s.step !== 'camera') return 'wall';
    return 'none';
  }
  content(mode) {
    if (mode === 'raw') return { W: this.app.source.width || 1280, H: this.app.source.height || 720 };
    const { RW, RH } = this.app.wallDims; return { W: RW, H: RH };
  }
  /** Size of the straightened preview shown in the align step. */
  pipSize() {
    const { RW, RH } = this.app.wallDims, pw = Math.min(280, this.w * 0.3, (this.h * 0.34 * RW) / RH), ph = pw * (RH / RW);
    return { pw, ph };
  }
  view(mode) {
    const s = this.store.get(), v = this.views[mode], { W, H } = this.content(mode);
    // in the align step the preview gets its own strip below the camera image instead of covering corner handles
    const reserve = mode === 'raw' && s.step === 'align' && s.mode === 'setup' && this.app.Himg2wall ? this.pipSize().ph + 26 : 0;
    const key = `${W}x${H}x${this.w}x${this.h}x${reserve}`;
    if (!v.user || v.key !== key) {
      const pad = mode === 'raw' ? 0.97 : 0.95, availH = this.h - reserve, k = Math.min(this.w / W, availH / H) * pad;
      v.k = k; v.tx = (this.w - W * k) / 2; v.ty = (availH - H * k) / 2; v.key = key; v.user = false; v.fit = k;
    }
    return v;
  }
  fit() { this.views.raw.user = this.views.wall.user = false; }
  toContent(v, x, y) { return [(x - v.tx) / v.k, (y - v.ty) / v.k]; }
  toScreen(v, x, y) { return [x * v.k + v.tx, y * v.k + v.ty]; }
  /** Where a corner handle is drawn and grabbed: the true spot, or the nearest point inside the canvas when the corner lies outside the picture (catalogue boards). */
  handleAt(v, x, y) { const [sx, sy] = this.toScreen(v, x, y), m = 14; return [clamp(sx, m, this.w - m), clamp(sy, m, this.h - m), sx < m || sx > this.w - m || sy < m || sy > this.h - m]; }
  pos(e) { const r = this.el.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  /**
   * Wall mode (live / games): no camera picture and no overlays, only a few status lines on black. The wall itself shows
   * everything; skipping the WebGL warp and the overlays leaves the GPU to the pose model and saves battery on OLED.
   * Redrawn only when the text changes.
   */
  drawWallScreen(ctx, s) {
    const l = s.live, g = s.game;
    const lines = [
      'Wall mode',
      l.person ? `Climber tracked · ${l.fps} fps` : `Looking for the climber · ${l.fps} fps`,
      `${l.activeVariant || 'pose'} model · ${s.board.state === 'connected' ? 'board connected' : 'no board'}`,
      g.active && g.state ? `${g.current} · score ${g.state.score ?? 0}${g.state.lives != null ? ` · lives ${g.state.lives}` : ''}` : '',
      s.health.throttled ? 'Phone is hot and slows down: give it air or a break' : '',
      s.health.battery != null && s.health.battery <= 20 && !s.health.charging ? `Battery ${s.health.battery} %: connect a power bank` : '',
    ].filter(Boolean);
    const key = `${this.w}x${this.h}|${lines.join('|')}`;
    if (key === this._wallText) return;
    this._wallText = key;
    this.raw.style.display = 'none'; this.gl.style.display = 'none'; this.pip.style.display = 'none'; this.el.dataset.mode = 'wallscreen';
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, this.w, this.h);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const big = Math.max(18, Math.min(34, this.w / 14)), y0 = this.h / 2 - (lines.length - 1) * big * 0.75;
    lines.forEach((t, i) => { ctx.fillStyle = i ? '#8b96a5' : '#e6edf3'; ctx.font = `${i ? 400 : 600} ${i ? Math.round(big * 0.6) : big}px system-ui, sans-serif`; ctx.fillText(t, this.w / 2, y0 + i * big * 1.5); });
    ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
  }

  // ---------- drawing ----------
  draw() {
    const s = this.store.get(), app = this.app, ctx = this.octx;
    if (isLiveMode(s) && s.live.running && s.live.screen === 'wall') { this.drawWallScreen(ctx, s); return; }
    this._wallText = null;
    const mode = this.mode(s);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); ctx.clearRect(0, 0, this.w, this.h);
    const useSnap = mode === 'wall' && s.mode === 'setup' && s.step === 'holds' && app.snapshotValid;
    const showRaw = mode === 'raw', showGL = mode === 'wall' && !useSnap && app.source.active && this.warper.ok && !!app.Himg2wall;
    this.raw.style.display = showRaw ? 'block' : 'none'; this.gl.style.display = showGL ? 'block' : 'none';
    this.el.dataset.mode = mode;
    if (mode === 'none') { this.pip.style.display = 'none'; return; }
    const v = this.view(mode);
    if (showRaw) { this.rctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); this.rctx.clearRect(0, 0, this.w, this.h); const { W, H } = this.content('raw'); this.rctx.drawImage(app.source.canvas, v.tx, v.ty, W * v.k, H * v.k); }
    if (showGL) {
      const wall = app.wallDims, d = this.dpr;
      this.warper.render(app.source.canvas, app.source.width, app.source.height, app.Himg2wall, wall, { k: v.k * d, tx: v.tx * d, ty: v.ty * d }, Math.round(this.w * d), Math.round(this.h * d));
    }
    if (mode === 'wall') {
      const { RW, RH } = app.wallDims;
      if (useSnap) ctx.drawImage(app.snapshotBitmap, v.tx, v.ty, RW * v.k, RH * v.k);
      else if (!showGL) { ctx.fillStyle = '#0b0d10'; ctx.fillRect(v.tx, v.ty, RW * v.k, RH * v.k); }
      ctx.strokeStyle = 'rgba(255,255,255,.14)'; ctx.lineWidth = 1; ctx.strokeRect(v.tx + 0.5, v.ty + 0.5, RW * v.k, RH * v.k);
      this.drawWallOverlay(ctx, v, s);
    } else this.drawRawOverlay(ctx, v, s);
    this.drawPip(s, mode);
    if (this.loupe) this.drawLoupe(ctx, v, s, mode, useSnap);
  }

  /**
   * Magnifier above the finger (touch only): a fingertip covers a whole hold on a phone. Shows the picture under the
   * finger enlarged, with hold outlines (wall) or the quad (align), and a cross at the exact point.
   */
  drawLoupe(ctx, v, s, mode, useSnap) {
    const app = this.app, { p } = this.loupe, R = 62, zk = Math.max(v.k * 2.5, v.fit * 4);
    const src = mode === 'raw' ? app.source.canvas : useSnap ? app.snapshotBitmap : null;
    if (!src) return;
    const [cx, cy] = this.toContent(v, p.x, p.y);
    const lx = clamp(p.x, R + 4, this.w - R - 4), ly = p.y - R - 46 > R ? p.y - R - 46 : p.y + R + 46;
    const L = (x, y) => [lx + (x - cx) * zk, ly + (y - cy) * zk];
    ctx.save();
    ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.clip();
    ctx.fillStyle = '#0b0d10'; ctx.fillRect(lx - R, ly - R, 2 * R, 2 * R);
    ctx.drawImage(src, cx - R / zk, cy - R / zk, (2 * R) / zk, (2 * R) / zk, lx - R, ly - R, 2 * R, 2 * R);
    ctx.lineWidth = 2;
    if (mode === 'wall') {
      const reach = (R / zk) * 1.5;
      for (const h of app.holds) {
        if (Math.abs(h.cx - cx) > reach + 40 || Math.abs(h.cy - cy) > reach + 40) continue;
        ctx.strokeStyle = h.ghost ? 'rgba(255,176,32,.9)' : h.id === s.selected ? '#ffb020' : 'rgba(53,208,127,.95)';
        ctx.beginPath(); h.poly.forEach(([x, y], i) => { const [a, b] = L(x, y); i ? ctx.lineTo(a, b) : ctx.moveTo(a, b); }); ctx.closePath(); ctx.stroke();
      }
    } else if (s.corners) {
      ctx.strokeStyle = 'rgba(53,208,127,.95)'; ctx.beginPath(); s.corners.forEach(([x, y], i) => { const [a, b] = L(x, y); i ? ctx.lineTo(a, b) : ctx.moveTo(a, b); }); ctx.closePath(); ctx.stroke();
    }
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(lx - 10, ly); ctx.lineTo(lx + 10, ly); ctx.moveTo(lx, ly - 10); ctx.lineTo(lx, ly + 10); ctx.stroke();
    ctx.restore();
    ctx.strokeStyle = 'rgba(255,255,255,.8)'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.stroke();
  }

  drawPip(s, mode) {
    const app = this.app, show = mode === 'raw' && s.step === 'align' && app.Himg2wall && app.source.active && this.pipWarper.ok;
    this.pip.style.display = show ? 'block' : 'none';
    if (!show) return;
    const { RW, RH } = app.wallDims, { pw, ph } = this.pipSize(), d = this.dpr;
    this.pip.style.width = pw + 'px'; this.pip.style.height = ph + 'px';
    this.pip.style.left = 'auto'; this.pip.style.top = 'auto'; this.pip.style.right = '14px'; this.pip.style.bottom = '10px';
    this.pipGrid.style.display = s.ui.grid ? 'block' : 'none';
    this.pipWarper.render(app.source.canvas, app.source.width, app.source.height, app.Himg2wall, app.wallDims, { k: (pw * d) / RW, tx: 0, ty: 0 }, Math.round(pw * d), Math.round(ph * d));
    this.pipCanvas.style.width = pw + 'px'; this.pipCanvas.style.height = ph + 'px';
  }

  drawRawOverlay(ctx, v, s) {
    const app = this.app, c = s.corners;
    if (s.step !== 'align' || !c) return;
    const P = c.map(([x, y]) => this.toScreen(v, x, y));
    // perspective-correct grid inside the quad
    const H = app.Himg2wall, { RW, RH } = app.wallDims;
    ctx.save();
    if (H && s.ui.grid) {
      const Hi = invert3(H);
      ctx.strokeStyle = 'rgba(56,189,248,.35)'; ctx.lineWidth = 1; ctx.beginPath();
      for (let i = 1; i < 10; i++) {
        const a = applyH(Hi, (RW * i) / 10, 0), b = applyH(Hi, (RW * i) / 10, RH), c2 = applyH(Hi, 0, (RH * i) / 10), d = applyH(Hi, RW, (RH * i) / 10);
        let p = this.toScreen(v, ...a); ctx.moveTo(...p); p = this.toScreen(v, ...b); ctx.lineTo(...p);
        p = this.toScreen(v, ...c2); ctx.moveTo(...p); p = this.toScreen(v, ...d); ctx.lineTo(...p);
      }
      ctx.stroke();
    }
    ctx.beginPath(); P.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath();
    ctx.fillStyle = 'rgba(56,189,248,.07)'; ctx.fill(); ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2; ctx.stroke();
    c.forEach((q, i) => {
      const [x, y, out] = this.handleAt(v, q[0], q[1]), sel = (s.ui.corner ?? this.selCorner) === i;
      ctx.beginPath(); ctx.arc(x, y, sel ? 10 : 8, 0, 7); if (out) ctx.setLineDash([3, 3]); // dashed: this corner is outside the picture, the handle sits at the edge ctx.fillStyle = sel ? '#ffb020' : '#0d1013'; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = sel ? '#fff' : '#38bdf8'; ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#e8edf2'; ctx.font = '600 11px system-ui'; ctx.fillText(CORNER_NAMES[i], x + (i % 3 === 0 ? -26 : 14), y + (i < 2 ? -12 : 20));
    });
    ctx.restore();
    // loupe while a corner is dragged or was just nudged with the arrow pad
    const nudged = s.ui.corner != null && s.ui.nudgeAt && performance.now() - s.ui.nudgeAt < 1500;
    if (this.drag?.type === 'corner' || nudged) {
      const ci = this.drag?.type === 'corner' ? this.drag.i : s.ui.corner, Z = nudged && this.drag?.type !== 'corner' ? 8 : 5;
      const [ix, iy] = c[ci], [sx, sy] = P[ci], R = 70;
      const lx = clamp(sx + (sx > this.w - 200 ? -R - 40 : R + 40), R + 6, this.w - R - 6), ly = clamp(sy - (sy < 160 ? -R - 40 : R + 40), R + 6, this.h - R - 6);
      ctx.save(); ctx.beginPath(); ctx.arc(lx, ly, R, 0, 7); ctx.clip(); ctx.imageSmoothingEnabled = false;
      ctx.drawImage(app.source.canvas, ix - R / Z, iy - R / Z, (2 * R) / Z, (2 * R) / Z, lx - R, ly - R, 2 * R, 2 * R);
      ctx.strokeStyle = '#ffb020'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(lx - R, ly); ctx.lineTo(lx + R, ly); ctx.moveTo(lx, ly - R); ctx.lineTo(lx, ly + R); ctx.stroke(); ctx.restore();
      ctx.beginPath(); ctx.arc(lx, ly, R, 0, 7); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
    }
  }

  contactMap(s) {
    const map = new Map();
    const add = (limb, id) => { if (id == null) return; (map.get(id) || map.set(id, []).get(id)).push(limb); };
    if (isLiveMode(s) && s.live.running && this.app.liveDraw) for (const [l, id] of Object.entries(this.app.liveDraw.contacts)) add(l, id);
    else if (isLiveMode(s) && s.session.replayT != null) for (const [l, e] of Object.entries(this.app.replayContacts() || {})) add(l, e?.holdId);
    return map;
  }

  drawWallOverlay(ctx, v, s) {
    const app = this.app, holds = app.holds, live = isLiveMode(s), contacts = this.contactMap(s), tool = s.tool;
    const editing = s.mode === 'setup' && s.step === 'holds';
    for (const h of holds) {
      const hit = contacts.get(h.id), sel = editing && s.selected === h.id, hov = editing && this.hover === h.id && !this.drag;
      ctx.beginPath(); h.poly.forEach(([x, y], i) => { const p = this.toScreen(v, x, y); i ? ctx.lineTo(...p) : ctx.moveTo(...p); }); ctx.closePath();
      ctx.save();
      if (h.ghost) { ctx.setLineDash([4, 3]); ctx.strokeStyle = 'rgba(255,255,255,.5)'; ctx.lineWidth = 1.2; ctx.stroke(); }
      else if (hit) { const col = LIMB_COL[hit[0]]; ctx.shadowColor = col; ctx.shadowBlur = 16; ctx.fillStyle = col + 'aa'; ctx.fill(); ctx.shadowBlur = 0; ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.stroke(); }
      else if (sel) { ctx.fillStyle = 'rgba(255,176,32,.2)'; ctx.fill(); ctx.strokeStyle = '#ffb020'; ctx.lineWidth = 2.2; ctx.stroke(); }
      else {
        const manual = h.source === 'manual', unsure = h.source === 'auto' && h.confidence != null && h.confidence < DEFAULT_MIN_CONFIDENCE;
        ctx.fillStyle = hov ? 'rgba(255,255,255,.22)' : manual ? 'rgba(163,230,53,.12)' : unsure ? 'rgba(255,176,32,.12)' : 'rgba(56,189,248,.10)'; if (!live) ctx.fill();
        ctx.strokeStyle = hov ? '#fff' : live ? 'rgba(56,189,248,.5)' : manual ? 'rgba(163,230,53,.95)' : unsure ? 'rgba(255,176,32,.95)' : 'rgba(56,189,248,.95)'; ctx.lineWidth = live ? 1.1 : 1.4; ctx.stroke();
      }
      ctx.restore();
      if (s.ui.labels && h.label != null && !h.ghost) {
        const dia = Math.sqrt(h.area) * v.k;
        if (dia >= 11 || hit) {
          const [cx, cy] = this.toScreen(v, h.cx, h.cy), fs = clamp(dia * 0.42, 8, 15);
          ctx.font = `700 ${fs}px ui-monospace, SFMono-Regular, Menlo, monospace`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.75)'; ctx.strokeText(String(h.label), cx, cy); ctx.fillStyle = '#fff'; ctx.fillText(String(h.label), cx, cy);
        }
      }
      if (hit && hit.length) { const [cx, cy] = this.toScreen(v, h.cx, h.cy - Math.sqrt(h.area) * 0.8); ctx.font = '700 11px system-ui'; ctx.textAlign = 'center'; ctx.fillStyle = LIMB_COL[hit[0]]; ctx.strokeStyle = 'rgba(0,0,0,.8)'; ctx.lineWidth = 3; const t = hit.join('+'); ctx.strokeText(t, cx, cy); ctx.fillText(t, cx, cy); }
    }
    // game: obstacle areas and the LEDs the wall shows (status strips, effects, areas without a hold)
    if (app.showZones?.length) {
      ctx.save();
      for (const z of app.showZones) { const [x0, y0] = this.toScreen(v, z.x0, z.y0), [x1, y1] = this.toScreen(v, z.x1, z.y1); ctx.fillStyle = `rgba(${z.color.r},${z.color.g},${z.color.b},.22)`; ctx.fillRect(x0, y0, x1 - x0, y1 - y0); ctx.strokeStyle = `rgba(${z.color.r},${z.color.g},${z.color.b},.7)`; ctx.lineWidth = 1.5; ctx.strokeRect(x0, y0, x1 - x0, y1 - y0); }
      ctx.restore();
    }
    if (app.showMarks?.length) {
      ctx.save();
      for (const m of app.showMarks) { const [x, y] = this.toScreen(v, m.x, m.y), r = m.r * v.k; ctx.beginPath(); ctx.arc(x, y, Math.max(8, r), 0, 7); ctx.fillStyle = `rgba(${m.color.r},${m.color.g},${m.color.b},.28)`; ctx.fill(); ctx.strokeStyle = `rgb(${m.color.r},${m.color.g},${m.color.b})`; ctx.lineWidth = 2; ctx.stroke(); }
      ctx.restore();
    }
    if (app.showLeds?.length) {
      ctx.save();
      for (const l of app.showLeds) { const [x, y] = this.toScreen(v, l.x, l.y); ctx.beginPath(); ctx.arc(x, y, 5, 0, 7); ctx.fillStyle = `rgb(${l.r},${l.g},${l.b})`; ctx.shadowColor = ctx.fillStyle; ctx.shadowBlur = 8; ctx.fill(); }
      ctx.restore();
    }
    // light show preview (what the board is showing) and route roles
    const lit = app.showLit, route = s.mode === 'setup' && s.step === 'board' ? app.activeRoute : null;
    if (lit?.size || route) {
      for (const h of holds) {
        if (h.ghost) continue;
        const col = lit?.get(h.id), role = route && h.led != null ? route.roles[h.led] : null;
        if (!col && !role) continue;
        const css = col ? `rgb(${col.r},${col.g},${col.b})` : ROLE_CSS[role];
        ctx.save(); ctx.beginPath(); h.poly.forEach(([x, y], i) => { const p = this.toScreen(v, x, y); i ? ctx.lineTo(...p) : ctx.moveTo(...p); }); ctx.closePath();
        ctx.shadowColor = css; ctx.shadowBlur = col ? 22 : 14; ctx.fillStyle = css; ctx.globalAlpha = col ? 0.85 : 0.55; ctx.fill(); ctx.globalAlpha = 1; ctx.lineWidth = 3; ctx.strokeStyle = css; ctx.stroke(); ctx.restore();
        if (role) { const [cx, cy] = this.toScreen(v, h.cx, h.cy - Math.sqrt(h.area) * 0.85); ctx.font = '800 10px system-ui'; ctx.textAlign = 'center'; ctx.fillStyle = css; ctx.strokeStyle = 'rgba(0,0,0,.85)'; ctx.lineWidth = 3; const t = role.toUpperCase(); ctx.strokeText(t, cx, cy); ctx.fillText(t, cx, cy); }
      }
    }
    // LED dots in the board step
    if (s.mode === 'setup' && s.step === 'board') {
      for (const l of s.board.leds) { const [x, y] = this.toScreen(v, l.x, l.y); ctx.beginPath(); ctx.arc(x, y, 2.6, 0, 7); ctx.fillStyle = l.conf < 0.35 ? '#ffb020' : '#35d07f'; ctx.fill(); }
      const t = s.board.testing && holds.find((h) => h.id === s.board.testing);
      if (t) { const [x, y] = this.toScreen(v, t.cx, t.cy); ctx.beginPath(); ctx.arc(x, y, 16, 0, 7); ctx.strokeStyle = '#35d07f'; ctx.lineWidth = 3; ctx.stroke(); }
    }
    // selected hold handles
    if (editing && s.selected != null) {
      const h = holds.find((x) => x.id === s.selected);
      if (h) { for (const [x, y] of h.poly) { const [sx, sy] = this.toScreen(v, x, y); ctx.fillStyle = '#fff'; ctx.strokeStyle = '#ffb020'; ctx.lineWidth = 2; ctx.fillRect(sx - 4, sy - 4, 8, 8); ctx.strokeRect(sx - 4, sy - 4, 8, 8); } }
    }
    // region rectangle
    if (this.rect) {
      const { a, b } = this.rect, x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.abs(a.x - b.x), hh = Math.abs(a.y - b.y);
      ctx.save(); ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5; ctx.strokeStyle = tool === 'remove' ? '#ff4757' : '#35d07f'; ctx.fillStyle = tool === 'remove' ? 'rgba(255,71,87,.12)' : 'rgba(53,208,127,.12)'; ctx.fillRect(x, y, w, hh); ctx.strokeRect(x, y, w, hh); ctx.restore();
    }
    // skeleton + limb points
    const ld = app.liveDraw;
    if (live && s.live.running && ld?.skeleton) {
      const P = ld.skeleton.map((p) => (p.v > 0.25 ? this.toScreen(v, p.x, p.y) : null));
      ctx.lineCap = 'round'; ctx.lineWidth = 3;
      for (const [a, b] of SKELETON) {
        if (!P[a] || !P[b]) continue;
        ctx.strokeStyle = a === 11 && b === 12 || a === 23 && b === 24 || (a === 11 && b === 23) || (a === 12 && b === 24) ? 'rgba(255,255,255,.55)' : (a % 2 ? 'rgba(56,189,248,.85)' : 'rgba(244,114,182,.85)');
        ctx.beginPath(); ctx.moveTo(...P[a]); ctx.lineTo(...P[b]); ctx.stroke();
      }
      for (const [limb, pts] of Object.entries(ld.limbs)) {
        if (!pts) continue;
        const [x, y] = this.toScreen(v, pts[0].x, pts[0].y);
        ctx.beginPath(); ctx.arc(x, y, 7, 0, 7); ctx.fillStyle = LIMB_COL[limb]; ctx.fill(); ctx.strokeStyle = '#0d1013'; ctx.lineWidth = 2; ctx.stroke();
      }
    }
  }

  // ---------- interaction ----------
  _bind() {
    const el = this.el;
    const down = (e) => this.onDown(e), move = (e) => this.onMove(e), up = (e) => this.onUp(e), wheel = (e) => this.onWheel(e);
    const key = (e) => this.onKey(e), keyup = (e) => { if (e.key === ' ') this.space = false; };
    const ctxm = (e) => e.preventDefault();
    el.addEventListener('pointerdown', down); el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    el.addEventListener('wheel', wheel, { passive: false }); el.addEventListener('contextmenu', ctxm); el.addEventListener('dblclick', () => this.fit());
    window.addEventListener('keydown', key); window.addEventListener('keyup', keyup);
    this._unbind = () => { window.removeEventListener('keydown', key); window.removeEventListener('keyup', keyup); };
  }
  onWheel(e) {
    const mode = this.mode(this.store.get()); if (mode === 'none') return;
    e.preventDefault();
    const v = this.view(mode), p = this.pos(e), [cx, cy] = this.toContent(v, p.x, p.y);
    const k = clamp(v.k * Math.exp(-e.deltaY * 0.0015), v.fit * 0.6, v.fit * 14);
    v.k = k; v.tx = p.x - cx * k; v.ty = p.y - cy * k; v.user = true;
  }
  onKey(e) {
    const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
    const s = this.store.get(), app = this.app;
    if (e.key === ' ') { this.space = true; e.preventDefault(); }
    if (s.mode !== 'setup') return;
    if (s.step === 'align' && (s.ui.corner ?? this.selCorner) != null && s.corners && e.key.startsWith('Arrow')) {
      e.preventDefault(); const d = e.shiftKey ? 5 : 1, dx = e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0, dy = e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0;
      app.nudgeCorner(dx, dy); return;
    }
    if (s.step !== 'holds') return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && s.selected != null) { app.removeIds([s.selected]); e.preventDefault(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.shiftKey ? app.redo() : app.undo(); e.preventDefault(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { app.redo(); e.preventDefault(); }
    else if (e.key === 'Escape') app.select(null);
    else if (!e.ctrlKey && !e.metaKey) { if (e.key === 'v') app.setTool('select'); if (e.key === 'a') app.setTool('add'); if (e.key === 'x') app.setTool('remove'); }
  }

  /** Hold under a finger: exact hit first, else the nearest hold within tolPx on screen (fingers are imprecise). */
  _hitNear(v, p, tolPx) {
    const app = this.app, [wx, wy] = this.toContent(v, p.x, p.y), exact = app.hitTest(wx, wy);
    if (exact || !tolPx) return exact;
    let best = null, bd = tolPx;
    for (const h of app.holds) { const d = (Math.hypot(h.cx - wx, h.cy - wy) - Math.sqrt((h.area || 0) / Math.PI)) * v.k; if (d < bd) { bd = d; best = h; } }
    return best;
  }
  _buzz(ms = 12) { try { navigator.vibrate?.(ms); } catch { /* not supported */ } }
  /** End whatever one finger was doing (a second finger starts a zoom). Edits that already moved something are kept. */
  _cancelDrag() {
    const d = this.drag, app = this.app;
    clearTimeout(this._press); this._press = null;
    if (d && (d.type === 'vertex' || d.type === 'move') && d.moved) app.endEdit();
    if (d && d.type === 'corner' && d.moved) app.saveSoon();
    this.drag = null; this.rect = null; this.loupe = null;
  }

  onDown(e) {
    const s = this.store.get(), app = this.app, mode = this.mode(s); if (mode === 'none') return;
    try { this.el.setPointerCapture?.(e.pointerId); } catch { /* synthetic or already released pointer */ }
    const p = this.pos(e), v = this.view(mode);
    this.mouse = p;
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, p);
      if (this.touches.size === 2) {
        this._cancelDrag();
        const [a, b] = [...this.touches.values()], c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        this.pinch = { mode, d0: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)), k0: v.k, cc: this.toContent(v, c.x, c.y) };
        return;
      }
      if (this.touches.size > 2 || this.pinch) return;
      if (this._touchDown(s, mode, v, p)) return;
    }
    const pan = e.button === 1 || e.button === 2 || this.space;
    if (pan) { this.drag = { type: 'pan', last: p, mode }; return; }
    if (mode === 'raw' && s.step === 'align' && s.corners) {
      let best = -1, bd = 18;
      s.corners.forEach(([x, y], i) => { const [sx, sy] = this.handleAt(v, x, y), d = Math.hypot(sx - p.x, sy - p.y); if (d < bd) { bd = d; best = i; } });
      if (best >= 0) { this.selCorner = best; app.selectCorner(best); this.drag = { type: 'corner', i: best }; return; }
      this.drag = { type: 'pan', last: p, mode }; return;
    }
    if (mode !== 'wall') return;
    const [wx, wy] = this.toContent(v, p.x, p.y);
    if (s.mode === 'setup' && s.step === 'holds') {
      if (s.tool === 'select') {
        const sel = s.selected != null ? app.holds.find((h) => h.id === s.selected) : null;
        if (sel) {
          for (let i = 0; i < sel.poly.length; i++) { const [sx, sy] = this.toScreen(v, ...sel.poly[i]); if (Math.hypot(sx - p.x, sy - p.y) < 10) { this.drag = { type: 'vertex', id: sel.id, i, moved: false }; return; } }
        }
        const hit = app.hitTest(wx, wy);
        if (hit?.source === 'catalog') { app.tapHold(hit.id); this.drag = { type: 'pan', last: p, mode }; }
        else if (hit) { app.select(hit.id); this.drag = { type: 'move', id: hit.id, last: [wx, wy], moved: false }; }
        else { app.select(null); this.drag = { type: 'pan', last: p, mode }; }
      } else { this.drag = { type: 'region', a: p, tool: s.tool }; this.rect = { a: p, b: p }; }
    } else if (s.mode === 'setup' && s.step === 'board') {
      const hit = app.hitTest(wx, wy);
      if (hit) { app.select(hit.id); if (s.kilterTab === 'route') app.toggleRouteHold(hit.id); else if (s.kilterTab === 'test') app.testHold(hit.id); }
    }
  }
  /**
   * One finger down. Fingers cover what they touch and a drag is ambiguous, so on touch: a tap acts (select / add / remove,
   * with a tolerance around holds), a drag pans the view (or moves the already selected hold, or a corner), a long press
   * starts an area selection (add / remove tools). The magnifier shows while a finger rests. Returns true when handled.
   */
  _touchDown(s, mode, v, p) {
    const app = this.app;
    if (mode === 'raw' && s.mode === 'setup' && s.step === 'align' && s.corners) {
      let best = -1, bd = 34;
      s.corners.forEach(([x, y], i) => { const [sx, sy] = this.handleAt(v, x, y), d = Math.hypot(sx - p.x, sy - p.y); if (d < bd) { bd = d; best = i; } });
      if (best < 0) { this.drag = { type: 'pan', last: p, mode }; return true; }
      // the finger covers the corner: the magnifier above it shows where it really is
      this.selCorner = best; app.selectCorner(best); this.drag = { type: 'corner', i: best }; this.loupe = { p };
      return true;
    }
    if (mode !== 'wall' || s.mode !== 'setup') return false;
    if (s.step === 'holds') {
      if (s.tool === 'select') {
        const sel = s.selected != null ? app.holds.find((h) => h.id === s.selected) : null;
        if (sel) for (let i = 0; i < sel.poly.length; i++) { const [sx, sy] = this.toScreen(v, ...sel.poly[i]); if (Math.hypot(sx - p.x, sy - p.y) < 22) { this.drag = { type: 'vertex', id: sel.id, i, moved: false }; this.loupe = { p }; return true; } }
        const hit = this._hitNear(v, p, 24);
        this.drag = { type: 'tap', a: p, tool: 'select', id: hit?.id ?? null, then: hit && hit.id === s.selected ? 'move' : 'pan' };
      } else {
        this.drag = { type: 'tap', a: p, tool: s.tool, then: 'pan' };
        this._press = setTimeout(() => { if (this.drag?.type === 'tap') { this.drag = { type: 'region', a: p, tool: s.tool }; this.rect = { a: p, b: p }; this.loupe = null; this._buzz(25); } }, 450);
      }
      this.loupe = { p };
      return true;
    }
    if (s.step === 'board') { this.drag = { type: 'tap', a: p, tool: 'board', then: 'pan' }; return true; }
    return false;
  }
  /** A finger lifted without moving: the tool's action at that point. */
  _tap(s, mode, v, d) {
    const app = this.app;
    if (mode !== 'wall' || !v) return;
    const [wx, wy] = this.toContent(v, d.a.x, d.a.y);
    if (d.tool === 'select') { app.tapHold(d.id); if (d.id != null) this._buzz(8); }
    else if (d.tool === 'add') { const n = app.holds.length; app.addAt(wx, wy); if (app.holds.length !== n) this._buzz(); }
    else if (d.tool === 'remove') { const h = this._hitNear(v, d.a, 24); if (h) { app.removeIds([h.id]); this._buzz(); } }
    else if (d.tool === 'board') {
      const h = this._hitNear(v, d.a, 24);
      if (h) { app.select(h.id); if (s.kilterTab === 'route') app.toggleRouteHold(h.id); else if (s.kilterTab === 'test') app.testHold(h.id); this._buzz(8); }
    }
  }

  onMove(e) {
    const s = this.store.get(), app = this.app, mode = this.mode(s); if (mode === 'none') return;
    const p = this.pos(e), v = this.view(mode); this.mouse = p;
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, p);
      if (this.pinch) {
        if (this.touches.size < 2) return;
        const [a, b] = [...this.touches.values()], c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, pv = this.view(this.pinch.mode);
        const k = clamp(this.pinch.k0 * (Math.hypot(a.x - b.x, a.y - b.y) / this.pinch.d0), pv.fit * 0.6, pv.fit * 14);
        pv.k = k; pv.tx = c.x - this.pinch.cc[0] * k; pv.ty = c.y - this.pinch.cc[1] * k; pv.user = true;
        return;
      }
      const t = this.drag;
      if (t?.type === 'tap') {
        if (Math.hypot(p.x - t.a.x, p.y - t.a.y) < 10) return;
        clearTimeout(this._press); this._press = null; this.loupe = null;
        if (t.then === 'move') { this.drag = { type: 'move', id: t.id, last: this.toContent(v, t.a.x, t.a.y), moved: false }; }
        else { this.drag = { type: 'pan', last: t.a, mode }; }
      }
      if (this.loupe) this.loupe.p = p;
    }
    const d = this.drag;
    if (!d) {
      if (mode === 'wall' && s.mode === 'setup' && (s.step === 'holds' || s.step === 'board')) { const [wx, wy] = this.toContent(v, p.x, p.y), h = app.hitTest(wx, wy); this.hover = h?.id ?? null; this.el.style.cursor = s.step === 'board' ? (h ? 'pointer' : 'default') : s.tool === 'select' ? (h ? 'move' : 'grab') : 'crosshair'; }
      else if (mode === 'raw' && s.step === 'align' && s.corners) { const near = s.corners.some(([x, y]) => { const [sx, sy] = this.handleAt(v, x, y); return Math.hypot(sx - p.x, sy - p.y) < 18; }); this.el.style.cursor = near ? 'pointer' : 'grab'; }
      else this.el.style.cursor = 'default';
      return;
    }
    if (d.type === 'pan') { const vv = this.view(d.mode); vv.tx += p.x - d.last.x; vv.ty += p.y - d.last.y; vv.user = true; d.last = p; }
    else if (d.type === 'corner') {
      const [ix, iy] = this.toContent(v, p.x, p.y), W = app.source.width, H = app.source.height;
      const c = s.corners.map((q) => q.slice()); c[d.i] = [clamp(ix, -W, 2 * W), clamp(iy, -H, 2 * H)]; app.setCorners(c, { save: false }); d.moved = true;
    } else if (d.type === 'vertex') { const [wx, wy] = this.toContent(v, p.x, p.y); app.editHold(d.id, (h) => { h.poly[d.i] = [wx, wy]; }); d.moved = true; }
    else if (d.type === 'move') { const [wx, wy] = this.toContent(v, p.x, p.y), dx = wx - d.last[0], dy = wy - d.last[1]; if (Math.hypot(dx, dy) > 0) { app.editHold(d.id, (h) => { h.poly = h.poly.map(([x, y]) => [x + dx, y + dy]); }); d.last = [wx, wy]; d.moved = true; } }
    else if (d.type === 'region') this.rect.b = p;
  }
  onUp(e) {
    const s = this.store.get(), app = this.app;
    if (e.pointerType === 'touch') {
      this.touches.delete(e.pointerId);
      clearTimeout(this._press); this._press = null; this.loupe = null;
      if (this.pinch) { if (!this.touches.size) this.pinch = null; return; } // the fingers of a zoom never edit
    }
    const d = this.drag; this.drag = null;
    if (!d) return;
    const mode = this.mode(s), v = mode === 'none' ? null : this.view(mode), p = this.pos(e);
    if (d.type === 'tap') { this._tap(s, mode, v, d); return; }
    if (d.type === 'corner' && d.moved) app.saveSoon();
    if ((d.type === 'vertex' || d.type === 'move') && d.moved) app.endEdit();
    if (d.type === 'region') {
      const moved = Math.hypot(p.x - d.a.x, p.y - d.a.y) > 6; this.rect = null;
      const [ax, ay] = this.toContent(v, d.a.x, d.a.y), [bx, by] = this.toContent(v, p.x, p.y);
      if (!moved) {
        if (d.tool === 'add') app.addAt(bx, by);
        else { const h = app.hitTest(bx, by); if (h) app.removeIds([h.id]); }
      } else {
        const r = { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) };
        if (d.tool === 'add') app.addInRegion(r); else app.removeInRegion(r);
      }
    }
  }
}
