'use strict';
// OutputManager: one ffmpeg encoder per canvas (horizontal / vertical).
// The renderer sends WebM chunks (from MediaRecorder on the composited canvas)
// into the encoder's stdin. The encoder produces H.264/AAC in MPEG-TS on stdout,
// which is fanned out to one lightweight "relay" ffmpeg per destination
// (stream copy -> RTMP/RTMPS) and an optional recorder. Each destination is an
// independent process, so one platform failing or reconnecting never affects
// the others.
//
// This module has no Electron dependency so it can be tested with plain Node.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { openTunnel } = require('./tlsTunnel');

const TS = 188;
const PID_PAT = 0x0000, PID_PMT = 0x1000, PID_VIDEO = 0x100;
const MAX_RELAY_BUFFER = 48 * 1024 * 1024; // drop a relay that falls this far behind
const RECONNECT_STEPS = [2000, 4000, 8000, 15000, 30000];

function joinStreamUrl(server, key) {
  server = String(server || '').trim();
  key = String(key || '').trim();
  if (!key) return server;
  if (!server) return key;
  return server.replace(/\/+$/, '') + '/' + key.replace(/^\/+/, '');
}

function redact(url) {
  // never put stream keys in logs / UI
  return String(url).replace(/^(\w+:\/\/[^/]+\/(?:[^/]+\/)?)(.+)$/, (m, a, b) => a + (b.length > 4 ? '••••' + b.slice(-3) : '••••'));
}

function encoderVideoArgs(encoder, { fps, videoBitrate, preset }) {
  const vb = Math.max(200, Math.round(videoBitrate || 6000));
  const common = ['-b:v', `${vb}k`, '-maxrate', `${vb}k`, '-bufsize', `${vb * 2}k`, '-g', String(Math.round(fps * 2))];
  switch (encoder) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'cbr', '-bf', '2', ...common];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'faster', ...common];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cbr', ...common];
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-realtime', '1', '-allow_sw', '1', '-profile:v', 'high', ...common];
    case 'libx264':
    default:
      return ['-c:v', 'libx264', '-preset', preset || 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high',
        '-sc_threshold', '0', ...common];
  }
}

function buildEncoderArgs(cfg) {
  const fps = cfg.fps || 30;
  const w = cfg.outWidth || cfg.width;
  const h = cfg.outHeight || cfg.height;
  const ab = cfg.audioBitrate || 160;
  return [
    '-hide_banner', '-loglevel', 'warning', '-stats_period', '1', '-stats',
    '-fflags', '+genpts', '-probesize', '2M', '-analyzeduration', '1000000',
    '-thread_queue_size', '1024',
    '-i', 'pipe:0',
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', `scale=${w}:${h}:flags=bicubic,format=yuv420p`,
    '-r', String(fps), '-fps_mode', 'cfr',
    ...encoderVideoArgs(cfg.encoder, { fps, videoBitrate: cfg.videoBitrate, preset: cfg.preset }),
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    '-c:a', 'aac', '-b:a', `${ab}k`, '-ar', '48000', '-ac', '2',
    '-f', 'mpegts', '-muxdelay', '0', '-muxpreload', '0',
    '-mpegts_pmt_start_pid', '0x1000', '-mpegts_start_pid', '0x100', 'pipe:1',
  ];
}

function buildRelayArgs(url) {
  const isFile = !/^\w+:\/\//.test(url);
  return [
    '-hide_banner', '-loglevel', 'warning', '-stats_period', '1', '-stats',
    '-f', 'mpegts', '-i', 'pipe:0',
    '-map', '0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
    ...(isFile ? [] : ['-rw_timeout', '15000000']),
    '-flvflags', 'no_duration_filesize',
    '-f', 'flv', url,
  ];
}

function buildRecordArgs(file) {
  return [
    '-hide_banner', '-loglevel', 'warning', '-y',
    '-f', 'mpegts', '-i', 'pipe:0',
    '-map', '0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
    '-f', 'matroska', file,
  ];
}

function parseStats(line) {
  const out = {};
  const re = /(\w+)=\s*([^\s]+)/g;
  let m;
  while ((m = re.exec(line))) out[m[1]] = m[2];
  if (!('time' in out) && !('frame' in out)) return null;
  return {
    fps: out.fps ? parseFloat(out.fps) : undefined,
    bitrate: out.bitrate && out.bitrate !== 'N/A' ? parseFloat(out.bitrate) : undefined, // kbits/s
    speed: out.speed && out.speed !== 'N/A' ? parseFloat(out.speed) : undefined,
    drop: out.drop ? parseInt(out.drop, 10) : 0,
    dup: out.dup ? parseInt(out.dup, 10) : 0,
    time: out.time,
  };
}

