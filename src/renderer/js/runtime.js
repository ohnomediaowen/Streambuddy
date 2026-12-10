// Live runtimes for sources: owns the media elements / streams that the
// compositor draws and the audio nodes the mixer controls.
import { mediaUrl, hostVideo, unhostVideo } from './dom.js';
import { CueCamClient } from './cuecam.js';
import { drawTimer, frameKey } from './timer.js';

const IS_WIN = navigator.userAgent.includes('Windows');
const IS_MAC = navigator.userAgent.includes('Macintosh');

export const SOURCE_TYPES = {
  screen: { label: 'Screen or window', icon: 'screen', video: true, audio: false },
  camera: { label: 'Camera (webcam, Iriun, NDI, capture card)', icon: 'camera', video: true, audio: false },
  phone: { label: 'Phone camera (over Wi-Fi)', icon: 'phone', video: true, audio: true },
  cuecam: { label: 'CueCam camera (from the CueCam app)', icon: 'phone', video: true, audio: false },
  show_video: { label: 'Show video (video and image cues)', icon: 'film', video: true, audio: true },
  show_audio: { label: 'Show audio (cues, sound pad, playlist)', icon: 'cues', video: false, audio: true },
  audio_in: { label: 'Microphone / audio input', icon: 'mic', video: false, audio: true },
  audio_out: { label: 'Desktop audio', icon: 'desktopAudio', video: false, audio: true },
  image: { label: 'Image', icon: 'image', video: true, audio: false },
  media: { label: 'Video or audio file', icon: 'film', video: true, audio: true },
  timer: { label: 'Countdown timer', icon: 'clock', video: true, audio: false },
  text: { label: 'Text', icon: 'text', video: true, audio: false },
  color: { label: 'Color', icon: 'color', video: true, audio: false },
  browser: { label: 'Browser source (alerts, chat)', icon: 'globe', video: true, audio: false },
  chat: { label: 'Chat on stream', icon: 'chat', video: true, audio: false },
  scene: { label: 'Scene', icon: 'layers', video: true, audio: false },
  unsupported: { label: 'Unsupported OBS source', icon: 'warn', video: true, audio: false },
};

function stopStream(stream) { if (stream) for (const t of stream.getTracks()) t.stop(); }

class BaseRuntime {
  constructor(src, ctx) {
    this.src = src; this.ctx = ctx; this.ready = false; this.status = ''; this.el = null;
    this.nativeW = 0; this.nativeH = 0; this.hasAudio = false;
  }
  async init() {}
  onActivate() {}
  setLive() {}
  destroy() { this.ctx.audio.detach(this.src.id); if (this.el && this.el.tagName === 'VIDEO') unhostVideo(this.el); }
  get drawable() { return this.ready ? this.el : null; }
}

class VideoStreamRuntime extends BaseRuntime {
  _useStream(stream) {
    stopStream(this.stream);
    this.stream = stream;
    const v = this.el || document.createElement('video');
    v.muted = true; v.playsInline = true; v.autoplay = true;
    v.srcObject = new MediaStream(stream.getVideoTracks());
    v.onloadedmetadata = () => { this.nativeW = v.videoWidth; this.nativeH = v.videoHeight; this.ready = true; this.status = ''; this.ctx.onChange(); };
    v.onresize = () => { this.nativeW = v.videoWidth; this.nativeH = v.videoHeight; };
    hostVideo(v);
    v.play().catch(() => {});
    this.el = v;
    const vt = stream.getVideoTracks()[0];
    if (vt) vt.onended = () => { this.ready = false; this.status = 'Capture ended — open properties to pick it again'; this.ctx.onChange(); };
    const at = stream.getAudioTracks();
    if (at.length) {
      this.hasAudio = true;
      this.ctx.audio.attach(this.src.id, this.ctx.audio.ctx.createMediaStreamSource(new MediaStream(at)));
    } else {
      this.hasAudio = false;
      this.ctx.audio.detach(this.src.id);
    }
  }
  destroy() { super.destroy(); stopStream(this.stream); if (this.el) this.el.srcObject = null; }
}

