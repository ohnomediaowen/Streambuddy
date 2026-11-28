// CueCam camera client: plays one CueCam slot (Camera 1–8) as a live MediaStream over WebRTC,
// straight into Cue Stream's own window. Unlike a Browser source (a hidden offscreen page whose every
// frame is copied through IPC as a bitmap), this hands the decoded video to the compositor directly.
//
// Talks to the CueCam relay (https://github.com/ohnomediaowen/cue-cam) on this computer:
//   ws://127.0.0.1:PORT/ws/view?slot=N   <- signaling + which camera is in the slot + its orientation

export class CueCamClient {
  constructor({ host = '127.0.0.1', port = 5757, slot = 1, onStream, onSource, onStatus, onMjpeg }) {
    this.host = host; this.port = port; this.slot = slot;
    this.onStream = onStream || (() => {});
    this.onSource = onSource || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onMjpeg = onMjpeg || (() => {});    // (url | null): plain-HTTP picture instead of WebRTC
    this.fails = 0; this.useMjpeg = false;
    this.ws = null; this.pc = null; this.src = null; this.key = ''; this.pending = [];
    this.stopped = false; this.wasOpen = false;
  }

  start() {
    this.stopped = false;
    this._connect();
    this._watch = setInterval(() => this._freezeCheck(), 1000);
  }

  stop() {
    this.stopped = true; this._stopMjpeg();
    clearInterval(this._watch); clearTimeout(this._retryT); clearTimeout(this._connT); clearTimeout(this._wsT);
    this._teardown();
    if (this.ws) { try { this.ws.close(); } catch (e) { /* ignore */ } this.ws = null; }
  }

