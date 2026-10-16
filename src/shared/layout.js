// Layout helpers shared by the main process (OBS import) and the renderer.
// Loaded as CommonJS in Node and as a classic <script> in the renderer
// (exposes window.SBLayout).
(function (root) {
  'use strict';

  // OBS alignment flags
  const ALIGN_LEFT = 1, ALIGN_RIGHT = 2, ALIGN_TOP = 4, ALIGN_BOTTOM = 8;

  function alignOffset(align, w, h) {
    const ox = (align & ALIGN_LEFT) ? 0 : (align & ALIGN_RIGHT) ? w : w / 2;
    const oy = (align & ALIGN_TOP) ? 0 : (align & ALIGN_BOTTOM) ? h : h / 2;
    return { ox, oy };
  }

  // Resolve an OBS-style "scale relative to native size" transform once the
  // source's native size is known. Mutates and returns t.
  function resolvePending(t, nativeW, nativeH) {
    const p = t.pending;
    if (!p || !nativeW || !nativeH) return t;
    const c = t.crop || { l: 0, t: 0, r: 0, b: 0 };
    const w = Math.max(1, (nativeW - c.l - c.r) * Math.abs(p.sx));
    const h = Math.max(1, (nativeH - c.t - c.b) * Math.abs(p.sy));
    const { ox, oy } = alignOffset(p.align, w, h);
    t.x = p.px - ox;
    t.y = p.py - oy;
    t.w = w;
    t.h = h;
    if (p.sx < 0) t.flipH = true;
    if (p.sy < 0) t.flipV = true;
    delete t.pending;
    return t;
  }

  // Build a sensible vertical (9:16) placement from a horizontal one.
  // Full-screen layers become "cover" fills of the vertical canvas; everything
  // else is scaled to the vertical width and centred vertically, so the
  // horizontal layout appears as a band you can then rearrange.
  function deriveVertical(h, H, V) {
    const v = {
      x: 0, y: 0, w: V.width, h: V.height, rot: h.rot || 0, visible: h.visible !== false,
      crop: h.crop ? { ...h.crop } : { l: 0, t: 0, r: 0, b: 0 }, fit: h.fit || 'stretch',
      flipH: !!h.flipH, flipV: !!h.flipV,
    };
    const area = (Math.min(h.x + h.w, H.width) - Math.max(h.x, 0)) * (Math.min(h.y + h.h, H.height) - Math.max(h.y, 0));
    const covers = h.w > 0 && h.h > 0 && area >= 0.9 * H.width * H.height;
    if (covers) {
      v.fit = 'cover';
      return v;
    }
    const s = V.width / H.width;
    const offY = (V.height - H.height * s) / 2;
    v.x = h.x * s;
    v.y = h.y * s + offY;
    v.w = h.w * s;
    v.h = h.h * s;
    return v;
  }

  function defaultTransform(canvas, natural) {
    // fit natural size inside the canvas, centred
    const nw = (natural && natural.w) || canvas.width;
    const nh = (natural && natural.h) || canvas.height;
    const s = Math.min(canvas.width / nw, canvas.height / nh, 1);
    const w = nw * s, h = nh * s;
    return {
      x: (canvas.width - w) / 2, y: (canvas.height - h) / 2, w, h, rot: 0, visible: true,
      crop: { l: 0, t: 0, r: 0, b: 0 }, fit: 'stretch', flipH: false, flipV: false,
    };
  }

  // Given a box and a natural content size, compute where content is drawn.
  function fitRect(box, cw, ch, fit) {
    if (fit === 'contain' || fit === 'cover') {
      const s = fit === 'contain' ? Math.min(box.w / cw, box.h / ch) : Math.max(box.w / cw, box.h / ch);
      const w = cw * s, h = ch * s;
      return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
    }
    return { x: box.x, y: box.y, w: box.w, h: box.h };
  }

  function uid(prefix) {
    return (prefix || 'id') + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  const api = { ALIGN_LEFT, ALIGN_RIGHT, ALIGN_TOP, ALIGN_BOTTOM, alignOffset, resolvePending, deriveVertical, defaultTransform, fitRect, uid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SBLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