function lineSplitter(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk.toString();
    const parts = buf.split(/[\r\n]+/);
    buf = parts.pop();
    for (const p of parts) if (p.trim()) onLine(p.trim());
  };
}

function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

class OutputManager extends EventEmitter {
  constructor({ ffmpegPath, log } = {}) {
    super();
    this.ffmpegPath = ffmpegPath || 'ffmpeg';
    this.supportsRtmps = true; // set from the encoder probe; false -> use the TLS tunnel
    this.log = log || (() => {});
    this.canvases = {};
    this._statusTimer = null;
  }

  _c(key) {
    if (!this.canvases[key]) {
      this.canvases[key] = {
        key,
        encoder: null, // { proc, sessionId, cfg, stats, startedAt, stopping }
        sessionCounter: 0,
        relays: new Map(), // destId -> relay
        wantRelays: new Map(), // destId -> { id, name, url }
        recorder: null,
        wantRecord: null, // { dir, format, name }
        lastError: null,
      };
    }
    return this.canvases[key];
  }

  // ---------- encoder ----------
  openEncoder(key, cfg) {
    const c = this._c(key);
    if (c.encoder) this._killEncoder(c, true);
    const sessionId = `${key}-${++c.sessionCounter}`;
    const args = buildEncoderArgs(cfg);
    this.log(`[${key}] encoder start: ${this.ffmpegPath} ${args.join(' ')}`);
    const proc = spawn(this.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const enc = { proc, sessionId, cfg, stats: {}, startedAt: Date.now(), stopping: false, lastLog: '', tsOffset: 0, pat: null, pmt: null };
    c.encoder = enc;
    c.lastError = null;

    proc.stdout.on('data', (data) => this._fanOut(c, enc, data));
    proc.stderr.on('data', lineSplitter((line) => {
      const st = parseStats(line);
      if (st) { enc.stats = st; return; }
      enc.lastLog = line;
      this.log(`[${key}] encoder: ${line}`);
    }));
    proc.stdin.on('error', () => {});
    proc.on('error', (err) => { enc.lastLog = err.message; c.lastError = `Could not start ffmpeg: ${err.message}`; });
    proc.on('exit', (code, signal) => {
      const unexpected = !enc.stopping;
      this.log(`[${key}] encoder exit code=${code} signal=${signal} unexpected=${unexpected}`);
      if (c.encoder === enc) {
        c.encoder = null;
        if (unexpected) c.lastError = enc.lastLog || `Encoder stopped (code ${code})`;
        // outputs belong to this session; end them, they will be restarted with the next session
        this._endOutputs(c, unexpected);
      }
      this.emit('encoder-exit', { canvas: key, sessionId, code, unexpected, error: unexpected ? c.lastError : null });
      this._emitStatus();
    });

    // start (or restart) outputs for the new session
    for (const dest of c.wantRelays.values()) this._spawnRelay(c, dest, 0);
    if (c.wantRecord) this._spawnRecorder(c);
    this._ensureStatusTimer();
    this._emitStatus();
    return sessionId;
  }

  pushChunk(key, sessionId, buf) {
    const c = this.canvases[key];
    if (!c || !c.encoder || c.encoder.sessionId !== sessionId || c.encoder.stopping) return false;
    const stdin = c.encoder.proc.stdin;
    if (!stdin.writable) return false;
    stdin.write(Buffer.from(buf));
    return true;
  }

  encoderBacklog(key) {
    const c = this.canvases[key];
    return c && c.encoder ? c.encoder.proc.stdin.writableLength : 0;
  }

  closeEncoder(key) {
    const c = this.canvases[key];
    if (!c || !c.encoder) return Promise.resolve();
    return this._killEncoder(c, false);
  }

  _killEncoder(c, immediate) {
    const enc = c.encoder;
    if (!enc) return Promise.resolve();
    enc.stopping = true;
    return new Promise((resolve) => {
      enc.proc.once('exit', () => resolve());
      if (immediate) {
        enc.proc.kill('SIGKILL');
      } else {
        try { enc.proc.stdin.end(); } catch (e) { /* ignore */ }
        setTimeout(() => { if (enc.proc.exitCode === null) enc.proc.kill('SIGKILL'); }, 5000);
      }
    });
  }

  // Scan MPEG-TS packets: remember the latest PAT/PMT and find a video
  // keyframe (random access indicator) so outputs that join mid-stream start
  // cleanly on a keyframe instead of with a burst of broken frames.
  _scanTs(enc, data) {
    let key = -1;
    let i = (TS - (enc.tsOffset % TS)) % TS;
    for (; i + TS <= data.length; i += TS) {
      if (data[i] !== 0x47) continue;
      const pid = ((data[i + 1] & 0x1f) << 8) | data[i + 2];
      if (pid === PID_PAT) enc.pat = Buffer.from(data.subarray(i, i + TS));
      else if (pid === PID_PMT) enc.pmt = Buffer.from(data.subarray(i, i + TS));
      else if (pid === PID_VIDEO && key < 0 && (data[i + 1] & 0x40) && (data[i + 3] & 0x20) && data[i + 4] > 0 && (data[i + 5] & 0x40)) key = i;
    }
    enc.tsOffset += data.length;
    return key;
  }

  _writeOut(out, data, key, enc) {
    if (out.waitKey) {
      if (key < 0 || !enc.pat || !enc.pmt) return;
      out.waitKey = false;
      out.proc.stdin.write(Buffer.concat([enc.pat, enc.pmt, data.subarray(key)]));
      return;
    }
    out.proc.stdin.write(data);
  }

  _fanOut(c, enc, data) {
    if (c.encoder !== enc) return;
    const key = this._scanTs(enc, data);
    for (const r of c.relays.values()) {
      if (r.sessionId !== enc.sessionId || !r.proc.stdin.writable) continue;
      if (r.proc.stdin.writableLength > MAX_RELAY_BUFFER) {
        r.lastLog = 'Network too slow — reconnecting';
        this.log(`[${c.key}] relay ${r.dest.name} backlog too large, restarting`);
        r.proc.kill('SIGKILL');
        continue;
      }
      this._writeOut(r, data, key, enc);
    }
    const rec = c.recorder;
    if (rec && rec.sessionId === enc.sessionId && rec.proc.stdin.writable) this._writeOut(rec, data, key, enc);
  }

  _endOutputs(c, willRestart) {
    for (const r of c.relays.values()) {
      r.ending = true;
      clearTimeout(r.retryTimer);
      try { r.proc.stdin.end(); } catch (e) { /* ignore */ }
      setTimeout(() => { if (r.proc.exitCode === null) r.proc.kill('SIGKILL'); }, 3000);
    }
    if (c.recorder) this._finishRecorder(c, c.recorder);
    if (!willRestart) return;
  }

  // ---------- relays (one per destination) ----------
  startStreaming(key, destinations) {
    const c = this._c(key);
    for (const d of destinations) {
      if (!d.url) continue;
      c.wantRelays.set(d.id, d);
      if (c.encoder && !c.relays.has(d.id)) this._spawnRelay(c, d, 0);
    }
    this._emitStatus();
  }

  stopStreaming(key, destIds) {
    const c = this._c(key);
    const ids = destIds || [...c.wantRelays.keys()];
    for (const id of ids) {
      const want = c.wantRelays.get(id);
      if (want && want._tunnel) { const t = want._tunnel; want._tunnel = null; setTimeout(() => t.close(), 3500); }
      c.wantRelays.delete(id);
      const r = c.relays.get(id);
      if (r) {
        r.ending = true;
        clearTimeout(r.retryTimer);
        try { r.proc.stdin.end(); } catch (e) { /* ignore */ }
        setTimeout(() => { if (r.proc.exitCode === null) r.proc.kill('SIGKILL'); }, 3000);
      }
    }
    this._emitStatus();
  }

  _spawnRelay(c, dest, attempt) {
    const enc = c.encoder;
    if (!enc) return;
    if (/^rtmps:\/\//i.test(dest.url) && !this.supportsRtmps && !dest._tunnel) {
      if (dest._tunnelPending) return;
      dest._tunnelPending = true;
      openTunnel(dest.url).then((t) => {
        dest._tunnelPending = false;
        if (!c.wantRelays.has(dest.id)) { t.close(); return; }
        dest._tunnel = t;
        this.log(`[${c.key}] ${dest.name}: using built-in TLS tunnel for RTMPS`);
        this._spawnRelay(c, dest, attempt);
      }).catch((e) => {
        dest._tunnelPending = false;
        dest._error = `Couldn’t open the secure (RTMPS) connection: ${e.message}`;
        this.log(`[${c.key}] tunnel failed: ${e.message}`);
        this._emitStatus();
      });
      return;
    }
    const old = c.relays.get(dest.id);
    if (old && old.proc.exitCode === null) { old.ending = true; old.proc.kill('SIGKILL'); }
    const args = buildRelayArgs(dest._tunnel ? dest._tunnel.localUrl : dest.url);
    this.log(`[${c.key}] relay start ${dest.name} -> ${redact(dest.url)}`);
    const proc = spawn(this.ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    const r = {
      dest, proc, sessionId: enc.sessionId, attempt, state: 'connecting', startedAt: Date.now(),
      liveSince: null, stats: {}, lastLog: '', ending: false, retryTimer: null, waitKey: true,
    };
    c.relays.set(dest.id, r);
    proc.stdin.on('error', () => {});
    proc.stderr.on('data', lineSplitter((line) => {
      const st = parseStats(line);
      if (st) {
        r.stats = st;
        if (r.state !== 'live') { r.state = 'live'; r.liveSince = Date.now(); r.attempt = 0; dest._everLive = true; dest._error = ''; this._emitStatus(); }
        return;
      }
      r.lastLog = line.split(dest.url).join(redact(dest.url));
      if (dest._tunnel) r.lastLog = r.lastLog.split(dest._tunnel.localUrl).join(redact(dest.url));
      // Keep the most telling line of this attempt (FFmpeg ends with a generic "Input/output error").
      const specific = /resolve|refused|timed out|unreachable|certificate|TLS|SSL|denied|Server returned|40[134]|broken pipe|reset by peer|Cannot open connection/i.test(line);
      if (specific && !r.errSpecific) { dest._error = r.lastLog; r.errSpecific = true; }
      else if (!r.errSpecific && /error|failed|invalid|not found/i.test(line)) dest._error = r.lastLog;
      this.log(`[${c.key}] relay ${dest.name}: ${r.lastLog}`);
    }));
    proc.on('error', (err) => { r.lastLog = err.message; });
    proc.on('exit', (code) => {
      if (c.relays.get(dest.id) !== r) return;
      const wanted = c.wantRelays.has(dest.id) && !r.ending;
      if (wanted && c.encoder && c.encoder.sessionId === r.sessionId) {
        const delay = RECONNECT_STEPS[Math.min(r.attempt, RECONNECT_STEPS.length - 1)];
        // YouTube also takes RTMPS on port 443: if plain RTMP (port 1935) never got through, switch.
        const yt = /^rtmp:\/\/a\.rtmp\.youtube\.com\/live2\//i;
        if (!dest._everLive && r.attempt >= 1 && yt.test(dest.url)) {
          dest.url = dest.url.replace(yt, 'rtmps://a.rtmps.youtube.com:443/live2/');
          this.log(`[${c.key}] ${dest.name}: RTMP didn’t connect, trying YouTube’s RTMPS server (port 443)`);
        }
        if (!r.lastLog && code) dest._error = dest._error || `FFmpeg stopped (code ${code}) before ${dest.name} accepted the stream`;
        r.state = 'reconnecting';
        r.retryAt = Date.now() + delay;
        this.log(`[${c.key}] relay ${dest.name} exited (${code}); retry in ${delay}ms`);
        r.retryTimer = setTimeout(() => {
          if (c.wantRelays.has(dest.id) && c.encoder && c.relays.get(dest.id) === r) {
            this._spawnRelay(c, dest, r.attempt + 1);
          }
        }, delay);
      } else {
        c.relays.delete(dest.id);
      }
      this._emitStatus();
    });
  }

  // ---------- recording ----------
  startRecording(key, { dir, format }) {
    const c = this._c(key);
    c.wantRecord = { dir, format: format || 'mkv' };
    if (c.encoder && !c.recorder) this._spawnRecorder(c);
    this._emitStatus();
  }

  stopRecording(key) {
    const c = this._c(key);
    c.wantRecord = null;
    const rec = c.recorder;
    if (!rec) return Promise.resolve(null);
    return this._finishRecorder(c, rec);
  }

  _spawnRecorder(c) {
    const { dir, format } = c.wantRecord;
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
    const label = c.key === 'vertical' ? 'Vertical' : 'Horizontal';
    const file = path.join(dir, `${timestampName()} ${label}.mkv`);
    const proc = spawn(this.ffmpegPath, buildRecordArgs(file), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    const rec = { proc, file, format, sessionId: c.encoder.sessionId, startedAt: Date.now(), lastLog: '', done: null, waitKey: true };
    rec.done = new Promise((resolve) => proc.on('exit', () => resolve()));
    proc.stdin.on('error', () => {});
    proc.stderr.on('data', lineSplitter((line) => { rec.lastLog = line; this.log(`[${c.key}] recorder: ${line}`); }));
    c.recorder = rec;
    this.emit('recording-started', { canvas: c.key, file, startWall: rec.startedAt });
    this.log(`[${c.key}] recording to ${file}`);
  }

  _finishRecorder(c, rec) {
    if (c.recorder === rec) c.recorder = null;
    if (rec.finishing) return rec.finishing;
    try { rec.proc.stdin.end(); } catch (e) { /* ignore */ }
    const killTimer = setTimeout(() => { if (rec.proc.exitCode === null) rec.proc.kill('SIGKILL'); }, 8000);
    rec.finishing = rec.done.then(async () => {
      clearTimeout(killTimer);
      let finalFile = rec.file;
      if (rec.format === 'mp4') {
        const mp4 = rec.file.replace(/\.mkv$/, '.mp4');
        const ok = await this._remux(rec.file, mp4);
        if (ok) { try { fs.unlinkSync(rec.file); } catch (e) { /* ignore */ } finalFile = mp4; }
      }
      this.emit('recording-saved', { canvas: c.key, file: finalFile });
      this._emitStatus();
      return finalFile;
    });
    return rec.finishing;
  }

  _remux(src, dst) {
    return new Promise((resolve) => {
      const p = spawn(this.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-map', '0', '-c', 'copy', '-movflags', '+faststart', dst], { windowsHide: true });
      p.on('error', () => resolve(false));
      p.on('exit', (code) => resolve(code === 0));
    });
  }

  // ---------- status ----------
  status() {
    const out = {};
    for (const [key, c] of Object.entries(this.canvases)) {
      out[key] = {
        encoding: !!c.encoder,
        sessionId: c.encoder ? c.encoder.sessionId : null,
        since: c.encoder ? c.encoder.startedAt : null,
        stats: c.encoder ? c.encoder.stats : {},
        backlog: c.encoder ? c.encoder.proc.stdin.writableLength : 0,
        error: c.lastError,
        recording: c.recorder ? { file: c.recorder.file, since: c.recorder.startedAt } : (c.wantRecord ? { pending: true } : null),
        destinations: [...c.wantRelays.values()].map((d) => {
          const r = c.relays.get(d.id);
          return {
            id: d.id,
            name: d.name,
            state: r ? r.state : (c.encoder ? 'starting' : 'waiting'),
            since: r ? (r.liveSince || r.startedAt) : null,
            bitrate: r && r.stats ? r.stats.bitrate : undefined,
            retryAt: r && r.state === 'reconnecting' ? r.retryAt : null,
            message: (r && r.state === 'live') ? '' : (d._error || (r ? r.lastLog : '')),
            everLive: !!d._everLive,
            attempts: r ? r.attempt : 0,
          };
        }),
      };
    }
    return out;
  }

  _emitStatus() { this.emit('status', this.status()); }

  _ensureStatusTimer() {
    if (this._statusTimer) return;
    this._statusTimer = setInterval(() => {
      const anyActive = Object.values(this.canvases).some((c) => c.encoder || c.relays.size || c.recorder);
      this._emitStatus();
      if (!anyActive) { clearInterval(this._statusTimer); this._statusTimer = null; }
    }, 1000);
    if (this._statusTimer.unref) this._statusTimer.unref();
  }

  async shutdown() {
    const waits = [];
    for (const key of Object.keys(this.canvases)) {
      this.stopStreaming(key);
      waits.push(this.stopRecording(key));
      waits.push(this.closeEncoder(key));
    }
    await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 6000))]);
  }
}

module.exports = { timestampName, OutputManager, buildEncoderArgs, buildRelayArgs, buildRecordArgs, parseStats, joinStreamUrl, redact };
