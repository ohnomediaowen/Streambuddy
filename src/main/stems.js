// Records every audio source as its own lossless file while Cue Stream records, plus a session file
// that links them to the videos and keeps the fader moves. The post-production editor reads these.
//
// Layout (inside the recordings folder):
//   2026-12-10 21-04-11 Horizontal.mkv       (written by the recorder, with the mixed audio as a reference)
//   2026-12-10 21-04-11 Vertical.mkv
//   2026-12-10 21-04-11 Stems/
//       session.json
//       Microphone.wav, Music.wav, Show audio.wav …   (24-bit PCM, one file per source)
const fs = require('fs');
const path = require('path');

const HEADER = 44;

// What gets written while recording (always WAV, so a crash leaves playable files), and what the files
// are turned into afterwards when a different sample rate or FLAC is chosen.
const FORMATS = {
  wav16: { bytes: 2, float: false, codec: 'pcm_s16le', ext: 'wav', label: '16-bit WAV' },
  wav24: { bytes: 3, float: false, codec: 'pcm_s24le', ext: 'wav', label: '24-bit WAV' },
  wav32f: { bytes: 4, float: true, codec: 'pcm_f32le', ext: 'wav', label: '32-bit float WAV' },
  flac24: { bytes: 3, float: false, codec: 'flac', ext: 'flac', label: '24-bit FLAC' },
};
const RATES = [44100, 48000, 96000];

function wavHeader(sampleRate, channels, dataBytes, bytes = 3, float = false) {
  const b = Buffer.alloc(HEADER);
  b.write('RIFF', 0); b.writeUInt32LE(Math.min(0xffffffff, 36 + dataBytes), 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(float ? 3 : 1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * channels * bytes, 28);
  b.writeUInt16LE(channels * bytes, 32); b.writeUInt16LE(bytes * 8, 34);
  b.write('data', 36); b.writeUInt32LE(Math.min(0xffffffff, dataBytes), 40);
  return b;
}

function floatTo16(f32) {
  const out = Buffer.alloc(f32.length * 2);
  for (let i = 0; i < f32.length; i++) {
    let v = f32[i];
    v = v > 1 ? 1 : v < -1 ? -1 : (Number.isNaN(v) ? 0 : v);
    out.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return out;
}
function floatTo32f(f32) {
  const out = Buffer.alloc(f32.length * 4);
  for (let i = 0; i < f32.length; i++) out.writeFloatLE(Number.isNaN(f32[i]) ? 0 : f32[i], i * 4);
  return out;
}

// Float samples (-1..1) to 24-bit little-endian PCM.
function floatTo24(f32) {
  const out = Buffer.alloc(f32.length * 3);
  for (let i = 0, o = 0; i < f32.length; i++, o += 3) {
    let v = f32[i];
    v = v > 1 ? 1 : v < -1 ? -1 : (Number.isNaN(v) ? 0 : v);
    const n = Math.round(v * 8388607);
    out[o] = n & 0xff; out[o + 1] = (n >> 8) & 0xff; out[o + 2] = (n >> 16) & 0xff;
  }
  return out;
}

const safeName = (s) => String(s || 'Audio').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Audio';

const { spawn } = require('child_process');

class StemSession {
  constructor({ dir, base, sampleRate, startWall, log, format = 'wav24', targetRate = 0, ffmpegPath = null }) {
    this.log = log || (() => {});
    this.format = FORMATS[format] ? format : 'wav24';
    this.fmt = FORMATS[this.format];
    this.engineRate = sampleRate;
    this.targetRate = RATES.includes(targetRate) ? targetRate : sampleRate;
    this.ffmpegPath = ffmpegPath;
    this.finalRate = sampleRate;
    this.dir = path.join(dir, `${base} Stems`);
    fs.mkdirSync(this.dir, { recursive: true });
    this.base = base; this.sampleRate = sampleRate; this.startWall = startWall;
    this.stems = new Map();
    this.videos = [];
    this.closed = false;
    this.manifestPath = path.join(this.dir, 'session.json');
    this.writeManifest();
    this.patchTimer = setInterval(() => this.patchHeaders(), 5000);
    if (this.patchTimer.unref) this.patchTimer.unref();
  }

  addStem({ id, key, name, kind, offsetMs = 0, channels = 2 }) {
    key = key || id;
    let file = `${safeName(name)}.wav`;
    for (let n = 2; [...this.stems.values()].some((s) => s.file === file); n++) file = `${safeName(name)} ${n}.wav`;
    const fd = fs.openSync(path.join(this.dir, file), 'w');
    fs.writeSync(fd, wavHeader(this.sampleRate, channels, 0, this.fmt.bytes, this.fmt.float));
    const stem = { id, key, name, kind: kind || 'audio', file, channels, offsetMs, fd, bytes: 0 };
    this.stems.set(key, stem);
    this.writeManifest();
    return stem;
  }

  chunk(id, f32) {
    const s = this.stems.get(id);
    if (!s || s.fd == null) return;
    const buf = this.fmt.bytes === 2 ? floatTo16(f32) : this.fmt.bytes === 4 ? floatTo32f(f32) : floatTo24(f32);
    try { fs.writeSync(s.fd, buf); s.bytes += buf.length; } catch (e) { this.log(`stems: write failed for ${s.file}: ${e.message}`); }
  }

  patchHeaders() {
    for (const s of this.stems.values()) {
      if (s.fd == null) continue;
      try { fs.writeSync(s.fd, wavHeader(this.sampleRate, s.channels, s.bytes, this.fmt.bytes, this.fmt.float), 0, HEADER, 0); } catch (e) { /* closed */ }
    }
  }

  addVideo(v) { this.videos.push({ ...v }); this.writeManifest(); }
  videoSaved({ canvas, file }) {
    const stem = (f) => path.basename(f).replace(/\.[^.]+$/, '');
    const v = this.videos.find((x) => x.canvas === canvas && stem(x.file) === stem(file));
    if (v && v.file !== file) { v.file = file; this.writeManifest(); }
  }

  // events: [{ t (ms since start), id, gain, toStream }], scenes: [{ t, scene }]
  close({ events = [], scenes = [] } = {}) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.patchTimer);
    this.patchHeaders();
    for (const s of this.stems.values()) { try { fs.closeSync(s.fd); } catch (e) { /* ignore */ } s.fd = null; }
    this.events = events; this.scenes = scenes;
    this.writeManifest();
  }

  // After recording: turn the files into the chosen sample rate / FLAC (needs ffmpeg). Files stay as
  // recorded if that fails, so nothing is lost.
  async finalize() {
    const need = this.targetRate !== this.sampleRate || this.fmt.ext !== 'wav';
    if (need && this.ffmpegPath) {
      for (const s of this.stems.values()) {
        const from = path.join(this.dir, s.file);
        const to = path.join(this.dir, s.file.replace(/\.[^.]+$/, '') + '.' + this.fmt.ext);
        const tmp = path.join(this.dir, `.convert-${process.pid}.${this.fmt.ext}`);
        const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', from, '-ar', String(this.targetRate), '-c:a', this.fmt.codec];
        if (this.fmt.codec === 'flac') args.push('-sample_fmt', 's32', '-bits_per_raw_sample', '24');
        args.push(tmp);
        const ok = await new Promise((resolve) => {
          const p = spawn(this.ffmpegPath, args, { windowsHide: true });
          p.on('error', () => resolve(false)); p.on('exit', (c) => resolve(c === 0));
        });
        if (ok) {
          try { fs.unlinkSync(from); fs.renameSync(tmp, to); s.file = path.basename(to); } catch (e) { this.log(`stems: could not replace ${s.file}: ${e.message}`); }
        } else { try { fs.unlinkSync(tmp); } catch (e) { /* none */ } this.log(`stems: conversion failed for ${s.file}; kept as recorded`); this.convertFailed = true; }
      }
      if (!this.convertFailed) this.finalRate = this.targetRate;
    }
    this.finalized = true;
    this.writeManifest();
  }

  manifest() {
    const rel = (f) => path.relative(path.dirname(this.dir), f).split(path.sep).join('/');
    return {
      app: 'Cue Stream', version: 1, kind: 'recording-session',
      startWall: this.startWall, sampleRate: this.finalRate, bitDepth: this.fmt.bytes * 8, format: this.format,
      videos: this.videos.map((v) => ({ canvas: v.canvas, file: rel(v.file), startWall: v.startWall })),
      stems: [...this.stems.values()].map((s) => ({
        id: s.id, name: s.name, kind: s.kind, file: s.file, channels: s.channels,
        offsetMs: s.offsetMs, seconds: s.bytes / (this.sampleRate * s.channels * this.fmt.bytes),
      })),
      // Live fader, mute and "on air" moves per source: the editor can rebuild the mix you heard.
      events: this.events || [], scenes: this.scenes || [],
      complete: !!this.finalized,
    };
  }
  writeManifest() {
    const tmp = this.manifestPath + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(this.manifest(), null, 2)); fs.renameSync(tmp, this.manifestPath); } catch (e) { this.log(`stems: could not write session file: ${e.message}`); }
  }
}

