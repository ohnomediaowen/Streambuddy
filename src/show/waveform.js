// Zoomable waveform editor for setting a track's start and end points.
// Used by the cue inspector (audio cues) and the sound pad editor.
//
//   Scroll / pinch       zoom around the pointer
//   Shift+scroll, swipe  move left and right
//   Drag a marker        move it (anywhere else: moves the nearest visible marker)
//   Drag the white dot   set the fade-in length (it sits at the top, where the fade-in ends)
//   Alt+drag             move the view
//   Double-click         zoom in 4x there
//   Overview strip       click or drag to jump around the whole file
//   Keys (when focused)  + / − zoom, 0 fit, ← → nudge marker 1 ms (Shift: 10 ms), [ ] pick start / end

import { fadeValueDb, dbToGain, SILENCE_DB } from './model.js';

export const MIN_SPAN = 0.005; // the closest zoom shows 5 ms across the view

// ---------- pure helpers (unit tested) ----------

export function clampView(v0, v1, duration, minSpan = MIN_SPAN) {
  let span = Math.min(duration, Math.max(Math.min(minSpan, duration), v1 - v0));
  let a = Math.max(0, Math.min(v0, duration - span));
  if (!Number.isFinite(a)) a = 0;
  return [a, a + span];
}

// Zooms by `factor` (< 1 zooms in) keeping time `t` at the same place on screen.
export function zoomAt(v0, v1, t, factor, duration, minSpan = MIN_SPAN) {
  const span = v1 - v0;
  const next = Math.min(duration, Math.max(Math.min(minSpan, duration), span * factor));
  const frac = span > 0 ? (t - v0) / span : 0.5;
  return clampView(t - frac * next, t - frac * next + next, duration, minSpan);
}

