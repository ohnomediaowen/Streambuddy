// Video output window: shows video and image cues as stacked layers.
// The control window sends commands; timing decisions stay in the control window's engine.

const bridge = window.cuelineOutput;
const stage = document.getElementById('stage');
const layers = new Map(); // id -> layer state
let sinkId = '';

const dbToGain = (db) => (db <= -60 ? 0 : Math.min(1, Math.pow(10, db / 20)));

function applyParam(L, param, value) {
  L.values[param] = value;
  if (param === 'opacity') L.wrap.style.opacity = String(Math.max(0, Math.min(1, value)));
  else if (param === 'volume' && L.el.tagName === 'VIDEO') L.el.volume = L.mute ? 0 : dbToGain(value);
}

function setRamp(L, param, values, duration, onDone = null) {
  if (!values.length) return;
  if (duration <= 0.005) { applyParam(L, param, values[values.length - 1]); L.ramps[param] = null; onDone?.(); return; }
  L.ramps[param] = { values, start: performance.now(), duration: duration * 1000, onDone, pausedAt: L.paused ? performance.now() : null };
}

function rampFromCurrent(L, param, to, duration, onDone) {
  setRamp(L, param, [L.values[param], to], duration, onDone);
}

// Position inside the media for a time `t` into the cue's action.
function mediaPos(L, t) {
  const seg = L.segment;
  if (!seg || seg.length <= 0) return 0;
  return seg.start + (t % seg.length);
}

function play(cmd) {
  stop({ id: cmd.id, fade: 0 });
  const wrap = document.createElement('div');
  wrap.className = 'layer';
  wrap.style.zIndex = String((cmd.layer || 1) * 100000 + (cmd.id % 100000));
  let el;
  if (cmd.kind === 'image') {
    el = document.createElement('img');
    el.decoding = 'async';
    el.src = cmd.url;
  } else {
    el = document.createElement('video');
    el.preload = 'auto';
    el.playsInline = true;
    el.disableRemotePlayback = true;
    el.muted = !!cmd.mute;
    if (sinkId && typeof el.setSinkId === 'function') el.setSinkId(sinkId).catch(() => {});
    el.src = cmd.url;
  }
  el.style.objectFit = cmd.fit || 'contain';
  wrap.append(el);
  stage.append(wrap);
  const L = {
    id: cmd.id, kind: cmd.kind, wrap, el, mute: !!cmd.mute,
    segment: cmd.segment, loops: cmd.loops ?? 1, total: cmd.total,
    loopIndex: cmd.segment && cmd.segment.length > 0 ? Math.floor((cmd.offset || 0) / cmd.segment.length) : 0,
    values: { opacity: 0, volume: cmd.volumeDb ?? 0 },
    ramps: { opacity: null, volume: null },
    fadeOut: cmd.fadeOut || 0,
    paused: false,
    stopping: false,
  };
  layers.set(cmd.id, L);
  applyParam(L, 'volume', cmd.volumeDb ?? 0);
  const target = cmd.opacity ?? 1;
  const fadeIn = Math.max(0, (cmd.fadeIn || 0) - (cmd.offset || 0));
  if (fadeIn > 0.01) setRamp(L, 'opacity', [0, target], fadeIn);
  else applyParam(L, 'opacity', target);
  if (L.kind === 'video') {
    const start = () => {
      el.currentTime = mediaPos(L, cmd.offset || 0);
      if (!L.paused) el.play().catch(() => {});
    };
    if (el.readyState >= 1) start(); else el.addEventListener('loadedmetadata', start, { once: true });
  }
}

function remove(L) {
  layers.delete(L.id);
  if (L.kind === 'video') { L.el.pause(); L.el.removeAttribute('src'); L.el.load(); }
  L.wrap.remove();
}

function stop(cmd) {
  const L = layers.get(cmd.id);
  if (!L || L.stopping) return;
  const fade = Math.max(cmd.fade || 0, L.fadeOut || 0);
  if (fade <= 0.01) { remove(L); return; }
  L.stopping = true;
  if (L.paused) { L.paused = false; if (L.kind === 'video') L.el.play().catch(() => {}); }
  rampFromCurrent(L, 'opacity', 0, fade, () => remove(L));
  if (L.kind === 'video') rampFromCurrent(L, 'volume', -60, fade);
}

