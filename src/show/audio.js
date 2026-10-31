// Web Audio backend: decodes files into buffers and plays them as voices.
import { dbToGain, VIDEO_EXT } from './model.js';
import { parseAiff, looksLikeAiff } from './aiff.js';
import { FxChain } from './fx.js';
import { corsMediaUrl as mediaUrl } from './video.js';
import { peaksFromChannels, peaksFromSummary } from './waveform.js';

const STREAMABLE = /\.(wav|wave|mp3|m4a|aac|flac|ogg|oga|opus)$/i;

// Min/max peaks per bucket from an AudioBuffer, for drawing waveforms.
function computePeaks(buf, buckets) {
  const len = buf.length;
  const per = Math.max(1, Math.floor(len / buckets));
  const mins = new Float32Array(buckets);
  const maxs = new Float32Array(buckets);
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  for (let b = 0; b < buckets; b++) {
    let lo = 1; let hi = -1;
    const start = b * per;
    const end = Math.min(len, start + per);
    const stride = Math.max(1, Math.floor((end - start) / 400));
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
  return { mins, maxs, duration: buf.duration };
}

function resamplePeaks(src, buckets) {
  if (src.mins.length === buckets) return src;
  const mins = new Float32Array(buckets);
  const maxs = new Float32Array(buckets);
  const ratio = src.mins.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const a = Math.floor(b * ratio);
    const z = Math.max(a + 1, Math.floor((b + 1) * ratio));
    let lo = 1; let hi = -1;
    for (let i = a; i < z && i < src.mins.length; i++) { if (src.mins[i] < lo) lo = src.mins[i]; if (src.maxs[i] > hi) hi = src.maxs[i]; }
    mins[b] = lo > hi ? 0 : lo;
    maxs[b] = lo > hi ? 0 : hi;
  }
  return { mins, maxs, duration: src.duration };
}

export class AudioBackend {
  constructor(api) {
    this.api = api;
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.channelStart = 0; // first output channel (0-based) of this bus's default pair
    this.outputs = new Map(); // per-track outputs: 'p:N' = channels N+1/N+2, 'm:N' = channel N+1 (mono)
    this.splitters = [];
    this.merger = null;
    this.masterLevel = 1;
    this.streamBytes = 50 * 1024 * 1024; // files larger than this stream from disk (0 = never)
    this.entries = new Map(); // absolute path -> { state, buffer, promise, error }
    this.peaks = new Map();
    this.resolve = (cue) => cue.file;
    this.listeners = new Set();
    this.voices = new Set();
    this.clock = { now: () => this.ctx.currentTime };
    this.meterBuf = new Float32Array(this.analyser.fftSize);
    // Cue Stream: everything this bus plays is also sent to the studio, which mixes it into the stream.
    this.tap = this.ctx.createGain();
    this.tapDest = this.ctx.createMediaStreamDestination();
    this.tap.connect(this.tapDest);
    this.applyRouting();
  }

  get tapStream() { return this.tapDest.stream; }