// Min/max per bucket for [t0, t1] from raw channel data. With fewer than two samples per bucket
// the values are interpolated samples (mins === maxs), which the view draws as a line.
export function peaksFromChannels(chans, sampleRate, t0, t1, buckets) {
  const len = chans[0]?.length || 0;
  const mins = new Float32Array(buckets);
  const maxs = new Float32Array(buckets);
  const i0 = t0 * sampleRate;
  const per = ((t1 - t0) * sampleRate) / buckets;
  if (per < 2) {
    for (let b = 0; b < buckets; b++) {
      const pos = i0 + (b + 0.5) * per;
      const i = Math.floor(pos);
      const f = pos - i;
      let v = 0;
      for (const ch of chans) {
        const a = ch[Math.min(len - 1, Math.max(0, i))] || 0;
        const c = ch[Math.min(len - 1, Math.max(0, i + 1))] || 0;
        v += a + (c - a) * f;
      }
      v /= chans.length || 1;
      mins[b] = v;
      maxs[b] = v;
    }
    return { t0, t1, buckets, mins, maxs, perBucket: per };
  }
  for (let b = 0; b < buckets; b++) {
    const start = Math.max(0, Math.floor(i0 + b * per));
    const end = Math.min(len, Math.floor(i0 + (b + 1) * per));
    const stride = Math.max(1, Math.floor((end - start) / 256));
    let lo = 1;
    let hi = -1;
    for (const ch of chans) {
      for (let i = start; i < end; i += stride) {
        const v = ch[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    mins[b] = lo > hi ? 0 : lo;
    maxs[b] = lo > hi ? 0 : hi;
  }
  return { t0, t1, buckets, mins, maxs, perBucket: per };
}

// Same, from precomputed fixed-rate peaks (streamed files keep 1 ms peaks instead of the audio).
export function peaksFromSummary(summary, t0, t1, buckets) {
  const { mins: sm, maxs: sx, duration } = summary;
  const n = sm.length;
  const rate = n / duration;
  const mins = new Float32Array(buckets);
  const maxs = new Float32Array(buckets);
  const per = ((t1 - t0) * rate) / buckets;
  for (let b = 0; b < buckets; b++) {
    const a = Math.max(0, Math.floor((t0 + ((t1 - t0) * b) / buckets) * rate));
    const z = Math.min(n, Math.max(a + 1, Math.floor((t0 + ((t1 - t0) * (b + 1)) / buckets) * rate)));
    let lo = 1;
    let hi = -1;
    for (let i = a; i < z; i++) { if (sm[i] < lo) lo = sm[i]; if (sx[i] > hi) hi = sx[i]; }
    mins[b] = lo > hi ? 0 : lo;
    maxs[b] = lo > hi ? 0 : hi;
  }
  return { t0, t1, buckets, mins, maxs, perBucket: Math.max(2, per * 48) };
}

// A ruler step that puts labels roughly `targetPx` apart.
const STEPS = [0.0001, 0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600];
export function rulerStep(span, widthPx, targetPx = 90) {
  const want = (span / Math.max(1, widthPx)) * targetPx;
  return STEPS.find((s) => s >= want) || STEPS[STEPS.length - 1];
}

// Gain (0..1) of a fade-in `frac` of the way through, for drawing its shape.
export function fadeInGain(curve, frac) {
  if (frac <= 0) return 0;
  if (frac >= 1) return 1;
  return dbToGain(fadeValueDb(SILENCE_DB, 0, curve, frac));
}

// Gain (0..1) of a fade-out `frac` of the way through (1 at its start, 0 at the end).
export function fadeOutGain(curve, frac) {
  if (frac <= 0) return 1;
  if (frac >= 1) return 0;
  return dbToGain(fadeValueDb(0, SILENCE_DB, curve, frac));
}

// "1:23.456" with as many decimals as the zoom needs.
export function formatWaveTime(sec, decimals = 3) {
  const neg = sec < 0;
  let s = Math.abs(sec);
  const m = Math.floor(s / 60);
  s -= m * 60;
  const body = `${m}:${s.toFixed(decimals).padStart(decimals ? decimals + 3 : 2, '0')}`;
  return neg ? `-${body}` : body;
}

const roundT = (t) => Math.round(t * 100000) / 100000;

// ---------- the view ----------

export class WaveView {
  // opts: duration (seconds or null), start, end (0 = end of file), readOnly,
  //       requestPeaks(t0, t1, buckets, kind) -> peaks | null (async: call setPeaks later),
  //       onMarker(key, seconds, final), memo (object kept by the caller between rebuilds)
  constructor(opts) {
    this.o = opts;
    this.memo = opts.memo || {};
    this.duration = opts.duration || null;
    this.start = opts.start || 0;
    this.end = opts.end || 0;
    this.fadeIn = opts.fadeIn || 0;
    this.fadeCurve = opts.fadeCurve || 'scurve';
    this.canFade = !!opts.fade; // show the fade-in shape and its handle
    this.fadeOut = opts.fadeOut || 0;
    this.fadeOutCurve = opts.fadeOutCurve || 'scurve';
    this.canFadeOut = !!opts.fadeOutHandle; // and the fade-out at the end
    this.playPos = null;
    this.hoverT = null;
    this.detail = this.memo.detail || null;
    this.overview = this.memo.overview || null;
    this.pending = false;
    this.wantAgain = false;
    this.el = document.createElement('div');
    this.el.className = 'wave-view';
    this.el.tabIndex = 0;
    this.el.setAttribute('role', 'group');
    this.el.setAttribute('aria-label', 'Waveform: set start and end points. Plus and minus zoom, arrow keys nudge the selected marker, brackets pick the start or end.');
    this.el.innerHTML = `
      <div class="wv-bar">
        <button class="wv-btn" data-a="out" title="Zoom out (−)">−</button>
        <button class="wv-btn" data-a="in" title="Zoom in (+)">+</button>
        <button class="wv-btn" data-a="fit" title="Show the whole file (0)">Fit</button>
        <span class="wv-sep"></span>
        <button class="wv-btn" data-a="start" title="Zoom to the start point (press again to zoom further)">Start</button>
        <button class="wv-btn" data-a="end" title="Zoom to the end point (press again to zoom further)">End</button>
        <span class="wv-read"></span>
      </div>
      <div class="wv-main"><canvas></canvas><div class="wv-msg"></div></div>
      <div class="wv-over"><canvas></canvas></div>`;
    this.canvas = this.el.querySelector('.wv-main canvas');
    this.over = this.el.querySelector('.wv-over canvas');
    this.msg = this.el.querySelector('.wv-msg');
    this.read = this.el.querySelector('.wv-read');
    if (this.duration) this.setDuration(this.duration);
    else this.msg.textContent = 'Loading waveform…';
    if (this.memo.refocus) { this.memo.refocus = false; requestAnimationFrame(() => this.el.focus({ preventScroll: true })); }
    this.wire();
    this.ro = new ResizeObserver(() => { this.draw(); this.request(); });
    this.ro.observe(this.el);
  }

  // ---------- state ----------

  setDuration(d) {
    if (!d) return;
    const first = !this.duration || !this.memo.v1;
    this.duration = d;
    if (first || this.memo.v1 > d) [this.memo.v0, this.memo.v1] = [0, d];
    [this.memo.v0, this.memo.v1] = clampView(this.memo.v0, this.memo.v1, d);
    if (!this.memo.sel) this.memo.sel = 'startTime';
    this.request();
    this.draw();
  }

  setMarkers(start, end) { this.start = start || 0; this.end = end || 0; this.draw(); }
  setFade(len, curve) { this.fadeIn = len || 0; this.fadeCurve = curve || this.fadeCurve; this.draw(); }
  fadeEnd() { return Math.min(this.endTime(), this.start + this.fadeIn); }
  setFadeOut(len, curve) { this.fadeOut = len || 0; this.fadeOutCurve = curve || this.fadeOutCurve; this.draw(); }
  fadeOutStart() { return Math.max(this.start, this.endTime() - this.fadeOut); }
  setPlayhead(t) { if (t !== this.playPos) { this.playPos = t; this.draw(); } }

  get v0() { return this.memo.v0 ?? 0; }
  get v1() { return this.memo.v1 ?? this.duration ?? 1; }
  endTime() { return this.end > 0 ? this.end : this.duration; }

  setView(a, b) {
    if (!this.duration) return;
    [this.memo.v0, this.memo.v1] = clampView(a, b, this.duration);
    this.draw();
    this.request();
  }

  zoom(factor, t = null) {
    if (!this.duration) return;
    const at = t ?? this.focusTime();
    this.setView(...zoomAt(this.v0, this.v1, at, factor, this.duration));
  }

  // Zooming with buttons or keys centres on the selected marker when it is in view.
  focusTime() {
    const m = this.memo.sel === 'endTime' ? this.endTime() : this.start;
    if (m >= this.v0 && m <= this.v1) return m;
    return (this.v0 + this.v1) / 2;
  }

  // First press: about a second around the marker. Each press after that: 4x closer.
  zoomToMarker(key) {
    if (!this.duration) return;
    this.memo.sel = key;
    const t = key === 'endTime' ? this.endTime() : this.start;
    const span = this.v1 - this.v0;
    const target = Math.max(0.05, Math.min(1, this.duration / 8));
    const visible = t >= this.v0 && t <= this.v1;
    let next;
    if (span > target * 1.01) next = target;
    else if (visible) next = span / 4;
    else next = span;
    this.setView(t - next / 2, t + next / 2);
    this.el.focus({ preventScroll: true });
  }

  // ---------- peaks ----------

  width() { return Math.max(50, Math.round(this.canvas.clientWidth * (window.devicePixelRatio || 1))); }

  request() {
    if (!this.el.isConnected) return;
    if (!this.ovPending && (!this.overview || Math.abs(this.overview.width - this.over.clientWidth) > 40)) {
      // Before the length is known (sound pad window), the overview reply also brings the duration.
      const ow = Math.max(50, this.over.clientWidth || 600);
      const ov = this.o.requestPeaks(0, this.duration || Infinity, ow, 'overview');
      if (ov) this.setPeaks(ov, 'overview'); else this.ovPending = true;
    }
    if (!this.duration) return;
    if (this.pending) { this.wantAgain = true; return; }
    const b = Math.min(4096, this.width());
    const pad = (this.v1 - this.v0) * 0.25; // a little either side, so small moves don't wait
    const t0 = Math.max(0, this.v0 - pad);
    const t1 = Math.min(this.duration, this.v1 + pad);
    const res = this.o.requestPeaks(t0, t1, Math.round(b * ((t1 - t0) / (this.v1 - this.v0))), 'detail');
    if (res) this.setPeaks(res, 'detail');
    else this.pending = true;
  }

  setPeaks(p, kind = 'detail') {
    if (!p) return;
    if (p.duration && !this.duration) this.setDuration(p.duration);
    if (kind === 'overview') {
      this.ovPending = false;
      this.overview = { ...p, width: this.over.clientWidth };
      this.memo.overview = this.overview;
    } else {
      this.detail = p;
      this.memo.detail = p;
      this.pending = false;
      if (this.wantAgain) { this.wantAgain = false; requestAnimationFrame(() => this.request()); }
    }
    this.draw();
  }

  // ---------- drawing ----------

  draw() {
    if (!this.el.isConnected) return;
    this.drawMain();
    this.drawOverview();
    this.readout();
  }

  colors() {
    const css = getComputedStyle(document.documentElement);
    const v = (n, d) => css.getPropertyValue(n).trim() || d;
    return { go: v('--go', '#2fbf71'), dim: '#3a4555', marker: '#f0a63a', text: v('--muted', '#8a93a5'), line: v('--line', '#2d3443'), sel: v('--accent-strong', '#7da5f0') };
  }

  drawMain() {
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h) return;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!this.duration) return;
    this.msg.textContent = this.detail || this.overview ? '' : 'Loading waveform…';
    const col = this.colors();
    const rulerH = 16;
    const wh = h - rulerH;
    const mid = wh / 2;
    const span = this.v1 - this.v0;
    const xOf = (t) => ((t - this.v0) / span) * w;
    const s = this.start;
    const e = this.endTime();
    const xs = xOf(s);
    const xe = xOf(e);

    // waveform: the detail peaks if they cover the view, otherwise the overview stretched
    const p = this.detail && this.detail.t0 <= this.v0 + span * 0.01 && this.detail.t1 >= this.v1 - span * 0.01 ? this.detail : (this.overview || this.detail);
    if (p) {
      const bw = (p.t1 - p.t0) / p.buckets;
      const first = Math.max(0, Math.floor((this.v0 - p.t0) / bw) - 1);
      const last = Math.min(p.buckets - 1, Math.ceil((this.v1 - p.t0) / bw) + 1);
      const amp = mid - 3;
      if (p.perBucket < 2) {
        // sample level: draw the waveform as a line
        for (const [from, to, colr] of [[-Infinity, s, col.dim], [s, e, col.go], [e, Infinity, col.dim]]) {
          ctx.strokeStyle = colr;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          let started = false;
          for (let i = first; i <= last; i++) {
            const t = p.t0 + (i + 0.5) * bw;
            if (t < from - bw || t > to + bw) continue;
            const x = xOf(t);
            const y = mid - p.maxs[i] * amp;
            if (started) ctx.lineTo(x, y); else { ctx.moveTo(x, y); started = true; }
          }
          ctx.stroke();
        }
      } else {
        const pxPer = (bw / span) * w;
        for (let i = first; i <= last; i++) {
          const t = p.t0 + i * bw;
          const x = xOf(t);
          ctx.fillStyle = t + bw / 2 >= s && t + bw / 2 <= e ? col.go : col.dim;
          const top = mid - p.maxs[i] * amp;
          const bot = mid - p.mins[i] * amp;
          ctx.fillRect(x, top, Math.max(1, pxPer), Math.max(1, bot - top));
        }
      }
    }
    // centre line
    ctx.fillStyle = 'rgba(255,255,255,.08)';
    ctx.fillRect(0, Math.round(mid), w, 1);
    // shade outside the region
    ctx.fillStyle = 'rgba(10, 12, 16, 0.5)';
    if (xs > 0) ctx.fillRect(0, 0, Math.min(w, xs), wh);
    if (xe < w) ctx.fillRect(Math.max(0, xe), 0, w - Math.max(0, xe), wh);
    // fades: darken outside the gain envelope and draw its shape
    const fades = [];
    if (this.canFade) fades.push({ key: 'fadeIn', len: this.fadeIn, t0: s, t1: this.fadeEnd(), handleT: this.fadeEnd(),
      gain: (t, len) => fadeInGain(this.fadeCurve, len > 0 ? (t - s) / len : 1), word: 'in' });
    if (this.canFadeOut) fades.push({ key: 'fadeOut', len: this.fadeOut, t0: this.fadeOutStart(), t1: e, handleT: this.fadeOutStart(),
      gain: (t, len) => fadeOutGain(this.fadeOutCurve, len > 0 ? (t - (e - len)) / len : 1), word: 'out' });
    for (const f of fades) {
      if (!(f.len > 0)) continue;
      const a = Math.max(0, Math.floor(xOf(f.t0)));
      const z = Math.min(w, Math.ceil(xOf(f.t1)));
      if (z <= a) continue;
      const amp = mid - 3;
      const len = f.t1 - f.t0;
      const gainAt = (x) => f.gain(this.v0 + (x / w) * span, len);
      ctx.fillStyle = 'rgba(10, 12, 16, 0.55)';
      for (const sign of [-1, 1]) {
        const edge = sign < 0 ? 0 : wh;
        ctx.beginPath();
        ctx.moveTo(a, edge);
        for (let x = a; x <= z; x += 1) ctx.lineTo(x, mid + sign * gainAt(x) * amp);
        ctx.lineTo(z, edge);
        ctx.closePath();
        ctx.fill();
      }
      ctx.strokeStyle = 'rgba(255,255,255,.75)';
      ctx.lineWidth = 1.5;
      for (const sign of [-1, 1]) {
        ctx.beginPath();
        for (let x = a; x <= z; x += 1) {
          const y = mid + sign * gainAt(x) * amp;
          if (x === a) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
    if (!this.o.readOnly) {
      for (const f of fades) {
        const xf = xOf(f.handleT);
        if (xf < -6 || xf > w + 6) continue;
        const active = this.memo.sel === f.key || this.hoverFade === f.key;
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = 'rgba(0,0,0,.6)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(xf, 6, active ? 5.5 : 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        const roomy = f.word === 'in' ? xf - xs > 70 : xe - xf > 70;
        if (active || (f.len > 0 && roomy)) {
          ctx.font = '600 11px system-ui, sans-serif';
          const d = span < 2 ? 3 : 2;
          const len = f.len < 60 ? `${f.len.toFixed(d)} s` : formatWaveTime(f.len, d);
          const text = f.len > 0 ? `Fade ${f.word} ${len}` : `Drag to fade ${f.word}`;
          const tw = ctx.measureText(text).width + 8;
          const want = f.word === 'in' ? xf + 8 : xf - 8 - tw;
          const lx = Math.max(2, Math.min(w - tw - 2, want));
          ctx.fillStyle = 'rgba(20, 22, 28, .85)';
          ctx.fillRect(lx, f.word === 'in' ? 32 : 50, tw, 16);
          ctx.fillStyle = '#fff';
          ctx.fillText(text, lx + 4, f.word === 'in' ? 44 : 62);
        }
      }
    }
    // markers
    const decimals = span < 0.2 ? 4 : 3;
    const drawMarker = (x, key, label) => {
      if (x < -20 || x > w + 20) return;
      const selected = this.memo.sel === key;
      ctx.fillStyle = col.marker;
      ctx.fillRect(Math.round(x) - 1, 0, 2, wh);
      ctx.beginPath();
      if (key === 'startTime') { ctx.moveTo(x - 1, 0); ctx.lineTo(x + 9, 0); ctx.lineTo(x - 1, 10); } else { ctx.moveTo(x + 1, 0); ctx.lineTo(x - 9, 0); ctx.lineTo(x + 1, 10); }
      ctx.closePath();
      ctx.fill();
      ctx.font = '600 11px system-ui, sans-serif';
      const text = `${label} ${formatWaveTime(key === 'startTime' ? s : e, decimals)}`;
      const tw = ctx.measureText(text).width + 8;
      let lx = key === 'startTime' ? x + 4 : x - 4 - tw;
      lx = Math.max(2, Math.min(w - tw - 2, lx));
      ctx.fillStyle = selected ? col.marker : 'rgba(20, 22, 28, .85)';
      ctx.fillRect(lx, 12, tw, 16);
      ctx.fillStyle = selected ? '#1a1205' : col.marker;
      ctx.fillText(text, lx + 4, 24);
    };
    drawMarker(xs, 'startTime', 'Start');
    drawMarker(xe, 'endTime', 'End');
    // playhead
    if (this.playPos != null && this.playPos >= this.v0 && this.playPos <= this.v1) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(Math.round(xOf(this.playPos)), 0, 1.5, wh);
    }
    // hover line
    if (this.hoverT != null && !this.dragging) {
      ctx.fillStyle = 'rgba(255,255,255,.25)';
      ctx.fillRect(Math.round(xOf(this.hoverT)), 0, 1, wh);
    }
    // ruler
    ctx.fillStyle = 'rgba(0,0,0,.25)';
    ctx.fillRect(0, wh, w, rulerH);
    const step = rulerStep(span, w);
    const dec = step < 0.001 ? 4 : step < 0.01 ? 3 : step < 0.1 ? 2 : step < 1 ? 1 : 0;
    ctx.fillStyle = col.text;
    ctx.strokeStyle = col.line;
    ctx.font = '10px system-ui, sans-serif';
    for (let t = Math.ceil(this.v0 / step) * step; t <= this.v1 + step * 0.001; t += step) {
      const x = Math.round(xOf(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, wh); ctx.lineTo(x, wh + 4); ctx.stroke();
      ctx.fillText(formatWaveTime(t, dec), x + 3, h - 4);
    }
  }

  drawOverview() {
    const c = this.over;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h || !this.duration) return;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const col = this.colors();
    const xOf = (t) => (t / this.duration) * w;
    const p = this.overview;
    if (p) {
      const mid = h / 2;
      const bw = w / p.buckets;
      ctx.fillStyle = col.dim;
      for (let i = 0; i < p.buckets; i++) {
        const top = mid - p.maxs[i] * (mid - 1);
        const bot = mid - p.mins[i] * (mid - 1);
        ctx.fillRect(i * bw, top, Math.max(1, bw), Math.max(1, bot - top));
      }
    }
    ctx.fillStyle = col.marker;
    ctx.fillRect(Math.round(xOf(this.start)), 0, 1, h);
    ctx.fillRect(Math.round(xOf(this.endTime())) - 1, 0, 1, h);
    const a = xOf(this.v0);
    const b = Math.max(a + 3, xOf(this.v1));
    ctx.fillStyle = 'rgba(125,165,240,.18)';
    ctx.fillRect(a, 0, b - a, h);
    ctx.strokeStyle = col.sel;
    ctx.lineWidth = 1;
    ctx.strokeRect(a + 0.5, 0.5, b - a - 1, h - 1);
    if (this.playPos != null) { ctx.fillStyle = '#fff'; ctx.fillRect(Math.round(xOf(this.playPos)), 0, 1, h); }
  }

  readout() {
    if (!this.duration) { this.read.textContent = ''; return; }
    const span = this.v1 - this.v0;
    const zoom = this.duration / span;
    const dec = span < 0.2 ? 4 : 3;
    const parts = [];
    if (zoom > 1.01) {
      parts.push(`${zoom >= 100 ? Math.round(zoom) : zoom.toFixed(zoom < 10 ? 1 : 0)}×`);
      parts.push(`${formatWaveTime(this.v0, dec)} – ${formatWaveTime(this.v1, dec)} (${span < 1 ? `${Math.round(span * 10000) / 10} ms` : `${span.toFixed(2)} s`})`);
    } else {
      parts.push('Whole file · scroll or pinch to zoom');
    }
    if (this.hoverT != null) parts.push(`Pointer ${formatWaveTime(this.hoverT, dec)}`);
    this.read.textContent = parts.join(' · ');
  }

  // ---------- interaction ----------

  timeAt(clientX) {
    const r = this.canvas.getBoundingClientRect();
    return this.v0 + ((clientX - r.left) / r.width) * (this.v1 - this.v0);
  }

  setMarker(key, t, final) {
    const d = this.duration;
    let v = Math.max(0, Math.min(d, t));
    const minGap = 0.001;
    if (key === 'startTime') v = Math.min(v, this.endTime() - minGap);
    else { v = Math.max(v, this.start + minGap); if (v >= d - 0.0005) v = 0; }
    v = roundT(v);
    if (key === 'startTime') this.start = v; else this.end = v;
    this.memo.sel = key;
    this.draw();
    this.o.onMarker?.(key, v, final);
  }

  wire() {
    this.el.addEventListener('click', (e) => {
      const b = e.target.closest('.wv-btn');
      if (!b) return;
      const a = b.dataset.a;
      if (a === 'in') this.zoom(0.5);
      else if (a === 'out') this.zoom(2);
      else if (a === 'fit') this.setView(0, this.duration);
      else if (a === 'start') this.zoomToMarker('startTime');
      else if (a === 'end') this.zoomToMarker('endTime');
    });
    this.canvas.addEventListener('wheel', (e) => {
      if (!this.duration) return;
      e.preventDefault();
      const span = this.v1 - this.v0;
      const w = this.canvas.clientWidth || 1;
      const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
      if (Math.abs(dx) > Math.abs(e.deltaY) || e.shiftKey) {
        const shift = (dx / w) * span;
        this.setView(this.v0 + shift, this.v1 + shift);
      } else {
        const k = e.ctrlKey ? 0.01 : 0.0025; // pinch on a trackpad arrives as ctrl+wheel
        this.zoom(Math.exp(e.deltaY * k), this.timeAt(e.clientX));
      }
    }, { passive: false });
    this.canvas.addEventListener('dblclick', (e) => { e.preventDefault(); this.zoom(0.25, this.timeAt(e.clientX)); });
    this.canvas.addEventListener('pointermove', (e) => {
      if (this.dragging) return;
      this.hoverT = this.timeAt(e.clientX);
      this.hoverFade = this.fadeNear(e.clientX, e.clientY);
      const near = this.hoverFade || this.markerNear(e.clientX);
      this.canvas.style.cursor = near ? 'ew-resize' : e.altKey ? 'grab' : 'crosshair';
      this.draw();
    });
    this.canvas.addEventListener('pointerleave', () => { this.hoverT = null; this.draw(); });
    this.canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    this.over.addEventListener('pointerdown', (e) => {
      if (!this.duration) return;
      const r = this.over.getBoundingClientRect();
      const span = this.v1 - this.v0;
      const move = (ev) => {
        const t = ((ev.clientX - r.left) / r.width) * this.duration;
        this.setView(t - span / 2, t + span / 2);
      };
      move(e);
      this.over.setPointerCapture(e.pointerId);
      const up = () => { this.over.removeEventListener('pointermove', move); this.over.removeEventListener('pointerup', up); };
      this.over.addEventListener('pointermove', move);
      this.over.addEventListener('pointerup', up);
    });
    this.el.addEventListener('keydown', (e) => this.onKey(e));
  }

  // 'fadeIn', 'fadeOut' or false: which fade handle (the dots along the top) is under the pointer.
  fadeNear(clientX, clientY) {
    if (this.o.readOnly) return false;
    const r = this.canvas.getBoundingClientRect();
    if (clientY - r.top > 16) return false;
    const xAt = (t) => ((t - this.v0) / (this.v1 - this.v0)) * r.width;
    const x = clientX - r.left;
    const dIn = this.canFade ? Math.abs(x - xAt(this.fadeEnd())) : Infinity;
    const dOut = this.canFadeOut ? Math.abs(x - xAt(this.fadeOutStart())) : Infinity;
    if (Math.min(dIn, dOut) > 8) return false;
    return dIn <= dOut ? 'fadeIn' : 'fadeOut';
  }

  setFadeOutLen(t, final) {
    let v = Math.max(0, Math.min(this.endTime() - this.start, this.endTime() - t));
    if (v < (this.v1 - this.v0) * 0.004) v = 0; // drag back onto the end marker to remove it
    v = roundT(v);
    this.fadeOut = v;
    this.memo.sel = 'fadeOut';
    this.draw();
    this.o.onMarker?.('fadeOut', v, final);
  }

  setFadeLen(t, final) {
    let v = Math.max(0, Math.min(this.endTime() - this.start, t - this.start));
    if (v < (this.v1 - this.v0) * 0.004) v = 0; // drag back onto the start marker to remove it
    v = roundT(v);
    this.fadeIn = v;
    this.memo.sel = 'fadeIn';
    this.draw();
    this.o.onMarker?.('fadeIn', v, final);
  }

  markerNear(clientX) {
    const r = this.canvas.getBoundingClientRect();
    const span = this.v1 - this.v0;
    const x = clientX - r.left;
    const xs = ((this.start - this.v0) / span) * r.width;
    const xe = ((this.endTime() - this.v0) / span) * r.width;
    const ds = Math.abs(x - xs);
    const de = Math.abs(x - xe);
    if (Math.min(ds, de) > 8) return null;
    return ds <= de ? 'startTime' : 'endTime';
  }

  onDown(e) {
    if (!this.duration || e.button !== 0) return;
    this.el.focus({ preventScroll: true });
    const span = this.v1 - this.v0;
    const r = this.canvas.getBoundingClientRect();
    const fadeKey = e.altKey ? false : this.fadeNear(e.clientX, e.clientY);
    if (fadeKey) {
      this.canvas.setPointerCapture(e.pointerId);
      this.dragging = true;
      const set = (t, final) => (fadeKey === 'fadeOut' ? this.setFadeOutLen(t, final) : this.setFadeLen(t, final));
      const move = (ev) => set(this.timeAt(ev.clientX), false);
      const up = (ev) => {
        this.dragging = false;
        this.canvas.removeEventListener('pointermove', move);
        this.canvas.removeEventListener('pointerup', up);
        set(this.timeAt(ev.clientX), true);
      };
      this.canvas.addEventListener('pointermove', move);
      this.canvas.addEventListener('pointerup', up);
      return;
    }
    let key = this.o.readOnly || e.altKey ? null : this.markerNear(e.clientX);
    if (!key && !this.o.readOnly && !e.altKey) {
      // Elsewhere: the nearest marker that is on screen jumps here.
      const t = this.timeAt(e.clientX);
      const sIn = this.start >= this.v0 && this.start <= this.v1;
      const eIn = this.endTime() >= this.v0 && this.endTime() <= this.v1;
      if (sIn && eIn) key = Math.abs(t - this.start) <= Math.abs(t - this.endTime()) ? 'startTime' : 'endTime';
      else if (sIn) key = 'startTime';
      else if (eIn) key = 'endTime';
    }
    this.canvas.setPointerCapture(e.pointerId);
    this.dragging = true;
    let move;
    if (key) {
      move = (ev) => this.setMarker(key, this.timeAt(ev.clientX), false);
      move(e);
    } else {
      // pan
      const x0 = e.clientX;
      const a0 = this.v0;
      this.canvas.style.cursor = 'grabbing';
      move = (ev) => {
        const dt = ((x0 - ev.clientX) / r.width) * span;
        this.setView(a0 + dt, a0 + dt + span);
      };
    }
    const up = (ev) => {
      this.dragging = false;
      this.canvas.removeEventListener('pointermove', move);
      this.canvas.removeEventListener('pointerup', up);
      this.canvas.style.cursor = 'crosshair';
      if (key) this.setMarker(key, this.timeAt(ev.clientX), true);
    };
    this.canvas.addEventListener('pointermove', move);
    this.canvas.addEventListener('pointerup', up);
  }

  static handlesKey(e) {
    if (e.metaKey || e.ctrlKey) return false;
    return ['ArrowLeft', 'ArrowRight', '+', '=', '-', '_', '0', '[', ']'].includes(e.key);
  }

  onKey(e) {
    if (!WaveView.handlesKey(e) || !this.duration) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === '+' || e.key === '=') this.zoom(0.5);
    else if (e.key === '-' || e.key === '_') this.zoom(2);
    else if (e.key === '0') this.setView(0, this.duration);
    else if (e.key === '[') this.zoomToMarker('startTime');
    else if (e.key === ']') this.zoomToMarker('endTime');
    else if (!this.o.readOnly) {
      const step = (e.shiftKey ? 0.01 : 0.001) * (e.key === 'ArrowLeft' ? -1 : 1);
      if (this.memo.sel === 'fadeIn') { this.setFadeLen(this.fadeEnd() + step, true); return; }
      if (this.memo.sel === 'fadeOut') { this.setFadeOutLen(this.fadeOutStart() + step, true); return; }
      const key = this.memo.sel || 'startTime';
      const cur = key === 'startTime' ? this.start : this.endTime();
      this.setMarker(key, cur + step, true);
      // keep the marker on screen
      const t = key === 'startTime' ? this.start : this.endTime();
      const span = this.v1 - this.v0;
      if (t < this.v0 || t > this.v1) this.setView(t - span / 2, t + span / 2);
    }
  }

  // Call before the view is removed, so a rebuilt view can take the keyboard back.
  destroy() {
    this.memo.refocus = this.el.contains(document.activeElement);
    this.ro.disconnect();
  }
}
