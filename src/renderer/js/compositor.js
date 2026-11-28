// Draws the active scene onto the horizontal and vertical program canvases.
const L = window.SBLayout;

// Which sources are in a scene that is on air: the program scene, the studio-mode preview scene, both
// ends of a running transition, and any scenes nested inside those. Videos play only while they are
// on air, so the studio is not decoding every clip in every scene next to the stream encoder.
export function liveSourceIds(col, { previewId = null, trans = null } = {}) {
  const out = new Set();
  if (!col) return out;
  const seen = new Set();
  const addScene = (id, depth) => {
    if (!id || seen.has(id) || depth > 8) return;
    seen.add(id);
    const sc = (col.scenes || []).find((s) => s.id === id);
    if (!sc) return;
    for (const it of sc.items || []) {
      out.add(it.sourceId);
      const src = col.sources && col.sources[it.sourceId];
      if (src && src.type === 'scene') addScene(src.id, depth + 1);
    }
  };
  addScene(col.currentSceneId, 0);
  addScene(previewId, 0);
  if (trans) { addScene(trans.from, 0); addScene(trans.to, 0); }
  return out;
}

export const CANVAS_KEYS = ['horizontal', 'vertical'];
export const T_KEY = { horizontal: 'h', vertical: 'v' };

// Layer order, bottom first. The horizontal canvas stacks a scene's items in list order. The
// vertical canvas follows the same order until it's reordered on its own: then scene.vOrder holds
// its item ids (items it doesn't list yet go on top, in list order).
export function layerOrder(scene, key) {
  if (!scene) return [];
  if (key !== 'vertical' || !Array.isArray(scene.vOrder)) return scene.items;
  const byId = new Map(scene.items.map((it) => [it.id, it]));
  const out = [];
  for (const id of scene.vOrder) { const it = byId.get(id); if (it) { out.push(it); byId.delete(id); } }
  for (const it of scene.items) if (byId.has(it.id)) out.push(it);
  return out;
}

// Moves item within key's stack: dir is +1/-1 (one layer), 'top' or 'bottom'. Returns true if it moved.
export function moveLayer(scene, item, dir, key) {
  const arr = [...layerOrder(scene, key)];
  const i = arr.indexOf(item);
  if (i < 0) return false;
  let j = dir === 'top' ? arr.length - 1 : dir === 'bottom' ? 0 : i + dir;
  j = Math.max(0, Math.min(arr.length - 1, j));
  if (i === j) return false;
  arr.splice(i, 1);
  arr.splice(j, 0, item);
  if (key === 'vertical') scene.vOrder = arr.map((it) => it.id);
  else {
    // Keep the vertical canvas where it was if it follows the horizontal order today and the
    // user has said the two are independent (vOrder exists); otherwise vertical follows along.
    scene.items = arr;
  }
  return true;
}

// Puts item at index `to` (0 = bottom) of key's stack.
export function placeLayer(scene, item, to, key) {
  const arr = layerOrder(scene, key).filter((it) => it !== item);
  to = Math.max(0, Math.min(arr.length, to));
  arr.splice(to, 0, item);
  if (key === 'vertical') scene.vOrder = arr.map((it) => it.id);
  else scene.items = arr;
}

export class Compositor {
  constructor({ getCollection, getSettings, runtimes, markDirty, getTakes = () => null, getPreviewId = () => null }) {
    this.getCollection = getCollection;
    this.getPreviewId = getPreviewId;
    this.trans = null;
    this.disabledKeys = new Set();   // canvases switched off in the UI: not drawn at all
    this.previewCanvases = null;
    this.getTakes = getTakes;
    this.getSettings = getSettings;
    this.runtimes = runtimes;
    this.markDirty = markDirty;
    this.canvases = {};
    this.ctx2d = {};
    this.nestedCache = new Map();
    this.onFrame = null;
    this.frameListeners = new Set();
    this.stats = new FrameStats();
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
      for (const c of [this.canvases[k], this.previewCanvases && this.previewCanvases[k]]) {
        if (c && (c.width !== width || c.height !== height)) { c.width = width; c.height = height; }
      }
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
    // Frames are paced by the display (requestAnimationFrame): frame n is due at t0 + n/fps and is
    // drawn on the first vsync at or after that. Timers alone are too coarse on Windows (about
    // 16 ms steps), which gave an uneven 31/47 ms rhythm that looked like stuttering slow motion.
    // A late frame is drawn once and missed ones are skipped, so motion stays even. When the
    // window is minimized or hidden the display stops calling back, and a timer takes over so
    // streaming and recording carry on.
    const period = 1000 / fps;
    const tol = Math.min(4, period / 4);
    let next = performance.now();
    let lastRaf = 0;
    const due = (now) => {
      if (now < next - tol) return;
      const t = performance.now();
      this.tick();
      this.stats.push(t, performance.now() - t);
      next += period;
      while (next <= now - tol) next += period;
    };
    const raf = () => {
      lastRaf = performance.now();
      due(lastRaf);
      this.rafId = requestAnimationFrame(raf);
    };
    this.rafId = requestAnimationFrame(raf);
    this.timer = setInterval(() => { const now = performance.now(); if (now - lastRaf > 100) due(now); }, 4);
  }