  onChange(fn) { this.listeners.add(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  async unlock() {
    if (this.ctx.state !== 'running') {
      try { await this.ctx.resume(); } catch { /* ignore */ }
    }
  }

  setResolver(fn) { this.resolve = fn; }

  pathFor(cue) { return cue?.type === 'audio' ? this.resolve(cue) : ''; }

  entry(cue) { return this.entries.get(this.pathFor(cue)) || null; }

  getDuration(cue) {
    const e = this.entry(cue);
    if (e?.state !== 'ready') return null;
    return e.stream ? e.duration : e.buffer.duration;
  }

  fileState(cue) {
    if (!cue.file) return 'none';
    return this.entry(cue)?.state || 'unloaded';
  }

  fileError(cue) { return this.entry(cue)?.error || null; }

  isVideo(cue) { return !!this.entry(cue)?.video; }

  ensureLoaded(cue) {
    const p = this.pathFor(cue);
    if (!p) return Promise.reject(new Error('No audio file chosen.'));
    return this.load(p);
  }

  load(p) {
    let e = this.entries.get(p);
    if (e && (e.state === 'ready' || e.state === 'loading')) return e.promise;
    e = { state: 'loading', buffer: null, error: null, promise: null, stream: false, duration: 0, info: null, peaks: null };
    this.entries.set(p, e);
    e.promise = (async () => {
      try {
        const size = this.api.fileSize ? await this.api.fileSize(p) : 0;
        if (size < 0) throw new Error('ENOENT: no such file');
        // Video clips (sound pad) always play from disk: the picture goes to the stream, the sound
        // through this bus.
        if (VIDEO_EXT.test(p)) {
          e.video = true;
          await this.probeStream(p, e, size);
          e.state = 'ready';
          return null;
        }
        if (this.streamBytes > 0 && size > this.streamBytes && STREAMABLE.test(p)) {
          await this.probeStream(p, e, size);
          e.state = 'ready';
          return null;
        }
        const bytes = await this.api.readBinary(p);
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        let buffer;
        if (looksLikeAiff(ab)) buffer = parseAiff(ab, this.ctx);
        else buffer = await this.ctx.decodeAudioData(ab);
        e.buffer = buffer;
        e.info = { channels: buffer.numberOfChannels, sampleRate: buffer.sampleRate };
        e.state = 'ready';
        return buffer;
      } catch (err) {
        e.state = 'error';
        const msg = String(err?.message || err);
        e.error = /ENOENT|no such file/i.test(msg) ? 'File not found' : /decode|Unable|EncodingError/i.test(msg) ? 'Unsupported or damaged audio file' : msg;
        throw new Error(e.error);
      } finally {
        this.emit();
      }
    })();
    e.promise.catch(() => {});
    this.emit();
    return e.promise;
  }

  forget(p) { this.entries.delete(p); this.peaks.delete(p); }

  // Long files play straight from disk. Their waveform is made from a one-off decode that is
  // then thrown away, so memory use stays low.
  probeStream(p, e, size) {
    return new Promise((resolve, reject) => {
      const el = e.video ? document.createElement('video') : new Audio();
      el.preload = 'metadata';
      el.crossOrigin = 'anonymous';
      el.addEventListener('loadedmetadata', () => {
        e.stream = true;
        e.duration = Number.isFinite(el.duration) ? el.duration : 0;
        if (e.video) e.frame = { width: el.videoWidth, height: el.videoHeight };
        e.url = mediaUrl(p);
        el.removeAttribute('src');
        el.load();
        resolve();
        e.size = size;
        // Video clips get their waveform only when someone opens it, so a bank of clips doesn't
        // read every file in full when a show opens.
        if (!e.video) this.decodePeaks(p, e);
      }, { once: true });
      el.addEventListener('error', () => reject(new Error(e.video ? 'Unable to decode: unsupported or damaged video file' : 'Unable to decode: unsupported or damaged audio file')), { once: true });
      el.src = mediaUrl(p);
    });
  }

  decodePeaks(p, e) {
    if (e.peaksLoading || e.peaks || this.streamPeaks === false || !(e.size < 400 * 1024 * 1024)) return;
    e.peaksLoading = true;
    this.api.readBinary(p)
      .then((bytes) => this.ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)))
      .then((buf) => {
        // 1 ms detail is kept for zooming; the audio itself is not.
        e.peaks = computePeaks(buf, Math.min(2000000, Math.max(1000, Math.ceil(buf.duration * 1000))));
        e.info = { channels: buf.numberOfChannels, sampleRate: buf.sampleRate };
        this.emit();
      })
      .catch(() => {});
  }

  // Min/max peaks per bucket for drawing a waveform.
  // Peaks for part of a file, for the zoomable waveform. Null until the file is ready.
  peaksRange(cue, t0, t1, buckets) {
    const e = this.entry(cue);
    if (e?.state !== 'ready') return null;
    const duration = e.stream ? e.duration : e.buffer.duration;
    const a = Math.max(0, Math.min(t0, duration));
    const b = Math.max(a + 1e-6, Math.min(t1, duration));
    const n = Math.max(1, Math.min(8192, Math.round(buckets)));
    let out;
    if (e.stream) {
      if (!e.peaks) { if (e.video) this.decodePeaks(this.pathFor(cue), e); return null; }
      out = peaksFromSummary(e.peaks, a, b, n);
    } else {
      const chans = [];
      for (let c = 0; c < e.buffer.numberOfChannels; c++) chans.push(e.buffer.getChannelData(c));
      out = peaksFromChannels(chans, e.buffer.sampleRate, a, b, n);
    }
    out.duration = duration;
    return out;
  }

  waveform(cue, buckets = 1200) {
    const p = this.pathFor(cue);
    const e = this.entries.get(p);
    if (e?.state !== 'ready') return null;
    const key = `${p}|${buckets}`;
    if (this.peaks.has(key)) return this.peaks.get(key);
    let out;
    if (e.stream) {
      if (!e.peaks) return null;
      out = resamplePeaks(e.peaks, buckets);
    } else {
      out = computePeaks(e.buffer, buckets);
    }
    this.peaks.set(key, out);
    return out;
  }


