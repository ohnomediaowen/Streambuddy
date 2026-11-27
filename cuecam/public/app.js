/* CueCam control panel */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const wsProto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  let ws = null, state = null, info = null, previewsOn = true, pendingRender = false, qrUrl = null;
  let slotEls = [];

  // ---------- helpers ----------
  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, 1800);
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); }
    catch (e) {
      const a = document.createElement('textarea'); a.value = text; document.body.appendChild(a); a.select();
      try { document.execCommand('copy'); } catch (e2) { /* ignore */ } a.remove();
    }
    toast('Copied');
  }
  function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
    }
    for (const k of kids) if (k) n.append(k);
    return n;
  }
  const dev = (id) => state && state.devices.find((d) => d.id === id);
  const camUrl = (n, ext) => `${location.protocol}//${location.host}/cam/${n}${ext || ''}`;

  // ---------- connection ----------
  function connect() {
    ws = new WebSocket(wsProto + location.host + '/ws/control');
    let wasDown = false;
    ws.onopen = () => { $('conn').textContent = 'connected'; $('conn').classList.add('ok'); if (wasDown) refreshPreviews(); };
    ws.onclose = () => { wasDown = true; $('conn').textContent = 'reconnecting…'; $('conn').classList.remove('ok'); setTimeout(connect, 1000); };
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.t === 'state') { state = m; if (m.lan) info = m; render(); }
      else if (m.t === 'stats') {
        if (!state) return;
        for (const s of m.stats) { const d = dev(s.id); if (d) Object.assign(d, { fps: s.fps, kbps: s.kbps, w: s.w, h: s.h, viewers: s.viewers, connecting: s.connecting, trouble: s.trouble }); }
        updateMeta();
      }
    };
  }

  // ---------- slots ----------
  const RES = [[640, '360p · 640'], [960, '540p · 960'], [1280, '720p · 1280'], [1920, '1080p · 1920'], [2560, '1440p · 2560'], [3840, '4K · 3840']];
  const FPS = [15, 24, 30, 60];
  const QUAL = [[0.5, 'Low'], [0.7, 'Medium'], [0.85, 'High'], [0.95, 'Max']];

  function select(opts, onchange) {
    const s = el('select');
    for (const [v, label] of opts) s.append(el('option', { value: String(v), text: label }));
    s.addEventListener('change', () => onchange(s.value));
    return s;
  }

  function buildSlots(n) {
    const host = $('slots'); host.textContent = ''; slotEls = [];
    for (let i = 1; i <= n; i++) {
      const slot = i;
      const img = el('img', { alt: '' });
      const card = el('div', { class: 'slot', 'data-slot': String(slot) });
      const cfg = (patch) => { const d = dev(state.slots[slot - 1]); if (d) send({ t: 'config', id: d.id, config: patch }); };
      const rot = (delta) => { const d = dev(state.slots[slot - 1]); if (d) cfg({ rotation: (d.config.rotation + delta + 360) % 360 }); };
      const toggle = (k) => { const d = dev(state.slots[slot - 1]); if (d) cfg({ [k]: !d.config[k] }); };

      const head = el('div', { class: 'slot-head', draggable: 'true' },
        el('span', { class: 'grip', text: '⋮⋮' }), el('span', { class: 'title', text: 'Camera ' + slot }),
        el('button', { class: 'btn sm', title: 'Move earlier (swap with previous)', text: '◀', onclick: () => send({ t: 'move', slot, dir: -1 }) }),
        el('button', { class: 'btn sm', title: 'Move later (swap with next)', text: '▶', onclick: () => send({ t: 'move', slot, dir: 1 }) }));
      const dot = el('span', { class: 'dot' }), name = el('span', { class: 'name', text: 'Empty' }), meta = el('span', { class: 'meta' });
      const bRotL = el('button', { class: 'btn sm', title: 'Rotate left', text: '↺ Left', onclick: () => rot(-90) });
      const bRotR = el('button', { class: 'btn sm', title: 'Rotate right', text: '↻ Right', onclick: () => rot(90) });
      const bMir = el('button', { class: 'btn sm', title: 'Mirror left-right', text: 'Mirror', onclick: () => toggle('mirror') });
      const bFlip = el('button', { class: 'btn sm', title: 'Flip upside-down', text: 'Flip', onclick: () => toggle('flip') });
      const rotLabel = el('span', { class: 'rotbadge', text: '' });
      const sRes = select(RES, (v) => cfg({ maxLongEdge: Number(v) }));
      const sFps = select(FPS.map((f) => [f, f + ' fps']), (v) => cfg({ fps: Number(v) }));
      const sQ = select(QUAL, (v) => cfg({ quality: Number(v) }));
      const sMode = select([['webrtc', 'Low latency (WebRTC)'], ['mjpeg', 'Compatible (MJPEG)']], (v) => cfg({ mode: v }));
      const sFace = select([['environment', 'Back camera'], ['user', 'Front camera']], (v) => cfg({ facing: v }));
      const faceWrap = el('label', null, 'Phone camera', sFace);
      const adv = el('details', { class: 'adv' }, el('summary', { text: 'Quality & resolution' }),
        el('div', { class: 'grid' }, el('label', { style: 'grid-column:1/-1' }, 'Streaming mode', sMode), el('label', null, 'Resolution', sRes), el('label', null, 'Frame rate', sFps), el('label', null, 'JPEG quality', sQ), faceWrap));
      const actions = el('div', { class: 'actions' },
        el('button', { class: 'btn sm', text: 'OBS URL', title: 'Copy the OBS Browser Source URL', onclick: () => copy(camUrl(slot)) }),
        el('button', { class: 'btn sm', text: 'Stream URL', title: 'Copy the raw MJPEG URL for Cue Stream / FFmpeg / VLC', onclick: () => copy(camUrl(slot, '.mjpg')) }),
        el('button', { class: 'btn sm', text: 'Debug', title: 'Open the viewer with live latency diagnostics', onclick: () => window.open(camUrl(slot, '?debug=1'), '_blank') }),
        el('button', { class: 'btn sm', text: 'Clear', title: 'Remove source from this slot', onclick: () => send({ t: 'assign', slot, id: null }) }));
      card.append(head, el('div', { class: 'shot' }, img, rotLabel), el('div', { class: 'who' }, dot, name, meta),
        el('div', { class: 'ctl' }, bRotL, bRotR, bMir, bFlip), adv, actions);

      head.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/cuecam-slot', String(slot)); e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setDragImage(card, 20, 20); } catch (x) { /* ignore */ }
      });
      card.addEventListener('dragover', (e) => {
        const t = e.dataTransfer.types;
        if (t.includes('text/cuecam-slot') || t.includes('text/cuecam-source')) { e.preventDefault(); card.classList.add('over'); }
      });
      card.addEventListener('dragleave', () => card.classList.remove('over'));
      card.addEventListener('drop', (e) => {
        e.preventDefault(); card.classList.remove('over');
        const from = e.dataTransfer.getData('text/cuecam-slot'), src = e.dataTransfer.getData('text/cuecam-source');
        if (from && Number(from) !== slot) send({ t: 'swap', a: Number(from), b: slot });
        else if (src) send({ t: 'assign', slot, id: src });
      });

      host.append(card);
      slotEls.push({ card, img, dot, name, meta, rotLabel, bRotL, bRotR, bMir, bFlip, sRes, sFps, sQ, sFace, sMode, faceWrap, ctl: [bRotL, bRotR, bMir, bFlip, sRes, sFps, sQ, sFace, sMode] });
    }
    setPreviews(previewsOn);
  }

  function setVal(sel, v) { if (document.activeElement !== sel && sel.value !== String(v)) sel.value = String(v); }

  function renderSlots() {
    if (slotEls.length !== state.slotCount) buildSlots(state.slotCount);
    applySlotVisibility();
    state.slots.forEach((id, i) => {
      const s = slotEls[i], d = dev(id);
      s.ctl.forEach((c) => { c.disabled = !d; });
      s.name.textContent = d ? d.name : 'Empty';
      s.faceWrap.style.display = d && d.kind === 'phone' ? '' : 'none';
      if (d) {
        s.rotLabel.textContent = d.config.rotation ? d.config.rotation + '°' : '';
        s.bMir.classList.toggle('on', d.config.mirror); s.bFlip.classList.toggle('on', d.config.flip);
        setVal(s.sRes, d.config.maxLongEdge); setVal(s.sFps, d.config.fps); setVal(s.sQ, d.config.quality); setVal(s.sFace, d.config.facing); setVal(s.sMode, d.config.mode);
      } else {
        s.rotLabel.textContent = ''; s.bMir.classList.remove('on'); s.bFlip.classList.remove('on');
      }
    });
    updateMeta();
  }

  function updateMeta() {
    state.slots.forEach((id, i) => {
      const s = slotEls[i], d = dev(id);
      s.dot.classList.toggle('live', !!(d && d.online));
      s.meta.textContent = !d ? '' : !d.online ? 'offline'
        : d.config.mode === 'webrtc' && !d.viewers ? (d.trouble ? 'WebRTC · viewer cannot connect (firewall / Wi-Fi isolation?)' : d.connecting ? 'WebRTC · viewer connecting…' : 'WebRTC · no viewer open yet (OBS / Cue Stream must load /cam/N)')
        : `${d.w || '–'}×${d.h || '–'} · ${d.fps} fps · ${(d.kbps / 1000).toFixed(1)} Mbit/s` + (d.config.mode === 'webrtc' ? ' · WebRTC' : '');
    });
    for (const row of document.querySelectorAll('[data-src-state]')) {
      const d = dev(row.getAttribute('data-src-state')); if (d) row.textContent = sourceState(d);
    }
  }

  // ---------- sources ----------
  function sourceState(d) {
    const where = d.slot ? 'Camera ' + d.slot : 'not in a slot';
    return d.online ? `${where} · ${d.fps} fps` : `offline · ${where}`;
  }

  function renderSources() {
    if (document.activeElement && document.activeElement.classList.contains('nameinput')) { pendingRender = true; return; }
    const host = $('sources'); host.textContent = '';
    if (!state.devices.length) { host.append(el('div', { class: 'empty', text: 'No sources yet. Open the iPhone address above on a phone, or share a webcam below.' })); return; }
    for (const d of state.devices) {
      const input = el('input', { type: 'text', class: 'nameinput name', value: d.name, maxlength: '40' });
      input.style.cssText = 'background:transparent;border:1px solid transparent;font-weight:600;padding:3px 6px;';
      input.addEventListener('focus', () => { input.style.borderColor = 'var(--line)'; });
      input.addEventListener('blur', () => { input.style.borderColor = 'transparent'; if (pendingRender) { pendingRender = false; renderSources(); } });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
      input.addEventListener('change', () => send({ t: 'rename', id: d.id, name: input.value }));
      const assign = el('select', { title: 'Assign to a camera slot' });
      assign.append(el('option', { value: '', text: 'No slot' }));
      for (let n = 1; n <= state.slotCount; n++) assign.append(el('option', { value: String(n), text: 'Camera ' + n }));
      assign.value = d.slot ? String(d.slot) : '';
      assign.addEventListener('change', () => {
        if (assign.value) send({ t: 'assign', slot: Number(assign.value), id: d.id });
        else if (d.slot) send({ t: 'assign', slot: d.slot, id: null });
      });
      const row = el('div', { class: 'src', draggable: 'true' },
        el('span', { class: 'dot' + (d.online ? ' live' : '') }), el('span', { class: 'kind', text: d.kind }), input,
        el('span', { class: 'state', 'data-src-state': d.id, text: sourceState(d) }), assign,
        d.online ? null : el('button', { class: 'btn sm', text: 'Forget', onclick: () => send({ t: 'forget', id: d.id }) }));
      row.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/cuecam-source', d.id); e.dataTransfer.effectAllowed = 'move'; });
      host.append(row);
    }
  }

  // ---------- connect panel / urls ----------
  function setQr(url) {
    qrUrl = url;
    const box = $('qr'); box.textContent = '';
    const img = new Image();
    img.alt = 'QR code'; img.onerror = () => { box.textContent = 'Type the address on your phone'; };
    img.src = '/api/qr.svg?text=' + encodeURIComponent(url);
    box.append(img);
  }

  function renderInfo() {
    if (!info) return;
    for (const n of document.querySelectorAll('.hp')) n.textContent = info.httpPort;
    const urls = $('urls'); urls.textContent = '';
    if (!info.lan.length) {
      $('qr').textContent = 'No network';
      urls.append(el('div', { class: 'empty', text: 'No network connection found. Connect this computer to Wi-Fi or Ethernet.' }));
    }
    info.lan.forEach((l, i) => {
      urls.append(el('div', { class: 'urlrow' }, el('code', { text: l.phone }),
        el('button', { class: 'btn sm', text: 'QR', onclick: () => setQr(l.phone) }),
        el('button', { class: 'btn sm', text: 'Copy', onclick: () => copy(l.phone) })));
      if (i === 0 && !qrUrl) setQr(l.phone);
    });
    urls.append(el('div', { class: 'hint' }, 'Certificate warning? ', el('a', { href: '/cert.cer', style: 'color:var(--acc)', text: 'Install the CueCam certificate' }), ' on the phone to remove it permanently.'));
    const all = $('allurls'); all.textContent = '';
    for (const c of info.local) {
      all.append(el('div', { class: 'urlrow' }, el('b', { text: 'Camera ' + c.slot, style: 'min-width:80px' }),
        el('code', { text: c.viewer }), el('button', { class: 'btn sm', text: 'Copy', onclick: () => copy(c.viewer) }),
        el('code', { text: c.mjpeg }), el('button', { class: 'btn sm', text: 'Copy', onclick: () => copy(c.mjpeg) })));
    }
  }

  function render() { renderInfo(); renderSlots(); renderSources(); }

  // ---------- previews ----------
  function setPreviews(on) {
    previewsOn = on;
    slotEls.forEach((s, i) => { if (on && slotShown(i)) s.img.src = `/cam/${i + 1}.mjpg?t=${Date.now()}`; else s.img.removeAttribute('src'); });
  }
  // Cameras 5-8 stay folded away (and cost nothing) until asked for, or until something is in them.
  const EXTRA = 4;
  let showExtra = localStorage.getItem('cuecam.showExtra') === '1';
  const slotShown = (i) => i < EXTRA || showExtra || !!(state.slots && state.slots[i]);
  function applySlotVisibility() {
    let changed = false;
    slotEls.forEach((s, i) => {
      const vis = slotShown(i);
      const was = s.card.style.display !== 'none';
      s.card.style.display = vis ? '' : 'none';
      if (vis !== was) changed = true;
    });
    const btn = $('moreCams');
    if (btn) {
      const n = slotEls.length - EXTRA;
      btn.style.display = n > 0 ? '' : 'none';
      btn.textContent = showExtra ? `Hide cameras ${EXTRA + 1}–${slotEls.length}` : `Show cameras ${EXTRA + 1}–${slotEls.length}`;
    }
    if (changed) refreshPreviews();
  }
  function refreshPreviews() { if (previewsOn) setPreviews(true); }
  $('previews').addEventListener('change', (e) => setPreviews(e.target.checked));
  $('moreCams').addEventListener('click', () => { showExtra = !showExtra; localStorage.setItem('cuecam.showExtra', showExtra ? '1' : '0'); applySlotVisibility(); });

  // ---------- local webcams ----------
  const LS = 'cuecam.webcams';
  let prefs = {}; try { prefs = JSON.parse(localStorage.getItem(LS) || '{}'); } catch (e) { prefs = {}; }
  const producers = new Map();
  const savePrefs = () => localStorage.setItem(LS, JSON.stringify(prefs));
  const cleanLabel = (l) => (l || 'Webcam').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '');

  function startWebcam(d) {
    if (producers.has(d.deviceId)) return;
    const id = 'wc-' + d.deviceId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
    const p = new CueProducer({
      wsUrl: wsProto + location.host + '/ws/produce', id, name: cleanLabel(d.label), kind: 'webcam',
      initialConfig: { facing: 'user' },
      openStream: (cfg) => {
        const long = cfg.maxLongEdge > 1280 ? 1920 : cfg.maxLongEdge > 640 ? 1280 : 640;
        return navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: { exact: d.deviceId }, width: { ideal: long }, height: { ideal: Math.round(long * 9 / 16) }, frameRate: { ideal: cfg.fps } } });
      },
      onStatus: (s) => { const n = document.querySelector(`[data-wc="${d.deviceId}"]`); if (n) n.textContent = s.state === 'error' ? s.message : s.state === 'live' ? 'sharing' : s.state === 'connecting' ? 'connecting…' : ''; },
    });
    producers.set(d.deviceId, p);
    p.start().catch(() => { producers.delete(d.deviceId); });
  }
  function stopWebcam(deviceId) { const p = producers.get(deviceId); if (p) { p.stop(); producers.delete(deviceId); } }

  async function detect(silent) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) { if (!silent) toast('Webcam access needs localhost or HTTPS'); return; }
    try { (await navigator.mediaDevices.getUserMedia({ video: true })).getTracks().forEach((t) => t.stop()); }
    catch (e) { if (!silent) toast('No webcam found or permission denied'); }
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId);
    const host = $('webcams'); host.textContent = '';
    if (!cams.length) host.append(el('div', { class: 'empty', text: 'No webcams found.' }));
    for (const d of cams) {
      const cb = el('input', { type: 'checkbox' }); cb.checked = !!(prefs[d.deviceId] && prefs[d.deviceId].enabled);
      cb.addEventListener('change', () => {
        prefs[d.deviceId] = { enabled: cb.checked, label: d.label }; savePrefs();
        if (cb.checked) startWebcam(d); else stopWebcam(d.deviceId);
      });
      host.append(el('label', { class: 'wc' }, cb, el('b', { text: cleanLabel(d.label) }), el('span', { class: 'hint', 'data-wc': d.deviceId })));
      if (cb.checked) startWebcam(d);
    }
  }
  $('detect').addEventListener('click', () => detect(false));
  if (Object.values(prefs).some((p) => p.enabled)) detect(true);   // re-share webcams used last time

  connect();
})();
