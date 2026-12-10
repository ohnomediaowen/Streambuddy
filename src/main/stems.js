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

const BYTES = 3;          // 24-bit
const HEADER = 44;

function wavHeader(sampleRate, channels, dataBytes) {
  const b = Buffer.alloc(HEADER);
  b.write('RIFF', 0); b.writeUInt32LE(Math.min(0xffffffff, 36 + dataBytes), 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * channels * BYTES, 28);
  b.writeUInt16LE(channels * BYTES, 32); b.writeUInt16LE(BYTES * 8, 34);
  b.write('data', 36); b.writeUInt32LE(Math.min(0xffffffff, dataBytes), 40);
  return b;
}

// Float samples (-1..1) to 24-bit little-endian PCM.
function floatTo24(f32) {
  const out = Buffer.alloc(f32.length * BYTES);
  for (let i = 0, o = 0; i < f32.length; i++, o += BYTES) {
    let v = f32[i];
    v = v > 1 ? 1 : v < -1 ? -1 : (Number.isNaN(v) ? 0 : v);
    const n = Math.round(v * 8388607);
    out[o] = n & 0xff; out[o + 1] = (n >> 8) & 0xff; out[o + 2] = (n >> 16) & 0xff;
  }
  return out;
}

const safeName = (s) => String(s || 'Audio').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Audio';

class StemSession {
  constructor({ dir, base, sampleRate, startWall, log }) {
    this.log = log || (() => {});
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

  addStem({ id, name, kind, offsetMs = 0, channels = 2 }) {
    let file = `${safeName(name)}.wav`;
    for (let n = 2; [...this.stems.values()].some((s) => s.file === file); n++) file = `${safeName(name)} ${n}.wav`;
    const fd = fs.openSync(path.join(this.dir, file), 'w');
    fs.writeSync(fd, wavHeader(this.sampleRate, channels, 0));
    const stem = { id, name, kind: kind || 'audio', file, channels, offsetMs, fd, bytes: 0 };
    this.stems.set(id, stem);
    this.writeManifest();
    return stem;
  }

  chunk(id, f32) {
    const s = this.stems.get(id);
    if (!s || s.fd == null) return;
    const buf = floatTo24(f32);
    try { fs.writeSync(s.fd, buf); s.bytes += buf.length; } catch (e) { this.log(`stems: write failed for ${s.file}: ${e.message}`); }
  }

  patchHeaders() {
    for (const s of this.stems.values()) {
      if (s.fd == null) continue;
      try { fs.writeSync(s.fd, wavHeader(this.sampleRate, s.channels, s.bytes), 0, HEADER, 0); } catch (e) { /* closed */ }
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

  manifest() {
    const rel = (f) => path.relative(path.dirname(this.dir), f).split(path.sep).join('/');
    return {
      app: 'Cue Stream', version: 1, kind: 'recording-session',
      startWall: this.startWall, sampleRate: this.sampleRate, bitDepth: BYTES * 8,
      videos: this.videos.map((v) => ({ canvas: v.canvas, file: rel(v.file), startWall: v.startWall })),
      stems: [...this.stems.values()].map((s) => ({
        id: s.id, name: s.name, kind: s.kind, file: s.file, channels: s.channels,
        offsetMs: s.offsetMs, seconds: s.bytes / (this.sampleRate * s.channels * BYTES),
      })),
      // Live fader, mute and "on air" moves per source: the editor can rebuild the mix you heard.
      events: this.events || [], scenes: this.scenes || [],
      complete: this.closed,
    };
  }
  writeManifest() {
    const tmp = this.manifestPath + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(this.manifest(), null, 2)); fs.renameSync(tmp, this.manifestPath); } catch (e) { this.log(`stems: could not write session file: ${e.message}`); }
  }
}

// One stem session at a time: it runs from the first recording starting to the last one stopping.
class StemManager {
  constructor({ log } = {}) { this.log = log || (() => {}); this.current = null; this.recent = []; this.seq = 0; }

  open({ dir, base, sampleRate, startWall }) {
    if (this.current && !this.current.closed) this.close({});
    this.current = new StemSession({ dir, base, sampleRate, startWall: startWall || Date.now(), log: this.log });
    this.recent.unshift(this.current); this.recent.length = Math.min(this.recent.length, 6);
    return { sessionId: ++this.seq, folder: this.current.dir };
  }
  addStem(info) { return this.current ? { file: this.current.addStem(info).file } : null; }
  chunk(id, f32) { if (this.current) this.current.chunk(id, f32); }
  close(extra) { if (this.current) { this.current.close(extra); const f = this.current.dir; this.current = null; return f; } return null; }
  videoStarted(v) { if (this.current && !this.current.closed) this.current.addVideo(v); }
  videoSaved(v) { for (const s of this.recent) s.videoSaved(v); }
}

module.exports = { StemManager, StemSession, wavHeader, floatTo24, safeName };
