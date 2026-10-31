// Control-side video backend: probes video/image files and drives the output window.
import { dbToGain } from './model.js';

export function mediaUrl(path) {
  // A test harness running outside Electron can provide its own URL mapping.
  if (typeof globalThis.__cuelineMediaUrl === 'function') return globalThis.__cuelineMediaUrl(path);
  return `media://local/${encodeURIComponent(path)}`;
}

// The studio's media URL (sb://media), which is CORS-enabled. Anything loaded with
// crossOrigin='anonymous' (streamed audio routed through Web Audio, video pads drawn onto the
// program) must use this: the show runs on sb://app, so media:// is another origin and Chromium
// refuses those loads, which made every playlist track show "Error".
export function corsMediaUrl(path) {
  if (typeof globalThis.__cuelineMediaUrl === 'function') return globalThis.__cuelineMediaUrl(path);
  return `sb://media/?p=${encodeURIComponent(path)}`;
}

export class VideoBackend {
  constructor(api) {
    this.api = api;
    this.entries = new Map(); // path -> { state, duration, width, height, thumb, error, promise }
    this.resolve = (cue) => cue.file;
    this.listeners = new Set();
    this.seq = 0;
    this.beforePlay = () => {}; // set by the app to open the output window on demand
  }

  onChange(fn) { this.listeners.add(fn); }
  emit() { for (const fn of this.listeners) fn(); }
  setResolver(fn) { this.resolve = fn; }
  pathFor(cue) { return cue?.file ? this.resolve(cue) : ''; }
  entry(cue) { return this.entries.get(this.pathFor(cue)) || null; }

  getDuration(cue) {
    const e = this.entry(cue);
    if (e?.state !== 'ready') return null;
    return cue.type === 'image' ? 0 : e.duration;
  }

  fileState(cue) {
    if (!cue.file) return 'none';
    return this.entry(cue)?.state || 'unloaded';
  }

  fileError(cue) { return this.entry(cue)?.error || null; }

  ensureLoaded(cue) {
    const p = this.pathFor(cue);
    if (!p) return Promise.reject(new Error(`No ${cue.type} file chosen.`));
    return this.load(p, cue.type);
  }

  forget(p) { this.entries.delete(p); }

  load(p, kind) {
    let e = this.entries.get(p);
    if (e && (e.state === 'ready' || e.state === 'loading')) return e.promise;
    e = { state: 'loading', duration: 0, width: 0, height: 0, thumb: null, error: null, promise: null };
    this.entries.set(p, e);
    e.promise = (kind === 'image' ? this.probeImage(p, e) : this.probeVideo(p, e))
      .then(() => { e.state = 'ready'; })
      .catch((err) => {
        e.state = 'error';
        e.error = String(err?.message || err);
        throw new Error(e.error);
      })
      .finally(() => this.emit());
    e.promise.catch(() => {});
    this.emit();
    return e.promise;
  }

  async probeImage(p, e) {
    const img = new Image();
    img.src = mediaUrl(p);
    try { await img.decode(); } catch { throw new Error('File not found or not a supported image'); }
    e.width = img.naturalWidth;
    e.height = img.naturalHeight;
    e.thumb = thumbFrom(img, img.naturalWidth, img.naturalHeight);
  }

  probeVideo(p, e) {
    return new Promise((resolve, reject) => {
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.muted = true;
      const done = (err) => {
        v.removeAttribute('src');
        v.load();
        if (err) reject(err); else resolve();
      };
      v.addEventListener('error', () => {
        const code = v.error?.code;
        done(new Error(code === 4 ? 'File not found or video format not supported (use H.264 MP4 or WebM)' : 'Video could not be loaded'));
      }, { once: true });
      v.addEventListener('loadedmetadata', () => {
        e.duration = Number.isFinite(v.duration) ? v.duration : 0;
        e.width = v.videoWidth;
        e.height = v.videoHeight;
        v.currentTime = Math.min(1, e.duration / 10);
      }, { once: true });
      v.addEventListener('seeked', () => {
        try { e.thumb = thumbFrom(v, v.videoWidth, v.videoHeight); } catch { /* thumbnail is optional */ }
        done();
      }, { once: true });
      v.src = mediaUrl(p);
    });
  }

  play(cue, { offset = 0, volumeDb = 0, opacity = 1, segment = null, loops = 1, total = Infinity }) {
    const p = this.pathFor(cue);
    if (!p) return null;
    this.beforePlay();
    const id = ++this.seq;
    const send = (cmd) => this.api.videoCmd({ ...cmd, id });
    send({
      type: 'play', kind: cue.type, url: mediaUrl(p), offset, segment, loops, total,
      volumeDb, opacity, fadeIn: cue.fadeIn || 0, fadeOut: cue.fadeOut || 0, fit: cue.fit || 'contain',
      mute: !!cue.mute, layer: cue.layer || 1,
    });
    return {
      stop: (fade = 0) => send({ type: 'stop', fade }),
      pause: () => send({ type: 'pause' }),
      resume: () => send({ type: 'resume' }),
      seek: (t) => send({ type: 'seek', t }),
      setVolumeNow: (db) => send({ type: 'set', param: 'volume', value: db }),
      rampVolume: (values, duration) => send({ type: 'ramp', param: 'volume', values, duration }),
      setOpacityNow: (v) => send({ type: 'set', param: 'opacity', value: v }),
      rampOpacity: (values, duration) => send({ type: 'ramp', param: 'opacity', values, duration }),
      setPan: () => {},
    };
  }

  clear() { this.api.videoCmd({ type: 'clear' }); }
}

function thumbFrom(source, w, h) {
  if (!w || !h) return null;
  const tw = 320;
  const th = Math.round((tw * h) / w);
  const c = document.createElement('canvas');
  c.width = tw;
  c.height = th;
  c.getContext('2d').drawImage(source, 0, 0, tw, th);
  return c.toDataURL('image/jpeg', 0.7);
}

// Routes each cue to the audio or the video backend.
export function createMediaBackend(audio, video) {
  const pick = (cue) => (cue.type === 'audio' ? audio : video);
  return {
    getDuration: (cue) => pick(cue).getDuration(cue),
    ensureLoaded: (cue) => pick(cue).ensureLoaded(cue),
    play: (cue, opts) => pick(cue).play(cue, opts),
    fileState: (cue) => pick(cue).fileState(cue),
    fileError: (cue) => pick(cue).fileError(cue),
    entry: (cue) => pick(cue).entry(cue),
    forget: (cue) => pick(cue).forget(pick(cue).pathFor(cue)),
  };
}

export { dbToGain };
