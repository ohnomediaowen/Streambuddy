// Cue Stream touch remote. Runs in Safari on an iPad (or any browser) and sends commands to the
// computer running the show; it never plays sound itself.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

const R = {
  pin: store.get('cueline.remote.pin') || '',
  view: store.get('cueline.remote.view') || 'list',
  bankId: store.get('cueline.remote.bank') || null,
  scope: 'both', structure: null, live: null, es: null, connected: false,
  rows: new Map(), tiles: new Map(), lastStop: 0,
};

// ---------- formatting ----------

function fmt(sec) {
  if (sec == null || !Number.isFinite(sec)) return '';
  const t = Math.max(0, sec);
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const d = Math.floor((t * 10) % 10);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}.${d}`;
}
const setColor = (node, color) => {
  node.classList.toggle('colored', !!color);
  if (color) node.style.setProperty('--qc', `var(--q-${color})`); else node.style.removeProperty('--qc');
};

// ---------- talking to the computer ----------

async function send(action) {
  try {
    const r = await fetch('/api/action', {
      method: 'POST', keepalive: true,
      headers: { 'content-type': 'application/json', 'x-cueline-pin': R.pin },
      body: JSON.stringify(action),
    });
    if (r.status === 401) askPin('That PIN didn’t work.');
  } catch { setConnected(false); }
}

function setConnected(on) {
  R.connected = on;
  $('conn').classList.toggle('on', on);
  $('conn').title = on ? 'Connected' : 'Not connected';
}

function overlay(title, text, { pin = false } = {}) {
  const ov = $('overlay');
  if (!title) { ov.hidden = true; return; }
  ov.hidden = false;
  $('ov-title').textContent = title;
  $('ov-text').textContent = text || '';
  $('pin-form').hidden = !pin;
  if (pin) setTimeout(() => $('pin').focus(), 50);
}

function askPin(msg) {
  R.es?.close();
  R.es = null;
  setConnected(false);
  overlay('Enter the PIN', msg || 'This computer asks for a PIN. You’ll find it in Cue Stream › Settings › Remote.', { pin: true });
}

async function connect() {
  R.es?.close();
  R.es = null;
  let res;
  try {
    res = await fetch(`/api/state?pin=${encodeURIComponent(R.pin)}`, { cache: 'no-store' });
  } catch {
    setConnected(false);
    overlay('Can’t reach Cue Stream', 'Check that this device is on the same network as the show computer and that remote control is turned on there. Retrying…');
    setTimeout(connect, 2000);
    return;
  }
  if (res.status === 401) { askPin(R.pin ? 'That PIN didn’t work.' : ''); return; }
  if (!res.ok) { overlay('Remote control is off', 'Turn it on in Cue Stream › Settings › Remote. Retrying…'); setTimeout(connect, 3000); return; }
  apply(await res.json());
  const es = new EventSource(`/api/events?pin=${encodeURIComponent(R.pin)}`);
  R.es = es;
  es.addEventListener('hello', (e) => { apply(JSON.parse(e.data)); setConnected(true); overlay(null); });
  es.addEventListener('structure', (e) => { R.structure = JSON.parse(e.data); renderStructure(); });
  es.addEventListener('live', (e) => { R.live = JSON.parse(e.data); paintLive(); });
  es.onopen = () => { setConnected(true); overlay(null); };
  es.onerror = () => {
    setConnected(false);
    if (es.readyState === EventSource.CLOSED) { overlay('Connection lost', 'Reconnecting…'); setTimeout(connect, 1500); }
  };
}

function apply(snap) {
  R.scope = snap.scope || 'both';
  if (snap.structure) R.structure = snap.structure;
  if (snap.live) R.live = snap.live;
  renderStructure();
  paintLive();
  if (!snap.structure) overlay('Waiting for the show…', 'Cue Stream is starting up.');
  else if (R.connected) overlay(null);
}

// ---------- views ----------

// Which pages this computer allows: "pads" scope is sound pad + playlist only; "list" scope is the
// cue list (and scenes); scenes need the Cue Stream studio.
function viewAllowed(v) {
  if (v === 'scenes') return R.scope !== 'pads' && !!R.structure?.scenes;
  if (R.scope === 'list') return v === 'list';
  if (R.scope === 'pads') return v === 'pads' || v === 'playlist';
  return true;
}

function setView(v) {
  if (!viewAllowed(v)) v = ['list', 'pads', 'scenes'].find(viewAllowed) || 'list';
  R.view = v;
  store.set('cueline.remote.view', v);
  $('app').className = `view-${v}`;
  let shown = 0;
  for (const b of $('tabs').children) {
    b.setAttribute('aria-selected', String(b.dataset.view === v));
    b.hidden = !viewAllowed(b.dataset.view);
    if (!b.hidden) shown++;
  }
  $('tabs').classList.toggle('single', shown < 2);
  frames();
}

function renderStructure() {
  const st = R.structure;
  setView(R.view);
  if (!st) return;
  $('show-name').textContent = st.show || '';
  document.title = `${st.show || 'Cue Stream'} · Remote`;
  renderCues();
  renderPads();
  renderPlaylist();
  renderScenes();
}

// ---------- scenes (studio switcher) ----------

const scTiles = new Map();
function renderScenes() {
  const scenes = R.structure?.scenes || [];
  const key = scenes.map((s) => `${s.id}:${s.name}`).join('|');
  const grid = $('sc-grid');
  if (grid.dataset.key === key) return;
  grid.dataset.key = key;
  scTiles.clear();
  grid.replaceChildren(...scenes.map((s, i) => {
    const t = el('button', 'sc-tile');
    t.append(el('span', 'sc-num', s.hotkey || (i < 9 ? String(i + 1) : '')), el('span', 'sc-name', s.name));
    let lastTap = 0;
    // Tap: preview in studio mode (program otherwise). Double-tap: straight to program.
    t.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      e.preventDefault();
      t.classList.add('hit');
      setTimeout(() => t.classList.remove('hit'), 120);
      const now = Date.now();
      const dbl = now - lastTap < 350;
      lastTap = now;
      send({ type: 'scene', id: s.id, to: dbl && R.live?.studio?.studioMode ? 'program' : undefined });
    });
    scTiles.set(s.id, t);
    return t;
  }));
  paintScenes();
}

function paintScenes() {
  const st = R.live?.studio;
  if (!st) return;
  const names = new Map((R.structure?.scenes || []).map((s) => [s.id, s.name]));
  for (const [id, t] of scTiles) {
    t.classList.toggle('pgm', id === st.program);
    t.classList.toggle('pvw', !!st.studioMode && id === st.preview && id !== st.program);
    let tag = t.querySelector('.tag');
    const want = id === st.program ? ['pgm', 'Program'] : st.studioMode && id === st.preview ? ['pvw', 'Preview'] : null;
    if (!want) { tag?.remove(); continue; }
    if (!tag) { tag = el('span', 'tag'); t.append(tag); }
    tag.className = `tag ${want[0]}`;
    tag.textContent = want[1];
  }
  $('sc-pgm-name').textContent = names.get(st.program) || '';
  $('sc-pvw-name').textContent = names.get(st.preview) || '';
  $('sc-monitors').classList.toggle('single', !st.studioMode);
  const sb = $('sc-studio');
  sb.setAttribute('aria-pressed', String(!!st.studioMode));
  const same = !st.studioMode || st.preview === st.program;
  $('sc-take').disabled = same;
  $('sc-cut').disabled = same;
  $('sc-take').hidden = !st.studioMode;
  $('sc-cut').hidden = !st.studioMode;
  const sel = $('sc-trans');
  if (document.activeElement !== sel) sel.value = st.transition?.type || 'fade';
  const on = [st.live?.horizontal && 'LIVE', st.recording && 'REC'].filter(Boolean).join(' · ');
  $('sc-onair').textContent = on;
  $('sc-hint').textContent = st.studioMode
    ? 'Tap a scene to put it in Preview, then Transition. Double-tap to send it straight to Program.'
    : 'Tap a scene to put it on Program. Turn on Studio mode to set up the next scene in Preview first.';
}

// Program / preview pictures, a few a second while this page is open.
function frames() {
  clearTimeout(R.frameTimer);
  if (R.view !== 'scenes' || document.hidden) return;
  const load = async (kind, img) => {
    try {
      const r = await fetch(`/api/frame/${kind}?t=${Date.now()}`, { cache: 'no-store', headers: { 'x-cueline-pin': R.pin } });
      if (r.status !== 200) return;
      const url = URL.createObjectURL(await r.blob());
      const old = img.dataset.url;
      img.src = url;
      img.dataset.url = url;
      if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
    } catch { /* offline: the connection banner says so */ }
  };
  Promise.all([load('program', $('sc-pgm')), R.live?.studio?.studioMode ? load('preview', $('sc-pvw')) : null])
    .finally(() => { R.frameTimer = setTimeout(frames, 250); });
}

// ---------- playlist ----------

const plRows = new Map();
function plList() {
  const pl = R.structure?.playlists;
  if (!pl) return null;
  return pl.lists.find((l) => l.id === (R.plListId || pl.currentId)) || pl.lists[0];
}

function renderPlaylist() {
  const pl = R.structure.playlists;
  if (!pl) return;
  const lists = $('pl-lists');
  lists.replaceChildren();
  for (const l of pl.lists) {
    const b = el('button', null, l.name);
    b.dataset.id = l.id;
    b.setAttribute('aria-selected', String(l.id === plList()?.id));
    b.addEventListener('click', () => { R.plListId = l.id; send({ type: 'playlistSelect', listId: l.id }); renderPlaylist(); paintLive(); });
    lists.append(b);
  }
  const box = $('pl-tracks');
  const scroll = box.scrollTop;
  box.replaceChildren();
  plRows.clear();
  (plList()?.tracks || []).forEach((t, i) => {
    const r = el('div', 'pt');
    const play = el('button', null, '▶');
    play.setAttribute('aria-label', `Play ${t.name} now`);
    play.addEventListener('click', () => send({ type: 'playlist', op: 'play', trackId: t.id }));
    const next = el('button', null, 'Next');
    next.setAttribute('aria-label', `Play ${t.name} next`);
    next.addEventListener('click', () => send({ type: 'playlist', op: 'cue', trackId: t.id }));
    const bar = el('i', 'bar');
    r.append(el('span', 'pt-n', String(i + 1)), el('span', 'pt-name', t.name), el('span', 'pt-dur', t.duration != null ? fmt(t.duration).replace(/\.\d$/, '') : ''), next, play, bar);
    box.append(r);
    plRows.set(t.id, { r, bar });
  });
  box.scrollTop = scroll;
}

function paintPlaylist() {
  const p = R.live?.playlist;
  const pl = R.structure?.playlists;
  if (!p || !pl) return;
  const all = pl.lists.flatMap((l) => l.tracks);
  const find = (id) => all.find((t) => t.id === id);
  const view = $('pl-view');
  const playing = p.playing && !p.loading;
  view.classList.toggle('playing', playing);
  view.classList.toggle('paused', !!p.paused);
  const cur = find(p.trackId);
  $('pl-state').textContent = p.loading ? 'Loading…' : p.paused ? 'Paused' : playing ? 'Now playing' : cur ? 'Ready' : 'Stopped';
  $('pl-title').textContent = cur ? cur.name : 'Nothing queued';
  const nx = find(p.nextId);
  $('pl-next').textContent = playing && nx ? `Next: ${nx.name}` : '';
  $('pl-el').textContent = playing ? fmt(p.elapsed).replace(/\.\d$/, '') : '0:00';
  $('pl-rem').textContent = playing && p.remaining != null ? `-${fmt(p.remaining).replace(/\.\d$/, '')}` : '--:--';
  $('pl-fill').style.width = `${(playing ? p.progress || 0 : 0) * 100}%`;
  $('pl-play').textContent = playing && !p.paused ? '❚❚' : '▶';
  const vol = $('pl-vol');
  if (!R.plVolDrag) { vol.value = p.volume; $('pl-vol-val').textContent = `${p.volume > 0 ? '+' : ''}${p.volume.toFixed(1)} dB`; }
  for (const [id, row] of plRows) {
    const on = playing && id === p.trackId;
    row.r.classList.toggle('playing', on);
    row.r.classList.toggle('next', playing && id === p.nextId);
    row.bar.style.width = on ? `${(p.progress || 0) * 100}%` : '0';
  }
  for (const b of $('pl-lists').children) b.classList.toggle('live', playing && b.dataset.id === p.listId);
}

function renderCues() {
  const box = $('cues');
  const scroll = box.scrollTop;
  box.replaceChildren();
  R.rows.clear();
  for (const c of R.structure.cues) {
    const row = el('div', `cue${c.type === 'memo' ? ' memo' : ''}${c.armed ? '' : ' disarmed'}`);
    row.setAttribute('role', 'listitem');
    setColor(row, c.color);
    const num = el('span', 'cue-num', c.number);
    const name = el('span', 'cue-name');
    if (c.depth) { const ind = el('span', 'cue-ind'); ind.style.setProperty('--d', c.depth); name.append(ind); }
    name.append(c.name);
    const time = el('span', 'cue-time', c.duration != null ? fmt(c.duration) : '');
    const bar = el('i', 'bar');
    row.append(num, name, time, bar);
    // Tap a cue to put it on standby (it moves the playhead; it doesn't play).
    row.addEventListener('click', () => send({ type: 'setPlayhead', cueId: c.id }));
    box.append(row);
    R.rows.set(c.id, { row, time, bar, cue: c });
  }
  box.scrollTop = scroll;
}

function bank() {
  const banks = R.structure?.pads.banks || [];
  return banks.find((b) => b.id === R.bankId) || banks[0] || null;
}

function renderPads() {
  const sp = R.structure.pads;
  const banks = $('banks');
  banks.replaceChildren();
  for (const b of sp.banks) {
    const btn = el('button', 'bank', b.name);
    btn.dataset.id = b.id;
    btn.setAttribute('aria-selected', String(b.id === bank()?.id));
    btn.addEventListener('click', () => { R.bankId = b.id; store.set('cueline.remote.bank', b.id); renderPads(); paintLive(); });
    banks.append(btn);
  }
  const grid = $('pad-grid');
  grid.style.gridTemplateColumns = `repeat(${sp.cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${sp.rows}, minmax(0, 1fr))`;
  grid.replaceChildren();
  R.tiles.clear();
  for (const p of bank()?.pads || []) {
    const t = el('div', `pad${p.has ? '' : ' empty'}`);
    setColor(t, p.has ? p.color : '');
    const fill = el('span', 'fill');
    const label = el('div', 'pad-label', p.label);
    const foot = el('div', 'pad-foot');
    const time = el('span', 'pad-time');
    let loopBtn = null;
    if (p.has) {
      const tx = el('div', 'pad-tx');
      const mk = (op, txt, title) => {
        const b = el('button', null, txt);
        b.title = title;
        b.setAttribute('aria-label', `${title} ${p.label}`);
        b.addEventListener('pointerdown', (e) => e.stopPropagation());
        b.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'padTransport', padId: p.id, op }); });
        return b;
      };
      loopBtn = mk('loop', '⟲', 'Loop');
      loopBtn.classList.toggle('on', p.mode === 'loop');
      tx.append(mk('play', '▶', 'Play'), mk('pause', '❚❚', 'Pause'), mk('stop', '■', 'Stop'), loopBtn);
      foot.append(tx);
      if (p.mode === 'hold') foot.append(el('span', 'pad-mode', 'Hold'));
      // Pads respond on touch-down; "play while held" pads stop on release.
      t.addEventListener('pointerdown', (e) => {
        if (e.button > 0) return;
        try { t.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        t.classList.add('down');
        send({ type: 'pad', padId: p.id, down: true });
      });
      const up = () => {
        if (!t.classList.contains('down')) return;
        t.classList.remove('down');
        send({ type: 'pad', padId: p.id, down: false });
      };
      t.addEventListener('pointerup', up);
      t.addEventListener('pointercancel', up);
    }
    foot.append(time);
    t.append(fill, label, foot);
    grid.append(t);
    R.tiles.set(p.id, { t, fill, time });
  }
}

// ---------- live state ----------

function paintLive() {
  const st = R.structure;
  const live = R.live;
  if (!st || !live) return;
  const byId = new Map(st.cues.map((c) => [c.id, c]));
  const next = byId.get(live.playhead);
  const armed = live.standby;
  $('next').classList.toggle('armed', !!next && armed);
  $('next-state').textContent = !next ? 'End of list' : st.goMode !== 'standby' ? 'Next' : armed ? 'Standby' : 'Ready';
  $('next-num').textContent = next?.number ? `Q ${next.number}` : '';
  $('next-name').textContent = next ? next.name : 'Tap a cue to stand by';
  $('next-notes').textContent = next?.notes || '';
  const go = $('btn-go');
  const toArm = !!next && st.goMode === 'standby' && !armed;
  go.disabled = !next;
  go.classList.toggle('unarmed', toArm);
  $('go-word').textContent = toArm ? 'STANDBY' : 'GO';
  const pause = $('btn-pause');
  pause.textContent = live.paused ? 'Resume all' : 'Pause all';
  pause.classList.toggle('on', !!live.paused);

  // cue rows
  const running = new Map(live.running.map((r) => [r.id, r]));
  for (const [id, r] of R.rows) {
    const run = running.get(id);
    r.row.classList.toggle('playhead', id === live.playhead);
    r.row.classList.toggle('armed', id === live.playhead && armed);
    r.row.classList.toggle('running', !!run);
    r.row.classList.toggle('paused', !!run?.paused);
    r.row.classList.toggle('warn', run?.warn === 'warn');
    r.row.classList.toggle('alert', run?.warn === 'alert');
    if (run) {
      r.time.textContent = run.phase !== 'action' ? 'waiting' : run.remaining != null ? `-${fmt(run.remaining)}` : fmt(run.elapsed);
      r.bar.style.width = `${(run.progress ?? (run.remaining == null ? 1 : 0)) * 100}%`;
    } else {
      r.time.textContent = r.cue.duration != null ? fmt(r.cue.duration) : '';
      r.bar.style.width = '0';
    }
  }
  if (live.playhead && live.playhead !== R.lastPlayhead) {
    R.lastPlayhead = live.playhead;
    R.rows.get(live.playhead)?.row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // active cues
  const act = $('active');
  const key = live.running.map((r) => r.id).join(',');
  if (act.dataset.key !== key) {
    act.dataset.key = key;
    act.replaceChildren(...live.running.map((r) => {
      const card = el('div', 'act');
      card.dataset.id = r.id;
      setColor(card, r.color);
      const stop = el('button', 'act-stop', '■');
      stop.setAttribute('aria-label', `Stop ${r.name}`);
      stop.addEventListener('click', () => send({ type: 'stopCue', cueId: r.id }));
      card.append(el('span', 'act-name', `${r.number ? `${r.number}  ` : ''}${r.name}`), el('span', 'act-time'), el('span', 'act-sub'), stop);
      return card;
    }));
  }
  for (const card of act.children) {
    const r = running.get(card.dataset.id);
    if (!r) continue;
    card.classList.toggle('paused', r.paused);
    card.classList.toggle('warn', r.warn === 'warn');
    card.classList.toggle('alert', r.warn === 'alert');
    card.style.setProperty('--p', `${(r.progress ?? 0) * 100}%`);
    card.querySelector('.act-time').textContent = r.phase !== 'action' ? 'waiting' : r.remaining != null ? `-${fmt(r.remaining)}` : '∞';
    card.querySelector('.act-sub').textContent = r.phase === 'action' ? `${fmt(r.elapsed)} played${r.paused ? ' · paused' : ''}` : 'pre-wait';
  }

  paintPlaylist();
  paintScenes();

  // pads
  const livePads = live.pads || {};
  for (const [id, tile] of R.tiles) {
    const s = livePads[id];
    tile.t.classList.toggle('playing', !!s);
    tile.t.classList.toggle('paused', !!s?.paused);
    tile.t.classList.toggle('looping', !!s?.loop);
    tile.fill.style.width = s?.progress != null ? `${s.progress * 100}%` : '0';
    tile.time.textContent = !s ? '' : s.loading ? '…' : `${s.paused ? '❚❚ ' : ''}${s.remaining != null ? `-${fmt(s.remaining)}` : fmt(s.elapsed)}`;
  }
  const liveSet = new Set(Object.keys(livePads));
  for (const btn of $('banks').children) {
    const b = st.pads.banks.find((x) => x.id === btn.dataset.id);
    btn.classList.toggle('live', !!b?.pads.some((p) => liveSet.has(p.id)));
  }
}

// ---------- controls ----------

function tapButton(id, fn) {
  const b = $(id);
  // Fire on touch-down for the quickest response, like a hardware button.
  b.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || b.disabled) return;
    e.preventDefault();
    b.classList.add('hit');
    setTimeout(() => b.classList.remove('hit'), 120);
    fn();
  });
}

tapButton('btn-go', () => send({ type: 'go' }));
tapButton('btn-stop', () => {
  const now = Date.now();
  const hard = now - R.lastStop < 600;
  R.lastStop = now;
  send({ type: 'stopAll', hard });
});
tapButton('btn-prev', () => send({ type: 'playhead', delta: -1 }));
tapButton('btn-next', () => send({ type: 'playhead', delta: 1 }));
tapButton('btn-pause', () => send({ type: R.live?.paused ? 'resumeAll' : 'pauseAll' }));
tapButton('pads-stop', () => send({ type: 'padStopAll' }));
tapButton('pl-prev', () => send({ type: 'playlist', op: 'previous' }));
tapButton('pl-play', () => send({ type: 'playlist', op: 'toggle' }));
tapButton('pl-stop', () => send({ type: 'playlist', op: 'stop' }));
tapButton('pl-nextb', () => send({ type: 'playlist', op: 'next' }));
{
  const vol = $('pl-vol');
  let t = 0;
  const push = (final) => {
    $('pl-vol-val').textContent = `${+vol.value > 0 ? '+' : ''}${(+vol.value).toFixed(1)} dB`;
    const now = Date.now();
    if (final || now - t > 60) { t = now; send({ type: 'playlistVolume', db: +vol.value }); }
  };
  vol.addEventListener('pointerdown', () => { R.plVolDrag = true; });
  vol.addEventListener('input', () => push(false));
  vol.addEventListener('change', () => { push(true); R.plVolDrag = false; });
  vol.addEventListener('pointerup', () => { R.plVolDrag = false; });
}
tapButton('pads-fade', () => send({ type: 'padFadeAll' }));
tapButton('sc-take', () => send({ type: 'transition' }));
tapButton('sc-cut', () => send({ type: 'cut' }));
tapButton('sc-studio', () => send({ type: 'studioMode', on: !R.live?.studio?.studioMode }));
$('sc-trans').addEventListener('change', (e) => send({ type: 'transitionType', value: e.target.value }));
for (const b of $('tabs').children) b.addEventListener('click', () => { setView(b.dataset.view); paintLive(); });
$('pin-form').addEventListener('submit', (e) => {
  e.preventDefault();
  R.pin = $('pin').value.trim();
  store.set('cueline.remote.pin', R.pin);
  overlay('Connecting…', '');
  connect();
});
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('visibilitychange', () => { if (!document.hidden && !R.connected) connect(); frames(); });

setView(R.view);
overlay('Connecting…', '');
connect();