class ScreenRuntime extends VideoStreamRuntime {
  async init() {
    const s = this.src.settings || {};
    let id = s.captureId;
    const list = await window.api.captureSources().catch(() => []);
    let match = id && list.find((x) => x.id === id);
    if (!match && (s.captureName || s.hint)) {
      const needle = (s.captureName || s.hint).toLowerCase();
      match = list.find((x) => x.name.toLowerCase() === needle) || list.find((x) => needle && x.name.toLowerCase().includes(needle));
    }
    if (!match && s.captureKind === 'screen' && !s.captureId && this.src.needsSetup) {
      match = list.find((x) => x.kind === 'screen');
    }
    if (!match) { this.status = 'Choose a screen or window in properties'; return; }
    if (match.id !== s.captureId || match.name !== s.captureName) {
      this.ctx.patchSettings(this.src.id, { captureId: match.id, captureName: match.name });
    }
    const fps = this.ctx.fps();
    const wantAudio = IS_WIN && s.captureAudio && match.kind === 'screen';
    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: wantAudio ? { mandatory: { chromeMediaSource: 'desktop' } } : false,
          video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: match.id, maxFrameRate: fps, maxWidth: 3840, maxHeight: 2160 } },
        });
      } catch (legacyErr) {
        // newer Electron: route through getDisplayMedia with the main-process picker
        await window.api.setCaptureTarget({ id: match.id, audio: wantAudio });
        stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: fps }, audio: wantAudio });
      }
      this._useStream(stream);
      if (this.src.needsSetup) this.ctx.clearNeedsSetup(this.src.id);
    } catch (e) {
      this.status = IS_MAC ? 'Screen recording permission needed (System Settings → Privacy & Security)' : `Capture failed: ${e.message}`;
    }
  }
}

class CameraRuntime extends VideoStreamRuntime {
  async init() {
    const s = this.src.settings || {};
    await window.api.askMedia('camera');
    let devices = await navigator.mediaDevices.enumerateDevices();
    let cams = devices.filter((d) => d.kind === 'videoinput');
    if (cams.length && !cams[0].label) {
      // labels are hidden until permission is granted once
      try { stopStream(await navigator.mediaDevices.getUserMedia({ video: true })); } catch (e) { /* ignore */ }
      devices = await navigator.mediaDevices.enumerateDevices();
      cams = devices.filter((d) => d.kind === 'videoinput');
    }
    let dev = cams.find((d) => d.deviceId === s.deviceId);
    if (!dev && (s.label || s.hint)) {
      const needle = String(s.label || s.hint).toLowerCase().split(':')[0];
      dev = cams.find((d) => d.label.toLowerCase() === needle) || cams.find((d) => needle && d.label.toLowerCase().includes(needle));
    }
    if (!dev && this.src.needsSetup) dev = cams[0];
    if (!dev && !s.deviceId) dev = cams[0];
    if (!dev) { this.status = cams.length ? 'Camera not found — choose one in properties' : 'No camera detected'; return; }
    if (dev.deviceId !== s.deviceId) this.ctx.patchSettings(this.src.id, { deviceId: dev.deviceId, label: dev.label });
    const [w, hgt] = String(s.resolution || '1920x1080').split('x').map(Number);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: dev.deviceId }, width: { ideal: w }, height: { ideal: hgt }, frameRate: { ideal: this.ctx.fps() } },
        audio: false,
      });
      this._useStream(stream);
      if (this.src.needsSetup) this.ctx.clearNeedsSetup(this.src.id);
    } catch (e) {
      this.status = `Camera unavailable: ${e.message}`;
    }
  }
}

class AudioInRuntime extends BaseRuntime {
  async init() {
    const s = this.src.settings || {};
    this.hasAudio = true;
    await window.api.askMedia('microphone');
    let devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    if (devices.length && !devices[0].label) {
      try { stopStream(await navigator.mediaDevices.getUserMedia({ audio: true })); } catch (e) { /* ignore */ }
      devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    }
    let dev = devices.find((d) => d.deviceId === s.deviceId);
    if (!dev && s.label) dev = devices.find((d) => d.label === s.label);
    if (!dev) dev = devices.find((d) => d.deviceId === 'default') || devices[0];
    if (!dev) { this.status = 'No microphone detected'; return; }
    if (dev.deviceId !== s.deviceId) this.ctx.patchSettings(this.src.id, { deviceId: dev.deviceId, label: dev.label });
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: dev.deviceId }, echoCancellation: false, noiseSuppression: !!s.noiseSuppression, autoGainControl: false, channelCount: 2 },
        video: false,
      });
      this.ctx.audio.attach(this.src.id, this.ctx.audio.ctx.createMediaStreamSource(this.stream));
      this.ready = true;
      if (this.src.needsSetup) this.ctx.clearNeedsSetup(this.src.id);
    } catch (e) { this.status = `Microphone unavailable: ${e.message}`; }
  }
  destroy() { super.destroy(); stopStream(this.stream); }
}

