// Playlist window: the controls. The show window owns the playlists and plays the audio.
import { prefs, onPrefChange, reloadPrefs } from './prefs.js';
import { keyEventData } from './keys.js';
import { formatDb, basename, cueTypeForFile, SILENCE_DB } from './model.js';
import { T_ICONS } from './icons.js';

const bridge = window.cuelinePlaylist;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const send = (msg) => bridge.send(msg);

const P = { pl: null, info: {}, status: {}, sel: new Set(), anchor: null, onTop: false, output: {}, dragIds: null, scrubbing: false, stopArmed: 0 };
const rows = new Map();

// ---------- appearance (shared with the show window) ----------

function applyTheme() {
  const root = document.documentElement;
  for (const c of [...root.classList]) if (/^(theme|accent|go|density)-/.test(c)) root.classList.remove(c);
  root.classList.add(`theme-${prefs.theme}`, `accent-${prefs.accent}`, `go-${prefs.goColor}`);
  root.style.setProperty('--fs', `${prefs.fontSize}px`);
}
onPrefChange(applyTheme);
window.addEventListener('storage', (e) => { if (e.key === 'cueline.prefs.v1') reloadPrefs(); });

// ---------- helpers ----------

const list = () => P.pl?.lists.find((l) => l.id === P.pl.currentId) || P.pl?.lists[0];
const trackName = (t) => t.label || basename(t.file).replace(/\.[^.]+$/, '');
const findTrack = (id) => P.pl?.lists.flatMap((l) => l.tracks).find((t) => t.id === id) || null;
function fmt(sec) {
  if (sec == null || !Number.isFinite(sec)) return '--:--';
  const t = Math.max(0, Math.floor(sec));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s2 = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s2}` : `${m}:${s2}`;
}

function flash(msg) {
  const s = $('status');
  s.textContent = msg;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { s.textContent = statusText(); }, 3500);
}
function statusText() { return 'Drag music in from Finder or Explorer. Double-click a track to play it. Drag tracks to reorder.'; }

// ---------- rendering ----------

function render() {
  if (!P.pl) return;
  renderLists();
  renderTracks();
  $('opt-loop').classList.toggle('on', !!P.pl.loop);
  $('opt-shuffle').classList.toggle('on', !!P.pl.shuffle);
  const xf = $('opt-xf');
  if (!xf.options.length) for (const v of [0, 1, 2, 3, 5, 8, 10, 15]) { const o = el('option', null, v ? `${v} s` : 'None'); o.value = String(v); xf.append(o); }
  if (![...xf.options].some((o) => +o.value === P.pl.crossfade)) { const o = el('option', null, `${P.pl.crossfade} s`); o.value = String(P.pl.crossfade); xf.append(o); }
  xf.value = String(P.pl.crossfade);
  if (document.activeElement !== $('master')) $('master').value = P.pl.volume;
  $('master-val').textContent = formatDb(P.pl.volume);
  $('on-top').classList.toggle('on', P.onTop);
  const o = P.output;
  $('output').textContent = o?.label ? `Plays on ${o.label}` : '';
  paintStatus();
}

function renderLists() {
  const box = $('lists');
  box.replaceChildren();
  for (const l of P.pl.lists) {
    const b = el('button', 'pl-list', l.name);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(l.id === list().id));
    b.dataset.id = l.id;
    b.title = 'Double-click to rename. Right-click twice to delete.';
    b.addEventListener('click', () => { if (l.id !== P.pl.currentId) { P.sel.clear(); send({ type: 'list:select', listId: l.id }); } });
    b.addEventListener('dblclick', () => renameList(b, l));
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); removeList(l); });
    box.append(b);
  }
}

function renameList(btn, l) {
  const inp = el('input');
  inp.value = l.name;
  btn.replaceChildren(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    if (ok && inp.value.trim() && inp.value.trim() !== l.name) send({ type: 'list:rename', listId: l.id, name: inp.value.trim() });
    else renderLists();
  };
  inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
  inp.addEventListener('blur', () => finish(true));
}

function removeList(l) {
  if (P.pl.lists.length < 2) { flash('A show always keeps at least one playlist'); return; }
  if (removeList.pending === l.id) { send({ type: 'list:remove', listId: l.id }); removeList.pending = null; return; }
  removeList.pending = l.id;
  flash(`Right-click “${l.name}” again to delete it (Undo in the show window brings it back)`);
  setTimeout(() => { if (removeList.pending === l.id) removeList.pending = null; }, 2000);
}

function renderTracks() {
  const box = $('tracks');
  const scroll = box.scrollTop;
  box.replaceChildren();
  rows.clear();
  const l = list();
  const ids = new Set(l.tracks.map((t) => t.id));
  for (const id of [...P.sel]) if (!ids.has(id)) P.sel.delete(id);
  if (!l.tracks.length) {
    const empty = el('div', 'pl-empty');
    empty.append(el('h2', null, 'This playlist is empty'));
    empty.append(el('p', null, 'Drag audio files here, or click Add music…'));
    box.append(empty);
  }
  let total = 0;
  l.tracks.forEach((t, i) => {
    const info = P.info[t.id] || {};
    if (info.duration) total += info.duration;
    const r = el('div', 'trk');
    r.dataset.id = t.id;
    r.draggable = true;
    r.classList.toggle('sel', P.sel.has(t.id));
    r.classList.toggle('err', !!info.error);
    const n = el('span', 'trk-n', String(i + 1));
    const title = el('span', 'trk-title');
    title.append(el('span', 'nm', trackName(t)));
    const badge = el('span', 'trk-badge');
    badge.hidden = true;
    title.append(badge);
    if (info.error) { badge.hidden = false; badge.className = 'trk-badge err'; badge.textContent = info.error === 'File not found' ? 'Missing' : 'Error'; }
    title.title = info.error ? `${info.error}\n${t.file}` : t.file;
    const dur = el('span', 'trk-dur', info.duration != null ? fmt(info.duration) : info.error ? '' : '…');
    const lvl = el('span', 'trk-lvl');
    const rng = el('input');
    rng.type = 'range'; rng.min = SILENCE_DB; rng.max = 12; rng.step = 0.5; rng.value = t.volume;
    rng.title = 'Track level (double-click for 0 dB)';
    rng.setAttribute('aria-label', `Level of ${trackName(t)}`);
    const out = el('output', null, formatDb(t.volume));
    rng.addEventListener('input', () => { out.textContent = formatDb(+rng.value); send({ type: 'track', trackId: t.id, patch: { volume: +rng.value }, live: true }); });
    rng.addEventListener('change', () => send({ type: 'track', trackId: t.id, patch: { volume: +rng.value }, live: true }));
    rng.addEventListener('dblclick', () => { rng.value = 0; out.textContent = formatDb(0); send({ type: 'track', trackId: t.id, patch: { volume: 0 } }); });
    rng.addEventListener('pointerdown', (e) => e.stopPropagation());
    lvl.append(rng, out);
    const x = el('button', 'trk-x', '×');
    x.title = 'Remove from the playlist';
    x.setAttribute('aria-label', `Remove ${trackName(t)}`);
    x.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'remove', listId: l.id, trackIds: [t.id] }); });
    const bar = el('i', 'bar');
    r.append(n, title, dur, lvl, x, bar);
    wireRow(r, t, i);
    rows.set(t.id, { r, badge, bar, info });
    box.append(r);
  });
  box.scrollTop = scroll;
  $('list-total').textContent = l.tracks.length ? `${l.tracks.length} track${l.tracks.length === 1 ? '' : 's'} · ${fmt(total)}` : '';
  paintSelectionTools();
}

function paintSelectionTools() {
  const n = P.sel.size;
  $('play-sel').disabled = n !== 1;
  $('next-sel').disabled = n !== 1;
  $('remove-sel').disabled = n === 0;
}

function paintStatus() {
  const st = P.status || {};
  const now = $('np-state').parentElement.parentElement;
  const playing = !!st.playing && !st.loading;
  now.classList.toggle('playing', playing && !st.paused);
  now.classList.toggle('paused', !!st.paused);
  const t = findTrack(st.trackId);
  $('np-state').textContent = st.loading ? 'Loading…' : st.paused ? 'Paused' : playing ? 'Now playing' : t ? 'Ready' : 'Stopped';
  $('np-title').textContent = t ? trackName(t) : (list()?.tracks.length ? 'Press play to start' : 'Add music to start');
  const next = findTrack(st.queued || st.nextId);
  $('np-next').textContent = playing && next ? `Next: ${trackName(next)}` : '';
  if (!P.scrubbing) {
    $('np-el').textContent = playing ? fmt(st.elapsed) : '0:00';
    $('np-rem').textContent = playing && st.remaining != null ? `-${fmt(st.remaining)}` : t && P.info[t.id]?.duration ? fmt(P.info[t.id].duration) : '--:--';
    const pct = `${(playing ? st.progress || 0 : 0) * 100}%`;
    $('np-fill').style.width = pct;
    $('np-knob').style.left = pct;
  }
  const play = $('t-play');
  const showPause = playing && !st.paused;
  play.innerHTML = showPause ? T_ICONS.pause : T_ICONS.play;
  play.classList.toggle('playing', showPause);
  play.setAttribute('aria-label', showPause ? 'Pause' : 'Play');
  // meter
  const db = st.meter ?? -100;
  $('np-meter').style.height = `${Math.max(0, Math.min(1, (db + 60) / 60)) * 100}%`;
  // rows
  for (const [id, r] of rows) {
    const on = id === st.trackId && playing;
    r.r.classList.toggle('playing', on);
    r.r.classList.toggle('paused', on && !!st.paused);
    r.bar.style.width = on ? `${(st.progress || 0) * 100}%` : '0';
    if (!r.info.error) {
      const isNext = playing ? id === (st.queued || st.nextId) : (!playing && id === st.trackId);
      r.badge.hidden = !isNext;
      r.badge.className = 'trk-badge next';
      r.badge.textContent = playing ? 'Next' : 'Ready';
    }
  }
  for (const b of $('lists').children) b.classList.toggle('live', playing && b.dataset.id === st.listId);
}

// ---------- track interaction ----------

function wireRow(r, t, index) {
  r.addEventListener('mousedown', (e) => {
    if (e.target.closest('input, button')) return;
    const l = list();
    if (e.shiftKey && P.anchor) {
      const a = l.tracks.findIndex((x) => x.id === P.anchor);
      const [lo, hi] = [Math.min(a, index), Math.max(a, index)];
      P.sel = new Set(l.tracks.slice(lo, hi + 1).map((x) => x.id));
    } else if (e.metaKey || e.ctrlKey) {
      if (P.sel.has(t.id)) P.sel.delete(t.id); else P.sel.add(t.id);
      P.anchor = t.id;
    } else if (!P.sel.has(t.id)) {
      P.sel = new Set([t.id]);
      P.anchor = t.id;
    }
    for (const [id, x] of rows) x.r.classList.toggle('sel', P.sel.has(id));
    paintSelectionTools();
    $('tracks').focus({ preventScroll: true });
  });
  r.addEventListener('dblclick', (e) => {
    if (e.target.closest('input, button')) return;
    send({ type: 'transport', op: 'play', trackId: t.id });
  });
  r.addEventListener('dragstart', (e) => {
    P.dragIds = P.sel.has(t.id) ? [...P.sel] : [t.id];
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/x-cueline-track', t.id);
  });
  r.addEventListener('dragend', () => { P.dragIds = null; clearDrop(); });
}

function clearDrop() {
  for (const x of document.querySelectorAll('.drop-before')) x.classList.remove('drop-before');
  $('tracks').classList.remove('drop-end');
}

// Index the drop lands before, from the pointer position.
function dropIndex(e) {
  const l = list();
  for (let i = 0; i < l.tracks.length; i++) {
    const r = rows.get(l.tracks[i].id)?.r;
    if (!r) continue;
    const b = r.getBoundingClientRect();
    if (e.clientY < b.top + b.height / 2) return i;
  }
  return l.tracks.length;
}

const tracksBox = $('tracks');
tracksBox.addEventListener('dragover', (e) => {
  const files = [...e.dataTransfer.types].includes('Files');
  if (!files && !P.dragIds) return;
  e.preventDefault();
  clearDrop();
  const i = dropIndex(e);
  const t = list().tracks[i];
  if (t) rows.get(t.id)?.r.classList.add('drop-before'); else tracksBox.classList.add('drop-end');
});
tracksBox.addEventListener('dragleave', (e) => { if (!tracksBox.contains(e.relatedTarget)) clearDrop(); });
tracksBox.addEventListener('drop', (e) => {
  e.preventDefault();
  const at = dropIndex(e);
  clearDrop();
  const files = [...e.dataTransfer.files].map((f) => bridge.pathForFile(f)).filter(Boolean);
  if (files.length) {
    const audio = files.filter((p) => cueTypeForFile(p) === 'audio');
    if (!audio.length) { flash('Only audio files can go in a playlist'); return; }
    send({ type: 'add', listId: list().id, paths: audio, at });
    return;
  }
  if (P.dragIds) send({ type: 'move', listId: list().id, trackIds: P.dragIds, to: at });
  P.dragIds = null;
});

tracksBox.addEventListener('keydown', (e) => {
  const l = list();
  if ((e.key === 'Delete' || e.key === 'Backspace') && P.sel.size) {
    e.preventDefault();
    send({ type: 'remove', listId: l.id, trackIds: [...P.sel] });
    return;
  }
  if (e.key === 'Enter' && P.sel.size === 1) { e.preventDefault(); send({ type: 'transport', op: 'play', trackId: [...P.sel][0] }); return; }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && l.tracks.length) {
    e.preventDefault();
    const cur = l.tracks.findIndex((t) => P.sel.has(t.id));
    const i = Math.max(0, Math.min(l.tracks.length - 1, cur + (e.key === 'ArrowDown' ? 1 : -1)));
    P.sel = new Set([l.tracks[i].id]);
    P.anchor = l.tracks[i].id;
    for (const [id, x] of rows) x.r.classList.toggle('sel', P.sel.has(id));
    rows.get(l.tracks[i].id)?.r.scrollIntoView({ block: 'nearest' });
    paintSelectionTools();
  }
});

// ---------- now playing ----------

const scrub = $('np-scrub');
scrub.addEventListener('pointerdown', (e) => {
  const st = P.status;
  if (!st?.playing || !st.duration) return;
  const track = scrub.querySelector('.np-track').getBoundingClientRect();
  const at = (ev) => Math.max(0, Math.min(1, (ev.clientX - track.left) / track.width));
  P.scrubbing = true;
  scrub.classList.add('drag');
  scrub.setPointerCapture(e.pointerId);
  const show = (f) => { $('np-fill').style.width = `${f * 100}%`; $('np-knob').style.left = `${f * 100}%`; $('np-el').textContent = fmt(f * st.duration); $('np-rem').textContent = `-${fmt((1 - f) * st.duration)}`; };
  show(at(e));
  const move = (ev) => show(at(ev));
  const up = (ev) => {
    scrub.removeEventListener('pointermove', move);
    scrub.removeEventListener('pointerup', up);
    scrub.classList.remove('drag');
    P.scrubbing = false;
    send({ type: 'transport', op: 'seek', t: at(ev) * st.duration });
  };
  scrub.addEventListener('pointermove', move);
  scrub.addEventListener('pointerup', up);
});

$('t-prev').innerHTML = T_ICONS.back;
$('t-next').innerHTML = T_ICONS.fwd;
$('t-stop').innerHTML = T_ICONS.stop;
$('t-play').innerHTML = T_ICONS.play;
$('t-prev').addEventListener('click', () => send({ type: 'transport', op: 'previous' }));
$('t-next').addEventListener('click', () => send({ type: 'transport', op: 'next' }));
$('t-play').addEventListener('click', () => {
  const st = P.status;
  if (!st?.playing && P.sel.size === 1 && !findTrack(st?.trackId)) send({ type: 'transport', op: 'play', trackId: [...P.sel][0] });
  else send({ type: 'transport', op: 'toggle' });
});
$('t-stop').addEventListener('click', () => {
  // A second click while it's fading stops at once.
  const now = Date.now();
  send({ type: 'transport', op: now - P.stopArmed < (P.pl?.stopFade || 2) * 1000 ? 'stopNow' : 'stop' });
  P.stopArmed = now;
});
$('opt-loop').addEventListener('click', () => send({ type: 'settings', patch: { loop: !P.pl.loop } }));
$('opt-shuffle').addEventListener('click', () => send({ type: 'settings', patch: { shuffle: !P.pl.shuffle } }));
$('opt-xf').addEventListener('change', (e) => send({ type: 'settings', patch: { crossfade: +e.target.value } }));
$('master').addEventListener('input', (e) => { $('master-val').textContent = formatDb(+e.target.value); send({ type: 'settings', patch: { volume: +e.target.value }, live: true }); });
$('master').addEventListener('change', (e) => send({ type: 'settings', patch: { volume: +e.target.value }, live: true }));
$('master').addEventListener('dblclick', () => send({ type: 'settings', patch: { volume: 0 } }));
$('list-add').addEventListener('click', () => send({ type: 'list:add' }));
$('on-top').addEventListener('click', async () => { P.onTop = await bridge.setOnTop(!P.onTop); render(); });
$('add-files').addEventListener('click', async () => {
  const paths = await bridge.openMediaDialog({ multiple: true, kind: 'audio' });
  if (paths?.length) send({ type: 'add', listId: list().id, paths });
});
$('play-sel').addEventListener('click', () => { if (P.sel.size === 1) send({ type: 'transport', op: 'play', trackId: [...P.sel][0] }); });
$('next-sel').addEventListener('click', () => { if (P.sel.size === 1) { send({ type: 'transport', op: 'cue', trackId: [...P.sel][0] }); flash('That track plays next'); } });
$('remove-sel').addEventListener('click', () => { if (P.sel.size) send({ type: 'remove', listId: list().id, trackIds: [...P.sel] }); });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

// ---------- keyboard: GO, Esc and the show's keys still work while this window is in front ----------

function inTextField() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.tagName === 'TEXTAREA' || a.tagName === 'SELECT') return true;
  if (a.tagName === 'INPUT') return !['range', 'checkbox', 'button'].includes(a.type);
  return false;
}
window.addEventListener('keydown', (e) => {
  if (inTextField() || e.metaKey || e.ctrlKey) return;
  if (document.activeElement === tracksBox && ['Delete', 'Backspace', 'Enter', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  send({ type: 'key', ...keyEventData(e, true) });
});
window.addEventListener('keyup', (e) => {
  if (inTextField()) return;
  send({ type: 'key', ...keyEventData(e, false) });
});

// ---------- messages from the show window ----------

bridge.onMessage((msg) => {
  switch (msg.type) {
    case 'state':
      P.pl = msg.playlists;
      P.info = msg.info || {};
      P.output = msg.output || {};
      render();
      break;
    case 'status':
      P.status = msg.status || {};
      paintStatus();
      break;
    case 'flash': flash(msg.text); break;
    default: break;
  }
});

(async () => {
  applyTheme();
  try { P.onTop = !!(await bridge.state())?.onTop; } catch { /* ignore */ }
  $('status').textContent = statusText();
  send({ type: 'ready' });
})();
