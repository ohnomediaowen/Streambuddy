// Video and image cues as a studio source. The show sends the same commands it sends to its
// video output window (see src/show/output.js); this stage plays them into a canvas that any
// scene can use, and its sound goes into the studio mixer.
import { mediaUrl, hostVideo, unhostVideo } from './dom.js';

const dbToGain = (db) => (db <= -60 ? 0 : Math.min(1, Math.pow(10, db / 20)));

// media://local/<encoded path> (the show's URLs) -> the studio's CORS-enabled media URL, so the
// program canvas stays readable by the encoder.
function studioUrl(url) {
  const m = /^media:\/\/local\/(.+)$/.exec(url || '');
  return m ? mediaUrl(decodeURIComponent(m[1])) : url;
}

export class ShowVideoStage {
  constructor(audioCtx) {
    this.actx = audioCtx;
    this.out = audioCtx.createGain(); // every layer's sound, before the mixer
    this.layers = new Map();
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1920;
    this.canvas.height = 1080;
    this.g = this.canvas.getContext('2d');
    this.background = '';
    this.lastRender = 0;
    this.timer = null;
    this.listeners = new Set();
  }

  setSize(w, h) {
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; this.blank = false; }
  }

  get active() { return this.layers.size > 0; }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  handle(cmd) {
    try {
      switch (cmd.type) {
        case 'play': this.play(cmd); break;
        case 'stop': this.stop(cmd); break;
        case 'pause': this.pause(cmd); break;
        case 'resume': this.resume(cmd); break;
        case 'seek': this.seek(cmd); break;
        case 'set': { const L = this.layers.get(cmd.id); if (L) { L.ramps[cmd.param] = null; this.apply(L, cmd.param, cmd.value); } break; }
        case 'ramp': { const L = this.layers.get(cmd.id); if (L && !L.stopping) this.setRamp(L, cmd.param, cmd.values, cmd.duration); break; }
        case 'clear': for (const L of [...this.layers.values()]) this.remove(L); break;
        default: break;
      }
    } catch (e) { console.error('show video command failed', cmd.type, e); }
    if (this.layers.size) this.startTicking();
    this.emit();
  }

  apply(L, param, value) {
    L.values[param] = value;
    if (param === 'volume' && L.gain) L.gain.gain.setTargetAtTime(L.mute ? 0 : dbToGain(value), this.actx.currentTime, 0.01);
  }

  setRamp(L, param, values, duration, onDone = null) {
    if (!values || !values.length) return;
    if (duration <= 0.005) { this.apply(L, param, values[values.length - 1]); L.ramps[param] = null; if (onDone) onDone(); return; }
    L.ramps[param] = { values, start: performance.now(), duration: duration * 1000, onDone, pausedAt: L.paused ? performance.now() : null };
  }

  mediaPos(L, t) {
    const seg = L.segment;
    if (!seg || seg.length <= 0) return 0;
    return seg.start + (t % seg.length);
  }

  play(cmd) {
    this.stop({ id: cmd.id, fade: 0 });
    let el;
    if (cmd.kind === 'image') {
      el = new Image();
      el.crossOrigin = 'anonymous';
      el.decoding = 'async';
      el.src = studioUrl(cmd.url);
    } else {
      el = document.createElement('video');
      el.crossOrigin = 'anonymous';
      el.preload = 'auto';
      el.playsInline = true;
      el.src = studioUrl(cmd.url);
      hostVideo(el);
    }
    const L = {
      id: cmd.id, kind: cmd.kind, el, mute: !!cmd.mute, fit: cmd.fit || 'contain',
      z: (cmd.layer || 1) * 100000 + (cmd.id % 100000),
      segment: cmd.segment, loops: cmd.loops ?? 1,
      loopIndex: cmd.segment && cmd.segment.length > 0 ? Math.floor((cmd.offset || 0) / cmd.segment.length) : 0,
      values: { opacity: 0, volume: cmd.volumeDb ?? 0 },
      ramps: { opacity: null, volume: null },
      fadeOut: cmd.fadeOut || 0, paused: false, stopping: false, gain: null, node: null,
    };
    if (L.kind === 'video') {
      try {
        L.node = this.actx.createMediaElementSource(el);
        L.gain = this.actx.createGain();
        L.node.connect(L.gain);
        L.gain.connect(this.out);
      } catch (e) { /* audio graph unavailable: picture only */ }
    }
    this.layers.set(cmd.id, L);
    this.apply(L, 'volume', cmd.volumeDb ?? 0);
    const target = cmd.opacity ?? 1;
    const fadeIn = Math.max(0, (cmd.fadeIn || 0) - (cmd.offset || 0));
    if (fadeIn > 0.01) this.setRamp(L, 'opacity', [0, target], fadeIn);
    else this.apply(L, 'opacity', target);
    if (L.kind === 'video') {
      const start = () => {
        el.currentTime = this.mediaPos(L, cmd.offset || 0);
        if (!L.paused) el.play().catch(() => {});
      };
      if (el.readyState >= 1) start(); else el.addEventListener('loadedmetadata', start, { once: true });
    }
  }

  remove(L) {
    this.layers.delete(L.id);
    if (L.kind === 'video') {
      L.el.pause();
      unhostVideo(L.el);
      L.el.removeAttribute('src');
      L.el.load();
      try { L.node.disconnect(); L.gain.disconnect(); } catch (e) { /* already gone */ }
    }
  }

  stop(cmd) {
    const L = this.layers.get(cmd.id);
    if (!L || L.stopping) return;
    const fade = Math.max(cmd.fade || 0, L.fadeOut || 0);
    if (fade <= 0.01) { this.remove(L); return; }
    L.stopping = true;
    if (L.paused) { L.paused = false; if (L.kind === 'video') L.el.play().catch(() => {}); }
    this.setRamp(L, 'opacity', [L.values.opacity, 0], fade, () => this.remove(L));
    if (L.kind === 'video') this.setRamp(L, 'volume', [L.values.volume, -60], fade);
  }

  pause(cmd) {
    const L = this.layers.get(cmd.id);
    if (!L || L.paused || L.stopping) return;
    L.paused = true;
    if (L.kind === 'video') L.el.pause();
    const now = performance.now();
    for (const r of Object.values(L.ramps)) if (r && r.pausedAt == null) r.pausedAt = now;
  }

  resume(cmd) {
    const L = this.layers.get(cmd.id);
    if (!L || !L.paused) return;
    L.paused = false;
    if (L.kind === 'video') L.el.play().catch(() => {});
    const now = performance.now();
    for (const r of Object.values(L.ramps)) if (r && r.pausedAt != null) { r.start += now - r.pausedAt; r.pausedAt = null; }
  }

  seek(cmd) {
    const L = this.layers.get(cmd.id);
    if (!L || L.kind !== 'video') return;
    if (L.segment && L.segment.length > 0) L.loopIndex = Math.floor(cmd.t / L.segment.length);
    L.el.currentTime = this.mediaPos(L, cmd.t);
  }

  tick() {
    const now = performance.now();
    for (const L of [...this.layers.values()]) {
      for (const param of ['opacity', 'volume']) {
        const r = L.ramps[param];
        if (!r || r.pausedAt != null) continue;
        const t = Math.min(1, (now - r.start) / r.duration);
        const pos = t * (r.values.length - 1);
        const i = Math.floor(pos);
        const v = i >= r.values.length - 1 ? r.values[r.values.length - 1] : r.values[i] + (r.values[i + 1] - r.values[i]) * (pos - i);
        this.apply(L, param, v);
        if (t >= 1) { L.ramps[param] = null; if (r.onDone) r.onDone(); }
      }
      if (L.kind === 'video' && !L.paused && L.segment && L.segment.length > 0 && this.layers.has(L.id)) {
        if (L.el.currentTime >= L.segment.end - 0.03 || L.el.ended) {
          const more = L.loops === null || L.loops === Infinity || L.loopIndex < (L.loops ?? 1) - 1;
          if (more) { L.loopIndex += 1; L.el.currentTime = L.segment.start; if (L.el.paused) L.el.play().catch(() => {}); } else if (!L.el.paused) L.el.pause();
        }
      }
    }
    if (!this.layers.size) { clearInterval(this.timer); this.timer = null; this.emit(); }
  }

  startTicking() {
    if (!this.timer) this.timer = setInterval(() => this.tick(), 15);
  }

  // Draws the layers; called by the compositor through each Show video source.
  render() {
    const now = performance.now();
    if (now - this.lastRender < 8) return;
    this.lastRender = now;
    const { canvas: c, g } = this;
    if (!this.layers.size) {
      // Nothing playing: clear once, not every frame.
      if (!this.blank) { g.clearRect(0, 0, c.width, c.height); this.blank = true; }
      return;
    }
    this.blank = false;
    g.clearRect(0, 0, c.width, c.height);
    if (this.background && this.layers.size) { g.fillStyle = this.background; g.fillRect(0, 0, c.width, c.height); }
    const list = [...this.layers.values()].sort((a, b) => a.z - b.z);
    for (const L of list) {
      const el = L.el;
      const w = L.kind === 'video' ? el.videoWidth : el.naturalWidth;
      const hgt = L.kind === 'video' ? el.videoHeight : el.naturalHeight;
      if (!w || !hgt) continue;
      if (L.kind === 'video' && el.readyState < 2) continue;
      const a = Math.max(0, Math.min(1, L.values.opacity));
      if (a <= 0) continue;
      let dw = c.width, dh = c.height;
      if (L.fit === 'contain' || L.fit === 'cover') {
        const s = L.fit === 'contain' ? Math.min(c.width / w, c.height / hgt) : Math.max(c.width / w, c.height / hgt);
        dw = w * s; dh = hgt * s;
      } else if (L.fit === 'none') { dw = w; dh = hgt; }
      g.globalAlpha = a;
      try { g.drawImage(el, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh); } catch (e) { /* frame not ready */ }
    }
    g.globalAlpha = 1;
  }
}
