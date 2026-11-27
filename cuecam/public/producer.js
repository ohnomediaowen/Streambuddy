/* CueProducer — captures a camera and sends it to the CueCam relay.
 *
 * Two modes (set per camera in the control panel):
 *   webrtc  Low latency. The raw camera track goes to each viewer (OBS / Cue Stream page) over WebRTC,
 *           hardware-encoded by the browser. A small JPEG thumbnail is still sent for previews.
 *   mjpeg   Compatible. Every frame is rotated/mirrored on a canvas and sent as a JPEG (works with FFmpeg etc.).
 *
 * Used by the iPhone page and by local webcams in the control panel. */
(function () {
  'use strict';

  const DEFAULTS = { rotation: 0, mirror: false, flip: false, maxLongEdge: 1280, fps: 30, quality: 0.7, facing: 'environment', mode: 'webrtc' };
  const BITS_PER_PIXEL = [[0.5, 0.05], [0.7, 0.08], [0.85, 0.12], [0.95, 0.18]];

  class CueProducer {
    /**
     * @param {object} o
     * @param {string} o.wsUrl   ws(s)://host/ws/produce
     * @param {string} o.id      stable id for this source
     * @param {string} o.name
     * @param {'phone'|'webcam'} o.kind
     * @param {(cfg:object)=>Promise<MediaStream>} o.openStream
     * @param {HTMLVideoElement} [o.video]  optional element to show a local preview
     * @param {(s:object)=>void} [o.onStatus]
     */
    constructor(o) {
      this.o = o;
      this.cfg = { ...DEFAULTS, ...(o.initialConfig || {}) };
      this.video = o.video || document.createElement('video');
      this.video.muted = true;
      this.video.playsInline = true;
      this.video.setAttribute('playsinline', '');
      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d', { alpha: false });
      this.running = false;
      this.ws = null;
      this.stream = null;
      this.streamKey = '';
      this.slot = null;
      this.sent = 0; this.sentBytes = 0; this.fps = 0; this.kbps = 0;
      this.encoding = false;
      this._retry = 0;
      this.pcs = new Map();       // viewer id -> { pc, queue, at }
      this.failures = [];         // timestamps of failed viewer connections
      this._prev = null;
    }

    _status(state, message) {
      if (this.o.onStatus) {
        this.o.onStatus({
          state, message: message || '', slot: this.slot, fps: this.fps, kbps: this.kbps,
          w: this._w || this.canvas.width, h: this._h || this.canvas.height, name: this.o.name,
          mode: this.cfg.mode, viewers: this.pcs.size,
        });
      }
    }

    async start() {
      if (this.running) return;
      this.running = true;
      this._status('connecting');
      try {
        await this._openStream();            // first so the permission prompt follows the user's tap
      } catch (e) {
        this.running = false;
        this._status('error', e && e.name === 'NotAllowedError' ? 'Camera permission was denied.' : (e && e.message) || String(e));
        throw e;
      }
      this._connect();
      this._tick();
      this._statsT = setInterval(() => this._second(), 1000);
    }

    stop() {
      this.running = false;
      clearInterval(this._statsT);
      clearTimeout(this._loopT);
      clearTimeout(this._retryT);
      for (const vid of [...this.pcs.keys()]) this._dropViewer(vid);
      if (this.ws) { try { this.ws.close(); } catch (e) { /* ignore */ } this.ws = null; }
      this._closeStream();
      this._status('idle');
    }

    setName(name) {
      this.o.name = name;
      this._send({ t: 'name', name });
    }

    _send(obj) {
      if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
    }

    _closeStream() {
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null; this.streamKey = '';
      this.video.srcObject = null;
    }

    _key() {
      const c = this.cfg;
      const bucket = c.maxLongEdge > 1280 ? 1920 : c.maxLongEdge > 640 ? 1280 : 640;
      return [c.facing, bucket, c.fps].join('|');
    }

    async _openStream() {
      const key = this._key();
      if (this.stream && this.streamKey === key) return;
      const old = this.stream;
      this.stream = await this.o.openStream(this.cfg);
      this.streamKey = key;
      this.video.srcObject = this.stream;
      // swap the new camera track into every live WebRTC connection
      const track = this.stream.getVideoTracks()[0];
      for (const { pc } of this.pcs.values()) {
        const s = pc.getSenders()[0];
        if (s && track) s.replaceTrack(track).catch(() => {});
      }
      if (old) old.getTracks().forEach((t) => t.stop());
      try { await this.video.play(); } catch (e) { /* autoplay quirks: frames still arrive */ }
    }

    // ---------------- relay connection ----------------
    _connect() {
      if (!this.running) return;
      const ws = new WebSocket(this.o.wsUrl);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => {
        this._retry = 0;
        ws.send(JSON.stringify({ t: 'hello', id: this.o.id, name: this.o.name, kind: this.o.kind }));
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.t === 'config') {
          this.cfg = { ...DEFAULTS, ...m.config };
          this.slot = m.slot;
          if (m.name && m.name !== this.o.name) this.o.name = m.name;
          this._openStream().then(() => this._tuneAll()).catch((e) => this._status('error', (e && e.message) || String(e)));
          this._status('live');
        } else if (m.t === 'viewer') this._onViewer(m.vid);
        else if (m.t === 'viewer-gone') this._dropViewer(m.vid);
        else if (m.t === 'sig') this._onSig(m);
        else if (m.t === 'ice') this._onIce(m);
      };
      ws.onclose = () => {
        if (this.ws === ws) this.ws = null;
        for (const vid of [...this.pcs.keys()]) this._dropViewer(vid);
        if (!this.running) return;
        this._status('connecting', 'Reconnecting…');
        this._retryT = setTimeout(() => this._connect(), Math.min(5000, 500 * (++this._retry)));
      };
      ws.onerror = () => { try { ws.close(); } catch (e) { /* ignore */ } };
    }

    // ---------------- WebRTC to viewers ----------------
    _bitrate() {
      const c = this.cfg;
      const px = c.maxLongEdge * (c.maxLongEdge * 9 / 16);
      let bpp = BITS_PER_PIXEL[1][1];
      for (const [q, b] of BITS_PER_PIXEL) if (c.quality >= q) bpp = b;
      return Math.round(Math.min(20e6, Math.max(500e3, px * c.fps * bpp)));
    }

    _tune(pc) {
      const s = pc.getSenders()[0];
      if (!s) return;
      try {
        const p = s.getParameters();
        if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = this._bitrate();
        p.encodings[0].maxFramerate = this.cfg.fps;
        s.setParameters(p).catch(() => {});
      } catch (e) { /* not supported */ }
    }

    _tuneAll() { for (const { pc } of this.pcs.values()) this._tune(pc); }

    _onViewer(vid) {
      if (!this.stream || typeof RTCPeerConnection === 'undefined') return;
      this._dropViewer(vid);
      const pc = new RTCPeerConnection({ iceServers: [] });   // same-network: host candidates only
      const entry = { pc, queue: [], at: Date.now() };
      this.pcs.set(vid, entry);
      const track = this.stream.getVideoTracks()[0];
      pc.addTrack(track, this.stream);
      pc.onicecandidate = (e) => { if (e.candidate) this._send({ t: 'ice', vid, candidate: e.candidate }); };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') this.failures.push(Date.now());
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this._dropViewer(vid, pc);
      };
      pc.createOffer()
        .then((o) => pc.setLocalDescription(o))
        .then(() => { this._tune(pc); this._send({ t: 'sig', vid, sdp: pc.localDescription }); })
        .catch(() => this._dropViewer(vid, pc));
    }

    // Chrome-based senders start WebRTC at a low bitrate and ramp up. On a LAN we can start high instead.
    _boost(desc) {
      if (!desc || desc.type !== 'answer' || !desc.sdp) return desc;
      const start = Math.round(this._bitrate() / 1000), min = Math.round(start / 3);
      const hint = `x-google-start-bitrate=${start};x-google-min-bitrate=${min}`;
      const lines = desc.sdp.split('\r\n'), out = [];
      const pts = new Set();
      for (const l of lines) { const m = /^a=rtpmap:(\d+) (VP8|VP9|H264|AV1)\/90000/.exec(l); if (m) pts.add(m[1]); }
      const has = new Set();
      for (const l of lines) { const m = /^a=fmtp:(\d+) /.exec(l); if (m) has.add(m[1]); }
      for (const l of lines) {
        const fm = /^a=fmtp:(\d+) /.exec(l);
        if (fm && pts.has(fm[1])) { out.push(l + ';' + hint); continue; }
        out.push(l);
        const rm = /^a=rtpmap:(\d+) /.exec(l);
        if (rm && pts.has(rm[1]) && !has.has(rm[1])) out.push(`a=fmtp:${rm[1]} ${hint}`);
      }
      return { type: desc.type, sdp: out.join('\r\n') };
    }

    _onSig(m) {
      const e = this.pcs.get(m.vid);
      if (!e || !m.sdp) return;
      e.pc.setRemoteDescription(this._boost(m.sdp)).then(() => {
        for (const c of e.queue.splice(0)) e.pc.addIceCandidate(c).catch(() => {});
        this._tune(e.pc);
      }).catch(() => {});
    }

    _onIce(m) {
      const e = this.pcs.get(m.vid);
      if (!e || !m.candidate) return;
      if (e.pc.remoteDescription) e.pc.addIceCandidate(m.candidate).catch(() => {});
      else e.queue.push(m.candidate);
    }

    _dropViewer(vid, only) {
      const e = this.pcs.get(vid);
      if (!e || (only && e.pc !== only)) return;
      this.pcs.delete(vid);
      try { e.pc.close(); } catch (err) { /* ignore */ }
    }

    async _second() {
      // per-second bookkeeping: JPEG thumbnail stats, WebRTC stats, heartbeat
      let fps = this.sent, kbps = Math.round(this.sentBytes * 8 / 1000);
      this.sent = 0; this.sentBytes = 0;
      this._w = this._h = 0;
      if (this.cfg.mode === 'webrtc') {
        const now = Date.now();
        this.failures = this.failures.filter((t) => now - t < 15000);
        let connected = 0, connecting = 0, stuck = 0, first = null;
        for (const { pc, at } of this.pcs.values()) {
          if (pc.connectionState === 'connected') { connected++; if (!first) first = pc; }
          else { connecting++; if (now - at > 8000) stuck++; }
        }
        let w = 0, h = 0;
        if (first) {
          try {
            const rep = await first.getStats();
            let out = null;
            rep.forEach((r) => { if (r.type === 'outbound-rtp' && r.kind === 'video') out = r; });
            if (out) {
              const prev = this._prev;
              this._prev = { b: out.bytesSent, f: out.framesEncoded, t: out.timestamp };
              if (prev && out.timestamp > prev.t) {
                const dt = (out.timestamp - prev.t) / 1000;
                fps = Math.round((out.framesEncoded - prev.f) / dt);
                kbps = Math.round(((out.bytesSent - prev.b) * 8) / dt / 1000) * connected;
                w = out.frameWidth || 0; h = out.frameHeight || 0;
                this._w = w; this._h = h;
              }
            }
          } catch (e) { /* stats are optional */ }
        } else { this._prev = null; }
        this._send({ t: 'rtcstats', fps: connected ? fps : 0, kbps: connected ? kbps : 0, w, h, viewers: connected, connecting, stuck, failed: this.failures.length });
        if (!connected) { fps = this.sent; kbps = Math.round(this.sentBytes * 8 / 1000); }
      }
      this.fps = fps; this.kbps = kbps;
      this._send({ t: 'ping' });
      this._status(this.ws && this.ws.readyState === 1 ? 'live' : 'connecting');
    }

    // ---------------- JPEG path (mjpeg mode, and thumbnails in webrtc mode) ----------------
    _eff() {
      const c = this.cfg;
      if (c.mode !== 'webrtc') return c;
      return { ...c, fps: 8, maxLongEdge: Math.min(c.maxLongEdge, 640), quality: 0.55 };
    }

    _draw(c) {
      const v = this.video;
      if (v.readyState < 2 || !v.videoWidth) return false;
      const vw = v.videoWidth, vh = v.videoHeight;
      const rot = c.rotation;
      const swap = rot === 90 || rot === 270;
      const ow = swap ? vh : vw, oh = swap ? vw : vh;
      const s = Math.min(1, c.maxLongEdge / Math.max(ow, oh));
      const cw = Math.max(2, Math.round(ow * s) & ~1), ch = Math.max(2, Math.round(oh * s) & ~1);
      if (this.canvas.width !== cw) this.canvas.width = cw;
      if (this.canvas.height !== ch) this.canvas.height = ch;
      const g = this.ctx;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.translate(cw / 2, ch / 2);
      g.scale(c.mirror ? -1 : 1, c.flip ? -1 : 1);   // mirror/flip act on the finished picture
      g.rotate(rot * Math.PI / 180);
      const dw = swap ? ch : cw, dh = swap ? cw : ch;
      g.drawImage(v, -dw / 2, -dh / 2, dw, dh);
      return true;
    }

    _tick() {
      if (!this.running) return;
      const t0 = performance.now();
      const c = this._eff();
      const ws = this.ws;
      if (ws && ws.readyState === 1 && !this.encoding && ws.bufferedAmount < 150000 && this._draw(c)) {
        this.encoding = true;
        this.canvas.toBlob((blob) => {
          this.encoding = false;
          if (!blob || !this.ws || this.ws.readyState !== 1) return;
          this.ws.send(blob);
          if (this.cfg.mode !== 'webrtc') { this.sent++; this.sentBytes += blob.size; }
        }, 'image/jpeg', c.quality);
      }
      const wait = Math.max(0, 1000 / c.fps - (performance.now() - t0));
      this._loopT = setTimeout(() => this._tick(), wait);
    }
  }

  window.CueProducer = CueProducer;
})();
