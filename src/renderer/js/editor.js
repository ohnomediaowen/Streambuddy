// Direct manipulation on the previews: select, move, resize items.
// The horizontal preview edits horizontal layout; the vertical preview edits
// the vertical layout of the same items.
import { T_KEY, layerOrder } from './compositor.js';

const HANDLE = 7; // px on screen
const SNAP = 8; // px on screen

export class PreviewEditor {
  constructor({ key, host, program, app }) {
    this.key = key;
    this.app = app;
    this.overlay = document.createElement('canvas');
    this.overlay.className = 'overlay';
    this.overlay.tabIndex = 0;
    this.overlay.setAttribute('aria-label', `${key} canvas editor`);
    this.drag = null;
    this.hoverId = null;
    this._bind();
    this.resize = new ResizeObserver(() => this.layout());
    this.mount(host, program);
  }

  // Edits `canvas` inside `host`: the program normally, the preview in studio mode.
  mount(host, canvas) {
    if (this.host) this.resize.unobserve(this.host);
    this.host = host;
    this.program = canvas;
    host.append(canvas, this.overlay);
    this.resize.observe(host);
    this.layout();
  }

  layout() {
    const W = this.program.width, H = this.program.height;
    const r = this.host.getBoundingClientRect();
    const s = Math.min(r.width / W, r.height / H);
    const w = Math.max(1, Math.floor(W * s)), hgt = Math.max(1, Math.floor(H * s));
    for (const el of [this.program, this.overlay]) {
      el.style.width = w + 'px';
      el.style.height = hgt + 'px';
      el.style.left = Math.floor((r.width - w) / 2) + 'px';
      el.style.top = Math.floor((r.height - hgt) / 2) + 'px';
    }
    const dpr = window.devicePixelRatio || 1;
    this.overlay.width = Math.round(w * dpr);
    this.overlay.height = Math.round(hgt * dpr);
    this.scale = s;
    this.dpr = dpr;
    this.draw();
  }

  toCanvas(e) {
    const r = this.overlay.getBoundingClientRect();
    return { x: (e.clientX - r.left) / this.scale, y: (e.clientY - r.top) / this.scale };
  }

  // In this canvas's stacking order, bottom first.
  items() {
    return layerOrder(this.app.editScene(), this.key);
  }

  tOf(item) {
    return this.app.compositor.transform(item, this.key);
  }