  play(cue, { offset = 0, volumeDb = 0, segment, loops = 1, destination = null }) {
    const e = this.entry(cue);
    if (e?.state !== 'ready') return null;
    const dest = destination || this.outputNode(cue.output || '');
    const v = e.stream
      ? new StreamVoice(this, e.url, segment, loops, volumeDb, cue.pan || 0, dest, cue.fx, !!e.video)
      : new Voice(this, e.buffer, segment, loops, volumeDb, cue.pan || 0, dest, cue.fx);
    v.start(offset);
    this.voices.add(v);
    return v;
  }

  setMasterDb(db) {
    const t = this.ctx.currentTime;
    this.masterLevel = dbToGain(db);
    for (const n of [this.master, ...this.outputs.values()]) {
      n.gain.cancelScheduledValues(t);
      n.gain.setTargetAtTime(this.masterLevel, t, 0.02);
    }
  }

  // The node a track should feed for its chosen output ('' = this bus's default channels).
  outputNode(spec) {
    if (!spec || !/^[pm]:\d+$/.test(spec)) return this.master;
    let n = this.outputs.get(spec);
    if (!n) {
      n = this.ctx.createGain();
      n.gain.value = this.masterLevel;
      if (spec.startsWith('m:')) {
        n.channelCount = 1;
        n.channelCountMode = 'explicit';
        n.channelInterpretation = 'speakers';
      }
      this.outputs.set(spec, n);
      this.applyRouting();
    }
    return n;
  }

  async listOutputs() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      let n = 0;
      return devices
        .filter((d) => d.kind === 'audiooutput')
        .map((d) => {
          const label = d.label || (d.deviceId === 'default' ? 'System Default' : `Output ${++n}`);
          return { id: d.deviceId, label, dante: /dante/i.test(label) };
        });
    } catch {
      return [{ id: 'default', label: 'System Default' }];
    }
  }

  async setOutputDevice(id) {
    if (typeof this.ctx.setSinkId !== 'function') return false;
    let ok = true;
    try {
      await this.ctx.setSinkId(!id || id === 'default' ? '' : id);
    } catch {
      ok = false;
    }
    this.applyRouting();
    return ok;
  }

  // Number of output channels the current device offers (a Dante Virtual Soundcard can offer up to 64).
  get maxChannels() {
    return Math.max(2, this.ctx.destination.maxChannelCount || 2);
  }

  // Plays this bus on output channels start+1 and start+2 (e.g. Dante outputs 3-4 for start = 2).
  setChannelStart(start) {
    this.channelStart = Math.max(0, start | 0);
    this.applyRouting();
  }

  // Patches the default bus and every per-track output onto the device's channels.
  applyRouting() {
    const dest = this.ctx.destination;
    const max = this.maxChannels;
    for (const sp of this.splitters) { try { sp.disconnect(); } catch { /* ignore */ } }
    this.splitters = [];
    if (this.merger) { try { this.merger.disconnect(); } catch { /* ignore */ } }
    const sources = [['', this.master], ...this.outputs];
    for (const [, node] of sources) {
      try { node.disconnect(); } catch { /* ignore */ }
      node.connect(this.analyser); // the meter hears every output
      node.connect(this.tap);
    }
    try {
      dest.channelCount = max;
      dest.channelCountMode = 'explicit';
      dest.channelInterpretation = max > 2 ? 'discrete' : 'speakers';
    } catch { /* keep the device defaults */ }
    const merger = this.ctx.createChannelMerger(Math.max(2, max));
    merger.connect(dest);
    this.merger = merger;
    for (const [spec, node] of sources) {
      const kind = spec ? spec[0] : 'p';
      let ch = spec ? Number(spec.slice(2)) : this.channelStart;
      if (kind === 'm') {
        if (ch >= max) ch = 0;
        node.connect(merger, 0, ch);
      } else {
        ch = Math.max(0, Math.min(ch, max - 2));
        const sp = this.ctx.createChannelSplitter(2);
        node.connect(sp);
        sp.connect(merger, 0, ch);
        sp.connect(merger, 1, ch + 1);
        this.splitters.push(sp);
      }
    }
  }


  // Peak level of the master bus in dBFS.
  meter() {
    this.analyser.getFloatTimeDomainData(this.meterBuf);
    let peak = 0;
    for (let i = 0; i < this.meterBuf.length; i++) {
      const a = Math.abs(this.meterBuf[i]);
      if (a > peak) peak = a;
    }
    return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  }

  get sampleRate() { return this.ctx.sampleRate; }
}

