// Draws the active scene onto the horizontal and vertical program canvases.
const L = window.SBLayout;

export const CANVAS_KEYS = ['horizontal', 'vertical'];
export const T_KEY = { horizontal: 'h', vertical: 'v' };

export class Compositor {
  constructor({ getCollection, getSettings, runtimes, markDirty, getTakes = () => null }) {
    this.getCollection = getCollection;
    this.getTakes = getTakes;
    this.getSettings = getSettings;
    this.runtimes = runtimes;
    this.markDirty = markDirty;
    this.canvases = {};
    this.ctx2d = {};
    this.prevSceneId = null;
    this.transStart = 0;
    this.nestedCache = new Map();
    this.onFrame = null;
    this.frameListeners = new Set();
    for (const k of CANVAS_KEYS) {
      const c = document.createElement('canvas');
      c.className = 'program';
      this.canvases[k] = c;
      this.ctx2d[k] = c.getContext('2d', { alpha: false, desynchronized: false });
    }
    this.applySize();
  }

  applySize() {
    const s = this.getSettings();
    for (const k of CANVAS_KEYS) {
      const { width, height } = s.canvases[k];
      const c = this.canvases[k];
      if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
    }
  }

  size(k) { const c = this.getSettings().canvases[k]; return { width: c.width, height: c.height }; }

  fps() {
    const s = this.getSettings();
    return Math.max(s.canvases.horizontal.fps || 30, s.canvases.vertical.fps || 30);
  }

  start() {
    this.stop();
    const fps = this.fps();
    this._fps = fps;
    // Frames are scheduled against a fixed clock (frame n is due at t0 + n/fps), not with a plain
    // setInterval: interval timers drift and bunch up under load, which made video look choppy.
    // A late frame is drawn once and the missed ones are skipped, so motion stays even. Timers keep
    // running when the window is in the background (backgroundThrottling is off for the studio).
    const period = 1000 / fps;
    const t0 = performance.now();
    let n = 0;
    const run = () => {
      this.tick();
      const now = performance.now();
      n = Math.max(n + 1, Math.floor((now - t0) / period) + 1);
      this.timer = setTimeout(run, Math.max(0, t0 + n * period - performance.now()));
    };
    this.timer = setTimeout(run, 0);
  }

  stop() { clearTimeout(this.timer); this.timer = null; }

  switchScene(newId) {
    const col = this.getCollection();
    if (col.currentSceneId === newId) return;
    const tr = this.getSettings().transition || {};
    this.prevSceneId = tr.type === 'cut' ? null : col.currentSceneId;
    this.transStart = performance.now();
    col.currentSceneId = newId;
  }

  sourceNative(src) {
    if (!src) return null;
    if (src.type === 'scene') return { w: this.size('horizontal').width, h: this.size('horizontal').height };
    if (src.type === 'color') {
      const H = this.size('horizontal');
      return { w: src.settings.width || H.width, h: src.settings.height || H.height };
    }
    const r = this.runtimes.get(src.id);
    if (r && r.nativeW && r.nativeH) return { w: r.nativeW, h: r.nativeH };
    return null;
  }

  // Returns a resolved transform for an item on a canvas, or null if not yet resolvable.
  _resolve(t, nat, key) {
    if (t.autoFit) {
      const vis = t.visible;
      Object.assign(t, L.defaultTransform(this.size(key), nat), { visible: vis !== false });
      delete t.pending; delete t.autoFit;
    } else {
      L.resolvePending(t, nat.w, nat.h);
    }
    this.markDirty();
  }

  transform(item, key) {
    const col = this.getCollection();
    const src = col.sources[item.sourceId];
    if (!item.h) return null;
    if (item.h.pending) {
      const nat = this.sourceNative(src);
      if (!nat) return null;
      this._resolve(item.h, nat, 'horizontal');
    }
    if (key === 'horizontal') return item.h;
    if (!item.v || item.v.derive) {
      const vis = item.v ? item.v.visible : true;
      item.v = L.deriveVertical(item.h, this.size('horizontal'), this.size('vertical'));
      item.v.visible = vis !== false;
      this.markDirty();
    }
    if (item.v.pending) {
      const nat = this.sourceNative(src);
      if (!nat) return null;
      this._resolve(item.v, nat, 'vertical');
    }
    return item.v;
  }

  tick() {
    const col = this.getCollection();
    if (!col) return;
    this.nestedCache.clear();
    const tr = this.getSettings().transition || {};
    const dur = Math.max(1, tr.duration || 300);
    let p = 1;
    if (this.prevSceneId) {
      p = Math.min(1, (performance.now() - this.transStart) / dur);
      if (p >= 1) this.prevSceneId = null;
    }
    const takes = this.getTakes();
    for (const k of CANVAS_KEYS) {
      const g = this.ctx2d[k];
      const { width, height } = this.canvases[k];
      g.globalAlpha = 1;
      g.fillStyle = '#000';
      g.fillRect(0, 0, width, height);
      if (this.prevSceneId) {
        this.drawScene(g, this.prevSceneId, k, 0);
        g.globalAlpha = p;
        this.drawScene(g, col.currentSceneId, k, 0);
        g.globalAlpha = 1;
      } else {
        this.drawScene(g, col.currentSceneId, k, 0);
      }
      if (takes && takes.length) this.drawTakes(g, takes, width, height);
    }
    for (const fn of this.frameListeners) fn();
    if (this.onFrame) this.onFrame();
  }