  stop() {
    clearInterval(this.timer); this.timer = null;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
  }

  // Puts a scene on program with a transition: { type, duration (ms), stinger: { el, point (ms) } }.
  // Types: cut, fade, fade_color (through black), slide, wipe, stinger (a video over the switch).
  switchScene(newId, opts = null) {
    const col = this.getCollection();
    if (col.currentSceneId === newId) return false;
    const tr = opts || this.getSettings().transition || {};
    const type = tr.type || 'fade';
    const from = col.currentSceneId;
    col.currentSceneId = newId;
    if (type === 'cut' || !from) { this.trans = null; return true; }
    this.trans = {
      from, to: newId, type, start: performance.now(),
      duration: Math.max(1, type === 'stinger' && tr.stinger ? tr.stinger.duration || 1000 : tr.duration || 300),
      stinger: type === 'stinger' ? tr.stinger || null : null,
    };
    return true;
  }

  get transitioning() { return !!this.trans; }

  // Switches a canvas off (or back on). An off canvas is not drawn, so it costs nothing.
  setCanvasEnabled(key, on) { if (on) this.disabledKeys.delete(key); else this.disabledKeys.add(key); }

  // Ids of the sources in any scene that is on air right now.
  liveSourceIds() {
    return liveSourceIds(this.getCollection(), { previewId: this.previewCanvases ? this.getPreviewId() : null, trans: this.trans });
  }

  // Preview canvases exist only in studio mode (they cost a second render of each canvas).
  setPreview(on) {
    if (!on) { this.previewCanvases = null; return; }
    if (this.previewCanvases) return;
    this.previewCanvases = {};
    this.previewCtx = {};
    for (const k of CANVAS_KEYS) {
      const c = document.createElement('canvas');
      c.className = 'program preview';
      const { width, height } = this.canvases[k];
      c.width = width; c.height = height;
      this.previewCanvases[k] = c;
      this.previewCtx[k] = c.getContext('2d', { alpha: false });
    }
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
    const tr = this.trans;
    let p = 1;
    if (tr) {
      const st = tr.stinger && tr.stinger.el;
      p = Math.min(1, (performance.now() - tr.start) / tr.duration);
      // A stinger lasts as long as its video plays.
      const done = st ? (st.ended || (p >= 1 && (st.paused || st.currentTime >= (st.duration || 0) - 0.05))) : p >= 1;
      if (done) { this.trans = null; if (st) st.pause(); }
    }
    const takes = this.getTakes();
    for (const k of CANVAS_KEYS) {
      if (this.disabledKeys.has(k)) continue;
      const g = this.ctx2d[k];
      const { width, height } = this.canvases[k];
      g.globalAlpha = 1;
      g.fillStyle = '#000';
      g.fillRect(0, 0, width, height);
      if (this.trans) this.drawTransition(g, this.trans, p, k, width, height);
      else this.drawScene(g, col.currentSceneId, k, 0);
      if (takes && takes.length) this.drawTakes(g, takes, width, height);
    }
    // Studio mode: the preview shows the scene being set up, without transitions or video pads.
    if (this.previewCanvases) {
      const pid = this.getPreviewId() || col.currentSceneId;
      for (const k of CANVAS_KEYS) {
        if (this.disabledKeys.has(k)) continue;
        const g = this.previewCtx[k];
        const { width, height } = this.previewCanvases[k];
        g.globalAlpha = 1;
        g.fillStyle = '#000';
        g.fillRect(0, 0, width, height);
        this.drawScene(g, pid, k, 0);
      }
    }
    for (const fn of this.frameListeners) fn();
    if (this.onFrame) this.onFrame();
  }

