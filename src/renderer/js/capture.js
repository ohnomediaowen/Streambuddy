// Turns a program canvas + the master audio bus into a WebM stream that is
// piped to the main process encoder (one per canvas).

function pickMime() {
  const opts = [
    'video/webm;codecs=h264,opus',
    'video/x-matroska;codecs=avc1,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm',
  ];
  return opts.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}

export class CaptureController {
  constructor({ key, canvas, audio, getSettings, onState, onComposited = null }) {
    this.key = key;
    this.onComposited = onComposited;
    this.offFrame = null;
    this.canvas = canvas;
    this.audio = audio;
    this.getSettings = getSettings;
    this.onState = onState || (() => {});
    this.want = { stream: false, record: false };
    this.sessionId = null;
    this.recorder = null;
    this.queue = Promise.resolve();
    this.restarts = 0;
    this.opening = null;
  }

  get active() { return !!this.sessionId; }

  async _open() {
    if (this.sessionId) return;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const { sessionId, cfg } = await window.api.out.open(this.key);
      this.sessionId = sessionId;
      this.cfg = cfg;
      // One stream frame per composited frame (requestFrame below), rather than the capture
      // sampling the canvas on its own clock, which beat against the compositor and dropped or
      // doubled frames.
      this.stream = this.canvas.captureStream(0);
      const vt = this.stream.getVideoTracks()[0];
      if (this.onComposited && vt && typeof vt.requestFrame === 'function') {
        this.offFrame = this.onComposited(() => { if (vt.readyState === 'live') vt.requestFrame(); });
      } else {
        for (const t of this.stream.getVideoTracks()) t.stop();
        this.stream = this.canvas.captureStream(this.getSettings().canvases[this.key].fps || 30);
      }
      const at = this.audio.track;
      if (at) this.stream.addTrack(at);
      const mimeType = pickMime();
      const vbps = Math.max(8_000_000, (cfg.videoBitrate || 6000) * 2500);
      this.recorder = new MediaRecorder(this.stream, { mimeType, videoBitsPerSecond: vbps, audioBitsPerSecond: 256_000 });
      const sid = sessionId;
      this.recorder.ondataavailable = (e) => {
        if (!e.data || !e.data.size) return;
        // keep chunk order strict
        this.queue = this.queue.then(() => e.data.arrayBuffer()).then((buf) => {
          if (this.sessionId === sid) window.api.out.chunk(this.key, sid, buf);
        }).catch(() => {});
      };
      this.recorder.onerror = (e) => { window.api.log(`[${this.key}] MediaRecorder error: ${e.error && e.error.message}`); };
      this.recorder.start(200);
      window.api.log(`[${this.key}] capture started mime=${mimeType} encoder=${cfg.encoder}`);
      this.onState();
    })();
    try { await this.opening; } finally { this.opening = null; }
  }

  async _close() {
    const rec = this.recorder;
    this.recorder = null;
    if (rec && rec.state !== 'inactive') {
      await new Promise((resolve) => { rec.onstop = resolve; try { rec.stop(); } catch (e) { resolve(); } });
    }
    await this.queue;
    if (this.offFrame) { this.offFrame(); this.offFrame = null; }
    if (this.stream) for (const t of this.stream.getVideoTracks()) t.stop();
    this.stream = null;
    const had = this.sessionId;
    this.sessionId = null;
    if (had) await window.api.out.close(this.key);
    this.onState();
  }

  async startStreaming(destIds) {
    await this._open();
    this.want.stream = true;
    return window.api.out.streamStart(this.key, destIds);
  }

  async stopStreaming(destIds) {
    await window.api.out.streamStop(this.key, destIds);
    if (destIds) return;
    this.want.stream = false;
    if (!this.want.record) await this._close();
  }

  async startRecording() {
    await this._open();
    this.want.record = true;
    await window.api.out.recordStart(this.key);
  }

  async stopRecording() {
    this.want.record = false;
    const done = window.api.out.recordStop(this.key);
    if (!this.want.stream) { await done; await this._close(); }
    return done;
  }

  // The encoder process died unexpectedly: restart capture so outputs resume.
  async handleEncoderExit(e) {
    if (e.sessionId !== this.sessionId) return;
    this.sessionId = null;
    const rec = this.recorder; this.recorder = null;
    if (rec && rec.state !== 'inactive') try { rec.stop(); } catch (err) { /* ignore */ }
    if (this.offFrame) { this.offFrame(); this.offFrame = null; }
    if (this.stream) for (const t of this.stream.getVideoTracks()) t.stop();
    if (!(this.want.stream || this.want.record) || this.restarts >= 5) { this.onState(); return false; }
    this.restarts++;
    await new Promise((r) => setTimeout(r, 1000 * this.restarts));
    try { await this._open(); return true; } catch (err) { return false; }
  }
}