class AudioOutRuntime extends BaseRuntime {
  async init() {
    this.hasAudio = true;
    if (!IS_WIN) {
      this.status = IS_MAC
        ? 'macOS can’t capture desktop audio directly. Install a loopback device (e.g. BlackHole) and add it as a Microphone source.'
        : 'Desktop audio capture isn’t available on this system. Add a monitor device as a Microphone source.';
      return;
    }
    try {
      let stream = null;
      // Leave Cue Stream's own sound out of Desktop audio where the system allows it
      // (restrictOwnAudio); otherwise the show's playback would reach the stream twice.
      const sc = navigator.mediaDevices.getSupportedConstraints ? navigator.mediaDevices.getSupportedConstraints() : {};
      if (sc.restrictOwnAudio) {
        try {
          await window.api.setCaptureTarget({ audio: true });
          stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 1, width: 16, height: 16 }, audio: { restrictOwnAudio: true, suppressLocalAudioPlayback: false } });
          if (!stream.getAudioTracks().length) { stopStream(stream); stream = null; }
        } catch (e) { stream = null; }
      }
      if (!stream) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { mandatory: { chromeMediaSource: 'desktop' } },
            video: { mandatory: { chromeMediaSource: 'desktop', maxWidth: 16, maxHeight: 16, maxFrameRate: 1 } },
          });
        } catch (legacyErr) {
          await window.api.setCaptureTarget({ audio: true });
          stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 1 }, audio: true });
        }
      }
      const at = stream.getAudioTracks()[0];
      const st = at && at.getSettings ? at.getSettings() : {};
      this.excludesOwn = st.restrictOwnAudio === true;
      if (!stream.getAudioTracks().length) throw new Error('no audio track');
      for (const t of stream.getVideoTracks()) { t.stop(); stream.removeTrack(t); }
      this.stream = stream;
      this.ctx.audio.attach(this.src.id, this.ctx.audio.ctx.createMediaStreamSource(stream));
      this.ready = true;
    } catch (e) { this.status = `Desktop audio unavailable: ${e.message}`; }
  }
  destroy() { super.destroy(); stopStream(this.stream); }
}

class ImageRuntime extends BaseRuntime {
  async init() {
    const s = this.src.settings || {};
    if (!s.file) { this.status = 'Choose an image file in properties'; return; }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => { this.nativeW = img.naturalWidth; this.nativeH = img.naturalHeight; this.ready = true; this.status = ''; this.ctx.onChange(); };
    img.onerror = () => { this.status = `Can’t open ${s.file}`; this.ctx.onChange(); };
    img.src = mediaUrl(s.file);
    this.el = img;
  }
}