// One stem session at a time: it runs from the first recording starting to the last one stopping.
class StemManager {
  constructor({ log, ffmpegPath } = {}) { this.log = log || (() => {}); this.ffmpegPath = ffmpegPath || null; this.current = null; this.recent = []; this.seq = 0; }

  open({ dir, base, sampleRate, startWall, format, targetRate }) {
    if (this.current && !this.current.closed) { const old = this.current; this.current = null; old.close({}); old.finalize(); }
    this.current = new StemSession({ dir, base, sampleRate, startWall: startWall || Date.now(), log: this.log, format, targetRate, ffmpegPath: this.ffmpegPath });
    this.recent.unshift(this.current); this.recent.length = Math.min(this.recent.length, 6);
    return { sessionId: ++this.seq, folder: this.current.dir };
  }
  addStem(info) { return this.current ? { file: this.current.addStem(info).file } : null; }
  chunk(id, f32) { if (this.current) this.current.chunk(id, f32); }
  async close(extra) {
    const cur = this.current;
    if (!cur) return null;
    this.current = null;
    cur.close(extra);
    await cur.finalize();
    return cur.dir;
  }
  videoStarted(v) { if (this.current && !this.current.closed) this.current.addVideo(v); }
  videoSaved(v) { for (const s of this.recent) s.videoSaved(v); }
}

module.exports = { StemManager, StemSession, wavHeader, floatTo16, floatTo24, floatTo32f, safeName, FORMATS, RATES };