// One playing instance of an audio cue.
class Voice {
  constructor(backend, buffer, segment, loops, volumeDb, pan, destination = null, fx = null) {
    this.backend = backend;
    this.ctx = backend.ctx;
    this.buffer = buffer;
    this.seg = segment;
    this.loops = loops;
    this.total = segment.length * loops;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = dbToGain(volumeDb);
    this.panner = this.ctx.createStereoPanner();
    this.panner.pan.value = Math.max(-1, Math.min(1, pan));
    // source -> EQ / compressor / limiter -> volume -> pan -> bus
    this.fx = new FxChain(this.ctx);
    this.fx.update(fx);
    this.fx.output.connect(this.gain);
    this.gain.connect(this.panner);
    this.panner.connect(destination || backend.master);
    // Post-fader tap for this cue's own level meter.
    this.meterNode = this.ctx.createAnalyser();
    this.meterNode.fftSize = 512;
    this.panner.connect(this.meterNode);
    this.meterBuf = null;
    this.source = null;
    this.startedAt = 0;
    this.startOffset = 0;
    this.paused = false;
    this.finished = false;
  }

  start(offset) {
    if (this.finished || this.seg.length <= 0) return;
    const t = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    const within = offset % this.seg.length;
    if (this.loops !== 1) {
      src.loop = true;
      src.loopStart = this.seg.start;
      src.loopEnd = this.seg.end;
      src.start(t, this.seg.start + within);
      if (Number.isFinite(this.total)) src.stop(t + (this.total - offset));
    } else {
      src.start(t, this.seg.start + within, this.seg.length - within);
    }
    src.connect(this.fx.input);
    this.source = src;
    this.startedAt = t;
    this.startOffset = offset;
  }

  position() {
    if (this.paused) return this.startOffset;
    return this.startOffset + (this.ctx.currentTime - this.startedAt);
  }

  killSource(at) {
    if (!this.source) return;
    try { this.source.stop(at); } catch { /* already stopped */ }
    const s = this.source;
    this.source = null;
    s.onended = () => { try { s.disconnect(); } catch { /* ignore */ } };
  }

  pause(db) {
    if (this.paused || this.finished) return;
    this.startOffset = this.position();
    this.paused = true;
    const t = this.ctx.currentTime;
    this.gain.gain.cancelScheduledValues(t);
    this.gain.gain.setValueAtTime(this.gain.gain.value, t);
    this.gain.gain.linearRampToValueAtTime(0, t + 0.01);
    this.killSource(t + 0.012);
    this.pausedGain = dbToGain(db);
  }

  resume() {
    if (!this.paused || this.finished) return;
    this.paused = false;
    const t = this.ctx.currentTime;
    this.gain.gain.cancelScheduledValues(t);
    this.gain.gain.setValueAtTime(0, t);
    this.gain.gain.linearRampToValueAtTime(this.pausedGain ?? 1, t + 0.01);
    if (this.startOffset < this.total) this.start(this.startOffset);
  }