class MediaRuntime extends BaseRuntime {
  async init() {
    const s = this.src.settings || {};
    const url = s.url || s.file;
    if (!url) { this.status = 'Choose a video or audio file in properties'; return; }
    const v = document.createElement('video');
    v.crossOrigin = 'anonymous';
    v.playsInline = true;
    v.loop = !!s.loop;
    v.preload = 'metadata';
    this.url = mediaUrl(url);
    v.src = this.url;
    v.onloadedmetadata = () => {
      this.nativeW = v.videoWidth; this.nativeH = v.videoHeight;
      this.ready = true; this.status = this.nativeW ? '' : '(audio only)';
      this.ctx.onChange();
    };
    v.onerror = () => { if (!this.unloaded) { this.status = `Can’t play ${url}`; this.ctx.onChange(); } };
    hostVideo(v);
    this.el = v;
    this.hasAudio = true;
    try {
      this.ctx.audio.attach(this.src.id, this.ctx.audio.ctx.createMediaElementSource(v));
    } catch (e) { /* audio graph unavailable */ }
    // Only plays while its scene is on air (setLive). Off air it is fully unloaded after a short grace
    // period: a paused video still holds a hardware decoder and its buffers, and with many videos across
    // scenes the decoders ran out, which froze the live picture and sound for seconds.
    this.live = false;
    this.unloaded = false;
    // Diagnostics: note every stall while on air (what, how many videos are loaded, how heavy the page is).
    this._stallAt = 0;
    const note = (kind) => {
      if (!this.live || this.unloaded) return;
      const now = performance.now();
      if (now - this._stallAt < 1500) return;
      this._stallAt = now;
      let loaded = 0;
      for (const r of this.ctx.mediaRuntimes ? this.ctx.mediaRuntimes() : []) if (r.el && !r.unloaded) loaded++;
      try { window.api.log(`[video] ${kind} on "${(this.src.name || this.src.id)}" t=${v.currentTime.toFixed(1)}s ready=${v.readyState} loadedVideos=${loaded}`); } catch (e) { /* no log */ }
    };
    v.addEventListener('waiting', () => note('waiting'));
    v.addEventListener('stalled', () => note('stalled'));
  }
  _load() {
    clearTimeout(this._unloadTimer);
    const v = this.el;
    if (!v || !this.unloaded) return;
    this.unloaded = false;
    v.preload = 'auto';
    v.src = this.url;
  }
  _unload() {
    const v = this.el;
    if (!v || this.live || this.unloaded) return;
    this.unloaded = true;
    v.pause();
    v.removeAttribute('src');
    v.load();
  }
  setLive(on) {
    const v = this.el;
    if (!v || on === this.live) return;
    this.live = on;
    if (on) {
      this._load();
      v.preload = 'auto';
      if ((this.src.settings || {}).restartOnActivate !== false && v.readyState >= 1 && v.currentTime > 0.05) { try { v.currentTime = 0; } catch (e) { /* not seekable yet */ } }
      v.play().catch(() => {});
      return;
    }
    v.pause();
    clearTimeout(this._unloadTimer);
    this._unloadTimer = setTimeout(() => this._unload(), 3000);
  }
  get drawable() { return this.ready && this.nativeW ? this.el : null; }
  onActivate() {
    const s = this.src.settings || {};
    this.live = true;
    this._load();
    if (this.el && s.restartOnActivate !== false) { if (this.el.currentTime > 0.05 || this.el.ended) this.el.currentTime = 0; this.el.play().catch(() => {}); } else if (this.el) this.el.play().catch(() => {});
  }
  destroy() { super.destroy(); clearTimeout(this._unloadTimer); if (this.el) { this.el.pause(); this.el.removeAttribute('src'); this.el.load(); } }
}

class TextRuntime extends BaseRuntime {
  async init() { this.el = document.createElement('canvas'); this.render(); this.ready = true; }
  render() {
    const s = this.src.settings || {};
    const c = this.el;
    const g = c.getContext('2d');
    const size = Math.max(6, s.size || 64);
    const font = `${s.italic ? 'italic ' : ''}${s.bold ? '700 ' : '400 '}${size}px "${(s.font || 'Arial').replace(/"/g, '')}", system-ui, sans-serif`;
    g.font = font;
    const lines = String(s.text ?? '').split('\n');
    const lh = Math.round(size * 1.25);
    const pad = s.outline ? Math.ceil((s.outlineSize || 2) + 2) : 2;
    const w = Math.max(1, Math.ceil(Math.max(...lines.map((l) => g.measureText(l).width), 1)) + pad * 2);
    const hgt = Math.max(1, lh * lines.length + pad * 2);
    c.width = w; c.height = hgt;
    g.font = font;
    g.textBaseline = 'top';
    g.lineJoin = 'round';
    if (s.background && s.background !== 'transparent') { g.fillStyle = s.background; g.fillRect(0, 0, w, hgt); }
    lines.forEach((line, i) => {
      const lw = g.measureText(line).width;
      const x = s.align === 'center' ? (w - lw) / 2 : s.align === 'right' ? w - pad - lw : pad;
      const y = pad + i * lh + (lh - size) / 2;
      if (s.outline) { g.strokeStyle = s.outlineColor || '#000'; g.lineWidth = (s.outlineSize || 2) * 2; g.strokeText(line, x, y); }
      g.fillStyle = s.color || '#fff';
      g.fillText(line, x, y);
    });
    this.nativeW = w; this.nativeH = hgt;
  }
}

class TimerRuntime extends BaseRuntime {
  // The picture of the shared countdown timer (controls: View > Countdown Timer).
  async init() {
    const s = this.src.settings || {};
    this.el = document.createElement('canvas');
    this.el.width = this.nativeW = Math.max(64, Math.round(s.width || 1920));
    this.el.height = this.nativeH = Math.max(36, Math.round(s.height || 1080));
    this.key = '';
    this.ready = true;
  }
  get drawable() {
    const hub = this.ctx.timer;
    if (!hub || !this.el) return null;
    const { frame, settings } = hub.frame();
    const key = frameKey(frame, settings, this.el.width, this.el.height);
    if (key !== this.key) { this.key = key; drawTimer(this.el.getContext('2d'), this.el.width, this.el.height, frame, settings); }
    return this.el;
  }
}