  // Everything under the point, top layer first.
  hitAll(p) {
    const items = this.items();
    const out = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      const t = this.tOf(it);
      if (!t || t.visible === false) continue;
      if (p.x >= t.x && p.x <= t.x + t.w && p.y >= t.y && p.y <= t.y + t.h) out.push(it);
    }
    return out;
  }

  // What a click at p grabs. The selected item wins anywhere inside its box, even under other
  // layers, so you can pick something in the Sources list and drag it. Otherwise the top unlocked
  // item: lock a full-frame background and clicks go through it to what's behind.
  hit(p) {
    const all = this.hitAll(p);
    if (!all.length) return null;
    const sel = this.app.selectedItem();
    if (sel && !sel.locked && all.includes(sel)) return sel;
    return all.find((it) => !it.locked) || all[0];
  }

  // Alt/Option-click: the next layer down under the pointer (wraps around).
  hitBelow(p) {
    const all = this.hitAll(p);
    if (!all.length) return null;
    const i = all.indexOf(this.app.selectedItem());
    return all[(i + 1) % all.length];
  }

  handleAt(p, t) {
    const hs = HANDLE / this.scale;
    const pts = {
      nw: [t.x, t.y], n: [t.x + t.w / 2, t.y], ne: [t.x + t.w, t.y],
      e: [t.x + t.w, t.y + t.h / 2], se: [t.x + t.w, t.y + t.h], s: [t.x + t.w / 2, t.y + t.h],
      sw: [t.x, t.y + t.h], w: [t.x, t.y + t.h / 2],
    };
    for (const [k, [x, y]] of Object.entries(pts)) if (Math.abs(p.x - x) <= hs && Math.abs(p.y - y) <= hs) return k;
    return null;
  }

  _bind() {
    const o = this.overlay;
    o.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      o.focus();
      this.app.setActiveCanvas(this.key);
      const p = this.toCanvas(e);
      const sel = this.app.selectedItem();
      const st = sel && this.tOf(sel);
      let handle = sel && st && st.visible !== false && !sel.locked ? this.handleAt(p, st) : null;
      let item = handle ? sel : (e.altKey ? this.hitBelow(p) : this.hit(p));
      if (!item) { this.app.select(null); return; }
      if (item !== sel) this.app.select(item.id);
      if (item.locked) return;
      const t = this.tOf(item);
      if (!t) return;
      this.drag = { item, handle, start: p, orig: { x: t.x, y: t.y, w: t.w, h: t.h }, moved: false };
      o.setPointerCapture(e.pointerId);
    });
    o.addEventListener('pointermove', (e) => {
      const p = this.toCanvas(e);
      if (!this.drag) {
        const sel = this.app.selectedItem();
        const st = sel && this.tOf(sel);
        const hd = sel && st && !sel.locked ? this.handleAt(p, st) : null;
        o.style.cursor = hd ? ({ n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' })[hd] : (this.hit(p) ? 'move' : 'default');
        const hv = this.hit(p);
        const id = hv ? hv.id : null;
        if (id !== this.hoverId) { this.hoverId = id; this.draw(); }
        return;
      }
      this._dragTo(p, e.shiftKey, e.altKey);
    });
    const end = (e) => {
      if (!this.drag) return;
      try { o.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      const moved = this.drag.moved;
      this.drag = null;
      this.guides = null;
      if (moved) this.app.commit();
      this.draw();
    };
    o.addEventListener('pointerup', end);
    o.addEventListener('pointercancel', end);
    o.addEventListener('pointerleave', () => { if (!this.drag && this.hoverId) { this.hoverId = null; this.draw(); } });
    o.addEventListener('dblclick', (e) => {
      const it = this.hit(this.toCanvas(e));
      if (it) this.app.openItemProperties(it);
    });
    o.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const p = this.toCanvas(e);
      const it = this.hit(p);
      // Every layer under the pointer is listed, so anything buried can be picked from here.
      const layers = this.hitAll(p);
      if (it) { this.app.select(it.id); this.app.itemContextMenu(it, e.clientX, e.clientY, this.key, layers.length > 1 ? layers : null); }
    });
  }

  _dragTo(p, free, noSnap) {
    const d = this.drag;
    const t = this.tOf(d.item);
    const dx = p.x - d.start.x, dy = p.y - d.start.y;
    if (!d.moved && Math.hypot(dx, dy) * this.scale < 2) return;
    d.moved = true;
    const W = this.program.width, H = this.program.height;
    const snap = noSnap ? 0 : SNAP / this.scale;
    const o = d.orig;
    this.guides = [];
    if (!d.handle) {
      let x = o.x + dx, y = o.y + dy;
      if (snap) {
        const xs = [[0, 0], [W - o.w, W], [(W - o.w) / 2, W / 2]];
        const ys = [[0, 0], [H - o.h, H], [(H - o.h) / 2, H / 2]];
        for (const [v, g] of xs) if (Math.abs(x - v) < snap) { x = v; this.guides.push({ x: g }); break; }
        for (const [v, g] of ys) if (Math.abs(y - v) < snap) { y = v; this.guides.push({ y: g }); break; }
      }
      t.x = x; t.y = y;
    } else {
      const hd = d.handle;
      let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
      if (hd.includes('w')) x1 = o.x + dx;
      if (hd.includes('e')) x2 = o.x + o.w + dx;
      if (hd.includes('n')) y1 = o.y + dy;
      if (hd.includes('s')) y2 = o.y + o.h + dy;
      const corner = hd.length === 2;
      // Every handle keeps the source's proportions; hold Shift to stretch freely.
      if (!free && o.w > 0 && o.h > 0) {
        const ar = o.w / o.h;
        let w = x2 - x1, h = y2 - y1;
        if (corner) {
          // driven by the larger change
          if (Math.abs(w / o.w) > Math.abs(h / o.h)) h = w / ar; else w = h * ar;
          if (hd.includes('w')) x1 = x2 - w; else x2 = x1 + w;
          if (hd.includes('n')) y1 = y2 - h; else y2 = y1 + h;
        } else if (hd === 'e' || hd === 'w') {
          h = w / ar;                                   // grow around the middle of the other axis
          const cy = o.y + o.h / 2; y1 = cy - h / 2; y2 = cy + h / 2;
        } else {
          w = h * ar;
          const cx = o.x + o.w / 2; x1 = cx - w / 2; x2 = cx + w / 2;
        }
      }
      if (snap) {
        for (const g of [0, W / 2, W]) {
          if (hd.includes('w') && Math.abs(x1 - g) < snap) { x1 = g; this.guides.push({ x: g }); }
          if (hd.includes('e') && Math.abs(x2 - g) < snap) { x2 = g; this.guides.push({ x: g }); }
        }
        for (const g of [0, H / 2, H]) {
          if (hd.includes('n') && Math.abs(y1 - g) < snap) { y1 = g; this.guides.push({ y: g }); }
          if (hd.includes('s') && Math.abs(y2 - g) < snap) { y2 = g; this.guides.push({ y: g }); }
        }
      }
      if (!free && snap && o.w > 0 && o.h > 0) {         // a snap moved the dragged edge: re-derive the other axis
        const ar = o.w / o.h;
        if (corner) {
          const w = x2 - x1, h = w / ar;
          if (hd.includes('n')) y1 = y2 - h; else y2 = y1 + h;
        } else if (hd === 'e' || hd === 'w') { const h = (x2 - x1) / ar, cy = o.y + o.h / 2; y1 = cy - h / 2; y2 = cy + h / 2; }
        else { const w = (y2 - y1) * ar, cx = o.x + o.w / 2; x1 = cx - w / 2; x2 = cx + w / 2; }
      }
      const minS = 8;
      t.x = Math.min(x1, x2 - minS); t.y = Math.min(y1, y2 - minS);
      t.w = Math.max(minS, x2 - x1); t.h = Math.max(minS, y2 - y1);
    }
    this.app.markDirty();
    this.draw();
  }

  draw() {
    const g = this.overlay.getContext('2d');
    const { width, height } = this.overlay;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, width, height);
    if (!this.scale) return;
    const s = this.scale * this.dpr;
    g.setTransform(s, 0, 0, s, 0, 0);
    const lw = 1 / s;
    const accent = this.key === 'horizontal' ? '#5aa9ff' : '#b48cff';
    const sel = this.app.selectedItem();
    for (const it of this.items()) {
      const t = this.tOf(it);
      if (!t || t.visible === false) continue;
      const src = this.app.collection.sources[it.sourceId];
      const r = this.app.runtimes.get(it.sourceId);
      const unresolved = !src || src.type === 'unsupported' || (r && !r.ready && r.status);
      if (unresolved) {
        g.save();
        g.fillStyle = 'rgba(255,176,32,0.08)';
        g.fillRect(t.x, t.y, t.w, t.h);
        g.strokeStyle = 'rgba(255,176,32,0.55)';
        g.setLineDash([6 * lw, 4 * lw]);
        g.lineWidth = lw;
        g.strokeRect(t.x, t.y, t.w, t.h);
        g.restore();
        g.fillStyle = 'rgba(255,200,120,0.9)';
        g.font = `${12 * lw}px system-ui, sans-serif`;
        g.fillText(src ? src.name : 'Missing source', t.x + 6 * lw, t.y + 16 * lw);
      }
      if (it.id === this.hoverId && it !== sel) {
        g.strokeStyle = 'rgba(255,255,255,0.45)';
        g.lineWidth = lw;
        g.strokeRect(t.x, t.y, t.w, t.h);
      }
    }
    if (sel) {
      const t = this.tOf(sel);
      if (t && t.visible !== false) {
        g.strokeStyle = accent;
        g.lineWidth = 2 * lw;
        g.strokeRect(t.x, t.y, t.w, t.h);
        if (!sel.locked) {
          const hs = HANDLE / this.scale;
          g.fillStyle = '#fff';
          g.strokeStyle = accent;
          g.lineWidth = 1.5 * lw;
          for (const [x, y] of [[t.x, t.y], [t.x + t.w / 2, t.y], [t.x + t.w, t.y], [t.x + t.w, t.y + t.h / 2], [t.x + t.w, t.y + t.h], [t.x + t.w / 2, t.y + t.h], [t.x, t.y + t.h], [t.x, t.y + t.h / 2]]) {
            g.fillRect(x - hs / 2, y - hs / 2, hs, hs);
            g.strokeRect(x - hs / 2, y - hs / 2, hs, hs);
          }
        }
      }
    }
    if (this.guides) {
      g.strokeStyle = 'rgba(255,90,140,0.9)';
      g.lineWidth = lw;
      for (const gd of this.guides) {
        g.beginPath();
        if (gd.x !== undefined) { g.moveTo(gd.x, 0); g.lineTo(gd.x, this.program.height); }
        else { g.moveTo(0, gd.y); g.lineTo(this.program.width, gd.y); }
        g.stroke();
      }
    }
  }

  // keyboard nudge
  nudge(dx, dy) {
    const sel = this.app.selectedItem();
    if (!sel || sel.locked) return;
    const t = this.tOf(sel);
    if (!t) return;
    t.x += dx; t.y += dy;
    this.app.markDirty();
    this.app.commit();
    this.draw();
  }
}

export { T_KEY };