  stop(fadeTime = 0) {
    if (this.finished) return;
    this.finished = true;
    const t = this.ctx.currentTime;
    const fade = Math.max(0.008, fadeTime);
    const g = this.gain.gain;
    if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(t);
    else { g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); }
    g.linearRampToValueAtTime(0, t + fade);
    this.killSource(t + fade + 0.005);
    setTimeout(() => {
      try { this.gain.disconnect(); this.panner.disconnect(); this.fx.disconnect(); this.meterNode.disconnect(); } catch { /* ignore */ }
      this.backend.voices.delete(this);
    }, (fade + 0.2) * 1000);
  }

  setVolumeNow(db) {
    if (this.finished) return;
    const target = dbToGain(db);
    if (this.paused) { this.pausedGain = target; return; }
    const t = this.ctx.currentTime;
    const g = this.gain.gain;
    if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(t);
    else g.cancelScheduledValues(t);
    g.setTargetAtTime(target, t, 0.012);
  }

  rampVolume(dbValues, duration) {
    if (this.finished || this.paused) return;
    const t = this.ctx.currentTime;
    const g = this.gain.gain;
    const curve = new Float32Array(dbValues.map(dbToGain));
    if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(t);
    else g.cancelScheduledValues(t);
    try {
      g.setValueCurveAtTime(curve, t + 0.001, Math.max(0.01, duration));
    } catch {
      g.setValueAtTime(curve[curve.length - 1], t);
    }
  }

  // Jump to `offset` seconds into this voice's playback (including loops).
  seek(offset) {
    if (this.finished) return;
    const t = Math.max(0, Math.min(offset, this.total));
    if (this.paused) { this.startOffset = t; return; }
    const now = this.ctx.currentTime;
    const g = this.gain.gain;
    const level = g.value;
    this.killSource(now + 0.006);
    g.cancelScheduledValues(now);
    g.setValueAtTime(level, now);
    g.linearRampToValueAtTime(0, now + 0.005);
    g.linearRampToValueAtTime(level, now + 0.015);
    if (t < this.total) this.start(t);
  }

  // Peak level of this voice over the last ~10 ms, in dBFS (after its level and EQ).
  peakDb() {
    if (this.finished) return -Infinity;
    if (!this.meterBuf) this.meterBuf = new Float32Array(this.meterNode.fftSize);
    this.meterNode.getFloatTimeDomainData(this.meterBuf);
    let peak = 0;
    for (let i = 0; i < this.meterBuf.length; i++) { const a = Math.abs(this.meterBuf[i]); if (a > peak) peak = a; }
    return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  }

  // Live changes to the track's EQ and dynamics.
  setFx(fx) {
    if (!this.finished) this.fx.update(fx);
  }

  setPan(pan) {
    this.panner.pan.setTargetAtTime(Math.max(-1, Math.min(1, pan)), this.ctx.currentTime, 0.02);
  }
}

// A voice that plays a long file straight from disk through an <audio> element, or a video clip
// through a <video> element (its sound comes here; the studio draws its picture).
class StreamVoice extends Voice {
  constructor(backend, url, segment, loops, volumeDb, pan, destination, fx, video = false) {
    super(backend, null, segment, loops, volumeDb, pan, destination, fx);
    this.video = video;
    this.el = video ? document.createElement('video') : new Audio();
    if (video) this.el.playsInline = true;
    this.el.crossOrigin = 'anonymous';
    this.el.preload = 'auto';
    this.el.src = url;
    this.node = this.ctx.createMediaElementSource(this.el);
    this.node.connect(this.fx.input);
    this.loopIndex = 0;
    this.loopTimer = null;
    this.token = 0;
  }

  start(offset) {
    if (this.finished || this.seg.length <= 0) return;
    const token = ++this.token;
    this.loopIndex = Math.floor(offset / this.seg.length);
    const within = offset % this.seg.length;
    const go = () => {
      if (token !== this.token) return;
      this.el.currentTime = this.seg.start + within;
      this.el.play().catch(() => {});
    };
    if (this.el.readyState >= 1) go(); else this.el.addEventListener('loadedmetadata', go, { once: true });
    this.source = true;
    this.startedAt = this.ctx.currentTime;
    this.startOffset = offset;
    clearInterval(this.loopTimer);
    this.loopTimer = setInterval(() => this.checkLoop(), 20);
  }

  checkLoop() {
    if (this.el.paused || this.finished) return;
    if (this.el.currentTime >= this.seg.end - 0.025 || this.el.ended) {
      const more = !Number.isFinite(this.loops) || this.loopIndex < this.loops - 1;
      if (more) { this.loopIndex += 1; this.el.currentTime = this.seg.start; if (this.el.paused) this.el.play().catch(() => {}); } else this.el.pause();
    }
  }

  killSource(at) {
    if (!this.source) return;
    this.source = null;
    const token = ++this.token;
    clearInterval(this.loopTimer);
    setTimeout(() => { if (token === this.token) this.el.pause(); }, Math.max(0, (at - this.ctx.currentTime) * 1000));
  }

  seek(offset) {
    if (this.finished) return;
    const t = Math.max(0, Math.min(offset, this.total));
    if (this.paused) { this.startOffset = t; return; }
    this.loopIndex = Math.floor(t / this.seg.length);
    this.el.currentTime = this.seg.start + (t % this.seg.length);
    this.startedAt = this.ctx.currentTime;
    this.startOffset = t;
  }

  stop(fadeTime = 0) {
    const already = this.finished;
    super.stop(fadeTime);
    if (already) return;
    setTimeout(() => {
      clearInterval(this.loopTimer);
      this.el.pause();
      this.el.removeAttribute('src');
      this.el.load();
      try { this.node.disconnect(); } catch { /* ignore */ }
    }, (Math.max(0.008, fadeTime) + 0.25) * 1000);
  }
}