class ColorRuntime extends BaseRuntime {
  async init() { this.ready = true; this.updateSize(); }
  updateSize() {
    const s = this.src.settings || {};
    const H = this.ctx.canvasSize('horizontal');
    this.nativeW = s.width || H.width; this.nativeH = s.height || H.height;
  }
  get drawable() { return null; }
}

class BrowserRuntime extends BaseRuntime {
  async init() {
    const s = this.src.settings || {};
    this.nativeW = s.width || 800; this.nativeH = s.height || 600;
    this.el = document.createElement('canvas');
    this.el.width = this.nativeW; this.el.height = this.nativeH;
    if (!s.url) { this.status = 'Enter a URL in properties'; return; }
    this.status = 'Loading…';
    await window.api.browser.create({ id: this.src.id, url: s.url, width: this.nativeW, height: this.nativeH, css: s.css || '', fps: s.fps || 30, audio: !!s.playAudio });
  }
  frame({ width, height, data }) {
    const c = this.el;
    if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const img = new ImageData(width, height);
    const src32 = new Uint32Array(bytes.buffer, bytes.byteOffset, (bytes.byteLength / 4) | 0);
    const dst32 = new Uint32Array(img.data.buffer);
    // BGRA -> RGBA
    for (let i = 0; i < dst32.length; i++) {
      const p = src32[i];
      dst32[i] = (p & 0xff00ff00) | ((p & 0xff) << 16) | ((p >>> 16) & 0xff);
    }
    c.getContext('2d').putImageData(img, 0, 0);
    if (!this.ready) { this.ready = true; this.status = ''; this.ctx.onChange(); }
  }
  destroy() { super.destroy(); window.api.browser.destroy(this.src.id); }
}

// Draws the combined chat feed onto the canvas (great for vertical streams).
const PLAT_COLORS = { twitch: '#a970ff', youtube: '#ff3355', kick: '#53fc18', tiktok: '#25f4ee', facebook: '#4c8dff', instagram: '#ff4f9a', discord: '#7b86ff', custom: '#9aa6b8' };
class ChatRuntime extends BaseRuntime {
  async init() {
    this.el = document.createElement('canvas');
    this.render();
    this.ready = true;
    if (this.ctx.chat) this.off = this.ctx.chat.onMessage(() => this.render());
    this.timer = setInterval(() => { if ((this.src.settings || {}).fadeAfter) this.render(); }, 1000);
  }
  render() {
    const s = this.src.settings || {};
    const W = s.width || 520, H = s.height || 720;
    const c = this.el;
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    this.nativeW = W; this.nativeH = H;
    const g = c.getContext('2d');
    g.clearRect(0, 0, W, H);
    const size = s.size || 30, pad = Math.round(size * 0.5), lh = Math.round(size * 1.3);
    const font = `600 ${size}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    const bodyFont = `400 ${size}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    const now = Date.now();
    let msgs = this.ctx.chat ? this.ctx.chat.messages.slice(-(s.maxMessages || 12)) : [];
    if (s.fadeAfter) msgs = msgs.filter((m) => now - m.time < s.fadeAfter * 1000);
    // lay out bottom-up with word wrap
    const blocks = [];
    for (const m of msgs) {
      g.font = font;
      const aw = g.measureText(m.author + '  ').width + (s.showPlatform !== false ? size * 0.8 : 0);
      g.font = bodyFont;
      const words = String(m.text).split(/\s+/);
      const lines = []; let line = ''; let first = true;
      for (const w of words) {
        const test = line ? line + ' ' + w : w;
        const max = W - pad * 2 - (first ? aw : 0);
        if (g.measureText(test).width > max && line) { lines.push({ t: line, first }); first = false; line = w; } else line = test;
      }
      lines.push({ t: line, first });
      blocks.push({ m, aw, lines });
    }
    let y = H - pad;
    const drawn = [];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const hgt = blocks[i].lines.length * lh + pad * 0.6;
      if (y - hgt < 0) break;
      y -= hgt;
      drawn.push({ ...blocks[i], y });
    }
    for (const b of drawn) {
      const hgt = b.lines.length * lh + pad * 0.4;
      if (s.background && s.background !== 'transparent') {
        g.fillStyle = s.background;
        const r = Math.round(size * 0.35);
        g.beginPath(); g.roundRect ? g.roundRect(pad * 0.4, b.y, W - pad * 0.8, hgt, r) : g.rect(pad * 0.4, b.y, W - pad * 0.8, hgt); g.fill();
      }
      g.textBaseline = 'top';
      let x = pad;
      const ty = b.y + pad * 0.3;
      const pc = PLAT_COLORS[b.m.platform] || PLAT_COLORS.custom;
      if (s.showPlatform !== false) { g.fillStyle = pc; g.beginPath(); g.arc(x + size * 0.25, ty + lh / 2 - size * 0.08, size * 0.22, 0, Math.PI * 2); g.fill(); x += size * 0.8; }
      g.font = font; g.fillStyle = b.m.color || pc; g.fillText(b.m.author, x, ty + (lh - size) / 2);
      g.font = bodyFont; g.fillStyle = s.textColor || '#ffffff';
      b.lines.forEach((ln, i) => g.fillText(ln.t, ln.first ? pad + b.aw : pad, ty + i * lh + (lh - size) / 2));
    }
  }
  destroy() { super.destroy(); if (this.off) this.off(); clearInterval(this.timer); }
}

