// Cue Stream phone camera. Runs in Safari or Chrome on a phone and sends its camera to the
// studio over the local network with WebRTC. No app to install.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const qs = new URLSearchParams(location.search);
  const KEY = qs.get('k') || '';
  const store = {
    get: (k, d) => { try { const v = localStorage.getItem('cs.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: (k, v) => { try { localStorage.setItem('cs.' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
  };
  function newId() {
    const a = new Uint8Array(12);
    crypto.getRandomValues(a);
    return 'ph-' + Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const ID = store.get('id', null) || newId();
  store.set('id', ID);
  const MODEL = (/iPhone|iPad|Android[^;)]*/.exec(navigator.userAgent) || ['Phone'])[0];

  const S = {
    stream: null, pc: null, running: false, connected: false, live: false,
    retry: 0, retryTimer: null, events: null, wake: null, starting: false,
  };
  const ui = {
    name: $('name'), camera: $('camera'), quality: $('quality'), fps: $('fps'), mic: $('mic'), mirror: $('mirror'),
    go: $('go'), msg: $('msg'), badge: $('badge'), preview: $('preview'),
  };
  ui.name.value = store.get('name', '') || '';
  ui.quality.value = store.get('quality', '1080');
  ui.fps.value = String(store.get('fps', 30));
  ui.mic.checked = !!store.get('mic', false);
  ui.mirror.checked = !!store.get('mirror', false);
  ui.preview.classList.toggle('mirror', ui.mirror.checked);

  function say(text, error) { ui.msg.textContent = text || ''; ui.msg.classList.toggle('error', !!error); }
  function badge() {
    document.body.classList.toggle('connected', S.connected);
    document.body.classList.toggle('live', S.connected && S.live);
    ui.badge.textContent = !S.running ? 'Not connected' : !S.connected ? 'Connecting…' : S.live ? '● ON AIR' : 'Connected · standby';
  }
  const camName = () => (ui.name.value.trim() || 'Phone camera');
  const api = (p) => `${p}?k=${encodeURIComponent(KEY)}&id=${encodeURIComponent(ID)}`;

  if (!KEY) say('Open this page from the QR code in Cue Stream (Broadcast › Connect a Phone Camera).', true);
  if (!window.isSecureContext || !navigator.mediaDevices) say('This page needs a secure (https) connection to use the camera. Open the link from the QR code.', true);

  // ---------- camera ----------
  function constraints() {
    const q = Number(ui.quality.value) || 1080;
    const w = q === 2160 ? 3840 : q === 720 ? 1280 : 1920;
    const hgt = q === 2160 ? 2160 : q === 720 ? 720 : 1080;
    const cam = ui.camera.value || store.get('camera', 'environment');
    const video = { width: { ideal: w }, height: { ideal: hgt }, frameRate: { ideal: Number(ui.fps.value) || 30 } };
    if (cam === 'environment' || cam === 'user') video.facingMode = { ideal: cam };
    else video.deviceId = { exact: cam };
    return { video, audio: ui.mic.checked ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false };
  }

  async function listCameras() {
    let devs = [];
    try { devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput'); } catch (e) { /* none */ }
    const want = ui.camera.value || store.get('camera', 'environment');
    ui.camera.replaceChildren();
    const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; ui.camera.append(o); };
    if (!devs.length || !devs[0].label) { add('environment', 'Back camera'); add('user', 'Front (selfie) camera'); }
    devs.forEach((d, i) => { if (d.label) add(d.deviceId, d.label); else if (devs[0].label) add(d.deviceId, `Camera ${i + 1}`); });
    if ([...ui.camera.options].some((o) => o.value === want)) ui.camera.value = want;
  }

  async function openCamera() {
    const old = S.stream;
    if (old) for (const t of old.getTracks()) t.stop();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints());
    } catch (e) {
      // A stored camera can disappear (another phone, a new iOS); fall back to the back camera.
      if (ui.camera.value !== 'environment') {
        ui.camera.value = 'environment';
        stream = await navigator.mediaDevices.getUserMedia(constraints());
      } else throw e;
    }
    S.stream = stream;
    ui.preview.srcObject = stream;
    ui.preview.play().catch(() => {});
    await listCameras();
    return stream;
  }

  // ---------- connection ----------
  function preferH264(pc) {
    if (!window.RTCRtpSender || !RTCRtpSender.getCapabilities) return;
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps) return;
    const h264 = caps.codecs.filter((c) => /h264/i.test(c.mimeType));
    const rest = caps.codecs.filter((c) => !/h264/i.test(c.mimeType));
    for (const tr of pc.getTransceivers()) {
      if (tr.sender.track && tr.sender.track.kind === 'video' && tr.setCodecPreferences && h264.length) {
        try { tr.setCodecPreferences([...h264, ...rest]); } catch (e) { /* keep defaults */ }
      }
    }
  }

  async function tuneSenders() {
    if (!S.pc) return;
    const q = Number(ui.quality.value) || 1080;
    const maxBitrate = q === 2160 ? 25000000 : q === 720 ? 4000000 : 10000000;
    for (const s of S.pc.getSenders()) {
      if (!s.track || s.track.kind !== 'video') continue;
      try {
        const p = s.getParameters();
        if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = maxBitrate;
        p.encodings[0].maxFramerate = Number(ui.fps.value) || 30;
        p.degradationPreference = 'maintain-resolution';
        await s.setParameters(p);
      } catch (e) { /* not supported everywhere */ }
    }
  }

  function waitForIce(pc, ms) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } });
    });
  }

  function closePc() {
    if (S.pc) { try { S.pc.close(); } catch (e) { /* closed */ } }
    S.pc = null;
    S.connected = false;
  }

  async function connect() {
    clearTimeout(S.retryTimer);
    if (!S.running || !S.stream) return;
    closePc();
    badge();
    const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    S.pc = pc;
    for (const t of S.stream.getTracks()) pc.addTransceiver(t, { direction: 'sendonly', streams: [S.stream] });
    preferH264(pc);
    pc.addEventListener('connectionstatechange', () => {
      if (S.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'connected') { S.connected = true; S.retry = 0; say(''); badge(); tuneSenders(); hidePanelSoon(); }
      if (st === 'failed' || st === 'closed') { S.connected = false; badge(); scheduleRetry('Lost the connection. Reconnecting…'); }
      if (st === 'disconnected') {
        S.connected = false; badge();
        setTimeout(() => { if (S.pc === pc && pc.connectionState === 'disconnected') scheduleRetry('Lost the connection. Reconnecting…'); }, 4000);
      }
    });
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await waitForIce(pc, 2500);
      const vt = S.stream.getVideoTracks()[0];
      const set = vt && vt.getSettings ? vt.getSettings() : {};
      const res = await fetch(api('/api/offer'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sdp: pc.localDescription.sdp, name: camName(), model: MODEL, width: set.width, height: set.height }),
      });
      const body = await res.json().catch(() => ({}));
      if (S.pc !== pc) return;
      if (!res.ok) throw new Error(body.error || `Cue Stream answered ${res.status}`);
      await pc.setRemoteDescription({ type: 'answer', sdp: body.sdp });
      say('Connecting…');
    } catch (e) {
      if (S.pc !== pc) return;
      scheduleRetry(e.message || String(e));
    }
  }

  function scheduleRetry(why) {
    if (!S.running) return;
    closePc();
    badge();
    S.retry = Math.min(S.retry + 1, 6);
    const wait = Math.min(15000, 800 * 2 ** (S.retry - 1));
    say(`${why} Trying again in ${Math.round(wait / 1000)} s.`, true);
    clearTimeout(S.retryTimer);
    S.retryTimer = setTimeout(connect, wait);
  }

  function listen() {
    if (S.events) S.events.close();
    const src = new EventSource(`${api('/api/events')}&name=${encodeURIComponent(camName())}&model=${encodeURIComponent(MODEL)}`);
    S.events = src;
    src.addEventListener('cmd', (e) => {
      let cmd;
      try { cmd = JSON.parse(e.data); } catch (x) { return; }
      if (cmd.type === 'tally') { S.live = !!cmd.live; badge(); }
      if (cmd.type === 'reconnect') connect();
    });
  }

  async function keepAwake() {
    try { if ('wakeLock' in navigator && !S.wake) { S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener('release', () => { S.wake = null; }); } } catch (e) { /* not allowed now */ }
  }

  async function start() {
    if (S.starting) return;
    S.starting = true;
    say('Opening the camera…');
    try {
      await openCamera();
      S.running = true;
      ui.go.textContent = 'Stop camera';
      ui.go.classList.add('stop');
      listen();
      keepAwake();
      await connect();
    } catch (e) {
      say(e && e.name === 'NotAllowedError'
        ? 'Camera access was blocked. Allow the camera for this site (Settings › Safari › Camera), then try again.'
        : `Couldn't open the camera: ${e.message || e}`, true);
    } finally { S.starting = false; badge(); }
  }

  function stop() {
    S.running = false;
    clearTimeout(S.retryTimer);
    closePc();
    if (S.events) { S.events.close(); S.events = null; }
    if (S.stream) for (const t of S.stream.getTracks()) t.stop();
    S.stream = null;
    ui.preview.srcObject = null;
    ui.go.textContent = 'Start camera';
    ui.go.classList.remove('stop');
    if (S.wake) { S.wake.release().catch(() => {}); S.wake = null; }
    say('');
    badge();
  }

  // Camera or quality changed while running: swap the track without reconnecting when possible.
  async function restartCamera() {
    if (!S.running) return;
    try {
      const hadAudio = S.pc && S.pc.getSenders().some((s) => s.track && s.track.kind === 'audio');
      const stream = await openCamera();
      const wantsAudio = stream.getAudioTracks().length > 0;
      if (S.pc && hadAudio === wantsAudio) {
        for (const s of S.pc.getSenders()) {
          const t = s.track ? stream.getTracks().find((x) => x.kind === s.track.kind) : null;
          if (t) await s.replaceTrack(t);
        }
        tuneSenders();
      } else connect();
    } catch (e) { say(`Couldn't switch camera: ${e.message || e}`, true); }
  }

  let hideTimer = null;
  function hidePanelSoon() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => document.body.classList.add('hide-panel'), 2500);
  }

  $('panel').addEventListener('submit', (e) => { e.preventDefault(); if (S.running) stop(); else start(); });
  $('toggle').addEventListener('click', () => { clearTimeout(hideTimer); document.body.classList.toggle('hide-panel'); });
  ui.name.addEventListener('change', () => { store.set('name', ui.name.value.trim()); if (S.running) { listen(); connect(); } });
  ui.camera.addEventListener('change', () => { store.set('camera', ui.camera.value); restartCamera(); });
  ui.quality.addEventListener('change', () => { store.set('quality', ui.quality.value); restartCamera(); });
  ui.fps.addEventListener('change', () => { store.set('fps', Number(ui.fps.value)); restartCamera(); });
  ui.mic.addEventListener('change', () => { store.set('mic', ui.mic.checked); restartCamera(); });
  ui.mirror.addEventListener('change', () => { store.set('mirror', ui.mirror.checked); ui.preview.classList.toggle('mirror', ui.mirror.checked); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !S.running) return;
    keepAwake();
    // iOS stops the camera while the page is in the background; bring it back.
    const ended = !S.stream || S.stream.getVideoTracks().some((t) => t.readyState === 'ended');
    if (ended) restartCamera();
    else if (!S.connected) connect();
  });

  listCameras();
  badge();
  if (KEY) fetch(api('/api/hello'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: camName(), model: MODEL }) })
    .then((r) => r.json()).then((b) => { if (b.error) say(b.error, true); }).catch(() => {});
})();