  // Called after every composited frame (the encoders take exactly these frames).
  onComposited(fn) { this.frameListeners.add(fn); return () => this.frameListeners.delete(fn); }

  // Video pad clips own the program while they play: full frame, letterboxed on black, over the
  // scene (which keeps running underneath, so stopping the clip cuts straight back to it).
  drawTakes(g, takes, width, height) {
    for (const { el, alpha } of takes) {
      const w = el.videoWidth, hgt = el.videoHeight;
      if (!w || !hgt || el.readyState < 2) continue;
      const s = Math.min(width / w, height / hgt);
      const dw = w * s, dh = hgt * s;
      g.globalAlpha = Math.max(0, Math.min(1, alpha));
      g.fillStyle = '#000';
      g.fillRect(0, 0, width, height);
      try { g.drawImage(el, (width - dw) / 2, (height - dh) / 2, dw, dh); } catch (e) { /* frame not ready */ }
    }
    g.globalAlpha = 1;
  }

  drawScene(g, sceneId, key, depth) {
    const col = this.getCollection();
    const scene = col.scenes.find((s) => s.id === sceneId);
    if (!scene || depth > 4) return;
    const alpha = g.globalAlpha;
    for (const item of scene.items) {
      const t = this.transform(item, key);
      if (!t || t.visible === false) continue;
      const src = col.sources[item.sourceId];
      if (!src) continue;
      g.globalAlpha = alpha;
      this.drawItem(g, src, t, key, depth);
    }
    g.globalAlpha = alpha;
  }

  // A scene used as a source is drawn once per frame into its own canvas. The canvases are kept
  // between frames: making a new full-size canvas every frame churned GPU memory and stuttered.
  nestedScene(sceneId, depth) {
    let c = this.nestedCache.get(sceneId);
    if (c) return c;
    const H = this.size('horizontal');
    if (!this.nestedPool) this.nestedPool = new Map();
    c = this.nestedPool.get(sceneId);
    if (!c) { c = document.createElement('canvas'); this.nestedPool.set(sceneId, c); }
    if (c.width !== H.width || c.height !== H.height) { c.width = H.width; c.height = H.height; }
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.clearRect(0, 0, c.width, c.height);
    this.drawScene(g, sceneId, 'horizontal', depth + 1);
    this.nestedCache.set(sceneId, c);
    return c;
  }

  drawItem(g, src, t, key, depth) {
    let el = null;
    let nw = 0, nh = 0;
    if (src.type === 'color') {
      g.save();
      this._applyRotation(g, t);
      g.fillStyle = src.settings.color || '#d1d1d1';
      g.fillRect(t.x, t.y, t.w, t.h);
      g.restore();
      return;
    }
    if (src.type === 'scene') {
      if (src.id === this.getCollection().currentSceneId && depth === 0) return;
      el = this.nestedScene(src.id, depth);
      nw = el.width; nh = el.height;
    } else {
      const r = this.runtimes.get(src.id);
      el = r && r.drawable;
      if (!el) return;
      nw = r.nativeW; nh = r.nativeH;
      if (el.tagName === 'VIDEO') {
        if (el.readyState < 2) return;
        nw = el.videoWidth || nw; nh = el.videoHeight || nh;
      }
    }
    if (!nw || !nh) return;
    const c = t.crop || { l: 0, t: 0, r: 0, b: 0 };
    const sx = Math.max(0, c.l), sy = Math.max(0, c.t);
    const sw = Math.max(1, nw - c.l - c.r), sh = Math.max(1, nh - c.t - c.b);
    const dst = L.fitRect(t, sw, sh, t.fit);
    g.save();
    this._applyRotation(g, t);
    if (t.fit === 'cover') { g.beginPath(); g.rect(t.x, t.y, t.w, t.h); g.clip(); }
    if (t.flipH || t.flipV) {
      const cx = dst.x + dst.w / 2, cy = dst.y + dst.h / 2;
      g.translate(cx, cy);
      g.scale(t.flipH ? -1 : 1, t.flipV ? -1 : 1);
      g.translate(-cx, -cy);
    }
    try { g.drawImage(el, sx, sy, sw, sh, dst.x, dst.y, dst.w, dst.h); } catch (e) { /* frame not ready */ }
    g.restore();
  }

  _applyRotation(g, t) {
    if (!t.rot) return;
    const cx = t.x + t.w / 2, cy = t.y + t.h / 2;
    g.translate(cx, cy);
    g.rotate((t.rot * Math.PI) / 180);
    g.translate(-cx, -cy);
  }
}