// A phone connected over the network (see phones.js). Waits for the phone if it isn't connected yet.
class PhoneRuntime extends BaseRuntime {
  async init() {
    const s = this.src.settings || {};
    this.el = hostVideo(document.createElement('video'));
    this.el.muted = true; this.el.playsInline = true; this.el.autoplay = true;
    this.el.onresize = () => { this.nativeW = this.el.videoWidth; this.nativeH = this.el.videoHeight; this.ctx.onChange(); };
    this.el.onloadedmetadata = this.el.onresize;
    this.off = this.ctx.phones.onChange(() => this.sync());
    if (!s.phoneId) { this.status = 'Choose a phone in properties'; return; }
    this.sync();
  }
  sync() {
    const s = this.src.settings || {};
    const stream = s.phoneId ? this.ctx.phones.streamFor(s.phoneId) : null;
    if (stream === this.stream) return;
    this.stream = stream;
    if (!stream) {
      this.ready = false;
      this.el.srcObject = null;
      this.ctx.audio.detach(this.src.id);
      this.hasAudio = false;
      const name = this.ctx.phones.nameFor(s.phoneId) || s.phoneName || 'the phone';
      this.status = `Waiting for ${name} — open the camera page on it (Broadcast › Connect a Phone Camera)`;
      this.ctx.onChange();
      return;
    }
    this.el.srcObject = new MediaStream(stream.getVideoTracks());
    this.el.play().catch(() => {});
    const at = stream.getAudioTracks();
    if (at.length && s.useAudio !== false) {
      this.hasAudio = true;
      this.ctx.audio.attach(this.src.id, this.ctx.audio.ctx.createMediaStreamSource(new MediaStream(at)));
    } else { this.hasAudio = false; this.ctx.audio.detach(this.src.id); }
    this.ready = true;
    this.status = '';
    this.ctx.onChange();
  }
  get drawable() { return this.ready && this.nativeW ? this.el : null; }
  destroy() { super.destroy(); if (this.off) this.off(); if (this.el) this.el.srcObject = null; }
}

// A camera from the CueCam app (Camera 1-4 slot). Plays over WebRTC inside this window, so it is as fast as a
// normal camera; CueCam's rotate / mirror / flip settings are applied here as the picture is drawn.
// A camera stays connected this long after it leaves the screen, so switching back to it is instant
// and cameras don't reconnect during a show. The phone stops sending only after this.
const CAMERA_IDLE_MS = 120000;