  _send(o) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }

  _connect() {
    if (this.stopped) return;
    this.onStatus(`Looking for CueCam on port ${this.port}… is the CueCam app running?`);
    const ws = new WebSocket(`ws://${this.host}:${this.port}/ws/view?slot=${this.slot}`);
    this.ws = ws;
    ws.onopen = () => {
      if (this.wasOpen) { this.key = ''; this._teardown(); }      // relay restarted
      this.wasOpen = true;
    };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'source') this._onSource(m);
      else if (m.t === 'sig') this._onSig(m);
      else if (m.t === 'ice') this._onIce(m);
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this._teardown(); this.key = '';
      if (!this.stopped) { this.onStatus(`Can’t reach CueCam on port ${this.port}. Start the CueCam app.`); this._wsT = setTimeout(() => this._connect(), 1500); }
    };
    ws.onerror = () => { try { ws.close(); } catch (e) { /* ignore */ } };
  }

  _onSource(m) {
    this.src = m;
    this.onSource(m);
    const wantMjpeg = !!(m.config && m.config.mode === 'mjpeg');
    const key = `${m.id}|${m.online}|${wantMjpeg}`;
    if (key === this.key) return;
    this.key = key;
    this.fails = 0;
    if (m.online && wantMjpeg) this._startMjpeg();
    else if (m.online) { this._stopMjpeg(); this._startRtc(); }
    else { this._teardown(); this._stopMjpeg(); this.onStatus(m.id ? `${m.name || 'The camera in slot ' + this.slot} is offline — open the CueCam page on the phone` : `Nothing is in CueCam Camera ${this.slot} yet`); }
  }

  _startRtc() {
    this._teardown();
    this.onStatus(`Connecting to ${(this.src && this.src.name) || 'the camera'}…`);
    const pc = this.pc = new RTCPeerConnection({ iceServers: [] });
    this.pending = [];
    this.gotMedia = false; this.lastTime = -1; this.stall = 0; this.good = 0;
    pc.ontrack = (e) => {
      const stream = e.streams[0] || new MediaStream([e.track]);
      try { e.receiver.jitterBufferTarget = 0; } catch (x) { /* optional */ }
      try { e.receiver.playoutDelayHint = 0; } catch (x) { /* optional */ }
      this.gotMedia = true; clearTimeout(this._connT);
      this.onStream(stream);
    };
    pc.onicecandidate = (e) => { if (e.candidate) this._send({ t: 'ice', candidate: e.candidate }); };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this._retry();
    };
    this._send({ t: 'want' });
    this._connT = setTimeout(() => { if (this.pc === pc && !this.gotMedia) this._retry(); }, 5000);
  }

  // WebRTC could not connect (firewall, Wi-Fi isolation, mDNS...). The picture can still come through the
  // relay as MJPEG over plain local HTTP, so switch this camera to that mode instead of staying stuck.
  _fallback() {
    this.onStatus(`WebRTC could not connect to ${(this.src && this.src.name) || 'the camera'} — switching to the standard (MJPEG) picture…`);
    try {
      const c = new WebSocket(`ws://${this.host}:${this.port}/ws/control`);
      c.onopen = () => { try { c.send(JSON.stringify({ t: 'config', id: this.src.id, config: { mode: 'mjpeg' } })); } catch (e) { /* ignore */ } setTimeout(() => { try { c.close(); } catch (e) { /* ignore */ } }, 400); };
      c.onerror = () => { try { c.close(); } catch (e) { /* ignore */ } };
    } catch (e) { /* ignore */ }
    this._startMjpeg();           // don't wait for the relay to echo the new mode back
  }
  _startMjpeg() {
    this._teardown(); this.useMjpeg = true;
    this.onMjpeg(`http://${this.host}:${this.port}/cam/${this.slot}.mjpg?t=${Date.now()}`);
  }
  _stopMjpeg() { if (this.useMjpeg) { this.useMjpeg = false; this.onMjpeg(null); } }

  // `frozen`: the picture stopped after it had been working. That only reconnects. Falling back to the
  // laggy MJPEG picture is for a camera that can't connect over WebRTC at all.
  _retry(frozen = false) {
    if (!frozen && ++this.fails >= 2 && this.src && this.src.online && !this.useMjpeg) { this._fallback(); return; }
    this._teardown();
    clearTimeout(this._retryT);
    this._retryT = setTimeout(() => { if (!this.stopped && this.src && this.src.online) this._startRtc(); }, 800);
  }

  _teardown() {
    clearTimeout(this._connT);
    if (this.pc) { try { this.pc.close(); } catch (e) { /* ignore */ } this.pc = null; }
    this.pending = [];
    this.onStream(null);
  }

  _onSig(m) {
    const pc = this.pc;
    if (!pc || !m.sdp) return;
    pc.setRemoteDescription(m.sdp).then(() => {
      try {   // prefer H.264 (hardware decode), then VP8
        const tr = pc.getTransceivers().find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
        const codecs = RTCRtpReceiver.getCapabilities('video').codecs;
        const rank = (c) => (/H264/i.test(c.mimeType) ? 0 : /VP8/i.test(c.mimeType) ? 1 : 2);
        if (tr && tr.setCodecPreferences) tr.setCodecPreferences(codecs.slice().sort((a, b) => rank(a) - rank(b)));
      } catch (e) { /* optional */ }
      for (const c of this.pending.splice(0)) pc.addIceCandidate(c).catch(() => {});
      return pc.createAnswer();
    }).then((a) => pc.setLocalDescription(a))
      .then(() => this._send({ t: 'sig', sdp: pc.localDescription }))
      .catch(() => { if (this.pc === pc) this._retry(); });
  }

  _onIce(m) {
    if (!this.pc || !m.candidate) return;
    if (this.pc.remoteDescription) this.pc.addIceCandidate(m.candidate).catch(() => {});
    else this.pending.push(m.candidate);
  }

  // The runtime reports the <video> clock; if it stops advancing for 10 s, reconnect. A busy studio can
  // stutter for a few seconds without the camera being gone, so this is patient. After 15 s of steady
  // picture the camera counts as healthy again.
  reportTime(t) {
    if (!this.pc || !this.gotMedia) return;
    if (t === this.lastTime) { this.good = 0; if (++this.stall >= 10) { this.stall = 0; this._retry(true); } }
    else { this.stall = 0; this.lastTime = t; if (++this.good >= 15) this.fails = 0; }
  }

  _freezeCheck() { if (this.videoTime) this.reportTime(this.videoTime()); }
}