  // Each side of a transition is drawn over black into its own buffer first, so scenes with
  // empty areas don't show through each other: a fade is a true crossfade, a wipe reveals the
  // whole new scene.
  sceneBuffer(slot, key, sceneId, width, height) {
    if (!this.transBufs) this.transBufs = {};
    const id = `${slot}:${key}`;
    let c = this.transBufs[id];
    if (!c) { c = document.createElement('canvas'); this.transBufs[id] = c; }
    if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
    const g = c.getContext('2d', { alpha: false });
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.fillStyle = '#000';
    g.fillRect(0, 0, width, height);
    this.drawScene(g, sceneId, key, 0);
    return c;
  }

  drawTransition(g, tr, p, key, width, height) {
    const ease = p * p * (3 - 2 * p);
    switch (tr.type) {
      case 'fade_color':
        // Out to black over the first half, in from black over the second.
        if (p < 0.5) { g.globalAlpha = 1 - p * 2; g.drawImage(this.sceneBuffer('a', key, tr.from, width, height), 0, 0); }
        else { g.globalAlpha = p * 2 - 1; g.drawImage(this.sceneBuffer('b', key, tr.to, width, height), 0, 0); }
        g.globalAlpha = 1;
        break;
      case 'slide':
        g.drawImage(this.sceneBuffer('a', key, tr.from, width, height), -ease * width, 0);
        g.drawImage(this.sceneBuffer('b', key, tr.to, width, height), (1 - ease) * width, 0);
        break;
      case 'wipe': {
        g.drawImage(this.sceneBuffer('a', key, tr.from, width, height), 0, 0);
        const w = Math.round(ease * width);
        if (w > 0) g.drawImage(this.sceneBuffer('b', key, tr.to, width, height), 0, 0, w, height, 0, 0, w, height);
        break;
      }
      case 'stinger': {
        const st = tr.stinger;
        const el = st && st.el;
        const switched = el ? el.currentTime * 1000 >= (st.point || 0) : p >= 0.5;
        this.drawScene(g, switched ? tr.to : tr.from, key, 0);
        if (el && el.readyState >= 2 && el.videoWidth) {
          // The stinger covers the whole frame (its own transparency shows the scenes through).
          const s = Math.max(width / el.videoWidth, height / el.videoHeight);
          const dw = el.videoWidth * s, dh = el.videoHeight * s;
          try { g.drawImage(el, (width - dw) / 2, (height - dh) / 2, dw, dh); } catch (e) { /* frame not ready */ }
        }
        break;
      }
      case 'fade':
      default:
        g.drawImage(this.sceneBuffer('a', key, tr.from, width, height), 0, 0);
        g.globalAlpha = p;
        g.drawImage(this.sceneBuffer('b', key, tr.to, width, height), 0, 0);
        g.globalAlpha = 1;
    }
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
    for (const item of layerOrder(scene, key)) {
      const t = this.transform(item, key);
      if (!t || t.visible === false) continue;
      const src = col.sources[item.sourceId];
      if (!src || (src.type === 'scene' && src.id === sceneId)) continue; // a scene can't contain itself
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

// The last few seconds of composited frames, for the video diagnostics.
export class FrameStats {
  constructor(size = 240) { this.t = new Float64Array(size); this.d = new Float32Array(size); this.n = 0; this.size = size; }
  push(t, dur) { const i = this.n % this.size; this.t[i] = t; this.d[i] = dur; this.n++; }
  summary() {
    const count = Math.min(this.n, this.size);
    if (count < 3) return null;
    const idx = (k) => (this.n - count + k) % this.size;
    const gaps = []; const durs = [];
    for (let k = 1; k < count; k++) gaps.push(this.t[idx(k)] - this.t[idx(k - 1)]);
    for (let k = 0; k < count; k++) durs.push(this.d[idx(k)]);
    const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
    const span = this.t[idx(count - 1)] - this.t[idx(0)];
    return { fps: span > 0 ? ((count - 1) * 1000) / span : 0, gapMedian: q(gaps, 0.5), gapP95: q(gaps, 0.95), drawMedian: q(durs, 0.5), drawP95: q(durs, 0.95) };
  }
}