class CueCamRuntime extends BaseRuntime {
  async init() {
    const s = this.src.settings || {};
    this.slot = Math.max(1, Math.min(8, s.slot | 0 || 1));
    this.video = hostVideo(document.createElement('video'));
    this.video.muted = true; this.video.playsInline = true; this.video.autoplay = true;
    this.el = this.video;                      // BaseRuntime.destroy() un-hosts this
    this.canvas = document.createElement('canvas');
    this.cfg = {};
    this.video.onresize = () => { this._dims(); this.ctx.onChange(); };
    this.video.onloadedmetadata = this.video.onresize;
    this.status = `Waiting for CueCam Camera ${this.slot}…`;
    this.client = new CueCamClient({
      host: '127.0.0.1', port: s.port | 0 || 5757, slot: this.slot,
      onStream: (stream) => this._stream(stream),
      onSource: (m) => { this.cfg = m.config || {}; this._dims(); this.ctx.onChange(); },
      onStatus: (t) => { if (!this.ready) { this.status = t; this.ctx.onChange(); } },
      onMjpeg: (url) => this._mjpeg(url),
    });
    this.client.videoTime = () => (this.ready ? this.video.currentTime : 0);
    // Only connect while a scene that shows this camera is on screen (preview or program); the phone
    // and CueCam stop streaming to Cue Stream two minutes after it is hidden (CAMERA_IDLE_MS).
    this._on = false; this._used = 0;
    this._idle = setInterval(() => { if (this._on && performance.now() - this._used > CAMERA_IDLE_MS) this._sleep(); }, 1500);
    this.status = `CueCam Camera ${this.slot}: starts when it is in a scene`;
  }
  _wake() {
    if (this._on) return;
    this._on = true; this.status = `Waiting for CueCam Camera ${this.slot}…`;
    this.client.start();
  }
  _sleep() {
    this._on = false;
    this.client.stop();
    this.ready = false; this.video.srcObject = null;
    this.status = `CueCam Camera ${this.slot}: starts when it is in a scene`;
  }
  _stream(stream) {
    if (!stream) {
      if (this.ready) { this.ready = false; this.video.srcObject = null; this.status = `Reconnecting to CueCam Camera ${this.slot}…`; this.ctx.onChange(); }
      return;
    }
    this.video.srcObject = stream;
    this.video.play().catch(() => {});
    this.ready = true; this.status = '';
    this._dims(); this.ctx.onChange();
  }
  // Fallback picture: CueCam's MJPEG stream over local HTTP (no WebRTC / UDP needed).
  _mjpeg(url) {
    if (!url) { if (this.img) { this.img.onload = null; this.img.removeAttribute('src'); } this.img = null; this.mj = false; this.ready = false; return; }
    this.video.srcObject = null;
    const img = this.img = new Image();
    img.crossOrigin = 'anonymous';   // else the canvas is tainted and captureStream (going live) throws
    this.mj = true; this.ready = false;
    img.onload = () => { if (this.img !== img) return; this.ready = true; this.status = ''; this._dims(); this.ctx.onChange(); };
    img.onerror = () => { if (this.img === img) { this.ready = false; this.status = `Can’t load CueCam Camera ${this.slot}…`; this.ctx.onChange(); } };
    img.src = url;
  }
  _dims() {
    const vw = this.mj && this.img ? this.img.naturalWidth : this.video.videoWidth, vh = this.mj && this.img ? this.img.naturalHeight : this.video.videoHeight;
    if (!vw || !vh) return;
    const swap = !this.mj && (this.cfg.rotation | 0) % 180 !== 0;   // MJPEG frames arrive already rotated by CueCam
    this.nativeW = swap ? vh : vw; this.nativeH = swap ? vw : vh;
  }
  get drawable() {
    const v = this.mj && this.img ? this.img : this.video;
    this._used = performance.now();
    if (!this._on) this._wake();
    const vw = this.mj ? v.naturalWidth : v.videoWidth, vh = this.mj ? v.naturalHeight : v.videoHeight;
    if (!this.ready || !vw) return null;
    const c = this.mj ? {} : this.cfg, rot = ((c.rotation | 0) % 360 + 360) % 360;
    this._dims();
    if (!this.mj && !rot && !c.mirror && !c.flip) return v;
    const cw = this.nativeW, ch = this.nativeH;
    const cv = this.canvas;
    if (cv.width !== cw) cv.width = cw;
    if (cv.height !== ch) cv.height = ch;
    const g = cv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.translate(cw / 2, ch / 2);
    g.scale(c.mirror ? -1 : 1, c.flip ? -1 : 1);
    g.rotate(rot * Math.PI / 180);
    g.drawImage(v, -vw / 2, -vh / 2, vw, vh);
    return cv;
  }
  destroy() { clearInterval(this._idle); if (this.client) this.client.stop(); super.destroy(); if (this.video) this.video.srcObject = null; }
}