function pause(cmd) {
  const L = layers.get(cmd.id);
  if (!L || L.paused || L.stopping) return;
  L.paused = true;
  if (L.kind === 'video') L.el.pause();
  const now = performance.now();
  for (const r of Object.values(L.ramps)) if (r && r.pausedAt == null) r.pausedAt = now;
}

function resume(cmd) {
  const L = layers.get(cmd.id);
  if (!L || !L.paused) return;
  L.paused = false;
  if (L.kind === 'video') L.el.play().catch(() => {});
  const now = performance.now();
  for (const r of Object.values(L.ramps)) if (r && r.pausedAt != null) { r.start += now - r.pausedAt; r.pausedAt = null; }
}

function seek(cmd) {
  const L = layers.get(cmd.id);
  if (!L || L.kind !== 'video') return;
  if (L.segment && L.segment.length > 0) L.loopIndex = Math.floor(cmd.t / L.segment.length);
  L.el.currentTime = mediaPos(L, cmd.t);
}

function tick() {
  const now = performance.now();
  for (const L of [...layers.values()]) {
    for (const param of ['opacity', 'volume']) {
      const r = L.ramps[param];
      if (!r || r.pausedAt != null) continue;
      const t = Math.min(1, (now - r.start) / r.duration);
      const pos = t * (r.values.length - 1);
      const i = Math.floor(pos);
      const v = i >= r.values.length - 1 ? r.values[r.values.length - 1] : r.values[i] + (r.values[i + 1] - r.values[i]) * (pos - i);
      applyParam(L, param, v);
      if (t >= 1) { L.ramps[param] = null; r.onDone?.(); }
    }
    // Loop or hold at the end of the trimmed region.
    if (L.kind === 'video' && !L.paused && L.segment && L.segment.length > 0 && layers.has(L.id)) {
      const end = L.segment.end;
      if (L.el.currentTime >= end - 0.03 || L.el.ended) {
        const more = L.loops === null || L.loops === Infinity || L.loopIndex < (L.loops ?? 1) - 1;
        if (more) { L.loopIndex += 1; L.el.currentTime = L.segment.start; if (L.el.paused) L.el.play().catch(() => {}); }
        else if (!L.el.paused) L.el.pause();
      }
    }
  }
  if (layers.size) requestAnimationFrame(tick);
  else ticking = false;
}

// The output window only animates while something is on screen.
let ticking = false;
function startTicking() {
  if (!ticking) { ticking = true; requestAnimationFrame(tick); }
}

function identify(cmd) {
  const box = document.getElementById('ident');
  box.querySelector('b').textContent = cmd.index ?? '';
  box.querySelector('span').textContent = cmd.label ?? '';
  box.style.display = 'flex';
  clearTimeout(identify.t);
  identify.t = setTimeout(() => { box.style.display = 'none'; }, 3000);
}

const handlers = {
  play,
  stop,
  pause,
  resume,
  seek,
  set: (c) => { const L = layers.get(c.id); if (L) { L.ramps[c.param] = null; applyParam(L, c.param, c.value); } },
  ramp: (c) => { const L = layers.get(c.id); if (L && !L.stopping) setRamp(L, c.param, c.values, c.duration); },
  clear: () => { for (const L of [...layers.values()]) remove(L); },
  config: (c) => {
    if (c.background) { document.body.style.background = c.background; }
    if (c.sinkId != null) {
      sinkId = c.sinkId === 'default' ? '' : c.sinkId;
      for (const L of layers.values()) if (L.kind === 'video' && L.el.setSinkId) L.el.setSinkId(sinkId).catch(() => {});
    }
  },
  identify,
};

bridge.onCommand((cmd) => {
  try { handlers[cmd.type]?.(cmd); } catch (e) { console.error('output command failed', cmd.type, e); }
  if (layers.size) startTicking();
});
window.addEventListener('keydown', () => bridge.keyPressed());
bridge.ready();