// Video and image cues from the show (show-video.js). Every Show video source shows the same output.
class ShowVideoRuntime extends BaseRuntime {
  async init() {
    const st = this.ctx.show.stage;
    this.el = st.canvas;
    const s = this.src.settings || {};
    const H = this.ctx.canvasSize('horizontal');
    st.setSize(s.width || H.width, s.height || H.height);
    st.background = s.background || '';
    this.nativeW = st.canvas.width; this.nativeH = st.canvas.height;
    // Its own tap of the stage's sound, so removing this source never cuts another one.
    this.tap = this.ctx.audio.ctx.createGain();
    st.out.connect(this.tap);
    this.hasAudio = true;
    this.ctx.audio.attach(this.src.id, this.tap);
    this.ready = true;
  }
  get drawable() { this.ctx.show.stage.render(); return this.el; }
  destroy() { super.destroy(); try { this.ctx.show.stage.out.disconnect(this.tap); } catch (e) { /* gone */ } }
}

// Everything the show plays (cue audio, sound pad, playlist), as one mixer channel.
class ShowAudioRuntime extends BaseRuntime {
  async init() {
    this.hasAudio = true;
    this.status = 'Waiting for the show to load…';
    await this.ctx.show.whenReady();
    const streams = this.ctx.show.streams();
    if (!streams) { this.status = 'The show did not load'; return; }
    const s = this.src.settings || {};
    const pick = s.bus && s.bus !== 'all' ? [s.bus] : ['cues', 'pad', 'playlist'];
    const ac = this.ctx.audio.ctx;
    this.sum = ac.createGain();
    this.nodes = pick.filter((k) => streams[k]).map((k) => { const n = ac.createMediaStreamSource(streams[k]); n.connect(this.sum); return n; });
    this.ctx.audio.attach(this.src.id, this.sum);
    this.ready = true;
    this.status = '';
    this.ctx.onChange();
  }
  get drawable() { return null; }
  destroy() { super.destroy(); for (const n of this.nodes || []) { try { n.disconnect(); } catch (e) { /* gone */ } } }
}

class NullRuntime extends BaseRuntime {
  async init() {
    if (this.src.type === 'unsupported') this.status = `OBS source type “${this.src.obsType || '?'}” isn’t supported`;
    this.ready = true;
  }
  get drawable() { return null; }
}

const CLASSES = {
  screen: ScreenRuntime, camera: CameraRuntime, audio_in: AudioInRuntime, audio_out: AudioOutRuntime,
  image: ImageRuntime, media: MediaRuntime, timer: TimerRuntime, text: TextRuntime, color: ColorRuntime, browser: BrowserRuntime, chat: ChatRuntime,
  phone: PhoneRuntime, cuecam: CueCamRuntime, show_video: ShowVideoRuntime, show_audio: ShowAudioRuntime,
  scene: NullRuntime, unsupported: NullRuntime,
};

export class RuntimeManager {
  constructor(ctx) {
    this.ctx = ctx;
    this.ctx.mediaRuntimes = () => this.mediaRuntimes();
    this.map = new Map();
    window.api.on.browserFrame((f) => { const r = this.map.get(f.id); if (r && r.frame) r.frame(f); });
    window.api.on.browserError((e) => { const r = this.map.get(e.id); if (r) { r.status = `Page failed to load: ${e.message}`; ctx.onChange(); } });
  }

  get(id) { return this.map.get(id); }
  mediaRuntimes() { return [...this.map.values()].filter((r) => r instanceof MediaRuntime); }

  ensure(src) {
    let r = this.map.get(src.id);
    if (r) return r;
    const C = CLASSES[src.type] || NullRuntime;
    r = new C(src, this.ctx);
    this.map.set(src.id, r);
    r.init().catch((e) => { r.status = e.message; }).finally(() => this.ctx.onChange());
    return r;
  }

  // Tells every source whether it is on air (see Compositor.liveSourceIds).
  syncLive(ids) {
    for (const [id, r] of this.map) r.setLive(ids.has(id));
  }

  // Recreate after settings changed
  reload(src) {
    const old = this.map.get(src.id);
    if (old && (src.type === 'text' || src.type === 'chat') && old.render) { old.src = src; old.render(); this.ctx.onChange(); return old; }
    if (old && src.type === 'color') { old.src = src; old.updateSize(); this.ctx.onChange(); return old; }
    if (old) { old.destroy(); this.map.delete(src.id); }
    return this.ensure(src);
  }

  remove(id) {
    const r = this.map.get(id);
    if (r) { r.destroy(); this.map.delete(id); }
  }

  sync(collection) {
    for (const src of Object.values(collection.sources)) {
      const r = this.map.get(src.id);
      if (r) r.src = src; else this.ensure(src);
    }
    for (const id of [...this.map.keys()]) if (!collection.sources[id]) this.remove(id);
  }
}
