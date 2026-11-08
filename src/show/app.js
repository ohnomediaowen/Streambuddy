// Show control for Cue Stream: cue list, desk (standby/GO), transport, inspector and file handling.
// Runs in the studio window's Show tab (see frame-bridge.js and the studio's show-host.js).
import * as M from './model.js';
import { Engine, mediaSegment } from './engine.js';
import { AudioBackend } from './audio.js';
import { VideoBackend, createMediaBackend } from './video.js';
import { prefs, setPref, onPrefChange } from './prefs.js';
import { openSettings } from './settings.js';
import { comboFromEvent, keyName, prettyKey, normalizeKeymap, DEFAULT_KEYMAP, KEY_ACTIONS } from './keys.js';
import { createPadHost } from './padhost.js';
import { ProgramTakes } from './program-take.js';
import { createPlaylistHost } from './playlisthost.js';
import { renderFxEditor } from './fx-ui.js';
import { WaveView, formatWaveTime, fadeInGain, fadeOutGain } from './waveform.js';
import { MidiInput, midiMatches } from './midi.js';
import { TYPE_ICONS, CONTINUE_ICONS, TWISTY, ICON_PAUSE, ICON_PLAY, ICON_STOP, T_ICONS, LINK_ICON, ICON_STOP_ALL } from './icons.js';

const api = window.cueline;
const isMac = navigator.platform.toLowerCase().includes('mac');
const MOD = isMac ? '⌘' : 'Ctrl+';
const LOCKED = 'Show mode is on. Turn it off to edit cues.';

// ---------- state ----------

const S = {
  show: M.createShow(),
  path: null,
  dirty: false,
  undo: [],
  redo: [],
  lastKey: null,
  lastTime: 0,
  listId: null,
  sel: new Set(),
  focusId: null,
  anchorId: null,
  showMode: false,
  standby: false,
  clipboard: null,
  tab: 'basics',
  info: null,
  outputs: [],
  editing: null,
  filter: '',
  video: { open: false },
  capturing: null,
  padOpen: false,
  net: { enabled: false, peers: [] },
  takenOver: false,
  mainSeen: false,
};
S.listId = S.show.cueLists[0].id;

const audio = new AudioBackend(api);
const video = new VideoBackend(api);
const media = createMediaBackend(audio, video);
const engine = new Engine({ backend: media, clock: audio.clock, getShow: () => S.show });
// The sound pad has its own audio engine so it can use a different device or Dante channels.
const padAudio = new AudioBackend(api);
// Playlists have their own engine and output. Tracks always play from disk and skip the
// waveform scan, so a long list of songs uses little memory.
const plAudio = new AudioBackend(api);
plAudio.streamBytes = 1;
plAudio.streamPeaks = false;
const midi = new MidiInput();
engine.wrapAtEnd = prefs.wrapAtEnd;
// The engine ticks every 5 ms only while something is running; when idle the app sleeps.
let tickTimer = null;
function ensureTicking() {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    engine.tick();
    if (engine.idle) { clearInterval(tickTimer); tickTimer = null; }
  }, 5);
}
engine.on(() => { ensureTicking(); wake(); });

// ---------- Cue Stream: the studio around this show ----------
// The studio (parent window) runs scenes, streaming and recording. Broadcast cues ask it to act.
function studio() {
  try { return window.parent !== window ? window.parent.cueStreamStudio || null : null; } catch { return null; }
}
engine.onBroadcast = (cue) => {
  const st = studio();
  if (!st) { flash('Broadcast cues need the Cue Stream studio'); return; }
  const err = st.broadcast({ ...cue });
  if (err) flash(err);
};

const $ = (id) => document.getElementById(id);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------- helpers ----------

const currentList = () => S.show.cueLists.find((l) => l.id === S.listId) || S.show.cueLists[0];
const find = (id) => M.findCue(S.show, id);
const cueById = (id) => find(id)?.cue || null;
const displayName = (cue) => cue.name || M.defaultCueName(cue, S.show);
const cueLabel = (cue) => (!cue ? '' : cue.number ? `${cue.number}  ${displayName(cue)}` : displayName(cue));
const visibleRows = () => M.flattenList(currentList());

function selectedInOrder() {
  return M.flattenList(currentList(), { includeCollapsed: true }).map((r) => r.cue).filter((c) => S.sel.has(c.id));
}

function topSelected() {
  const sel = selectedInOrder();
  return sel.filter((c) => !sel.some((o) => o !== c && o.type === 'group' && M.isDescendant(o, c.id)));
}

function primaryCue() {
  if (S.focusId && S.sel.has(S.focusId)) return cueById(S.focusId);
  return selectedInOrder()[0] || null;
}

function topLevelAncestor(id) {
  return currentList().cues.find((c) => c.id === id || M.isDescendant(c, id)) || null;
}

function cueProblem(cue) {
  if (M.isMedia(cue.type)) {
    if (!cue.file) return `No ${cue.type} file`;
    const err = media.fileError(cue);
    if (err) return err;
  }
  const def = M.CUE_TYPES[cue.type];
  if (def.needsTarget) {
    const t = cueById(cue.target);
    if (!t) return 'No target';
    if (def.targetTypes && !def.targetTypes.includes(t.type)) return 'Fade target must be an audio, video, image or group cue';
    if (t.id === cue.id) return 'A cue cannot target itself';
  }
  return null;
}

// ---------- cue levels ----------

const hasLevel = (cue) => cue?.type === 'audio' || cue?.type === 'video';
const clampDb = (v) => Math.max(M.SILENCE_DB, Math.min(12, Math.round(v * 10) / 10));
const dbShort = (v) => (v <= M.SILENCE_DB ? '-∞' : `${v > 0 ? '+' : ''}${v.toFixed(1)}`);
function parseDb(text) {
  const t = String(text).trim().replace(/\s*dB$/i, '');
  if (/^-?(∞|inf|infinity|off|mute)$/i.test(t)) return M.SILENCE_DB;
  const v = parseFloat(t);
  return Number.isFinite(v) ? clampDb(v) : null;
}

// The level a playing cue is set to right now (not counting a fade cue that is moving it).
function liveLevel(cueId) {
  const run = engine.runs.get(cueId);
  if (!run || !hasLevel(run) && !hasLevel(cueById(cueId))) return null;
  return run.levels?.volume ?? null;
}

// Stores the level a cue is playing at as its saved level.
function keepLiveLevel(cueId) {
  const cue = cueById(cueId);
  const v = liveLevel(cueId);
  if (!cue || v == null) return;
  const level = clampDb(v);
  mutate('Keep cue level', () => { cueById(cueId).volume = level; }, { render: 'none', allowInShowMode: true });
  syncLevelControls(cueId);
  paintLevelCell(cueId);
  flash(`Cue ${cue.number || displayName(cue)} now plays at ${M.formatDb(level)}. Save the show to keep it.`);
}

// Sets a cue's saved level and, if it is playing, its live level too.
function paintLevelCell(cueId) {
  const r = rowEls.get(cueId);
  if (!r?.level || S.editing?.parentElement === r.level) return;
  r.level.textContent = dbShort(r.cue.volume);
  r.level.classList.toggle('has', r.cue.volume !== 0);
}

function setCueLevel(cueId, db, { coalesce = null, label = 'Change cue level', render = 'list' } = {}) {
  const v = clampDb(db);
  mutate(label, () => { cueById(cueId).volume = v; }, { render, coalesce, allowInShowMode: true });
  engine.setLiveLevel(cueId, 'volume', v);
  return v;
}

// Updates level sliders and boxes already on screen, without redrawing the inspector.
function syncLevelControls(cueId) {
  const c = cueById(cueId);
  if (!c) return;
  for (const w of document.querySelectorAll(`.level-ctl[data-cue="${CSS.escape(cueId)}"]`)) {
    const r = w.querySelector('input[type=range]');
    const box = w.querySelector('.slider-row .inp');
    if (r && document.activeElement !== r) r.value = c.volume;
    if (box && document.activeElement !== box) box.value = DB_TEXT.toText(c.volume);
  }
}

// Alt+↑ / Alt+↓ by default: nudges the selected cues' levels and keeps them.
function nudgeLevel(delta) {
  const cues = selectedInOrder().filter(hasLevel);
  if (!cues.length) { flash('Select an audio or video cue to change its level'); return; }
  let last = 0;
  for (const c of cues) {
    const from = c.volume <= M.SILENCE_DB && delta > 0 ? -40 - delta : c.volume;
    last = setCueLevel(c.id, from + delta, { coalesce: 'nudge-level', label: 'Nudge cue level', render: 'none' });
    syncLevelControls(c.id);
    paintLevelCell(c.id);
  }
  flash(cues.length === 1 ? `Level ${M.formatDb(last)}` : `${cues.length} cues ${delta > 0 ? 'up' : 'down'} ${Math.abs(delta)} dB`);
}

function cueDuration(cue) {
  switch (cue.type) {
    case 'audio':
    case 'video': {
      const d = media.getDuration(cue);
      if (d == null) return null;
      const seg = mediaSegment(cue, d);
      return cue.loops === 0 ? Infinity : seg.length * Math.max(1, cue.loops || 1);
    }
    case 'image':
      return cue.duration > 0 ? cue.duration : (cue.file ? Infinity : null);
    case 'fade':
    case 'wait':
      return cue.duration;
    default:
      return null;
  }
}

let flashTimer = null;
function flash(msg) {
  const m = $('status-msg');
  m.textContent = msg;
  m.style.opacity = 1;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { m.style.opacity = 0; }, 4000);
}

// ---------- undo / mutation ----------

function snapshot(label) {
  return { label, data: JSON.stringify(S.show), sel: [...S.sel], focus: S.focusId, listId: S.listId };
}

function mutate(label, fn, { coalesce = null, render: what = 'all', allowInShowMode = false } = {}) {
  if (S.showMode && !allowInShowMode) { flash(LOCKED); return false; }
  const now = Date.now();
  if (!(coalesce && coalesce === S.lastKey && now - S.lastTime < 1500)) {
    S.undo.push(snapshot(label));
    if (S.undo.length > 200) S.undo.shift();
    S.redo = [];
  }
  S.lastKey = coalesce;
  S.lastTime = now;
  fn();
  setDirty(true);
  if (what === 'all') render();
  else if (what === 'list') { renderList(); renderStandby(); renderStatus(); }
  return true;
}

function restoreSnapshot(snap) {
  S.show = JSON.parse(snap.data);
  S.listId = S.show.cueLists.some((l) => l.id === snap.listId) ? snap.listId : S.show.cueLists[0].id;
  S.sel = new Set(snap.sel.filter((id) => find(id)));
  S.focusId = snap.focus;
  preloadAll();
  setDirty(true);
  render();
}

function undo() {
  if (S.showMode) return flash(LOCKED);
  const snap = S.undo.pop();
  if (!snap) return flash('Nothing to undo');
  S.redo.push(snapshot(snap.label));
  S.lastKey = null;
  restoreSnapshot(snap);
  flash(`Undid ${snap.label.toLowerCase()}`);
}

function redo() {
  if (S.showMode) return flash(LOCKED);
  const snap = S.redo.pop();
  if (!snap) return flash('Nothing to redo');
  S.undo.push(snapshot(snap.label));
  S.lastKey = null;
  restoreSnapshot(snap);
  flash(`Redid ${snap.label.toLowerCase()}`);
}

function setDirty(d) {
  S.dirty = d;
  updateTitle();
}

function updateTitle() {
  const name = S.path ? M.basename(S.path).replace(/\.cueline$/i, '') : 'Untitled';
  const t = `${name}${S.dirty && !isMac ? ' •' : ''} — Cue Stream`;
  document.title = t;
  api.setTitle(t, S.dirty, S.path || '');
  renderStatus();
}

// ---------- selection & playhead ----------

function select(id, { add = false, range = false, keepPlayhead = false } = {}) {
  if (!id) { S.sel.clear(); S.focusId = null; paintSelection(); renderInspector(); return; }
  if (range && S.anchorId) {
    const rows = visibleRows().map((r) => r.cue.id);
    const a = rows.indexOf(S.anchorId);
    const b = rows.indexOf(id);
    if (a >= 0 && b >= 0) {
      if (!add) S.sel.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) S.sel.add(rows[i]);
    }
  } else if (add) {
    if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
    S.anchorId = id;
  } else {
    S.sel = new Set([id]);
    S.anchorId = id;
  }
  S.focusId = S.sel.has(id) ? id : [...S.sel][0] || null;
  if (!keepPlayhead && !range && !add && prefs.playheadFollowsSelection) {
    const top = topLevelAncestor(id);
    if (top) engine.setPlayhead(S.listId, top.id);
  }
  paintSelection();
  renderInspector();
  scrollToCue(id);
}

// Updates selection highlighting in place (rebuilding rows would break double-click and drag).
function paintSelection() {
  for (const r of rowEls.values()) {
    r.row.classList.toggle('selected', S.sel.has(r.cue.id));
    r.row.classList.toggle('focus', S.focusId === r.cue.id);
  }
  for (const card of document.querySelectorAll('.act')) card.classList.toggle('sel', S.sel.has(card.dataset.id));
}

function paintPlayhead() {
  const ph = engine.getPlayhead(S.listId);
  const armed = isArmed();
  for (const r of rowEls.values()) {
    const on = r.cue.id === ph;
    r.row.classList.toggle('playhead', on);
    r.row.classList.toggle('standby', on && armed);
  }
}

function isArmed() {
  return prefs.goMode !== 'standby' || S.standby;
}

function moveSelection(delta, extend) {
  const rows = visibleRows().filter((r) => !isFilteredOut(r.cue.id));
  if (!rows.length) return;
  const cur = S.focusId ? rows.findIndex((r) => r.cue.id === S.focusId) : -1;
  let idx = cur < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, cur + delta));
  if (cur < 0 && !extend) {
    const pi = rows.findIndex((r) => r.cue.id === engine.getPlayhead(S.listId));
    if (pi >= 0) idx = pi;
  }
  select(rows[idx].cue.id, { range: extend });
}

function playheadToTop() {
  const first = currentList().cues[0];
  if (first) select(first.id);
}

function scrollToCue(id) {
  const row = document.querySelector(`.cue-row[data-id="${CSS.escape(id)}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

// ---------- columns ----------

// w: default width in px; min: narrowest a drag can make it; fill: takes the spare width.
// Columns without min are fixed (icons and markers).
const COLUMNS = [
  { key: 'state', w: 18, cls: 'c-state', head: '' },
  { key: 'num', w: 50, min: 28, cls: 'c-num', head: 'Q' },
  { key: 'type', w: 22, cls: 'c-type', head: '' },
  { key: 'name', w: 150, min: 60, fill: true, cls: 'c-name', head: 'Name' },
  { key: 'target', w: 150, min: 40, cls: 'c-target', head: 'Target / file', pref: 'showTargetColumn' },
  { key: 'notes', w: 200, min: 40, cls: 'c-notes', head: 'Notes', pref: 'showNotesColumn' },
  { key: 'level', w: 64, min: 40, cls: 'c-time c-level', head: 'Level', pref: 'showLevelColumn' },
  { key: 'pre', w: 72, min: 44, cls: 'c-time', head: 'Pre-wait', pref: 'showPreWaitColumn' },
  { key: 'action', w: 136, min: 70, cls: 'c-time c-action', head: 'Action' },
  { key: 'post', w: 72, min: 44, cls: 'c-time', head: 'Post-wait', pref: 'showPostWaitColumn' },
  { key: 'cont', w: 22, cls: 'c-cont', head: '' },
];
const MAX_COL = 900;

function visibleColumns() {
  return COLUMNS.filter((c) => !c.pref || prefs[c.pref]);
}

function colWidth(c, widths = prefs.columnWidths || {}) {
  const w = Number(widths[c.key]);
  return c.min && Number.isFinite(w) ? Math.max(c.min, Math.min(MAX_COL, Math.round(w))) : c.w;
}

// Sets the grid tracks on the header and every row. The list scrolls sideways once the
// columns are wider than the window; the name column soaks up any spare width.
function applyColumnWidths(widths) {
  const cols = visibleColumns();
  const px = cols.map((c) => colWidth(c, widths));
  const app = $('app');
  app.style.setProperty('--cols', cols.map((c, i) => (c.fill ? `minmax(${px[i]}px, 1fr)` : `${px[i]}px`)).join(' '));
  app.style.setProperty('--list-min', `${px.reduce((a, b) => a + b, 0) + 6}px`);
}

function renderHead() {
  applyColumnWidths();
  const cols = visibleColumns();
  $('cue-head').replaceChildren(...cols.map((c) => {
    const h = el('span', c.cls, c.head);
    h.dataset.col = c.key;
    if (c.min) {
      const grip = el('span', 'col-grip');
      grip.title = `Drag to resize ${c.head || 'this column'} (double-click to reset)`;
      grip.addEventListener('pointerdown', (e) => startColumnDrag(e, c, h, grip));
      grip.addEventListener('dblclick', () => {
        const next = { ...(prefs.columnWidths || {}) };
        delete next[c.key];
        setPref('columnWidths', next);
      });
      h.append(grip);
    }
    return h;
  }));
  syncHeadScroll();
}

function startColumnDrag(e, col, cell, grip) {
  if (e.button !== 0) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  document.body.classList.add('col-resizing');
  grip.classList.add('drag');
  const startX = e.clientX;
  const startW = cell.getBoundingClientRect().width;
  let widths = { ...(prefs.columnWidths || {}) };
  const widthAt = (x) => Math.max(col.min, Math.min(MAX_COL, Math.round(startW + x - startX)));
  const move = (ev) => {
    widths = { ...widths, [col.key]: widthAt(ev.clientX) };
    applyColumnWidths(widths);
  };
  const up = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', up);
    grip.removeEventListener('pointercancel', up);
    grip.classList.remove('drag');
    document.body.classList.remove('col-resizing');
    setPref('columnWidths', widths);
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', up);
  grip.addEventListener('pointercancel', up);
}

// The header sits outside the scrolling list, so it follows the list's sideways scroll.
function syncHeadScroll() {
  $('cue-head-wrap').scrollLeft = $('cue-list').scrollLeft;
}

// ---------- rendering ----------

function render() {
  padHost.sendState();
  plHost.sendState();
  plHost.applyVolume();
  renderTabs();
  renderList();
  renderInspector();
  renderStandby();
  renderStatus();
}

function renderTabs() {
  const tabs = $('list-tabs');
  tabs.replaceChildren();
  for (const list of S.show.cueLists) {
    const b = el('button', 'list-tab', list.name);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(list.id === S.listId));
    b.addEventListener('click', () => switchList(list.id));
    b.addEventListener('dblclick', () => renameListInline(b, list));
    tabs.append(b);
  }
}

function switchList(id) {
  if (S.listId === id) return;
  S.listId = id;
  S.sel.clear();
  S.focusId = null;
  engine.initPlayheads();
  render();
}

function renameListInline(btn, list) {
  if (S.showMode) return;
  const inp = el('input');
  inp.value = list.name;
  btn.replaceChildren(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    const v = inp.value.trim();
    if (ok && v && v !== list.name) mutate('Rename cue list', () => { list.name = v; });
    else renderTabs();
  };
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  inp.addEventListener('blur', () => finish(true));
}

const rowEls = new Map();
let filterMatches = null;

function computeFilter() {
  const q = S.filter.trim().toLowerCase();
  if (!q) { filterMatches = null; return; }
  const keep = new Set();
  const hits = new Set();
  const visit = (cues, ancestors) => {
    for (const c of cues) {
      const hay = `${c.number} ${displayName(c)} ${c.notes || ''} ${M.basename(c.file || '')}`.toLowerCase();
      if (hay.includes(q)) {
        hits.add(c.id);
        keep.add(c.id);
        for (const a of ancestors) keep.add(a);
      }
      if (c.type === 'group') visit(c.children, [...ancestors, c.id]);
    }
  };
  visit(currentList().cues, []);
  filterMatches = { keep, hits };
}

const isFilteredOut = (id) => !!filterMatches && !filterMatches.keep.has(id);

function renderList() {
  if (S.editing) return; // finishing the edit re-renders
  const box = $('cue-list');
  const scroll = box.scrollTop;
  const scrollX = box.scrollLeft;
  box.replaceChildren();
  rowEls.clear();
  computeFilter();
  const list = currentList();
  const ph = engine.getPlayhead(list.id);
  if (list.cues.length === 0) {
    const empty = el('div', 'empty-list');
    empty.append(el('h2', null, 'This cue list is empty'));
    const p1 = el('p');
    p1.innerHTML = `Drag audio, video or image files here, or press <kbd>${MOD}I</kbd> to import them.`;
    const p2 = el('p');
    p2.innerHTML = 'Add other cues with the buttons above. Press <kbd>Space</kbd> to put the first cue on standby, then <kbd>Space</kbd> again to GO.';
    empty.append(p1, p2);
    box.append(empty);
  }
  const cols = visibleColumns().map((c) => c.key);
  for (const { cue, depth } of visibleRows()) box.append(buildRow(cue, depth, cue.id === ph, cols));
  box.scrollTop = scroll;
  box.scrollLeft = scrollX;
  syncHeadScroll();
  lastActiveKey = null;
  updateLive(true);
}

function buildRow(cue, depth, isPlayhead, cols) {
  const row = el('div', 'cue-row');
  row.dataset.id = cue.id;
  row.setAttribute('role', 'row');
  row.draggable = !S.showMode;
  const problem = cueProblem(cue);
  row.classList.toggle('selected', S.sel.has(cue.id));
  row.classList.toggle('focus', S.focusId === cue.id);
  row.classList.toggle('playhead', isPlayhead);
  row.classList.toggle('standby', isPlayhead && isArmed());
  row.classList.toggle('broken', !!problem);
  row.classList.toggle('disarmed', !cue.armed);
  row.classList.toggle('group-row', cue.type === 'group');
  row.classList.toggle('memo-row', cue.type === 'memo');
  row.classList.toggle('filtered-out', isFilteredOut(cue.id));
  row.classList.toggle('match', !!filterMatches?.hits.has(cue.id));
  paintCueColor(row, cue);
  const refs = { row, cue, pre: null, post: null, actText: null, action: null, cd: null, level: null, wasLive: false };
  for (const key of cols) {
    let cell;
    switch (key) {
      case 'state': cell = el('span', 'c-state'); break;
      case 'num': cell = el('span', 'c-num', cue.number); cell.dataset.edit = 'number'; break;
      case 'type': cell = el('span', 'c-type'); cell.innerHTML = TYPE_ICONS[cue.type]; cell.title = M.CUE_TYPES[cue.type].label; break;
      case 'name': {
        cell = el('span', 'c-name');
        cell.dataset.edit = 'name';
        if (depth) { const ind = el('span', 'indent'); ind.style.width = `${depth * 16}px`; cell.append(ind); }
        if (cue.type === 'group') {
          const tw = el('button', `twisty${cue.collapsed ? ' closed' : ''}`);
          tw.innerHTML = TWISTY;
          tw.title = cue.collapsed ? 'Expand group' : 'Collapse group';
          tw.addEventListener('click', (e) => { e.stopPropagation(); cue.collapsed = !cue.collapsed; setDirty(true); renderList(); });
          cell.append(tw);
        }
        cell.append(el('span', 'nm', displayName(cue)));
        if (cue.hotkey) cell.append(el('span', 'hk', cue.hotkey));
        if (cue.type === 'audio' && cue.fadeIn > 0) {
          const fb = el('span', 'hk', `↗ ${Math.round(cue.fadeIn * 10) / 10} s`);
          fb.title = `Fades in over ${M.formatTime(cue.fadeIn)}`;
          cell.append(fb);
        }
        if (cue.type === 'audio' && cue.fadeOut > 0) {
          const fb = el('span', 'hk', `↘ ${Math.round(cue.fadeOut * 10) / 10} s`);
          fb.title = `Fades out over the last ${M.formatTime(cue.fadeOut)}`;
          cell.append(fb);
        }
        if (problem) { const p = el('span', 'problem', '●'); p.title = problem; cell.append(p); row.title = problem; }
        break;
      }
      case 'target':
        cell = el('span', 'c-target');
        if (M.CUE_TYPES[cue.type].needsTarget) {
          const t = cueById(cue.target);
          cell.textContent = t ? (t.number || displayName(t)) : '—';
        } else if (cue.file) {
          cell.textContent = M.basename(cue.file);
          cell.title = cue.file;
        }
        break;
      case 'notes': cell = el('span', 'c-notes', (cue.notes || '').split('\n')[0]); cell.dataset.edit = 'notes'; break;
      case 'level':
        cell = el('span', 'c-time c-level');
        if (hasLevel(cue)) {
          cell.textContent = dbShort(cue.volume);
          cell.classList.toggle('has', cue.volume !== 0);
          cell.dataset.edit = 'volume';
          cell.title = `Saved level ${M.formatDb(cue.volume)}. Double-click to change; ↑ ↓ while typing adjust it.`;
          refs.level = cell;
        }
        break;
      case 'pre': cell = el('span', `c-time${cue.preWait ? ' has' : ''}`); cell.dataset.edit = 'preWait'; refs.pre = cell; break;
      case 'action':
        cell = el('span', 'c-time c-action');
        refs.actText = el('span');
        cell.append(refs.actText);
        if (cue.type === 'wait' || cue.type === 'fade' || cue.type === 'image') cell.dataset.edit = 'duration';
        refs.action = cell;
        break;
      case 'post': cell = el('span', `c-time${cue.postWait ? ' has' : ''}`); cell.dataset.edit = 'postWait'; refs.post = cell; break;
      case 'cont':
        cell = el('span', 'c-cont');
        cell.innerHTML = CONTINUE_ICONS[cue.continueMode] || '';
        cell.title = { none: '', 'auto-continue': 'Auto-continue', 'auto-follow': 'Auto-follow' }[cue.continueMode];
        break;
      default: cell = el('span');
    }
    row.append(cell);
  }
  rowEls.set(cue.id, refs);
  paintRowTimes(refs, null);
  return row;
}

// Compact clock for the countdown: 0:05.3, 12:04.0, 1:02:03.
function fmtCd(sec) {
  if (sec === Infinity) return '∞';
  const t = Math.max(0, sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s2 = t % 60;
  const ss = (Math.floor(s2 * 10) / 10).toFixed(1).padStart(4, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss.slice(0, 2)}` : `${m}:${ss}`;
}

// 'alert' near the very end, 'warn' a little before, '' otherwise.
function countdownState(remaining) {
  const warn = prefs.countdownWarn || 0;
  if (!warn || remaining == null || !Number.isFinite(remaining)) return '';
  if (remaining <= Math.min(5, warn / 2)) return 'alert';
  if (remaining <= warn) return 'warn';
  return '';
}

function countdownCells(r) {
  if (r.cd) return r.cd;
  const wrap = el('span', 'cd');
  const fill = el('span', 'cd-fill');
  const elapsed = el('span', 'cd-el');
  const rem = el('span', 'cd-rem');
  wrap.append(fill, elapsed, rem);
  r.action.replaceChildren(wrap);
  r.cd = { wrap, fill, elapsed, rem };
  return r.cd;
}

function clearCountdown(r) {
  if (!r.cd) return;
  r.cd = null;
  r.action.classList.remove('counting', 'warn', 'alert', 'endless', 'prewait');
  r.action.replaceChildren(r.actText);
}

function paintRowTimes(r, st) {
  const { cue } = r;
  if (!st) {
    if (r.pre) r.pre.textContent = cue.preWait ? M.formatTime(cue.preWait) : '';
    if (r.actText) {
      clearCountdown(r);
      const d = cueDuration(cue);
      r.actText.textContent = d != null ? M.formatTime(d) : (cue.file && media.fileState(cue) === 'loading' ? '…' : '');
      r.action.classList.toggle('has', d != null);
    }
    if (r.post) r.post.textContent = cue.postWait ? M.formatTime(cue.postWait) : '';
    return;
  }
  const waiting = st.phase === 'prewait' || st.phase === 'loading';
  if (r.pre) r.pre.textContent = waiting ? M.formatTime(Math.max(0, (cue.preWait || 0) - st.preWaitElapsed)) : (cue.preWait ? M.formatTime(cue.preWait) : '');
  if (r.actText) {
    // The countdown: elapsed on the left, remaining on the right, a bar filling as it plays.
    const cd = countdownCells(r);
    r.action.classList.add('counting');
    let frac = 0;
    let state = '';
    if (waiting) {
      const left = Math.max(0, (cue.preWait || 0) - st.preWaitElapsed);
      cd.elapsed.textContent = st.phase === 'loading' ? 'Loading' : 'Starts in';
      cd.rem.textContent = fmtCd(left);
      frac = cue.preWait ? st.preWaitElapsed / cue.preWait : 0;
    } else {
      cd.elapsed.textContent = fmtCd(st.elapsed);
      if (st.duration === Infinity) {
        cd.rem.textContent = '∞';
      } else if (st.remaining != null) {
        cd.rem.textContent = `-${fmtCd(st.remaining)}`;
        frac = st.progress ?? 0;
        state = countdownState(st.remaining);
      } else {
        cd.rem.textContent = '';
      }
    }
    r.action.classList.toggle('prewait', waiting);
    r.action.classList.toggle('endless', !waiting && st.duration === Infinity);
    r.action.classList.toggle('warn', state === 'warn');
    r.action.classList.toggle('alert', state === 'alert');
    cd.fill.style.width = `${Math.min(1, Math.max(0, frac)) * 100}%`;
    r.action.title = waiting ? 'Pre-wait: the cue starts when this reaches zero' : `Playing ${M.formatTime(st.elapsed)}${st.remaining != null && Number.isFinite(st.remaining) ? `, ${M.formatTime(st.remaining)} left` : ''}`;
  }
  if (r.post && cue.continueMode === 'auto-continue') r.post.textContent = M.formatTime(Math.max(0, (cue.postWait || 0) - st.elapsed));
}

// ---------- live updates ----------

let lastActiveKey = null;
function updateLive(force = false) {
  for (const r of rowEls.values()) {
    const st = engine.status(r.cue.id);
    const live = !!st;
    if (!live && !r.wasLive && !force) continue;
    r.row.classList.toggle('running', live && st.phase === 'action' && !st.paused && !st.postWaitPending);
    r.row.classList.toggle('waiting', live && (st.phase === 'prewait' || st.phase === 'loading' || st.postWaitPending) && !st.paused);
    r.row.classList.toggle('paused', live && st.paused);
    paintRowTimes(r, st && !st.postWaitPending ? st : null);
    if (r.level && S.editing?.parentElement !== r.level) {
      // While a cue plays at a level different from its saved one, show both.
      const lv = live ? liveLevel(r.cue.id) : null;
      const differs = lv != null && Math.abs(lv - r.cue.volume) > 0.05;
      r.level.classList.toggle('level-live', differs);
      const text = differs ? dbShort(lv) : dbShort(r.cue.volume);
      if (r.level.textContent !== text) r.level.textContent = text;
      r.level.title = differs ? `Playing at ${M.formatDb(lv)}; saved level ${M.formatDb(r.cue.volume)}. Use Keep on the active cue to save it.` : `Saved level ${M.formatDb(r.cue.volume)}. Double-click to change; ↑ ↓ while typing adjust it.`;
    }
    r.wasLive = live;
  }
  renderActive();
  const paused = engine.anyPaused;
  const pb = $('btn-pause');
  if (pb.dataset.state !== String(paused)) {
    pb.dataset.state = String(paused);
    pb.classList.toggle('paused', paused);
    pb.querySelector('.lbl').textContent = paused ? 'Resume all' : 'Pause all';
    pb.querySelector('.ico').innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
  }
  updateTransport();
  updateInspectorPlayhead();
  updateCueMeters();
}

function renderActive() {
  const runs = engine.activeRuns();
  const key = runs.map((r) => r.id).join(',');
  const box = $('active-list');
  $('active-count').textContent = runs.length ? String(runs.length) : '';
  if (key !== lastActiveKey) {
    lastActiveKey = key;
    box.replaceChildren();
    if (!runs.length) box.append(el('div', 'active-empty', 'Nothing playing'));
    for (const run of runs) {
      const cue = cueById(run.cueId);
      if (!cue) continue;
      const card = el('div', `act${S.sel.has(cue.id) ? ' sel' : ''}`);
      card.dataset.id = cue.id;
      paintCueColor(card, cue);
      card.addEventListener('mousedown', (e) => { if (!e.target.closest('button, input')) select(cue.id, { keepPlayhead: true }); });
      const top = el('div', 'act-top');
      top.append(el('span', 'act-num', cue.number), el('span', 'act-name', displayName(cue)));
      const pb = el('button', 'act-btn');
      pb.title = 'Pause or resume';
      pb.addEventListener('click', () => engine.togglePauseCue(cue.id));
      const sb = el('button', 'act-btn');
      sb.innerHTML = ICON_STOP;
      sb.title = 'Stop';
      sb.addEventListener('click', () => engine.stopCue(cue.id, 0.05));
      top.append(pb, sb);
      const times = el('div', 'act-times');
      times.append(el('span', 'el'), el('span', 'lvl'), el('span', 'rem'));
      const bar = el('div', 'act-bar');
      bar.append(el('i'));
      card.append(top, times, bar);
      box.append(card);
    }
  }
  for (const card of box.querySelectorAll('.act')) {
    const st = engine.status(card.dataset.id);
    if (!st) continue;
    card.classList.toggle('paused', st.paused);
    card.classList.toggle('prewait', st.phase === 'prewait' || st.phase === 'loading');
    const btn = card.querySelector('.act-btn');
    const want = st.paused ? 'play' : 'pause';
    if (btn.dataset.icon !== want) { btn.innerHTML = st.paused ? ICON_PLAY : ICON_PAUSE; btn.dataset.icon = want; }
    const elS = card.querySelector('.el');
    const rem = card.querySelector('.rem');
    const bar = card.querySelector('.act-bar i');
    const lvl = card.querySelector('.lvl');
    if (st.phase === 'prewait' || st.phase === 'loading') {
      const cue = cueById(card.dataset.id);
      elS.textContent = st.phase === 'loading' ? 'Loading…' : 'Pre-wait';
      rem.textContent = M.formatTime(Math.max(0, (cue?.preWait || 0) - st.preWaitElapsed));
      bar.style.width = cue?.preWait ? `${(st.preWaitElapsed / cue.preWait) * 100}%` : '0';
    } else if (st.postWaitPending) {
      elS.textContent = 'Post-wait';
      rem.textContent = '';
      bar.style.width = '100%';
    } else {
      elS.textContent = M.formatTime(st.elapsed);
      rem.textContent = st.remaining == null ? '' : st.remaining === Infinity ? '∞' : `-${M.formatTime(st.remaining)}`;
      bar.style.width = `${(st.progress ?? 0) * 100}%`;
    }
    const cs = st.phase === 'action' && !st.postWaitPending ? countdownState(st.remaining) : '';
    card.classList.toggle('warn', cs === 'warn');
    card.classList.toggle('alert', cs === 'alert');
    lvl.textContent = st.levelDb != null ? M.formatDb(st.levelDb) : st.opacity != null ? `${Math.round(st.opacity * 100)}%` : '';
  }
}

let meterPeak = -Infinity;
let meterPeakAt = 0;
// Screen updates run every frame while something plays (and briefly after), then stop.
let frameRunning = false;
let lastBusyAt = 0;
function wake() {
  lastBusyAt = performance.now();
  if (!frameRunning) { frameRunning = true; requestAnimationFrame(frame); }
}

function frame() {
  updateLive();
  updatePadTrack();
  const db = Math.max(audio.meter(), padAudio.meter());
  const pos = (v) => Math.max(0, Math.min(1, (v + 60) / 60));
  $('meter-fill').style.clipPath = `inset(${100 - pos(db) * 100}% 0 0 0)`;
  const now = performance.now();
  if (db > meterPeak || now - meterPeakAt > 1500) { meterPeak = db; meterPeakAt = now; }
  const pk = $('meter-peak');
  pk.style.bottom = `calc(${pos(meterPeak) * 100}% - 2px)`;
  pk.style.opacity = meterPeak > -60 ? 1 : 0;
  const busy = !engine.idle || padHost.player.voices.size > 0 || padHost.player.pending.size > 0 || db > -70 || scrubbing;
  if (busy) lastBusyAt = now;
  if (now - lastBusyAt < 1500) requestAnimationFrame(frame);
  else frameRunning = false;
}

function keymap() {
  return normalizeKeymap(prefs.keymap);
}

function keyAction(name) {
  if (!name) return null;
  const km = keymap();
  for (const [action] of KEY_ACTIONS) if (km[action].includes(name)) return action;
  return null;
}

function keyLabel(action = 'go') {
  const k = keymap()[action][0];
  return k ? prettyKey(k) : 'GO';
}

function runShortcut(action) {
  switch (action) {
    case 'go': act({ type: 'go' }); break;
    case 'stopAll': stopAll(); break;
    case 'hardStop': lastEscAt = 0; act({ type: 'stopAll', hard: true }); break;
    case 'pauseToggle': togglePauseAll(); break;
    case 'up': act({ type: 'playhead', delta: -1 }); break;
    case 'down': act({ type: 'playhead', delta: 1 }); break;
    case 'top': act({ type: 'playhead', top: true }); break;
    case 'levelUp': nudgeLevel(1); break;
    case 'levelDown': nudgeLevel(-1); break;
    default: break;
  }
}

// A cue's colour: a bar down the left edge and a wash across the row (and on its Active card).
function paintCueColor(node, cue) {
  const c = cue?.color && cue.color !== 'none' ? cue.color : null;
  node.classList.toggle('colored', !!c);
  if (c) node.style.setProperty('--qc', `var(--q-${c})`);
  else node.style.removeProperty('--qc');
}

function renderStandby() {
  const cue = cueById(engine.getPlayhead(S.listId));
  const box = $('standby');
  const goBtn = $('go');
  const standbyMode = prefs.goMode === 'standby';
  const toArm = !!cue && standbyMode && !S.standby;
  box.classList.toggle('empty', !cue);
  paintCueColor(box, cue);
  box.classList.toggle('armed', !!cue && isArmed());
  goBtn.disabled = !cue;
  goBtn.classList.toggle('unarmed', toArm);
  goBtn.querySelector('.go-word').textContent = toArm ? 'STANDBY' : 'GO';
  goBtn.title = toArm ? `Put cue ${cue.number || ''} on standby (${keyLabel()})` : `GO (${keyLabel()})`;
  if (!cue) {
    $('sb-state').textContent = 'End';
    $('standby-num').textContent = '';
    $('standby-name').textContent = currentList().cues.length ? 'End of cue list' : 'No cues yet';
    $('standby-notes').textContent = currentList().cues.length ? 'Select a cue to move the playhead.' : '';
  } else {
    $('sb-state').textContent = !standbyMode ? 'Next' : S.standby ? 'Standby' : 'Ready';
    $('standby-num').textContent = cue.number ? `Q ${cue.number}` : '';
    $('standby-name').textContent = displayName(cue);
    $('standby-notes').textContent = cue.notes || (toArm ? `Press ${keyLabel()} to stand by, then ${keyLabel()} again to GO.` : '');
  }
  paintPlayhead();
  sendSync();
}

function renderStatus() {
  $('status-file').textContent = `${S.path ? M.basename(S.path) : 'Untitled show'}${S.dirty ? ' (unsaved changes)' : ''}`;
  const n = M.allCues(S.show).length;
  $('status-cues').textContent = `${n} cue${n === 1 ? '' : 's'}`;
  const dev = S.outputs.find((o) => o.id === (prefs.outputDeviceId || 'default'));
  $('status-audio').textContent = `${dev ? dev.label : 'System default output'}, ${Math.round(audio.sampleRate / 100) / 10} kHz`;
}

// ---------- transport bar ----------

const SEEKABLE = new Set(['audio', 'video', 'wait']);
let transportCueId = null;
let scrubbing = false;

function pickTransportCue() {
  const sel = primaryCue();
  if (sel && engine.status(sel.id)) return sel;
  const runs = engine.activeRuns().filter((r) => r.type !== 'group');
  const run = runs.filter((r) => M.isMedia(r.type)).pop() || runs.pop() || engine.activeRuns().pop();
  if (run) return cueById(run.cueId);
  return sel;
}

function updateTransport() {
  if ($('app').classList.contains('no-transport')) return;
  const cue = pickTransportCue();
  transportCueId = cue?.id || null;
  const st = cue ? engine.status(cue.id) : null;
  const bar = $('transport');
  const running = !!st && !st.postWaitPending;
  const canSeek = running && st.phase === 'action' && SEEKABLE.has(cue.type) && Number.isFinite(st.duration);
  bar.classList.toggle('idle', !running);
  bar.classList.toggle('paused', !!st?.paused);
  bar.classList.toggle('noseek', !canSeek);
  const type = cue?.type || '';
  if ($('t-type').dataset.type !== type) { $('t-type').innerHTML = cue ? TYPE_ICONS[cue.type] : ''; $('t-type').dataset.type = type; }
  $('t-num').textContent = cue?.number || '';
  $('t-name').textContent = cue ? displayName(cue) : 'No cue selected';
  const play = $('t-play');
  const want = running && !st.paused ? 'pause' : 'play';
  if (play.dataset.icon !== want) { play.innerHTML = T_ICONS[want]; play.dataset.icon = want; }
  play.classList.toggle('playing', running && !st.paused);
  play.disabled = !cue;
  play.title = running ? (st.paused ? 'Resume this cue' : 'Pause this cue') : 'Play the selected cue without moving the playhead';
  for (const id of ['t-restart', 't-back', 't-fwd']) $(id).disabled = !canSeek;
  $('t-stop').disabled = !running;
  let elapsed = 0;
  let dur = null;
  if (running && st.phase === 'action') { elapsed = st.elapsed; dur = st.duration; } else if (cue && !running) dur = cueDuration(cue);
  if (running && (st.phase === 'prewait' || st.phase === 'loading')) {
    $('t-el').textContent = 'Pre-wait';
    $('t-rem').textContent = `-${M.formatTime(Math.max(0, (cue.preWait || 0) - st.preWaitElapsed))}`;
  } else {
    $('t-el').textContent = M.formatTime(elapsed);
    $('t-rem').textContent = dur == null ? '--:--.--' : dur === Infinity ? '∞' : `-${M.formatTime(Math.max(0, dur - elapsed))}`;
  }
  const frac = running && Number.isFinite(dur) && dur > 0 ? Math.min(1, elapsed / dur) : 0;
  if (!scrubbing) {
    $('t-fill').style.width = `${frac * 100}%`;
    $('t-thumb').style.left = `${frac * 100}%`;
  }
}

function setupTransport() {
  const icons = { 't-restart': 'restart', 't-back': 'back', 't-play': 'play', 't-fwd': 'fwd', 't-stop': 'stop', 't-up': 'up', 't-down': 'down' };
  for (const [id, ic] of Object.entries(icons)) $(id).innerHTML = T_ICONS[ic];
  $('t-play').dataset.icon = 'play';
  const skip = (dir) => {
    const st = transportCueId && engine.status(transportCueId);
    if (st) engine.seek(transportCueId, st.elapsed + dir * (prefs.skipSeconds || 5));
  };
  $('t-restart').addEventListener('click', () => transportCueId && engine.seek(transportCueId, 0));
  $('t-back').addEventListener('click', () => skip(-1));
  $('t-fwd').addEventListener('click', () => skip(1));
  $('t-stop').addEventListener('click', () => transportCueId && engine.stopCue(transportCueId, 0.05));
  $('t-play').addEventListener('click', async () => {
    if (!transportCueId) return;
    await audio.unlock();
    const st = engine.status(transportCueId);
    if (st && !st.postWaitPending) engine.togglePauseCue(transportCueId);
    else engine.startCue(transportCueId);
  });
  $('t-up').addEventListener('click', () => moveSelection(-1, false));
  $('t-down').addEventListener('click', () => moveSelection(1, false));
  const track = $('t-track');
  const seekAt = (clientX) => {
    const st = transportCueId && engine.status(transportCueId);
    if (!st || !Number.isFinite(st.duration)) return;
    const r = track.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    $('t-fill').style.width = `${frac * 100}%`;
    $('t-thumb').style.left = `${frac * 100}%`;
    engine.seek(transportCueId, frac * st.duration);
  };
  track.addEventListener('pointerdown', (e) => {
    if ($('transport').classList.contains('noseek')) return;
    scrubbing = true;
    track.setPointerCapture(e.pointerId);
    seekAt(e.clientX);
    const move = (ev) => seekAt(ev.clientX);
    const up = () => { scrubbing = false; track.removeEventListener('pointermove', move); track.removeEventListener('pointerup', up); };
    track.addEventListener('pointermove', move);
    track.addEventListener('pointerup', up);
  });
}

// ---------- inline cell editing ----------

function startCellEdit(cell, cue, field) {
  const isLevel = field === 'volume';
  if ((S.showMode && !isLevel) || S.editing) return;
  if (field === 'duration' && cue.type === 'image' && !cue.file) return;
  const isTime = ['preWait', 'postWait', 'duration'].includes(field);
  const inp = el('input', 'cell-edit');
  inp.value = isTime ? M.formatTime(cue[field] || 0) : isLevel ? dbShort(cue.volume) : (cue[field] ?? '');
  const savedLevel = cue.volume;
  if (field === 'name' && !cue.name) inp.placeholder = displayName(cue);
  cell.replaceChildren(inp);
  S.editing = inp;
  inp.focus();
  inp.select();
  let done = false;
  const finish = (commit, next) => {
    if (done) return;
    done = true;
    S.editing = null;
    if (isLevel) {
      const v = commit ? parseDb(inp.value) : null;
      if (commit && v == null) flash('Enter a level in dB, like -6, +2 or -inf');
      if (v != null && v !== savedLevel) setCueLevel(cue.id, v);
      else engine.setLiveLevel(cue.id, 'volume', savedLevel); // cancelled: back to the saved level
    } else if (commit) {
      const raw = inp.value.trim();
      if (isTime) {
        const v = M.parseTime(raw);
        if (v == null) flash('Enter a time like 5, 1:30 or 1:30.25');
        else if (v !== cue[field]) mutate('Edit time', () => { cueById(cue.id)[field] = v; }, { render: 'list' });
      } else if (field === 'number') {
        if (raw !== cue.number) {
          if (raw && M.existingNumbers(S.show).has(raw)) flash(`Cue number ${raw} is already used`);
          else mutate('Renumber cue', () => { cueById(cue.id).number = raw; }, { render: 'list' });
        }
      } else if (raw !== (cue[field] || '')) {
        mutate(field === 'notes' ? 'Edit notes' : 'Rename cue', () => { cueById(cue.id)[field] = raw; }, { render: 'list' });
      }
    }
    renderList();
    renderInspector();
    if (next) {
      const order = ['number', 'name', 'notes', 'volume', 'preWait', 'duration', 'postWait'];
      let i = order.indexOf(field);
      for (let n = 0; n < order.length; n++) {
        i = (i + next + order.length) % order.length;
        const c = document.querySelector(`.cue-row[data-id="${CSS.escape(cue.id)}"] [data-edit="${order[i]}"]`);
        if (c) { startCellEdit(c, cueById(cue.id), order[i]); break; }
      }
    } else {
      $('cue-list').focus();
    }
  };
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (isLevel && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      // Try levels while the cue plays; Enter keeps the new level, Esc goes back.
      e.preventDefault();
      const cur = parseDb(inp.value) ?? cueById(cue.id).volume;
      const step = (e.shiftKey ? 3 : 0.5) * (e.key === 'ArrowUp' ? 1 : -1);
      const base = cur <= M.SILENCE_DB && step > 0 ? -40 - step : cur;
      const v = clampDb(base + step);
      inp.value = dbShort(v);
      engine.setLiveLevel(cue.id, 'volume', v);
      return;
    }
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    else if (e.key === 'Tab') { e.preventDefault(); finish(true, e.shiftKey ? -1 : 1); }
  });
  inp.addEventListener('blur', () => finish(true));
  inp.addEventListener('mousedown', (e) => e.stopPropagation());
  inp.addEventListener('dblclick', (e) => e.stopPropagation());
}

// ---------- cue list interactions ----------

let pendingCollapse = null;
function setupListEvents() {
  const box = $('cue-list');
  box.addEventListener('mousedown', (e) => {
    const row = e.target.closest('.cue-row');
    if (!row) { if (e.target === box) select(null); return; }
    if (e.target.closest('.twisty')) return;
    const id = row.dataset.id;
    const add = isMac ? e.metaKey : e.ctrlKey;
    if (!add && !e.shiftKey && S.sel.has(id) && S.sel.size > 1) { pendingCollapse = id; return; }
    select(id, { add, range: e.shiftKey });
  });
  box.addEventListener('mouseup', (e) => {
    if (pendingCollapse) {
      const row = e.target.closest('.cue-row');
      if (row && row.dataset.id === pendingCollapse) select(pendingCollapse);
      pendingCollapse = null;
    }
  });
  box.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.cue-row');
    if (!row) return;
    const cue = cueById(row.dataset.id);
    const cell = e.target.closest('[data-edit]');
    if (cell && cue) startCellEdit(cell, cue, cell.dataset.edit);
    else focusInspectorName();
  });

  let dropInfo = null;
  const line = el('div', 'drop-line');
  const clearDrop = () => {
    line.remove();
    box.querySelectorAll('.drop-into').forEach((r) => r.classList.remove('drop-into'));
    dropInfo = null;
  };
  box.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.cue-row');
    if (!row || S.showMode) { e.preventDefault(); return; }
    pendingCollapse = null;
    if (!S.sel.has(row.dataset.id)) select(row.dataset.id);
    S.dragIds = topSelected().map((c) => c.id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-cueline-cues', S.dragIds.join(','));
  });
  box.addEventListener('dragover', (e) => {
    const types = [...e.dataTransfer.types];
    const files = types.includes('Files');
    if (!files && !types.includes('application/x-cueline-cues')) return;
    if (S.showMode) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = files ? 'copy' : 'move';
    clearDrop();
    const row = e.target.closest('.cue-row');
    if (!row) {
      dropInfo = { ref: null, mode: 'end' };
      const rows = box.querySelectorAll('.cue-row');
      const last = rows[rows.length - 1];
      line.style.top = `${last ? last.offsetTop + last.offsetHeight - 1 : 0}px`;
      box.append(line);
      return;
    }
    const cue = cueById(row.dataset.id);
    const rect = row.getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    const mode = cue.type === 'group' && y > 0.25 && y < 0.75 ? 'into' : y < 0.5 ? 'before' : 'after';
    dropInfo = { ref: cue.id, mode };
    if (mode === 'into') row.classList.add('drop-into');
    else {
      line.style.top = `${row.offsetTop + (mode === 'after' ? row.offsetHeight - 1 : -1)}px`;
      box.append(line);
    }
  });
  box.addEventListener('dragleave', (e) => { if (!box.contains(e.relatedTarget)) clearDrop(); });
  box.addEventListener('drop', (e) => {
    const info = dropInfo;
    clearDrop();
    hideOverlay();
    if (!info) return;
    e.preventDefault();
    e.stopPropagation();
    if ([...e.dataTransfer.types].includes('Files')) {
      const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f));
      addMediaCues(paths, info);
    } else {
      moveCues(S.dragIds || [], info);
    }
  });
  box.addEventListener('dragend', () => { clearDrop(); S.dragIds = null; });
}

function resolveInsert(info) {
  const list = currentList();
  if (!info || info.mode === 'end' || !info.ref) return { arr: list.cues, index: list.cues.length };
  const loc = find(info.ref);
  if (!loc) return { arr: list.cues, index: list.cues.length };
  if (info.mode === 'into') return { arr: loc.cue.children, index: loc.cue.children.length, group: loc.cue };
  return { arr: loc.siblings, index: loc.index + (info.mode === 'after' ? 1 : 0) };
}

function insertionAfterSelection() {
  const c = primaryCue();
  if (!c) return { ref: null, mode: 'end' };
  if (c.type === 'group' && !c.collapsed && S.sel.size === 1 && c.children.length === 0) return { ref: c.id, mode: 'into' };
  const last = topSelected().pop() || c;
  return { ref: last.id, mode: 'after' };
}

function moveCues(ids, info) {
  if (!ids.length) return;
  if (info.ref && (ids.includes(info.ref) || ids.some((id) => M.isDescendant(cueById(id), info.ref)))) return;
  mutate('Move cues', () => {
    const moved = ids.map((id) => M.removeCue(S.show, id)).filter(Boolean);
    const { arr, index, group } = resolveInsert(info);
    arr.splice(index, 0, ...moved);
    if (group) group.collapsed = false;
  });
}

// ---------- creating cues ----------

function canTarget(type, target) {
  const def = M.CUE_TYPES[type];
  if (!def.needsTarget || !target) return false;
  if (def.targetTypes) return def.targetTypes.includes(target.type);
  return true;
}

function cueDefaults(type) {
  const d = { continueMode: prefs.defaultContinue, preWait: prefs.defaultPreWait, postWait: prefs.defaultPostWait };
  if (type === 'fade') Object.assign(d, { duration: prefs.defaultFadeDuration, curve: prefs.defaultFadeCurve });
  if (type === 'audio') Object.assign(d, { fadeIn: prefs.defaultAudioFadeIn || 0, fadeInCurve: prefs.defaultAudioFadeInCurve || 'scurve', fadeOut: prefs.defaultAudioFadeOut || 0, fadeOutCurve: prefs.defaultAudioFadeOutCurve || 'scurve' });
  if (type === 'image') d.duration = prefs.defaultImageDuration;
  if (M.isVisual(type)) Object.assign(d, { fit: prefs.defaultVideoFit, fadeIn: prefs.defaultVisualFadeIn, fadeOut: prefs.defaultVisualFadeOut });
  return d;
}

function numberAfter(afterNumber) {
  return prefs.autoNumber ? M.nextCueNumber(S.show, afterNumber ?? '', prefs.numberStep) : '';
}

const hasInside = (g, test) => { let v = false; M.walkCues(g.children, (c) => { if (test(c)) v = true; }); return v; };

// Sets which parameters a fade moves based on what it targets.
function fitFadeToTarget(fade, target) {
  if (!target) return;
  const isVisual = (c) => M.isVisual(c.type);
  const isSound = (c) => c.type === 'audio' || c.type === 'video';
  const visual = isVisual(target) || (target.type === 'group' && hasInside(target, isVisual));
  const sound = isSound(target) || (target.type === 'group' && hasInside(target, isSound));
  fade.fadeVolume = sound || !visual;
  fade.fadeOpacity = visual;
}

function newCue(type, overrides = {}, info = null) {
  const sel = primaryCue();
  const cue = M.createCue(type, { ...cueDefaults(type), ...overrides });
  if (!cue.number) cue.number = numberAfter(sel?.number);
  if (sel && prefs.autoTarget && canTarget(type, sel) && !cue.target) cue.target = sel.id;
  if (type === 'fade') fitFadeToTarget(cue, cueById(cue.target));
  const where = info || insertionAfterSelection();
  if (!mutate(`New ${M.CUE_TYPES[type].label.toLowerCase()} cue`, () => {
    const { arr, index, group } = resolveInsert(where);
    arr.splice(index, 0, cue);
    if (group) group.collapsed = false;
  })) return null;
  select(cue.id);
  return cue;
}

function fadeOutSelected() {
  if (S.showMode) return flash(LOCKED);
  const t = primaryCue();
  if (!t || !(M.isMedia(t.type) || t.type === 'group')) return flash('Select an audio, video, image or group cue to fade it out');
  newCue('fade', { target: t.id, volume: M.SILENCE_DB, opacity: 0, stopTargetWhenDone: true });
}

// Puts a Fade cue in front of every audio cue that follows another one in the current list.
// GO on the fade fades the previous audio cue out over the length set on that cue (its Fade out,
// or the default fade length), stops it, and leaves the playhead on the next cue — no crossfade.
// Cues already faded this way are skipped.
function fadesBetweenAudio() {
  if (S.showMode) return flash(LOCKED);
  const list = currentList();
  const plan = [];
  let prev = -1;
  list.cues.forEach((c, i) => {
    if (c.type !== 'audio') return;
    if (prev >= 0) {
      const a = list.cues[prev];
      const done = list.cues.slice(prev + 1, i).some((x) => x.type === 'fade' && x.target === a.id);
      if (!done) plan.push({ from: a, before: c });
    }
    prev = i;
  });
  if (!plan.length) {
    const n = list.cues.filter((c) => c.type === 'audio').length;
    return flash(n < 2 ? 'Add at least two audio cues to this list first' : 'Every audio cue already has a fade between it and the next');
  }
  const made = [];
  mutate(`Add ${plan.length} fade${plan.length === 1 ? '' : 's'}`, () => {
    for (const { from, before } of plan) {
      const f = M.createCue('fade', {
        ...cueDefaults('fade'),
        target: from.id, fadeVolume: true, volume: M.SILENCE_DB, fadeOpacity: false, stopTargetWhenDone: true,
        continueMode: 'none', postWait: 0, number: '',
        ...(from.fadeOut > 0 ? { duration: from.fadeOut, curve: from.fadeOutCurve || 'scurve' } : {}),
      });
      if (from.color && from.color !== 'none') f.color = from.color;
      list.cues.splice(list.cues.indexOf(before), 0, f);
      made.push(f);
    }
  });
  S.sel = new Set(made.map((c) => c.id));
  S.focusId = made[0]?.id ?? null;
  render();
  flash(`Added ${made.length} fade${made.length === 1 ? '' : 's'}: GO on each one fades out the audio cue before it, stops it, and moves on to the next cue. Undo removes them.`);
}

async function importMedia(kind = 'all') {
  if (S.showMode) return flash(LOCKED);
  const paths = await api.openMediaDialog({ multiple: true, kind });
  if (paths.length) addMediaCues(paths, insertionAfterSelection());
}

function addMediaCues(paths, info) {
  const usable = paths.filter((p) => M.cueTypeForFile(p));
  if (!usable.length) return flash('Those files are not audio, video or images Cue Stream can play');
  const sel = primaryCue();
  const cues = [];
  let afterNum = sel?.number ?? '';
  const ok = mutate(usable.length > 1 ? 'Add cues' : 'Add cue', () => {
    const where = resolveInsert(info);
    for (const p of usable) {
      const type = M.cueTypeForFile(p);
      const cue = M.createCue(type, { ...cueDefaults(type), file: p });
      cue.number = numberAfter(afterNum);
      if (cue.number) afterNum = cue.number;
      where.arr.splice(where.index + cues.length, 0, cue);
      cues.push(cue);
    }
    if (where.group) where.group.collapsed = false;
  });
  if (!ok) return;
  for (const c of cues) loadMedia(c);
  S.sel = new Set(cues.map((c) => c.id));
  S.focusId = cues[0]?.id;
  const top = topLevelAncestor(cues[0].id);
  if (top && prefs.playheadFollowsSelection) engine.setPlayhead(S.listId, top.id);
  render();
  flash(`Added ${cues.length} cue${cues.length === 1 ? '' : 's'}`);
}

function loadMedia(cue) {
  if (cue.file && M.isMedia(cue.type)) media.ensureLoaded(cue).catch(() => {});
}

async function preloadAll() {
  for (const c of M.allCues(S.show).filter((x) => M.isMedia(x.type) && x.file)) {
    try { await media.ensureLoaded(c); } catch { /* shown as broken */ }
  }
}

let renderQueued = false;
function onMediaChange() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderList();
    const c = primaryCue();
    const typing = $('inspector').contains(document.activeElement) && inTextField();
    if (c && M.isMedia(c.type) && !typing && !S.capturing) renderInspector();
  });
}
audio.onChange(onMediaChange);
video.onChange(onMediaChange);

// ---------- editing commands ----------

async function deleteSelection() {
  const cues = topSelected();
  if (!cues.length) return;
  if (S.showMode) return flash(LOCKED);
  if (prefs.confirmDelete) {
    const what = cues.length === 1 ? `cue ${cues[0].number || displayName(cues[0])}` : `${cues.length} cues`;
    const r = await api.message({ type: 'warning', message: `Delete ${what}?`, detail: 'You can undo this.', buttons: ['Delete', 'Cancel'], defaultId: 0, cancelId: 1 });
    if (r !== 0) return;
  }
  const rows = visibleRows().map((r) => r.cue.id);
  const firstIdx = rows.indexOf(cues[0].id);
  mutate(cues.length > 1 ? 'Delete cues' : 'Delete cue', () => {
    for (const c of cues) { engine.stopCue(c.id); M.removeCue(S.show, c.id); }
  });
  const after = visibleRows().map((r) => r.cue.id);
  const next = after[Math.min(firstIdx, after.length - 1)];
  S.sel.clear();
  if (next) select(next); else render();
}

function copySelection() {
  const cues = topSelected();
  if (!cues.length) return false;
  S.clipboard = JSON.stringify(cues);
  flash(`Copied ${cues.length} cue${cues.length === 1 ? '' : 's'}`);
  return true;
}

function paste() {
  if (!S.clipboard) return flash('Nothing to paste');
  if (S.showMode) return flash(LOCKED);
  const cues = M.reidCues(JSON.parse(S.clipboard));
  const taken = M.existingNumbers(S.show);
  let after = primaryCue()?.number ?? '';
  const where = insertionAfterSelection();
  mutate('Paste cues', () => {
    const renumber = (list) => {
      for (const c of list) {
        if (c.number && taken.has(String(c.number))) c.number = M.nextCueNumber(S.show, after, prefs.numberStep);
        if (c.number) { taken.add(String(c.number)); after = c.number; }
        if (c.type === 'group') renumber(c.children);
      }
    };
    const { arr, index, group } = resolveInsert(where);
    arr.splice(index, 0, ...cues);
    renumber(cues);
    if (group) group.collapsed = false;
  });
  S.sel = new Set(cues.map((c) => c.id));
  S.focusId = cues[0].id;
  render();
}

function groupSelection() {
  const cues = topSelected();
  if (!cues.length) return;
  const locs = cues.map((c) => find(c.id));
  if (!locs.every((l) => l.siblings === locs[0].siblings)) return flash('Select cues at the same level to group them');
  const group = M.createCue('group', { number: '', name: '' });
  if (!mutate('Group cues', () => {
    const arr = locs[0].siblings;
    const index = Math.min(...locs.map((l) => l.index));
    for (const c of cues) arr.splice(arr.indexOf(c), 1);
    group.children = cues;
    arr.splice(index, 0, group);
  })) return;
  select(group.id);
}

function ungroupSelection() {
  const groups = topSelected().filter((c) => c.type === 'group');
  if (!groups.length) return flash('Select a group cue to ungroup it');
  mutate('Ungroup', () => {
    for (const g of groups) {
      engine.stopCue(g.id);
      const loc = find(g.id);
      loc.siblings.splice(loc.index, 1, ...g.children);
    }
  });
}

function toggleArmed() {
  const cues = selectedInOrder();
  if (!cues.length) return;
  const to = !cues.every((c) => c.armed);
  mutate(to ? 'Arm cues' : 'Disarm cues', () => { for (const c of cues) c.armed = to; });
}

async function renumberSelection() {
  const cues = selectedInOrder();
  if (!cues.length) return flash('Select the cues to renumber first');
  const res = await formModal('Renumber cues', [
    { key: 'start', label: 'Start at', value: cues[0].number || '1' },
    { key: 'step', label: 'Increment', value: String(prefs.numberStep || 1) },
  ], 'Renumber');
  if (!res) return;
  const start = parseFloat(res.start);
  const step = parseFloat(res.step);
  if (Number.isNaN(start) || Number.isNaN(step) || step <= 0) return flash('Enter numbers for the start and increment');
  const ids = new Set(cues.map((c) => c.id));
  const others = new Set(M.allCues(S.show).filter((c) => !ids.has(c.id) && c.number).map((c) => String(c.number)));
  mutate('Renumber cues', () => {
    let n = start;
    for (const c of cues) {
      let s = String(Math.round(n * 1000) / 1000);
      while (others.has(s)) { n += step; s = String(Math.round(n * 1000) / 1000); }
      c.number = s;
      n += step;
    }
  });
}

function newList() {
  const list = M.createCueList(`Cue List ${S.show.cueLists.length + 1}`);
  if (!mutate('New cue list', () => { S.show.cueLists.push(list); })) return;
  S.listId = list.id;
  engine.initPlayheads();
  render();
}

async function renameList() {
  const list = currentList();
  const res = await formModal('Rename cue list', [{ key: 'name', label: 'Name', value: list.name }], 'Rename');
  if (res?.name?.trim()) mutate('Rename cue list', () => { list.name = res.name.trim(); });
}

async function deleteList() {
  if (S.show.cueLists.length < 2) return flash('A show needs at least one cue list');
  const list = currentList();
  if (list.cues.length) {
    const r = await api.message({ type: 'warning', message: `Delete “${list.name}”?`, detail: `Its ${list.cues.length} cues will be removed. You can undo this.`, buttons: ['Delete', 'Cancel'], defaultId: 1, cancelId: 1 });
    if (r !== 0) return;
  }
  mutate('Delete cue list', () => {
    for (const c of list.cues) engine.stopCue(c.id);
    S.show.cueLists = S.show.cueLists.filter((l) => l !== list);
  });
  S.listId = S.show.cueLists[0].id;
  render();
}

function setShowMode(on) {
  S.showMode = on;
  $('app').classList.toggle('show-mode', on);
  const b = $('show-mode');
  b.classList.toggle('on', on);
  b.textContent = on ? 'Show' : 'Edit';
  b.title = on ? 'Show mode: editing is locked (⌘/Ctrl+L to unlock)' : 'Edit mode (⌘/Ctrl+L locks editing for the show)';
  render();
  flash(on ? 'Show mode: editing is locked' : 'Edit mode: cues can be changed');
}

// ---------- playback commands ----------

// Every show-control action goes through act(), so it can be mirrored to linked computers.
// Local presses are sent on; actions that arrive from the network are run with remote = true.
function act(action, { remote = false } = {}) {
  if (!remote) {
    if (backupBlocks(action)) return;
    linkSend(action);
  }
  switch (action.type) {
    case 'go': go(); break;
    case 'stopAll': stopAllNow(action.hard); break;
    case 'pauseAll': engine.pauseAll(); break;
    case 'resumeAll': engine.resumeAll(); break;
    case 'clearStandby': clearStandby(); break;
    case 'playhead':
      if (action.top) playheadToTop();
      else moveSelection(action.delta || 0, false);
      break;
    case 'key': runKeyCombo(action.combo, action.down); break;
    case 'pad':
      if (action.down) { audio.unlock(); padAudio.unlock(); padHost.press(action.padId); } else padHost.release(action.padId);
      break;
    case 'padStopAll': padHost.stopAll(); break;
    case 'playlist':
      if (['play', 'toggle'].includes(action.op)) plAudio.unlock();
      plHost.transport(action);
      break;
    case 'padTransport':
      if (action.op === 'play') { audio.unlock(); padAudio.unlock(); }
      padHost.transport(action.padId, action.op);
      break;
    case 'padFadeAll': padHost.handle({ type: 'fadeOut', padId: null }); break;
    case 'setPlayhead': setPlayheadTo(action.cueId); break;
    case 'startCue': if (cueById(action.cueId)) { audio.unlock(); engine.startCue(action.cueId); } break;
    case 'stopCue': engine.stopCue(action.cueId, prefs.stopAllFade || 0.05); break;
    case 'sync': applySync(action); break;
    default: break;
  }
}

let lastGoAt = 0;
async function go() {
  const now = performance.now();
  if (now - lastGoAt < (prefs.goLockout || 0) * 1000) return;
  lastGoAt = now;
  const btn = $('go');
  btn.classList.add('fired');
  setTimeout(() => btn.classList.remove('fired'), 110);
  const ph = engine.getPlayhead(S.listId);
  if (!ph) { flash('End of the cue list. Select a cue to move the playhead.'); return; }
  // Standby, then GO: the first press arms the cue at the playhead without playing it.
  if (prefs.goMode === 'standby' && !S.standby) {
    S.standby = true;
    renderStandby();
    scrollToCue(ph);
    audio.unlock();
    return;
  }
  await audio.unlock();
  const id = engine.go(S.listId);
  if (!id) return;
  const next = engine.getPlayhead(S.listId);
  if (!next) S.standby = false;
  if (next && prefs.selectionFollowsPlayhead && !S.editing) {
    S.sel = new Set([next]);
    S.focusId = next;
    S.anchorId = next;
    paintSelection();
    renderInspector();
  }
  renderStandby();
  if (next) scrollToCue(next);
}

function clearStandby() {
  S.standby = false;
  renderStandby();
}

// Esc / the red STOP button. A second press within 0.6 s stops instantly.
let lastEscAt = 0;
function stopAll() {
  const now = performance.now();
  const hard = prefs.doubleEscHardStop && now - lastEscAt < 600;
  lastEscAt = now;
  const btn = $('estop');
  btn.classList.add('fired');
  setTimeout(() => btn.classList.remove('fired'), 110);
  act({ type: 'stopAll', hard });
}

function stopAllNow(hard) {
  const wasIdle = engine.idle && padHost.player.voices.size === 0;
  if (hard) {
    engine.stopAll(0);
    video.clear();
    if (prefs.padStopsWithStopAll) padHost.stopAll(0);
    if (prefs.playlistStopsWithStopAll) plHost.player.stop(0.02);
    flash('Stopped everything instantly');
    return;
  }
  engine.stopAll(prefs.stopAllFade ?? 0.5);
  if (prefs.padStopsWithStopAll) padHost.stopAll(prefs.stopAllFade ?? 0.5);
  if (prefs.playlistStopsWithStopAll) plHost.player.stop(Math.max(prefs.stopAllFade ?? 0.5, 0.05));
  if (!wasIdle) flash(prefs.doubleEscHardStop && prefs.stopAllFade > 0 ? 'Fading everything out. Press Esc again to stop instantly.' : 'Stopped everything');
}

function togglePauseAll() {
  act({ type: engine.anyPaused ? 'resumeAll' : 'pauseAll' });
}

async function preview() {
  const c = primaryCue();
  if (!c) return;
  await audio.unlock();
  if (engine.status(c.id)) engine.stopCue(c.id, 0.05);
  else engine.startCue(c.id);
}

// Who owns a trigger key: a cue or a pad (exceptPadId / exceptCueId are skipped).
function keyOwner(combo, exceptPadId = null, exceptCueId = null) {
  const sc = keyAction(combo);
  if (sc) return { kind: 'shortcut', id: sc, label: KEY_ACTIONS.find(([k]) => k === sc)[1] };
  const cue = M.allCues(S.show).find((c) => c.hotkey === combo && c.id !== exceptCueId);
  if (cue) return { kind: 'cue', id: cue.id, label: cue.number || displayName(cue) };
  const pad = M.allPads(S.show.soundPad).find((p) => p.key === combo && p.id !== exceptPadId);
  if (pad) return { kind: 'pad', id: pad.id, label: pad.label || M.basename(pad.file) || 'a pad' };
  return null;
}

function isTriggerKey(combo) {
  if (!combo) return false;
  if (M.allCues(S.show).some((c) => c.hotkey === combo)) return true;
  if (prefs.padKeysOnlyWhenOpen && !S.padOpen) return false;
  return !!padHost.padByKey(combo);
}

function runKeyCombo(combo, down) {
  const cue = M.allCues(S.show).find((c) => c.hotkey && c.hotkey === combo);
  if (cue) {
    if (down) { audio.unlock(); engine.startCue(cue.id); }
    return true;
  }
  if (prefs.padKeysOnlyWhenOpen && !S.padOpen) return false;
  const pad = padHost.padByKey(combo);
  if (!pad) return false;
  if (down) { padAudio.unlock(); padHost.press(pad.id); } else padHost.release(pad.id);
  return true;
}

engine.on((kind) => {
  if (kind === 'playhead') {
    if (!engine.getPlayhead(S.listId)) S.standby = false;
    renderStandby();
  } else if (kind === 'error') {
    flash('A cue could not play. Check the cue marked in red.');
    renderList();
  }
});

// ---------- sound pad ----------

// Video pads take the studio's program feed while they play (see program-take.js).
const programTakes = new ProgramTakes();
const padHost = createPadHost({
  api,
  onVideo: (event, info) => {
    if (event === 'start' && !studio()) flash('Video pads go to the program feed of the Cue Stream studio');
    programTakes.handle(event, info);
  },
  padAudio,
  getShow: () => S.show,
  mutate,
  isLocked: () => S.showMode,
  keyOwner: (combo, padId) => keyOwner(combo, padId),
  onPress: (padId, down) => act({ type: 'pad', padId, down }),
  onTransport: (padId, op) => act({ type: 'padTransport', padId, op }),
  onChange: () => {},
  outputInfo: () => ({ channels: padAudio.maxChannels, start: prefs.padChannelStart }),
});
padHost.setMidi(midi);
padAudio.onChange(() => padHost.sendState());
padHost.player.on(wake);

function applyPadOutput() {
  const dev = prefs.padOutputDeviceId || prefs.outputDeviceId;
  padAudio.setOutputDevice(dev).then(() => padAudio.setChannelStart(prefs.padChannelStart));
}

function applyStreaming() {
  const bytes = (prefs.streamLongFilesMB || 0) * 1024 * 1024;
  audio.streamBytes = bytes;
  padAudio.streamBytes = bytes;
}

function applyCueOutput() {
  audio.setOutputDevice(prefs.outputDeviceId).then(() => audio.setChannelStart(prefs.outputChannelStart));
}

// ---------- playlists ----------

const plHost = createPlaylistHost({
  api,
  plAudio,
  getShow: () => S.show,
  mutate,
  onTransport: (t) => act({ type: 'playlist', ...t }),
  onChange: () => renderPlaylistChip(),
  outputInfo: () => ({ label: playlistOutputLabel() }),
});
plAudio.onChange(() => plHost.sendState());

function playlistOutputLabel() {
  const id = prefs.playlistOutputDeviceId || prefs.outputDeviceId || 'default';
  const dev = S.outputs?.find((o) => o.id === id);
  const name = dev ? dev.label : 'the system output';
  const ch = prefs.playlistChannelStart || 0;
  return `${name}${ch ? `, outputs ${ch + 1}–${ch + 2}` : ''}`;
}

function applyPlaylistOutput() {
  const dev = prefs.playlistOutputDeviceId || prefs.outputDeviceId;
  plAudio.setOutputDevice(dev).then(() => { plAudio.setChannelStart(prefs.playlistChannelStart || 0); plHost.sendState(); });
}

let lastPlChip = '';
function renderPlaylistChip() {
  const b = $('pl-btn');
  if (!b) return;
  const st = plHost.status();
  const t = st.playing ? plHost.findTrack(st.trackId) : null;
  const label = t ? (t.label || M.basename(t.file).replace(/\.[^.]+$/, '')) : 'Playlist';
  const key = `${S.plOpen}|${label}|${st.paused}|${st.playing}`;
  if (key === lastPlChip) return;
  lastPlChip = key;
  b.querySelector('.lbl').textContent = label;
  b.classList.toggle('on-pad', !!S.plOpen);
  b.classList.toggle('pl-live', !!st.playing && !st.paused);
  b.classList.toggle('pl-paused', !!st.paused);
  b.title = `${t ? `Playing: ${label}\n` : ''}${S.plOpen ? 'Hide' : 'Show'} the playlist (⌘/Ctrl+J)`;
}

function renderPadChip() {
  $('pad-btn').classList.toggle('on-pad', S.padOpen);
  $('pad-btn').title = S.padOpen ? 'Hide the sound pad (⌘/Ctrl+B)' : 'Show the sound pad (⌘/Ctrl+B)';
}

function updatePadTrack() {
  const row = $('t-pad');
  const st = padHost.status();
  const ids = Object.keys(st);
  const show = ids.length > 0 || S.padOpen;
  if (row.hidden === show) row.hidden = !show;
  if (!show) return;
  if (!ids.length) {
    $('tp-name').textContent = 'Nothing playing';
    $('tp-more').textContent = '';
    $('tp-el').textContent = '--:--.--';
    $('tp-rem').textContent = '--:--.--';
    $('tp-fill').style.width = '0';
    row.classList.remove('looping');
    row.dataset.pad = '';
    $('tp-stop').disabled = true;
    $('tp-stopall').disabled = true;
    return;
  }
  const newest = ids.reduce((a, b) => (st[b].start > st[a].start ? b : a));
  const s0 = st[newest];
  const pad = padHost.findPad(newest);
  row.dataset.pad = newest;
  $('tp-name').textContent = pad ? (pad.label || M.basename(pad.file).replace(/\.[^.]+$/, '')) : '';
  $('tp-more').textContent = ids.length > 1 ? `+${ids.length - 1} more` : '';
  $('tp-el').textContent = s0.loading ? 'Loading' : M.formatTime(s0.elapsed);
  $('tp-rem').textContent = s0.remaining === Infinity ? 'Loop' : s0.remaining == null ? '' : `-${M.formatTime(s0.remaining)}`;
  $('tp-fill').style.width = `${(s0.progress ?? 0) * 100}%`;
  row.classList.toggle('looping', s0.duration === Infinity);
  $('tp-stop').disabled = false;
  $('tp-stopall').disabled = false;
}

// ---------- MIDI ----------

async function setupMidi() {
  if (!prefs.midiEnabled) return;
  midi.onDevices = () => padHost.midiChanged();
  await midi.init();
  padHost.midiChanged();
}

midi.onMessage((msg) => {
  if (!prefs.midiEnabled) return;
  if (msg.on) {
    if (midiMatches(prefs.midiGo, msg)) { act({ type: 'go' }); return; }
    if (midiMatches(prefs.midiStopAll, msg)) { stopAll(); return; }
    if (midiMatches(prefs.midiPauseAll, msg)) { togglePauseAll(); return; }
    if (midiMatches(prefs.midiPadWindow, msg)) { api.padToggle(); return; }
  }
  const pad = padHost.padByMidi(msg);
  if (pad) act({ type: 'pad', padId: pad.id, down: msg.on });
});

// ---------- network link: mirrored keystrokes and active backup ----------

const PEER_ACTIONS = new Set(['playlist', 'go', 'stopAll', 'pauseAll', 'resumeAll', 'clearStandby', 'playhead', 'key', 'pad', 'padStopAll', 'padTransport', 'padFadeAll', 'setPlayhead', 'startCue', 'stopCue']);

function mainPeer() {
  return S.net.peers.find((p) => p.status?.role === 'main') || null;
}

function versionOk(peer) {
  return !!peer && peer.version === S.info?.version;
}

// A backup follows the main; local GO is held back until it takes over.
function isFollowing() {
  return prefs.netEnabled && prefs.netRole === 'backup' && !S.takenOver && !!mainPeer();
}

function backupBlocks(action) {
  if (!isFollowing()) return false;
  if (action.type === 'go' || action.type === 'playhead' || action.type === 'clearStandby') {
    flash('This computer is the backup and is following the main. Click Take over to run the show from here.');
    return true;
  }
  return false;
}

// ---------- remote control: iPad page, Stream Deck, Companion ----------
// The main process runs the web server and OSC port; this side turns remote commands into act()
// calls (so linked computers follow them too) and streams the show's state back.

const RC = { clients: 0, timer: null, info: null };

function setPlayheadTo(cueId) {
  const loc = M.findCue(S.show, cueId);
  if (!loc) return;
  const list = S.show.cueLists.find((l) => l.cues.some((c) => c.id === cueId || M.isDescendant(c, cueId)));
  if (list && list.id !== S.listId) { S.listId = list.id; S.sel.clear(); render(); }
  const top = topLevelAncestor(cueId);
  if (!top) return;
  engine.setPlayhead(S.listId, top.id);
  select(top.id, { keepPlayhead: true });
  renderStandby();
}

const cueByNumber = (n) => M.allCues(S.show).find((c) => String(c.number) === String(n).trim()) || null;

function padAtFromRemote(bank, index) {
  const sp = S.show.soundPad;
  const b = sp.banks.find((x) => x.name.toLowerCase() === String(bank).toLowerCase()) || sp.banks[(parseInt(bank, 10) || 0) - 1];
  return b?.pads[index - 1] || null;
}

function onRemoteAction(a) {
  if (!a || typeof a.type !== 'string') return;
  switch (a.type) {
    case 'go': case 'pauseAll': case 'resumeAll': case 'clearStandby': case 'padStopAll': case 'padFadeAll':
      return act({ type: a.type });
    case 'stopAll': return act({ type: 'stopAll', hard: !!a.hard });
    case 'playhead': return act(a.top ? { type: 'playhead', top: true } : { type: 'playhead', delta: Math.sign(a.delta || 0) });
    case 'setPlayhead': return cueById(a.cueId) ? act({ type: 'setPlayhead', cueId: a.cueId }) : undefined;
    case 'startCue': return cueById(a.cueId) ? act({ type: 'startCue', cueId: a.cueId }) : undefined;
    case 'stopCue': return engine.status(a.cueId) ? act({ type: 'stopCue', cueId: a.cueId }) : undefined;
    case 'playheadToNumber': { const c = cueByNumber(a.number); return c ? act({ type: 'setPlayhead', cueId: c.id }) : flash(`Remote: no cue numbered ${a.number}`); }
    case 'startCueNumber': { const c = cueByNumber(a.number); return c ? act({ type: 'startCue', cueId: c.id }) : flash(`Remote: no cue numbered ${a.number}`); }
    case 'pad': return padHost.findPad(a.padId) ? act({ type: 'pad', padId: a.padId, down: !!a.down }) : undefined;
    case 'padTransport':
      if (!['play', 'pause', 'stop', 'loop'].includes(a.op) || !padHost.findPad(a.padId)) return undefined;
      return act({ type: 'padTransport', padId: a.padId, op: a.op });
    case 'playlist': {
      if (!['play', 'pause', 'toggle', 'stop', 'stopNow', 'next', 'previous', 'seek', 'cue'].includes(a.op)) return undefined;
      const t = { type: 'playlist', op: a.op };
      if (a.trackId && plHost.findTrack(a.trackId)) t.trackId = a.trackId;
      if (a.op === 'seek' && Number.isFinite(a.t)) t.t = a.t;
      return act(t);
    }
    case 'playlistVolume':
      if (Number.isFinite(a.db)) plHost.handle({ type: 'settings', patch: { volume: a.db }, live: true });
      return undefined;
    case 'playlistSelect':
      return plHost.handle({ type: 'list:select', listId: a.listId });
    // Studio: scenes, transitions, studio mode (run by the studio window).
    case 'scene': case 'transition': case 'cut': case 'studioMode': case 'transitionType': case 'goLive': case 'record': {
      const st = studio();
      if (!st || !st.remoteAction) return flash('Scene control needs the Cue Stream studio');
      try { st.remoteAction(a); } catch (e) { flash(`Remote: ${e.message}`); }
      return undefined;
    }
    case 'padAt': {
      const pad = padAtFromRemote(a.bank, a.index);
      if (!pad?.file) return undefined;
      if (a.op) return act({ type: 'padTransport', padId: pad.id, op: a.op });
      return act({ type: 'pad', padId: pad.id, down: !!a.down });
    }
    default: return undefined;
  }
}

function remoteStructure() {
  const list = currentList();
  const sp = S.show.soundPad;
  return {
    show: S.path ? M.basename(S.path).replace(/\.cueline$/i, '') : 'Untitled show',
    scenes: studioRemote()?.scenes || null,
    goMode: prefs.goMode,
    listId: S.listId,
    lists: S.show.cueLists.map((l) => ({ id: l.id, name: l.name })),
    cues: M.flattenList(list).map(({ cue, depth }) => ({
      id: cue.id, number: cue.number || '', name: displayName(cue), type: cue.type, depth,
      color: cue.color && cue.color !== 'none' ? cue.color : '', armed: cue.armed !== false,
      duration: cueDuration(cue), notes: cue.notes || '', cont: cue.continueMode,
    })),
    playlists: {
      currentId: S.show.playlists.currentId,
      lists: S.show.playlists.lists.map((l) => ({ id: l.id, name: l.name, tracks: l.tracks.map((t) => ({
        id: t.id, name: t.label || M.basename(t.file).replace(/\.[^.]+$/, ''), duration: plAudio.getDuration({ type: 'audio', file: t.file }),
      })) })),
      loop: S.show.playlists.loop, shuffle: S.show.playlists.shuffle, crossfade: S.show.playlists.crossfade,
    },
    pads: {
      rows: sp.rows, cols: sp.cols,
      banks: sp.banks.map((b) => ({ id: b.id, name: b.name, pads: b.pads.map((p) => ({
        id: p.id, label: p.label || (p.file ? M.basename(p.file).replace(/\.[^.]+$/, '') : ''),
        color: p.color && p.color !== 'none' ? p.color : '', mode: p.mode, has: !!p.file, key: p.key || '',
      })) })),
    },
  };
}

function remoteLive() {
  const running = [];
  for (const run of engine.activeRuns()) {
    if (run.parentRunId != null) continue;
    const cue = cueById(run.cueId);
    const st = engine.status(run.cueId);
    if (!cue || !st) continue;
    running.push({
      id: cue.id, number: cue.number || '', name: displayName(cue), color: cue.color !== 'none' ? cue.color : '',
      phase: st.phase, paused: st.paused, elapsed: st.elapsed, remaining: Number.isFinite(st.remaining) ? st.remaining : null,
      duration: Number.isFinite(st.duration) ? st.duration : null, progress: st.progress, wait: st.preWaitElapsed,
      warn: st.phase === 'action' && !st.postWaitPending ? countdownState(st.remaining) : '',
    });
  }
  const pads = {};
  for (const [id, st] of Object.entries(padHost.status())) {
    pads[id] = { progress: st.progress, remaining: Number.isFinite(st.remaining) ? st.remaining : null, elapsed: st.elapsed, paused: !!st.paused, loading: !!st.loading, loop: st.duration === Infinity };
  }
  const pl = plHost.status();
  return {
    playlist: {
      playing: pl.playing, paused: pl.paused, loading: pl.loading, trackId: pl.trackId, listId: pl.listId, nextId: pl.queued || pl.nextId,
      elapsed: pl.elapsed, remaining: pl.remaining, duration: pl.duration, progress: pl.progress, volume: S.show.playlists.volume,
    },
    playhead: engine.getPlayhead(S.listId), standby: prefs.goMode === 'standby' ? !!S.standby : true,
    running, pads, paused: engine.anyPaused, showMode: S.showMode, warnSecs: prefs.countdownWarn || 0,
    studio: (() => { const s = studioRemote(); if (!s) return null; const { scenes, ...rest } = s; return rest; })(),
  };
}

function studioRemote() {
  try { const st = studio(); return st && st.remoteState ? st.remoteState() : null; } catch { return null; }
}

function remoteTick() {
  if (!RC.clients) return;
  api.remoteState({ structure: remoteStructure(), live: remoteLive() });
}

function onRemoteClients(n) {
  RC.clients = n;
  try { studio()?.remoteClients?.(n); } catch { /* studio not ready */ }
  clearInterval(RC.timer);
  RC.timer = null;
  if (n > 0) { remoteTick(); RC.timer = setInterval(remoteTick, 150); }
}

async function configureRemote() {
  if (!api.remoteConfigure) return;
  RC.info = await api.remoteConfigure({
    enabled: prefs.remoteEnabled, port: prefs.remotePort, pin: prefs.remotePin, scope: prefs.remoteScope,
    osc: prefs.oscEnabled, oscPort: prefs.oscPort,
  });
}

function linkSend(action) {
  if (!prefs.netEnabled || !S.net.enabled) return;
  const role = prefs.netRole;
  if (role === 'backup') return;
  if (role === 'peer' && !PEER_ACTIONS.has(action.type)) return;
  api.netSend({ ...action, role, version: S.info?.version });
}

function onNetAction(a) {
  if (!prefs.netEnabled) return;
  const role = prefs.netRole;
  if (role === 'main') return;
  if (role === 'backup') {
    if (a.role !== 'main' || S.takenOver) return;
    if (a.version !== S.info?.version) return;
  } else {
    if (!prefs.netReceive || a.role !== 'peer' || !PEER_ACTIONS.has(a.type)) return;
  }
  act(a, { remote: true });
}

function applySync(a) {
  if (!S.show.cueLists.some((l) => l.id === a.listId)) return;
  if (S.listId !== a.listId) { S.listId = a.listId; S.sel.clear(); render(); }
  if (a.cueId && find(a.cueId)) engine.setPlayhead(a.listId, a.cueId);
  S.standby = !!a.standby;
  renderStandby();
}

// The main tells backups where its playhead is whenever it changes.
let lastSync = '';
function sendSync() {
  if (!prefs.netEnabled || prefs.netRole !== 'main') return;
  const sync = { type: 'sync', listId: S.listId, cueId: engine.getPlayhead(S.listId), standby: S.standby };
  const key = JSON.stringify(sync);
  if (key === lastSync) return;
  lastSync = key;
  linkSend(sync);
}

function showHash() {
  let h = 2166136261;
  const add = (str) => { for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } };
  for (const c of M.allCues(S.show)) add(`${c.id}|${c.type}|${c.number}|`);
  for (const p of M.allPads(S.show.soundPad)) add(`${p.id}|${M.basename(p.file)}|`);
  for (const t of M.allTracks(S.show.playlists)) add(`${t.id}|`);
  return (h >>> 0).toString(16);
}

let lastStatus = '';
function sendNetStatus() {
  if (!prefs.netEnabled) return;
  const status = {
    role: prefs.netRole,
    show: S.path ? M.basename(S.path) : 'Untitled show',
    hash: showHash(),
    listId: S.listId,
    cueId: engine.getPlayhead(S.listId),
    standby: S.standby,
    live: prefs.netRole !== 'backup' || S.takenOver,
  };
  const key = JSON.stringify(status);
  if (key === lastStatus) return;
  lastStatus = key;
  api.netStatus(status);
}

async function configureLink() {
  S.net = await api.netConfigure({
    enabled: prefs.netEnabled,
    group: prefs.netGroup,
    name: prefs.netName || undefined,
    port: prefs.netPort,
    receive: true,
    peers: prefs.netPeers,
  });
  lastStatus = '';
  sendNetStatus();
  onNetState(S.net);
}

function takeOver(reason = null) {
  S.takenOver = true;
  applyBackupMute();
  sendNetStatus();
  renderLink();
  if (reason) showBanner(reason, 'danger');
  else hideBanner();
}

function followMain() {
  S.takenOver = false;
  applyBackupMute();
  sendNetStatus();
  renderLink();
  const m = mainPeer();
  if (m?.status) applySync({ listId: m.status.listId, cueId: m.status.cueId, standby: m.status.standby });
  hideBanner();
}

function backupSilenced() {
  return prefs.netEnabled && prefs.netRole === 'backup' && prefs.backupMuted && !S.takenOver;
}

function applyBackupMute() {
  const silent = backupSilenced();
  audio.setMasterDb(silent ? -60 : prefs.masterVolume);
  padAudio.setMasterDb(silent ? -60 : (S.show.soundPad?.volume ?? 0));
  plAudio.setMasterDb(silent ? -60 : (S.show.playlists?.volume ?? 0));
}

function onNetState(st) {
  const hadMain = S.mainSeen && !!mainPeer();
  S.net = st;
  const main = mainPeer();
  if (prefs.netEnabled && prefs.netRole === 'backup') {
    if (main && !S.mainSeen) {
      S.mainSeen = true;
      if (!versionOk(main)) showBanner(`The main runs Cue Stream ${main.version}; this is ${S.info?.version}. Install the same version on both to follow it.`, 'warn');
      else if (main.status?.hash && main.status.hash !== showHash()) showBanner('The main has a different show open. Open the same show file on both computers.', 'warn');
      else if (!S.takenOver) { hideBanner(); applySync({ listId: main.status?.listId, cueId: main.status?.cueId, standby: main.status?.standby }); }
    }
    if (hadMain && !main) {
      S.mainSeen = false;
      if (prefs.backupAutoTakeover && !S.takenOver) takeOver('Main computer lost: this backup is now live. Press GO here.');
      else if (!S.takenOver) showBanner('Main computer lost. Click Take over to run the show from here.', 'danger', true);
    }
    if (!main) S.mainSeen = false;
  }
  renderLink();
}

function renderLink() {
  const b = $('link-btn');
  const lbl = $('link-lbl');
  b.classList.remove('on', 'warn', 'danger');
  if (!prefs.netEnabled) { lbl.textContent = 'Link off'; b.title = 'Link this computer with another running Cue Stream (Settings › Network)'; return; }
  if (S.net.error) { lbl.textContent = 'Link error'; b.classList.add('danger'); b.title = S.net.error; return; }
  const peers = S.net.peers || [];
  const role = prefs.netRole;
  if (role === 'backup') {
    const main = mainPeer();
    if (S.takenOver) { lbl.textContent = 'Backup LIVE'; b.classList.add('danger'); b.title = 'This backup has taken over. Click to manage the link.'; return; }
    if (!main) { lbl.textContent = 'Backup: no main'; b.classList.add('warn'); b.title = 'Waiting for the main computer'; return; }
    if (!versionOk(main)) { lbl.textContent = 'Version mismatch'; b.classList.add('warn'); b.title = `Main runs ${main.version}`; return; }
    lbl.textContent = `Following ${main.name}`;
    b.classList.add('on');
    b.title = `Backup following ${main.name} (${main.address})${prefs.backupMuted ? ', muted' : ''}`;
    return;
  }
  if (role === 'main') {
    const backups = peers.filter((p) => p.status?.role === 'backup');
    lbl.textContent = backups.length ? `Main: ${backups.length} backup${backups.length > 1 ? 's' : ''}` : 'Main: no backup';
    b.classList.add(backups.length ? 'on' : 'warn');
    b.title = backups.map((p) => `${p.name} (${p.address})`).join(', ') || 'No backup computer found';
    return;
  }
  lbl.textContent = peers.length ? `Linked: ${peers.length}` : 'Link: alone';
  b.classList.toggle('on', peers.length > 0);
  b.title = peers.map((p) => `${p.name} (${p.address})`).join(', ') || 'No other Cue Stream computers found on the network';
}

function showBanner(text, kind = 'warn', withTakeover = false) {
  const el2 = $('link-banner');
  el2.className = kind;
  el2.replaceChildren(el('span', null, text));
  if (withTakeover) { const t = el('button', null, 'Take over'); t.addEventListener('click', () => takeOver()); el2.append(t); }
  const x = el('button', null, 'Dismiss');
  x.addEventListener('click', hideBanner);
  el2.append(x);
  el2.hidden = false;
}

function hideBanner() { $('link-banner').hidden = true; }

// ---------- video output ----------

async function openVideoOutput() {
  const st = await api.videoOpen({ displayId: prefs.videoDisplayId, windowed: prefs.videoWindowed, background: prefs.videoBackground });
  sendVideoConfig();
  if (st.forcedWindow) flash('Only one display is connected, so the video output opened in a window');
  return st;
}

function sendVideoConfig() {
  api.videoCmd({ type: 'config', background: prefs.videoBackground, sinkId: prefs.outputDeviceId });
}

video.beforePlay = () => {
  if (S.video.open) return;
  // Video cues also play into the studio's "Show video" source; no output window is needed for that.
  if (studio()?.hasShowVideo()) return;
  if (prefs.videoAutoOpen) { S.video.open = true; openVideoOutput(); }
  else flash('The video output is closed. Open it from the Video menu.');
};

function renderVideoChip() {
  const b = $('video-btn');
  b.classList.toggle('on', !!S.video.open);
  $('video-lbl').textContent = S.video.open ? (S.video.windowed ? 'Video window' : 'Video on') : 'Video off';
  b.title = S.video.open ? `Video output on ${S.video.label || 'a display'}. Click to close it.` : 'Open the video output';
}

// ---------- inspector ----------

function focusInspectorName() {
  S.tab = 'basics';
  renderInspector();
  const inp = document.querySelector('#inspector-body [data-key="name"]');
  if (inp) { inp.focus(); inp.select(); }
}

function setProp(cueId, prop, value, { coalesce = false, renderWhat = 'list' } = {}) {
  const cue = cueById(cueId);
  if (!cue || cue[prop] === value) return;
  mutate(`Change ${prop}`, () => { cue[prop] = value; }, { coalesce: coalesce ? `${cueId}:${prop}` : null, render: renderWhat });
}

function field(label, control, { wide = false, hint = null } = {}) {
  const f = el('div', `field${wide ? ' wide' : ''}`);
  const l = el('label', null, label);
  if (control.id) l.htmlFor = control.id;
  f.append(l);
  if (hint) {
    const wrap = el('div');
    wrap.append(control, el('div', 'hint', hint));
    f.append(wrap);
  } else {
    f.append(control);
  }
  return f;
}

let ctlSeq = 0;
function textInput(cue, key, { placeholder = '', onCommit = null } = {}) {
  const inp = el('input', 'inp');
  inp.id = `ctl${++ctlSeq}`;
  inp.dataset.key = key;
  inp.value = cue[key] ?? '';
  inp.placeholder = placeholder;
  inp.disabled = S.showMode;
  inp.addEventListener('change', () => {
    const v = inp.value.trim();
    if (onCommit) onCommit(v, inp); else setProp(cue.id, key, v);
  });
  return inp;
}

function timeInput(cue, key, { emptyText = null, onChange = null, precise = false } = {}) {
  const inp = el('input', 'inp short');
  inp.id = `ctl${++ctlSeq}`;
  inp.dataset.key = key;
  const fmt = precise ? (v) => formatWaveTime(v || 0, 3) : (v) => M.formatTime(v || 0);
  inp.value = cue[key] === 0 && emptyText ? '' : fmt(cue[key]);
  if (emptyText) inp.placeholder = emptyText;
  inp.disabled = S.showMode;
  inp.addEventListener('change', () => {
    const v = M.parseTime(inp.value);
    if (v == null) { flash('Enter a time like 5, 1:30 or 1:30.25'); inp.value = fmt(cue[key]); return; }
    if (onChange) onChange(v); else setProp(cue.id, key, v, { renderWhat: 'all' });
  });
  return inp;
}

function selectInput(options, value, onChange) {
  const s = el('select', 'inp');
  s.id = `ctl${++ctlSeq}`;
  for (const [v, label] of options) {
    const o = el('option', null, label);
    o.value = v;
    s.append(o);
  }
  s.value = value ?? '';
  s.disabled = S.showMode;
  s.addEventListener('change', () => onChange(s.value));
  return s;
}

function checkbox(label, checked, onChange) {
  const l = el('label', 'check');
  const c = el('input');
  c.type = 'checkbox';
  c.checked = !!checked;
  c.disabled = S.showMode;
  c.addEventListener('change', () => onChange(c.checked));
  l.append(c, document.createTextNode(label));
  return l;
}

// Slider + number box that also update a running cue live.
function levelSlider(cue, key, { min, max, step, toText, fromText, live = null, onSet = null }) {
  const row = el('div', 'slider-row');
  const r = el('input');
  r.type = 'range';
  r.min = min; r.max = max; r.step = step;
  r.value = cue[key];
  r.disabled = S.showMode;
  r.id = `ctl${++ctlSeq}`;
  const box = el('input', 'inp');
  box.value = toText(cue[key]);
  box.disabled = S.showMode;
  const apply = (v, coalesce) => {
    v = Math.max(min, Math.min(max, v));
    if (onSet) onSet(v, coalesce); else setProp(cue.id, key, v, { coalesce, renderWhat: 'none' });
    live?.(v);
    box.value = toText(v);
    r.value = v;
  };
  r.addEventListener('input', () => apply(parseFloat(r.value), true));
  r.addEventListener('change', () => { if (!onSet) renderList(); });
  box.addEventListener('change', () => {
    const v = fromText(box.value.trim());
    if (v == null || Number.isNaN(v)) { box.value = toText(cue[key]); return; }
    apply(v, false);
    if (!onSet) renderList();
  });
  row.append(r, box);
  return row;
}

const DB_TEXT = {
  min: -60, max: 12, step: 0.5,
  toText: (v) => (v <= M.SILENCE_DB ? '-∞' : (Math.round(v * 10) / 10).toFixed(1)),
  fromText: (t) => (/^-?∞|^-?inf/i.test(t) ? M.SILENCE_DB : parseFloat(t)),
};
const dbSlider = (cue, key, live) => levelSlider(cue, key, { ...DB_TEXT, live });
// The cue's saved level: slider, typed dB, and quick steps.
function levelControl(cue) {
  const wrap = el('div', 'level-ctl');
  wrap.dataset.cue = cue.id;
  const slider = levelSlider(cue, 'volume', {
    ...DB_TEXT,
    // While dragging only the level changes; the list redraws when the slider is let go.
    onSet: (v, coalesce) => { setCueLevel(cue.id, v, { coalesce: `level:${cue.id}`, render: 'none' }); paintLevelCell(cue.id); void coalesce; },
  });
  slider.querySelectorAll('input').forEach((i) => { i.disabled = false; });
  const steps = el('div', 'level-steps');
  for (const [label, d] of [['−3', -3], ['−1', -1], ['+1', 1], ['+3', 3]]) {
    const b = el('button', 'btn', label);
    b.title = `${d > 0 ? 'Up' : 'Down'} ${Math.abs(d)} dB`;
    b.addEventListener('click', () => {
      const c = cueById(cue.id);
      const from = c.volume <= M.SILENCE_DB && d > 0 ? -40 - d : c.volume;
      setCueLevel(cue.id, from + d, { coalesce: `level:${cue.id}`, render: 'none' });
      syncLevelControls(cue.id);
      paintLevelCell(cue.id);
    });
    steps.append(b);
  }
  const zero = el('button', 'btn', '0 dB');
  zero.title = 'Reset to 0 dB';
  zero.addEventListener('click', () => { setCueLevel(cue.id, 0, { render: 'none' }); syncLevelControls(cue.id); paintLevelCell(cue.id); });
  steps.append(zero);
  // This cue's own meter: what it is putting out right now, with the saved level marked.
  const meter = el('div', 'cue-meter');
  meter.dataset.cue = cue.id;
  meter.innerHTML = '<div class="cm-track"><div class="cm-fill"></div><div class="cm-peak"></div><div class="cm-scale"></div></div><span class="cm-read">Not playing</span>';
  const scale = meter.querySelector('.cm-scale');
  for (const db of [-48, -36, -24, -12, -6, 0]) {
    const t = el('span', null, String(db));
    t.style.left = `${meterPos(db) * 100}%`;
    scale.append(t);
  }
  wrap.append(slider, meter, steps);
  return wrap;
}

// Meter scale: -60 dBFS at the left, +6 at the right.
const meterPos = (db) => Math.max(0, Math.min(1, (db + 60) / 66));
const cueMeterPeaks = new Map(); // cueId -> { db, at }

function updateCueMeters() {
  for (const m of document.querySelectorAll('#inspector-body .cue-meter')) {
    const id = m.dataset.cue;
    const run = engine.runs.get(id);
    const fill = m.querySelector('.cm-fill');
    const peak = m.querySelector('.cm-peak');
    const read = m.querySelector('.cm-read');
    const db = run?.handle?.peakDb ? run.handle.peakDb() : null;
    if (db == null) {
      fill.style.clipPath = 'inset(0 100% 0 0)';
      peak.style.opacity = 0;
      read.textContent = run ? (run.type === 'video' ? 'Video sound: no meter' : 'Starting…') : 'Not playing';
      m.classList.add('idle');
      continue;
    }
    m.classList.remove('idle');
    const now = performance.now();
    const held = cueMeterPeaks.get(id);
    const hold = !held || db > held.db || now - held.at > 1500 ? { db, at: now } : held;
    cueMeterPeaks.set(id, hold);
    fill.style.clipPath = `inset(0 ${100 - meterPos(db) * 100}% 0 0)`;
    peak.style.left = `calc(${meterPos(hold.db) * 100}% - 1px)`;
    peak.style.opacity = hold.db > -60 ? 1 : 0;
    m.classList.toggle('clip', hold.db > -0.5);
    read.textContent = hold.db > -60 ? `Peak ${hold.db.toFixed(1)} dBFS` : 'Silent';
  }
}

const opacitySlider = (cue, key, live) => levelSlider(cue, key, {
  min: 0, max: 1, step: 0.01, live,
  toText: (v) => `${Math.round(v * 100)}%`,
  fromText: (t) => parseFloat(t) / 100,
});

function targetSelect(cue) {
  const def = M.CUE_TYPES[cue.type];
  const opts = [['', 'Choose a target…']];
  for (const list of S.show.cueLists) {
    for (const { cue: c, depth } of M.flattenList(list, { includeCollapsed: true })) {
      if (c.id === cue.id) continue;
      if (def.targetTypes && !def.targetTypes.includes(c.type)) continue;
      if (cue.type === 'goto' && list.id !== find(cue.id)?.list.id) continue;
      const prefix = S.show.cueLists.length > 1 ? `${list.name}: ` : '';
      opts.push([c.id, `${prefix}${'  '.repeat(depth)}${cueLabel(c)}`]);
    }
  }
  return selectInput(opts, cue.target || '', (v) => {
    mutate('Change target', () => {
      const c = cueById(cue.id);
      c.target = v || null;
      if (c.type === 'fade') fitFadeToTarget(c, cueById(c.target));
    });
  });
}

function renderInspector() {
  const tabs = $('inspector-tabs');
  const body = $('inspector-body');
  if ($('app').classList.contains('no-inspector')) return;
  wave?.view.destroy();
  wave = null;
  tabs.replaceChildren();
  body.replaceChildren();
  const cues = selectedInOrder();
  if (!cues.length) {
    body.append(el('div', 'insp-empty', 'Select a cue to see its settings.'));
    return;
  }
  if (cues.length > 1) { renderMultiInspector(cues, tabs, body); return; }
  const cue = cues[0];
  const typeTab = { audio: 'Audio', video: 'Video', image: 'Image', fade: 'Fade', group: 'Group', broadcast: 'Broadcast' }[cue.type];
  const avail = ['basics', ...(typeTab ? ['type'] : []), ...(cue.type === 'audio' ? ['fx'] : [])];
  if (!avail.includes(S.tab)) S.tab = 'basics';
  for (const t of avail) {
    const b = el('button', 'itab', t === 'basics' ? 'Basics' : t === 'fx' ? `EQ & dynamics${cue.fx?.enabled ? ' •' : ''}` : typeTab);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(S.tab === t));
    b.addEventListener('click', () => { S.tab = t; renderInspector(); });
    tabs.append(b);
  }
  tabs.append(el('span', 'itab-title', `${M.CUE_TYPES[cue.type].label} cue${cue.number ? ` ${cue.number}` : ''}`));
  if (S.tab === 'fx' && cue.type === 'audio') {
    renderFxEditor(body, cue.fx, {
      disabled: S.showMode,
      onChange: (fx, live) => {
        setProp(cue.id, 'fx', fx, { coalesce: live, renderWhat: 'none' });
        engine.runs.get(cue.id)?.handle?.setFx?.(fx);
        if (!live) { const t = $('inspector-tabs').querySelector('.itab:nth-child(3)'); if (t) t.textContent = `EQ & dynamics${fx.enabled ? ' •' : ''}`; }
      },
    });
    return;
  }
  if (S.tab === 'type') {
    if (cue.type === 'audio') { renderAudioTab(cue, body); return; }
    if (cue.type === 'video' || cue.type === 'image') { renderVisualTab(cue, body); return; }
    if (cue.type === 'fade') { renderFadeTab(cue, body); return; }
    if (cue.type === 'group') { renderGroupTab(cue, body); return; }
    if (cue.type === 'broadcast') { renderBroadcastTab(cue, body); return; }
  }
  renderBasicsTab(cue, body);
}

function renderBasicsTab(cue, body) {
  const form = el('div', 'form');
  form.append(field('Number', textInput(cue, 'number', {
    onCommit: (v, inp) => {
      if (v === cue.number) return;
      if (v && M.existingNumbers(S.show).has(v)) { flash(`Cue number ${v} is already used`); inp.value = cue.number; return; }
      setProp(cue.id, 'number', v, { renderWhat: 'all' });
    },
  })));
  form.append(field('Name', textInput(cue, 'name', { placeholder: M.defaultCueName(cue, S.show) })));
  if (M.CUE_TYPES[cue.type].needsTarget) form.append(field('Target', targetSelect(cue)));
  if (hasLevel(cue)) form.append(field('Level', levelControl(cue), { wide: true, hint: 'Saved with the cue. Changes are heard straight away if the cue is playing, on whatever output it uses.' }));
  if (cue.type === 'wait') form.append(field('Duration', timeInput(cue, 'duration')));
  if (cue.type === 'stop') form.append(field('Fade out', timeInput(cue, 'fadeTime'), { hint: 'Fade the target out over this time before stopping.' }));
  form.append(field('Pre-wait', timeInput(cue, 'preWait')));
  form.append(field('Post-wait', timeInput(cue, 'postWait'), { hint: cue.continueMode === 'auto-continue' ? 'The next cue starts this long after this one starts.' : 'Used with auto-continue.' }));
  form.append(field('Continue', selectInput([
    ['none', 'Do not continue'],
    ['auto-continue', 'Auto-continue (after post-wait)'],
    ['auto-follow', 'Auto-follow (when this cue ends)'],
  ], cue.continueMode, (v) => setProp(cue.id, 'continueMode', v, { renderWhat: 'all' }))));
  form.append(field('Armed', checkbox('Cue plays when triggered', cue.armed, (v) => setProp(cue.id, 'armed', v, { renderWhat: 'list' }))));
  form.append(field('Trigger key', hotkeyControl(cue), { hint: 'Press this key during the show to fire this cue directly.' }));
  const sw = el('div', 'swatches');
  for (const c of M.CUE_COLORS) {
    const b = el('button', `swatch${c === 'none' ? ' none' : ''}`);
    if (c !== 'none') b.style.background = `var(--q-${c})`;
    if (c !== 'none') b.style.setProperty('--qc', `var(--q-${c})`);
    b.title = c === 'none' ? 'No colour' : c[0].toUpperCase() + c.slice(1);
    b.setAttribute('aria-label', b.title);
    b.setAttribute('aria-pressed', String((cue.color || 'none') === c));
    b.disabled = S.showMode;
    b.addEventListener('click', () => setProp(cue.id, 'color', c, { renderWhat: 'all' }));
    sw.append(b);
  }
  form.append(field('Colour', sw));
  const notes = el('textarea', 'inp');
  notes.id = `ctl${++ctlSeq}`;
  notes.value = cue.notes || '';
  notes.placeholder = 'Shown on the desk when this cue is next.';
  notes.disabled = S.showMode;
  notes.addEventListener('change', () => setProp(cue.id, 'notes', notes.value, { renderWhat: 'list' }));
  notes.addEventListener('input', () => { if (engine.getPlayhead(S.listId) === cue.id) $('standby-notes').textContent = notes.value; });
  form.append(field('Notes', notes, { wide: true }));
  body.append(form);
}

function hotkeyControl(cue) {
  const row = el('div', 'row');
  const b = el('button', 'btn', cue.hotkey || 'Set key…');
  b.disabled = S.showMode;
  const clear = el('button', 'btn', 'Clear');
  clear.disabled = S.showMode || !cue.hotkey;
  b.addEventListener('click', () => {
    b.textContent = 'Press a key…';
    b.classList.add('capture');
    S.capturing = (e) => {
      if (e.key === 'Escape') { S.capturing = null; renderInspector(); return; }
      const combo = comboFromEvent(e);
      if (!combo) { flash('Use a letter, number, F-key or punctuation key, optionally with Shift or Alt'); return; }
      const owner = keyOwner(combo, null, cue.id);
      if (owner?.kind === 'shortcut') { flash(`${prettyKey(combo)} is the shortcut for ${owner.label.toLowerCase()}. Change it in Settings › Keyboard first.`); return; }
      S.capturing = null;
      if (owner) flash(`${combo} was assigned to ${owner.kind === 'cue' ? 'cue' : 'pad'} ${owner.label}; it now fires this cue`);
      mutate('Set trigger key', () => {
        if (owner?.kind === 'cue') cueById(owner.id).hotkey = '';
        if (owner?.kind === 'pad') { const pd = padHost.findPad(owner.id); if (pd) pd.key = ''; }
        cueById(cue.id).hotkey = combo;
      });
      padHost.sendState();
    };
  });
  clear.addEventListener('click', () => setProp(cue.id, 'hotkey', '', { renderWhat: 'all' }));
  row.append(b, clear);
  return row;
}

function fileRow(cue) {
  const row = el('div', 'row');
  const fp = el('span', 'filepath');
  fp.append(el('bdi', null, cue.file || 'No file chosen'));
  fp.classList.toggle('missing', !!media.fileError(cue) || !cue.file);
  fp.title = cue.file;
  const choose = el('button', 'btn', cue.file ? 'Replace…' : 'Choose…');
  choose.disabled = S.showMode;
  choose.addEventListener('click', async () => {
    const [p] = await api.openMediaDialog({ multiple: false, kind: cue.type });
    if (!p) return;
    mutate(`Replace ${cue.type} file`, () => {
      const c = cueById(cue.id);
      c.file = p;
      if ('startTime' in c) { c.startTime = 0; c.endTime = 0; }
    });
    const c = cueById(cue.id);
    media.forget(c);
    loadMedia(c);
  });
  row.append(fp, choose);
  return row;
}

function fileInfo(cue) {
  const info = el('div', 'hint');
  const err = media.fileError(cue);
  const state = media.fileState(cue);
  if (err) { info.textContent = err; info.className = 'err'; return info; }
  if (state === 'loading') { info.textContent = 'Loading…'; return info; }
  const e = media.entry(cue);
  if (state !== 'ready' || !e) return null;
  if (cue.type === 'audio') {
    const n = e.info?.channels;
    const ch = !n ? '' : n === 1 ? ', mono' : n === 2 ? ', stereo' : `, ${n} channels`;
    const rate = e.info?.sampleRate ? `, ${e.info.sampleRate / 1000} kHz` : '';
    info.textContent = `${M.formatTime(media.getDuration(cue))} long${ch}${rate}${e.stream ? ', streamed from disk' : ''}`;
  } else if (cue.type === 'video') {
    info.textContent = `${M.formatTime(e.duration)} long, ${e.width}×${e.height}`;
  } else {
    info.textContent = `${e.width}×${e.height} image`;
  }
  return info;
}

function previewButton(cue) {
  const pb = el('div', 'row');
  const prev = el('button', 'btn go', engine.status(cue.id) ? 'Stop preview' : 'Preview');
  prev.addEventListener('click', async () => { await preview(); setTimeout(renderInspector, 30); });
  pb.append(prev, el('span', 'hint', 'Plays this cue without moving the playhead.'));
  return pb;
}

function loopsControl(cue) {
  const row = el('div', 'row');
  const loops = el('input', 'inp short');
  loops.type = 'number';
  loops.min = 1;
  loops.step = 1;
  loops.value = cue.loops === 0 ? '' : cue.loops;
  loops.disabled = S.showMode || cue.loops === 0;
  loops.addEventListener('change', () => setProp(cue.id, 'loops', Math.max(1, Math.round(parseFloat(loops.value) || 1)), { renderWhat: 'list' }));
  row.append(loops, checkbox('Loop forever', cue.loops === 0, (v) => setProp(cue.id, 'loops', v ? 0 : 1, { renderWhat: 'all' })));
  return row;
}

const FADE_SHAPES = [['scurve', 'S-curve'], ['linear', 'Linear'], ['fast-start', 'Fast start'], ['slow-start', 'Slow start']];

function renderAudioTab(cue, body) {
  const form = el('div', 'form');
  form.append(field('File', fileRow(cue), { wide: true }));
  const info = fileInfo(cue);
  if (info) form.append(field('', info, { wide: true }));
  const dur = media.getDuration(cue);
  if (dur == null) {
    const wave = el('div', 'wave-wrap');
    wave.append(el('div', 'wave-msg', cue.file ? (media.fileError(cue) ? 'Waveform unavailable' : 'Loading waveform…') : 'Choose a file to see its waveform'));
    form.append(wave);
  } else {
    form.append(waveEditor(cue, dur));
  }
  form.append(field('Start', timeInput(cue, 'startTime', { precise: true, onChange: (v) => setTrim(cue, 'startTime', v) })));
  form.append(field('End', timeInput(cue, 'endTime', { precise: true, emptyText: 'End of file', onChange: (v) => setTrim(cue, 'endTime', v) })));
  form.append(field('Fade in', timeInput(cue, 'fadeIn', { emptyText: 'No fade', onChange: (v) => setProp(cue.id, 'fadeIn', Math.max(0, v), { renderWhat: 'all' }) }),
    { hint: 'Rises from silence to the cue’s volume when it starts. You can also drag the white dot on the waveform.' }));
  const shape = el('div', 'row');
  shape.append(selectInput(FADE_SHAPES, cue.fadeInCurve || 'scurve', (v) => setProp(cue.id, 'fadeInCurve', v, { renderWhat: 'all' })), curvePreview(cue.fadeInCurve || 'scurve', { rising: true }));
  form.append(field('Fade shape', shape, { hint: 'S-curve is smooth at both ends. Fast start comes up quickly then eases in; slow start creeps in then rises quickly.' }));
  form.append(field('Fade out', timeInput(cue, 'fadeOut', { emptyText: 'No fade', onChange: (v) => setProp(cue.id, 'fadeOut', Math.max(0, v), { renderWhat: 'all' }) }),
    { hint: 'Falls to silence over the end of the cue, finishing at the End point (or the end of the last loop). Drag the white dot by the end marker to set it.' }));
  const shapeOut = el('div', 'row');
  shapeOut.append(selectInput(FADE_SHAPES, cue.fadeOutCurve || 'scurve', (v) => setProp(cue.id, 'fadeOutCurve', v, { renderWhat: 'all' })), curvePreview(cue.fadeOutCurve || 'scurve', { falling: true }));
  form.append(field('Fade-out shape', shapeOut));
  form.append(field('Plays', loopsControl(cue)));
  form.append(field('Level', levelControl(cue), { wide: true, hint: 'Saved with the cue. Changes are heard straight away if the cue is playing, on whatever output it uses.' }));
  form.append(field('Output', selectInput(M.outputOptions(audio.maxChannels, prefs.outputChannelStart, 'Cue list'), cue.output || '', (v) => {
    setProp(cue.id, 'output', v, { renderWhat: 'none' });
  }), { hint: 'Send this cue to its own channels, such as a Dante output pair or a single speaker feed. Applies the next time the cue plays.' }));
  const pan = el('div', 'slider-row');
  const pr = el('input');
  pr.type = 'range'; pr.min = -1; pr.max = 1; pr.step = 0.01; pr.value = cue.pan;
  pr.disabled = S.showMode;
  const pv = el('span', 'hint');
  const panText = (v) => (Math.abs(v) < 0.01 ? 'Centre' : `${Math.round(Math.abs(v) * 100)}% ${v < 0 ? 'L' : 'R'}`);
  pv.textContent = panText(cue.pan);
  pv.style.width = '70px';
  pr.addEventListener('input', () => {
    const v = parseFloat(pr.value);
    setProp(cue.id, 'pan', v, { coalesce: true, renderWhat: 'none' });
    pv.textContent = panText(v);
    engine.runs.get(cue.id)?.handle?.setPan?.(v);
  });
  pr.addEventListener('dblclick', () => { pr.value = 0; pr.dispatchEvent(new Event('input')); });
  pan.append(pr, pv);
  form.append(field('Pan', pan));
  form.append(field('', previewButton(cue)));
  body.append(form);
}

function renderVisualTab(cue, body) {
  const form = el('div', 'form');
  form.append(field('File', fileRow(cue), { wide: true }));
  const info = fileInfo(cue);
  const thumb = media.entry(cue)?.thumb;
  if (info || thumb) {
    const row = el('div', 'row');
    if (thumb) { const img = el('img', 'thumb'); img.src = thumb; img.alt = ''; row.append(img); }
    if (info) row.append(info);
    form.append(field('', row, { wide: true }));
  }
  if (cue.type === 'video') {
    form.append(field('Start', timeInput(cue, 'startTime', { precise: true, onChange: (v) => setTrim(cue, 'startTime', v) })));
    form.append(field('End', timeInput(cue, 'endTime', { precise: true, emptyText: 'End of file', onChange: (v) => setTrim(cue, 'endTime', v) })));
    form.append(field('Plays', loopsControl(cue), { hint: 'At the end the last frame holds until the cue stops.' }));
  } else {
    form.append(field('Hold for', timeInput(cue, 'duration', { emptyText: 'Until stopped' }), { hint: 'Leave empty to show the image until a Stop or Fade cue ends it.' }));
  }
  form.append(field('Opacity', opacitySlider(cue, 'opacity', (v) => engine.setLiveLevel(cue.id, 'opacity', v))));
  form.append(field('Fade in', timeInput(cue, 'fadeIn')));
  form.append(field('Fade out', timeInput(cue, 'fadeOut'), { hint: 'Used whenever the cue stops or ends.' }));
  form.append(field('Fit', selectInput([
    ['contain', 'Fit inside the screen'], ['cover', 'Fill the screen (crop)'], ['fill', 'Stretch to the screen'], ['none', 'Actual size'],
  ], cue.fit, (v) => setProp(cue.id, 'fit', v, { renderWhat: 'none' }))));
  const layer = el('input', 'inp short');
  layer.type = 'number'; layer.min = 1; layer.max = 99; layer.value = cue.layer || 1;
  layer.disabled = S.showMode;
  layer.addEventListener('change', () => setProp(cue.id, 'layer', Math.max(1, Math.min(99, Math.round(+layer.value || 1))), { renderWhat: 'none' }));
  form.append(field('Layer', layer, { hint: 'Higher layers show on top. On the same layer, the newest cue is on top.' }));
  if (cue.type === 'video') {
    form.append(field('Level', levelControl(cue), { wide: true, hint: 'Saved with the cue.' }));
    form.append(field('Sound', checkbox('Mute this video', cue.mute, (v) => setProp(cue.id, 'mute', v, { renderWhat: 'none' }))));
  }
  form.append(field('', previewButton(cue)));
  body.append(form);
}

function setTrim(cue, key, v) {
  const d = media.getDuration(cue);
  if (d != null) v = Math.min(v, d);
  if (key === 'startTime' && cue.endTime > 0 && v >= cue.endTime) return flash('Start must be before the end');
  if (key === 'endTime' && v > 0 && v <= cue.startTime) return flash('End must be after the start');
  setProp(cue.id, key, v, { renderWhat: 'all' });
}

// ---------- zoomable waveform (audio cues) ----------

let wave = null; // { view, cueId }
const waveMemos = new Map(); // remembers zoom per cue and file between inspector redraws

function waveEditor(cue, duration) {
  const key = `${cue.id}|${cue.file}`;
  if (!waveMemos.has(key)) waveMemos.set(key, {});
  const memo = waveMemos.get(key);
  const view = new WaveView({
    duration,
    start: cue.startTime,
    end: cue.endTime,
    fade: true,
    fadeIn: cue.fadeIn,
    fadeCurve: cue.fadeInCurve,
    fadeOutHandle: true,
    fadeOut: cue.fadeOut,
    fadeOutCurve: cue.fadeOutCurve,
    readOnly: S.showMode,
    memo,
    requestPeaks: (t0, t1, buckets) => audio.peaksRange(cueById(cue.id) || cue, t0, t1, buckets),
    onMarker: (k, v, final) => {
      setProp(cue.id, k, v, { coalesce: true, renderWhat: 'none' });
      const inp = document.querySelector(`#inspector-body [data-key="${k}"]`);
      if (inp && document.activeElement !== inp) {
        if (k === 'fadeIn' || k === 'fadeOut') inp.value = M.formatTime(v);
        else inp.value = k === 'endTime' && v === 0 ? '' : formatWaveTime(v, 3);
      }
      if (final) { renderList(); renderStandby(); }
    },
  });
  wave = { view, cueId: cue.id };
  view.el.classList.add('wide');
  return view.el;
}

function updateInspectorPlayhead() {
  if (!wave || !wave.view.el.isConnected) return;
  const cue = cueById(wave.cueId);
  if (!cue) return;
  const st = engine.status(cue.id);
  if (!st || st.phase !== 'action' || st.postWaitPending) { wave.view.setPlayhead(null); return; }
  const d = media.getDuration(cue);
  if (d == null) return;
  const seg = mediaSegment(cue, d);
  wave.view.setPlayhead(seg.start + (seg.length > 0 ? st.elapsed % seg.length : 0));
}

function renderFadeTab(cue, body) {
  const form = el('div', 'form');
  form.append(field('Target', targetSelect(cue), { hint: 'An audio, video or image cue, or a group to fade everything inside it.' }));
  form.append(field('Duration', timeInput(cue, 'duration')));
  const volRow = el('div', 'row');
  const vol = dbSlider(cue, 'volume');
  vol.style.flex = '1';
  volRow.append(checkbox('', cue.fadeVolume !== false, (v) => setProp(cue.id, 'fadeVolume', v, { renderWhat: 'all' })), vol);
  form.append(field('Volume to', volRow, { hint: 'Untick to leave the volume alone.' }));
  const opRow = el('div', 'row');
  const op = opacitySlider(cue, 'opacity');
  op.style.flex = '1';
  opRow.append(checkbox('', !!cue.fadeOpacity, (v) => setProp(cue.id, 'fadeOpacity', v, { renderWhat: 'all' })), op);
  form.append(field('Opacity to', opRow, { hint: 'For video and image cues.' }));
  const cr = el('div', 'row');
  cr.append(selectInput([
    ['scurve', 'S-curve'], ['linear', 'Linear'], ['fast-start', 'Fast start'], ['slow-start', 'Slow start'],
  ], cue.curve, (v) => setProp(cue.id, 'curve', v, { renderWhat: 'all' })), curvePreview(cue.curve));
  form.append(field('Curve', cr));
  form.append(field('When done', checkbox('Stop the target', cue.stopTargetWhenDone, (v) => setProp(cue.id, 'stopTargetWhenDone', v, { renderWhat: 'all' }))));
  body.append(form);
}

// Small picture of a fade shape. A fade-in shows the gain rising, as on the waveform.
function curvePreview(curve, { rising = false, falling = false } = {}) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 96 26');
  svg.classList.add('curve-preview');
  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('x', 0.5); rect.setAttribute('y', 0.5); rect.setAttribute('width', 95); rect.setAttribute('height', 25); rect.setAttribute('rx', 5);
  const path = document.createElementNS(ns, 'path');
  let d = '';
  for (let i = 0; i <= 40; i++) {
    const t = i / 40;
    const y = rising ? 22 - fadeInGain(curve, t) * 18 : falling ? 22 - fadeOutGain(curve, t) * 18 : 4 + M.curveProgress(curve, t) * 18;
    d += `${i ? 'L' : 'M'}${5 + t * 86},${y.toFixed(1)}`;
  }
  path.setAttribute('d', d);
  svg.append(rect, path);
  return svg;
}

function renderBroadcastTab(cue, body) {
  const form = el('div', 'form');
  const st = studio();
  const set = (k, v) => setProp(cue.id, k, v, { renderWhat: 'all' });
  form.append(field('Action', selectInput(M.BROADCAST_ACTIONS, cue.action, (v) => set('action', v)), { wide: true }));
  if (cue.action === 'scene') {
    const names = st ? st.scenes() : [];
    const opts = names.map((n) => [n, n]);
    if (cue.scene && !names.includes(cue.scene)) opts.unshift([cue.scene, `${cue.scene} (not found)`]);
    if (!cue.scene) opts.unshift(['', 'Choose a scene…']);
    form.append(field('Scene', selectInput(opts, cue.scene || '', (v) => set('scene', v)), { wide: true, hint: 'Scenes come from the Studio tab.' }));
  } else {
    form.append(field('Canvas', selectInput(M.BROADCAST_CANVASES, cue.canvas || 'both', (v) => set('canvas', v)), { wide: true,
      hint: cue.action === 'golive' ? 'Goes live on every enabled destination for that canvas.' : null }));
  }
  if (cue.action === 'show' || cue.action === 'hide') {
    const names = st ? st.sources() : [];
    const opts = names.map((n) => [n, n]);
    if (cue.source && !names.includes(cue.source)) opts.unshift([cue.source, `${cue.source} (not found)`]);
    if (!cue.source) opts.unshift(['', 'Choose a source…']);
    form.append(field('Source', selectInput(opts, cue.source || '', (v) => set('source', v)), { wide: true, hint: 'Changes the source in every scene that uses it.' }));
  }
  if (!st) form.append(el('div', 'err', 'The studio is not available, so this cue does nothing here.'));
  body.append(form);
}

function renderGroupTab(cue, body) {
  const form = el('div', 'form');
  form.append(field('When fired', selectInput([
    ['parallel', 'Start all child cues at once'],
    ['sequence', 'Start the first child, then follow each child’s continue setting'],
  ], cue.mode, (v) => setProp(cue.id, 'mode', v, { renderWhat: 'all' })), { wide: true, hint: `${cue.children.length} cue${cue.children.length === 1 ? '' : 's'} inside. The group ends when every cue inside it has finished.` }));
  body.append(form);
}

function renderMultiInspector(cues, tabs, body) {
  const b = el('button', 'itab', 'Basics');
  b.setAttribute('aria-selected', 'true');
  tabs.append(b, el('span', 'itab-title', `${cues.length} cues selected`));
  const form = el('div', 'form');
  const same = (k) => (cues.every((c) => c[k] === cues[0][k]) ? cues[0][k] : '');
  const bulk = (label, k, v, coalesce = null) => mutate(label, () => { for (const c of cues) if (k in c) c[k] = v; }, { coalesce, render: coalesce ? 'none' : 'all' });
  form.append(field('Continue', selectInput([
    ['', 'Mixed'], ['none', 'Do not continue'], ['auto-continue', 'Auto-continue'], ['auto-follow', 'Auto-follow'],
  ], same('continueMode'), (v) => v && bulk('Change continue mode', 'continueMode', v))));
  form.append(field('Armed', selectInput([['', 'Mixed'], ['yes', 'Armed'], ['no', 'Disarmed']],
    cues.every((c) => c.armed) ? 'yes' : cues.every((c) => !c.armed) ? 'no' : '', (v) => v && bulk('Change armed', 'armed', v === 'yes'))));
  const timeBulk = (label, key) => {
    const inp = el('input', 'inp short');
    inp.placeholder = 'Mixed';
    const v0 = same(key);
    if (v0 !== '') inp.value = M.formatTime(v0);
    inp.disabled = S.showMode;
    inp.addEventListener('change', () => { const v = M.parseTime(inp.value); if (v != null) bulk(`Change ${label.toLowerCase()}`, key, v); });
    return field(label, inp);
  };
  form.append(timeBulk('Pre-wait', 'preWait'));
  form.append(timeBulk('Post-wait', 'postWait'));
  if (cues.every((c) => c.type === 'audio' || c.type === 'video')) {
    const v0 = same('volume');
    const proxy = { volume: v0 === '' ? 0 : v0 };
    form.append(field('Volume', levelSlider(proxy, 'volume', {
      ...DB_TEXT,
      onSet: (v, coalesce) => bulk('Change volume', 'volume', v, coalesce ? 'bulk-volume' : null),
      live: (v) => { for (const c of cues) engine.setLiveLevel(c.id, 'volume', v); },
    })));
  }
  const sw = el('div', 'swatches');
  for (const c of M.CUE_COLORS) {
    const s = el('button', `swatch${c === 'none' ? ' none' : ''}`);
    if (c !== 'none') { s.style.background = `var(--q-${c})`; s.style.setProperty('--qc', `var(--q-${c})`); }
    s.title = c === 'none' ? 'No colour' : c[0].toUpperCase() + c.slice(1);
    s.setAttribute('aria-label', s.title);
    s.setAttribute('aria-pressed', String(cues.every((q) => (q.color || 'none') === c)));
    s.disabled = S.showMode;
    s.addEventListener('click', () => bulk('Change colour', 'color', c));
    sw.append(s);
  }
  form.append(field('Colour', sw));
  const row = el('div', 'row');
  const g = el('button', 'btn', 'Group these cues');
  g.disabled = S.showMode;
  g.addEventListener('click', groupSelection);
  const rn = el('button', 'btn', 'Renumber…');
  rn.disabled = S.showMode;
  rn.addEventListener('click', renumberSelection);
  row.append(g, rn);
  form.append(field('', row));
  body.append(form);
}

// ---------- modals ----------

function openModal(build, { wide = false } = {}) {
  return new Promise((resolve) => {
    const dlg = $('modal');
    dlg.replaceChildren();
    dlg.classList.toggle('wide', wide);
    let settled = false;
    const close = (v) => {
      if (settled) return;
      settled = true;
      dlg.close();
      resolve(v);
    };
    build(dlg, close);
    dlg.addEventListener('cancel', () => close(null), { once: true });
    dlg.showModal();
  });
}

function formModal(title, fields, okLabel) {
  return openModal((dlg, close) => {
    const form = el('form');
    const body = el('div', 'modal-body');
    body.append(el('h2', null, title));
    const inputs = {};
    for (const f of fields) {
      const inp = el('input', 'inp');
      inp.value = f.value ?? '';
      inp.id = `m-${f.key}`;
      inputs[f.key] = inp;
      body.append(field(f.label, inp));
    }
    const actions = el('div', 'modal-actions');
    const cancel = el('button', 'btn', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => close(null));
    const ok = el('button', 'btn primary', okLabel);
    ok.type = 'submit';
    actions.append(cancel, ok);
    form.append(body, actions);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const out = {};
      for (const k of Object.keys(inputs)) out[k] = inputs[k].value;
      close(out);
    });
    form.addEventListener('keydown', (e) => e.stopPropagation());
    dlg.append(form);
    setTimeout(() => { const first = Object.values(inputs)[0]; first?.focus(); first?.select(); }, 0);
  });
}

function shortcutRows() {
  const km = keymap();
  const rows = KEY_ACTIONS.filter(([k]) => km[k].length).map(([k, label]) => [label, km[k].map(prettyKey).join(' or ')]);
  return [...rows, ...SHORTCUTS];
}

const SHORTCUTS = [
  ['Pause / resume all (menu)', `${MOD}P / ${MOD}R`], ['Extend selection', 'Shift+↑ ↓'], ['Preview selected cue', `${MOD}Shift+P`],
  ['Import media', `${MOD}I`], ['New audio / video / image', `${MOD}1 / 2 / 3`], ['New fade / wait / group', `${MOD}4 / 5 / 6`],
  ['New start / stop / memo', `${MOD}7 / 8 / 9`], ['Fade out selected cue', `${MOD}Shift+F`], ['Group selected cues', `${MOD}G`],
  ['Find cue', `${MOD}F`], ['Delete cue', isMac ? '⌫' : 'Delete'], ['Duplicate', `${MOD}D`],
  ['Undo / redo', `${MOD}Z / ${isMac ? '⌘⇧Z' : 'Ctrl+Y'}`], ['Rename cue', 'Enter'], ['Edit a cell', 'Double-click, Tab to move'],
  ['Show mode (lock editing)', `${MOD}L`], ['Sound pad window', `${MOD}B`], ['Open video output', `${MOD}Shift+O`],
  ['Settings', `${MOD},`], ['Save', `${MOD}S`],
];

function showShortcuts() {
  openModal((dlg, close) => {
    const body = el('div', 'modal-body');
    body.append(el('h2', null, 'Keyboard shortcuts'));
    const grid = el('div', 'shortcuts');
    for (const [a, k] of shortcutRows()) grid.append(el('span', null, a), el('kbd', null, k));
    body.append(grid, el('p', null, 'Any cue can also have its own trigger key, set in its Basics tab.'));
    const actions = el('div', 'modal-actions');
    const done = el('button', 'btn primary', 'Done');
    done.addEventListener('click', () => close(true));
    actions.append(done);
    dlg.append(body, actions);
  });
}

async function showAbout() {
  const i = S.info || {};
  await api.message({ message: 'Cue Stream', detail: `Version ${i.version}\nCue-based show control for theatre and live events.\nElectron ${i.electron}, Chromium ${i.chrome}`, buttons: ['OK'] });
}

function settingsContext() {
  return {
    api, audio, padAudio, plAudio, midi, openModal, flash, info: S.info, shortcuts: SHORTCUTS, el,
    triggerOwner: (name) => { const o = keyOwner(name); return o && o.kind !== 'shortcut' ? o : null; },
    netState: () => S.net,
    remoteInfo: () => RC.info,
    refreshRemote: async () => { RC.info = await api.remoteInfo?.(); return RC.info; },
    firewallStatus: () => (api.firewallStatus ? api.firewallStatus() : Promise.resolve({ supported: false })),
    firewallFix: () => (api.firewallFix ? api.firewallFix() : Promise.resolve({ ok: false })),
    takeOver: () => takeOver(),
    followMain: () => followMain(),
    isTakenOver: () => S.takenOver,
    showHash,
    openVideoOutput,
    closeVideoOutput: () => api.videoClose(),
    identifyDisplays: () => api.videoIdentify(),
    videoState: () => S.video,
    refreshOutputs: async () => { S.outputs = await audio.listOutputs(); renderStatus(); return S.outputs; },
  };
}

// ---------- files ----------

async function confirmDiscard() {
  if (!S.dirty) return true;
  const r = await api.message({
    type: 'warning',
    message: `Save changes to “${S.path ? M.basename(S.path) : 'Untitled show'}”?`,
    detail: 'Your changes will be lost if you don’t save them.',
    buttons: ['Save', 'Don’t Save', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
  });
  if (r === 2) return false;
  if (r === 0) return save();
  return true;
}

function loadShowObject(show, path) {
  engine.stopAll(0);
  video.clear();
  S.show = show;
  S.path = path;
  S.listId = show.cueLists[0].id;
  S.sel.clear();
  S.focusId = null;
  S.undo = [];
  S.redo = [];
  S.standby = false;
  S.filter = '';
  $('find').value = '';
  $('find-wrap').classList.remove('active');
  engine.playheads.clear();
  engine.initPlayheads();
  padHost.stopAll(0);
  plHost.player.stop(0.05);
  plHost.player.cueTrackId = null;
  setDirty(false);
  render();
  preloadAll();
  padHost.loadAll();
  plHost.loadAll();
  applyBackupMute();
  lastStatus = '';
}

async function newShow() {
  if (!(await confirmDiscard())) return;
  loadShowObject(M.createShow(), null);
}

async function openShow(path = null) {
  if (!(await confirmDiscard())) return;
  const p = path || (await api.openShowDialog());
  if (!p) return;
  try {
    const text = await api.readText(p);
    const show = M.deserializeShow(text);
    for (const c of M.allCues(show)) {
      if (M.hasFile(c.type) && (c.file || c.fileRelative)) c.file = await api.resolveMedia(p, c.file, c.fileRelative);
    }
    for (const pad of M.allPads(show.soundPad)) {
      if (pad.file || pad.fileRelative) pad.file = await api.resolveMedia(p, pad.file, pad.fileRelative);
    }
    for (const t of M.allTracks(show.playlists)) {
      if (t.file || t.fileRelative) t.file = await api.resolveMedia(p, t.file, t.fileRelative);
    }
    loadShowObject(show, p);
    api.addRecent(p);
    setPref('lastShowPath', p);
    const withFiles = M.allCues(show).filter((c) => M.hasFile(c.type) && c.file);
    const exists = await api.exists(withFiles.map((c) => c.file));
    const n = exists.filter((e) => !e).length;
    flash(n ? `Opened. ${n} media file${n === 1 ? ' is' : 's are'} missing; those cues are marked in red.` : `Opened ${M.basename(p)}`);
  } catch (e) {
    api.message({ type: 'error', message: 'This show could not be opened.', detail: String(e.message || e) });
  }
}

async function writeShow(p) {
  for (const c of M.allCues(S.show)) {
    if (M.hasFile(c.type) && c.file) c.fileRelative = await api.relativePath(p, c.file);
  }
  for (const pad of M.allPads(S.show.soundPad)) {
    if (pad.file) pad.fileRelative = await api.relativePath(p, pad.file);
  }
  for (const t of M.allTracks(S.show.playlists)) {
    if (t.file) t.fileRelative = await api.relativePath(p, t.file);
  }
  await api.writeText(p, M.serializeShow(S.show));
}

async function save() {
  if (!S.path) return saveAs();
  try {
    await writeShow(S.path);
    setDirty(false);
    setPref('lastShowPath', S.path);
    flash(`Saved ${M.basename(S.path)}`);
    return true;
  } catch (e) {
    api.message({ type: 'error', message: 'The show could not be saved.', detail: String(e.message || e) });
    return false;
  }
}

async function saveAs() {
  const p = await api.saveShowDialog(S.path ? M.basename(S.path) : 'Untitled.cueline');
  if (!p) return false;
  S.path = p;
  const ok = await save();
  if (ok) api.addRecent(p);
  return ok;
}

async function collectMedia() {
  if (!S.path) {
    const r = await api.message({ message: 'Save the show first', detail: 'Media is copied into a “Media” folder next to the show file.', buttons: ['Save As…', 'Cancel'], cancelId: 1 });
    if (r !== 0 || !(await saveAs())) return;
  }
  const dir = await api.joinPath(await api.dirname(S.path), 'Media');
  const cues = M.allCues(S.show).filter((c) => M.hasFile(c.type) && c.file && !media.fileError(c));
  const pads = M.allPads(S.show.soundPad).filter((pd) => pd.file && !padAudio.fileError({ type: 'audio', file: pd.file }));
  pads.push(...M.allTracks(S.show.playlists).filter((t) => t.file && !plAudio.fileError({ type: 'audio', file: t.file })));
  if (!cues.length && !pads.length) return flash('There is no media to collect');
  const copies = new Map();
  try {
    for (const c of [...cues, ...pads]) if (!copies.has(c.file)) copies.set(c.file, await api.copyInto(c.file, dir));
  } catch (e) {
    return api.message({ type: 'error', message: 'Some media could not be copied.', detail: String(e.message || e) });
  }
  mutate('Collect media', () => {
    for (const c of M.allCues(S.show)) if (copies.has(c.file)) c.file = copies.get(c.file);
    for (const pd of M.allPads(S.show.soundPad)) if (copies.has(pd.file)) pd.file = copies.get(pd.file);
    for (const t of M.allTracks(S.show.playlists)) if (copies.has(t.file)) t.file = copies.get(t.file);
  }, { allowInShowMode: true });
  padHost.loadAll();
  plHost.loadAll();
  preloadAll();
  await save();
  flash(`Copied ${copies.size} file${copies.size === 1 ? '' : 's'} into the Media folder`);
}

// ---------- moving shows between computers ----------

// Every media reference in the show: cues and sound pad buttons.
function mediaRefs(show = S.show) {
  return [
    ...M.allCues(show).filter((c) => M.hasFile(c.type) && c.file),
    ...M.allPads(show.soundPad).filter((p) => p.file),
    ...M.allTracks(show.playlists).filter((t) => t.file),
  ];
}

// One .zip with the show and all its media, ready to copy to another Mac or PC.
async function exportPackage() {
  const refs = mediaRefs();
  const exists = await api.exists(refs.map((r) => r.file));
  const missing = refs.filter((_, i) => !exists[i]);
  if (missing.length) {
    const r = await api.message({
      type: 'warning',
      message: `${missing.length} media file${missing.length === 1 ? ' is' : 's are'} missing`,
      detail: `${[...new Set(missing.map((m) => M.basename(m.file)))].slice(0, 8).join('\n')}\n\nExport without ${missing.length === 1 ? 'it' : 'them'}, or cancel and use File › Relink Missing Media first.`,
      buttons: ['Export Anyway', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (r !== 0) return;
  }
  const copy = M.cloneDeep(S.show);
  const names = new Map(); // source path -> name inside the package
  const used = new Set();
  const nameFor = (src) => {
    if (names.has(src)) return names.get(src);
    const base = M.basename(src);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    let n = 1;
    let name = `Media/${base}`;
    while (used.has(name.toLowerCase())) name = `Media/${stem} ${++n}${ext}`;
    used.add(name.toLowerCase());
    names.set(src, name);
    return name;
  };
  const present = new Set(refs.filter((_, i) => exists[i]).map((r) => r.file));
  for (const r of mediaRefs(copy)) {
    if (!present.has(r.file)) continue;
    const name = nameFor(r.file);
    r.fileRelative = name;
    r.file = name.split('/').pop();
  }
  const files = [...names.entries()].map(([src, name]) => ({ src, name }));
  const showName = S.path ? M.basename(S.path).replace(/\.cueline$/i, '') : 'Untitled show';
  flash('Building the show package…');
  try {
    const dest = await api.exportPackage({ defaultName: showName, showText: M.serializeShow(copy), files });
    if (dest) flash(`Exported ${M.basename(dest)} with ${files.length} media file${files.length === 1 ? '' : 's'}`);
  } catch (e) {
    api.message({ type: 'error', message: 'The show package could not be created.', detail: String(e.message || e) });
  }
}

async function importPackage() {
  if (!(await confirmDiscard())) return;
  try {
    const p = await api.importPackage();
    if (!p) return;
    S.dirty = false;
    await openShow(p);
  } catch (e) {
    api.message({ type: 'error', message: 'The show package could not be imported.', detail: String(e.message || e) });
  }
}

// Points missing media at files with the same names in a folder you choose.
async function relinkMedia() {
  const refs = mediaRefs();
  const exists = await api.exists(refs.map((r) => r.file));
  const missing = refs.filter((_, i) => !exists[i]);
  if (!missing.length) return flash('All media files are in place');
  const folder = await api.chooseFolder(`Find ${missing.length} missing file${missing.length === 1 ? '' : 's'} in…`);
  if (!folder) return;
  const wanted = [...new Set(missing.map((m) => M.basename(m.file)))];
  const found = await api.findInFolder(folder, wanted);
  const n = Object.keys(found).length;
  if (!n) return flash('None of the missing files were found in that folder');
  const ids = new Set(missing.map((m) => m.id));
  mutate('Relink media', () => {
    for (const r of mediaRefs()) {
      if (!ids.has(r.id)) continue;
      const hit = found[M.basename(r.file)];
      if (hit) { r.file = hit; r.fileRelative = ''; }
    }
  }, { allowInShowMode: true });
  preloadAll();
  padHost.loadAll();
  padHost.sendState();
  plHost.loadAll();
  flash(`Relinked ${n} of ${wanted.length} file${wanted.length === 1 ? '' : 's'}`);
}

// ---------- appearance & preferences ----------

function applyAppearance() {
  const root = document.documentElement;
  for (const cls of [...root.classList]) if (/^(theme|accent|go|density)-/.test(cls)) root.classList.remove(cls);
  root.classList.add(`theme-${prefs.theme}`, `accent-${prefs.accent}`, `go-${prefs.goColor}`, `go-${prefs.goSize}`, `density-${prefs.density}`);
  root.style.setProperty('--fs', `${prefs.fontSize}px`);
  root.style.setProperty('--insp-h', `${prefs.inspectorHeight}px`);
  root.style.setProperty('--active-w', `${prefs.activeWidth || 248}px`);
  const app = $('app');
  app.classList.toggle('no-active', !prefs.showActivePanel);
  app.classList.toggle('no-inspector', !prefs.showInspector);
  app.classList.toggle('no-transport', !prefs.showTransport);
}

onPrefChange((key) => {
  applyAppearance();
  engine.wrapAtEnd = prefs.wrapAtEnd;
  const all = key === '*';
  if (all || key === 'outputDeviceId' || key === 'outputChannelStart' || /^playlist(OutputDeviceId|ChannelStart)$/.test(key)) applyPlaylistOutput();
  if (all || key === 'outputDeviceId' || key === 'outputChannelStart') { applyCueOutput(); applyPadOutput(); sendVideoConfig(); renderStatus(); setTimeout(() => { renderInspector(); padHost.sendState(); }, 400); }
  if (key === 'padOutputDeviceId' || key === 'padChannelStart') { applyPadOutput(); setTimeout(() => padHost.sendState(), 400); }
  if (all || key === 'masterVolume') { $('master-vol').value = prefs.masterVolume; applyMaster(prefs.masterVolume); }
  if (all || /^(remote|osc)/.test(key)) configureRemote();
  if (all || /^net/.test(key)) { if (key === 'netRole') { S.takenOver = false; S.mainSeen = false; hideBanner(); } scheduleLinkConfig(); }
  if (all || key === 'backupMuted' || key === 'netRole' || key === 'netEnabled') applyBackupMute();
  if (key === 'midiEnabled' && prefs.midiEnabled) setupMidi();
  if (key === 'streamLongFilesMB') applyStreaming();
  if (key === 'padKeysOnlyWhenOpen' || key === 'padStopsWithStopAll') padHost.sendState();
  if (key === 'videoBackground') sendVideoConfig();
  if (all || key === 'goMode' || key === 'keymap') { if (prefs.goMode !== 'standby') S.standby = false; renderStandby(); }
  if (all || /^show.*Column$/.test(key) || key === 'density') { renderHead(); renderList(); }
  if (key === 'columnWidths') applyColumnWidths();
  if (all || key === 'showInspector') renderInspector();
});

function applyMaster(v) {
  audio.setMasterDb(backupSilenced() ? -60 : v);
  $('master-val').textContent = M.formatDb(v);
}

let linkTimer = null;
function scheduleLinkConfig() {
  clearTimeout(linkTimer);
  linkTimer = setTimeout(configureLink, 300);
}

async function followMainPrompt() {
  const r = await api.message({ type: 'question', message: 'This backup is live.', detail: 'Go back to following the main computer? Its playhead and standby will be copied here.', buttons: ['Follow main', 'Stay live'], defaultId: 1, cancelId: 1 });
  if (r === 0) followMain();
}

function setupActiveGrip() {
  $('cue-list').addEventListener('scroll', syncHeadScroll, { passive: true });
  // Scrolling sideways over the header moves the list too.
  $('cue-head-wrap').addEventListener('wheel', (e) => {
    const dx = e.deltaX || (e.shiftKey ? e.deltaY : 0);
    if (dx) { $('cue-list').scrollLeft += dx; e.preventDefault(); }
  }, { passive: false });
  const grip = $('active-grip');
  const widthAt = (start, dx) => Math.max(170, Math.min(Math.round(window.innerWidth * 0.5), start - dx));
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('drag');
    document.body.classList.add('col-resizing');
    const startX = e.clientX;
    const startW = $('active-pane').getBoundingClientRect().width;
    const move = (ev) => document.documentElement.style.setProperty('--active-w', `${widthAt(startW, ev.clientX - startX)}px`);
    const up = (ev) => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.classList.remove('drag');
      document.body.classList.remove('col-resizing');
      setPref('activeWidth', widthAt(startW, ev.clientX - startX));
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
  grip.addEventListener('dblclick', () => setPref('activeWidth', 248));
}

function setupSplitter() {
  setupActiveGrip();
  const sp = $('splitter');
  sp.addEventListener('pointerdown', (e) => {
    sp.setPointerCapture(e.pointerId);
    sp.classList.add('drag');
    const startY = e.clientY;
    const startH = prefs.inspectorHeight;
    const height = (y) => Math.max(120, Math.min(window.innerHeight - 260, startH + (startY - y)));
    const move = (ev) => document.documentElement.style.setProperty('--insp-h', `${height(ev.clientY)}px`);
    const up = (ev) => {
      sp.classList.remove('drag');
      sp.removeEventListener('pointermove', move);
      sp.removeEventListener('pointerup', up);
      setPref('inspectorHeight', height(ev.clientY));
    };
    sp.addEventListener('pointermove', move);
    sp.addEventListener('pointerup', up);
  });
}

// ---------- keyboard & menus ----------

function inTextField() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.isContentEditable) return true;
  if (a.tagName === 'TEXTAREA' || a.tagName === 'SELECT') return true;
  if (a.tagName === 'INPUT') return !['range', 'checkbox', 'radio', 'button', 'color'].includes(a.type);
  return false;
}


function onKeyDown(e) {
  if (S.capturing) { e.preventDefault(); e.stopPropagation(); S.capturing(e); return; }
  if ($('modal').open) return;
  // Esc is the emergency stop and must work even while typing in a field.
  // (A cell being edited and the Find box use Esc to cancel instead.)
  if (!e.repeat && !S.editing && document.activeElement?.id !== 'find' && inTextField() && ['stopAll', 'hardStop'].includes(keyAction(keyName(e))) && e.key === 'Escape') {
    e.preventDefault();
    document.activeElement.blur();
    runShortcut(keyAction(keyName(e)));
    return;
  }
  if (inTextField()) return;
  if (document.activeElement?.type === 'range' && e.key.startsWith('Arrow')) return;
  if (document.activeElement?.closest?.('.wave-view') && WaveView.handlesKey(e)) return; // zoom and nudge keys
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod) return; // handled by the menu
  const action = keyAction(keyName(e));
  if (action) {
    e.preventDefault();
    if (!e.repeat || ['up', 'down', 'levelUp', 'levelDown'].includes(action)) runShortcut(action);
    return;
  }
  const combo = comboFromEvent(e);
  if (combo && isTriggerKey(combo)) {
    e.preventDefault();
    if (!e.repeat) act({ type: 'key', combo, down: true });
    return;
  }
  switch (e.key) {
    case 'ArrowDown': if (e.shiftKey) { e.preventDefault(); moveSelection(1, true); } break;
    case 'ArrowUp': if (e.shiftKey) { e.preventDefault(); moveSelection(-1, true); } break;
    case 'Backspace':
    case 'Delete': e.preventDefault(); deleteSelection(); break;
    case 'Enter': {
      const c = primaryCue();
      if (c) {
        const cell = document.querySelector(`.cue-row[data-id="${CSS.escape(c.id)}"] [data-edit="name"]`);
        if (cell) { e.preventDefault(); startCellEdit(cell, c, 'name'); }
      }
      break;
    }
    case 'ArrowLeft':
    case 'ArrowRight': {
      const c = primaryCue();
      if (c?.type === 'group') { c.collapsed = e.key === 'ArrowLeft'; renderList(); }
      break;
    }
    default: break;
  }
}

function onKeyUp(e) {
  if (!inTextField() && keyAction(keyName(e))) e.preventDefault(); // stop Space "clicking" a focused button
  if (S.capturing || inTextField() || $('modal').open) return;
  const combo = comboFromEvent(e);
  if (combo && !M.allCues(S.show).some((c) => c.hotkey === combo) && isTriggerKey(combo)) act({ type: 'key', combo, down: false });
}

// Keys pressed while the sound pad window has focus arrive here.
function onPadKey(k) {
  const mod = isMac ? k.metaKey : k.ctrlKey;
  if (mod) return;
  const action = keyAction(keyName(k));
  if (action) {
    if (k.down && (!k.repeat || ['up', 'down', 'levelUp', 'levelDown'].includes(action))) runShortcut(action);
    return;
  }
  const combo = comboFromEvent(k);
  if (!combo || !isTriggerKey(combo)) return;
  if (k.down && k.repeat) return;
  if (!k.down && M.allCues(S.show).some((c) => c.hotkey === combo)) return;
  act({ type: 'key', combo, down: k.down });
}

const NATIVE_WHEN_TYPING = new Set(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'delete']);

async function onMenu(cmd, arg) {
  if (inTextField() && NATIVE_WHEN_TYPING.has(cmd)) {
    if (cmd !== 'delete') api.nativeEdit(cmd);
    return;
  }
  if ($('modal').open && !['save', 'saveAs'].includes(cmd)) return;
  if (cmd.startsWith('new:')) {
    const type = cmd.slice(4);
    if (S.showMode) return flash(LOCKED);
    if (M.isMedia(type)) return importMedia(type);
    return newCue(type);
  }
  switch (cmd) {
    case 'new': return newShow();
    case 'open': return openShow();
    case 'save': return save();
    case 'saveAs': return saveAs();
    case 'collectMedia': return collectMedia();
    case 'relinkMedia': return relinkMedia();
    case 'exportPackage': return exportPackage();
    case 'importPackage': return importPackage();
    case 'importMedia': return importMedia('all');
    case 'undo': return undo();
    case 'redo': return redo();
    case 'copy': return copySelection();
    case 'cut': if (!S.showMode && copySelection()) deleteSelection(); return undefined;
    case 'paste': return paste();
    case 'duplicate': {
      const saved = S.clipboard;
      if (copySelection()) { paste(); S.clipboard = saved; }
      return undefined;
    }
    case 'delete': return deleteSelection();
    case 'selectAll':
      S.sel = new Set(visibleRows().map((r) => r.cue.id));
      paintSelection();
      renderInspector();
      return undefined;
    case 'find': $('find').focus(); $('find').select(); return undefined;
    case 'renumber': return renumberSelection();
    case 'fadeOutSelected': return fadeOutSelected();
    case 'fadesBetweenAudio': return fadesBetweenAudio();
    case 'groupSelection': return groupSelection();
    case 'ungroup': return ungroupSelection();
    case 'toggleArmed': return toggleArmed();
    case 'playheadToSelection': {
      const c = primaryCue();
      const top = c && topLevelAncestor(c.id);
      if (top) engine.setPlayhead(S.listId, top.id);
      return undefined;
    }
    case 'newList': return newList();
    case 'renameList': return renameList();
    case 'deleteList': return deleteList();
    case 'go': return act({ type: 'go' });
    case 'clearStandby': return act({ type: 'clearStandby' });
    case 'stopAll': return stopAll();
    case 'pauseAll': return act({ type: 'pauseAll' });
    case 'resumeAll': return act({ type: 'resumeAll' });
    case 'preview': return preview();
    case 'playheadUp': return act({ type: 'playhead', delta: -1 });
    case 'playheadDown': return act({ type: 'playhead', delta: 1 });
    case 'playheadTop': return act({ type: 'playhead', top: true });
    case 'toggleShowMode': return setShowMode(!S.showMode);
    case 'toggleInspector': return setPref('showInspector', !prefs.showInspector);
    case 'toggleActive': return setPref('showActivePanel', !prefs.showActivePanel);
    case 'toggleTransport': return setPref('showTransport', !prefs.showTransport);
    case 'videoOpen': return openVideoOutput();
    case 'videoClose': return api.videoClose();
    case 'videoClear':
      for (const r of [...engine.runs.values()]) if (M.isVisual(r.type)) engine.stopCue(r.cueId, 0);
      video.clear();
      return undefined;
    case 'videoIdentify': return api.videoIdentify();
    case 'settings': return openSettings(settingsContext(), arg);
    case 'shortcuts': return showShortcuts();
    case 'about': return showAbout();
    default: return undefined;
  }
}

// ---------- file drag from the OS ----------

let overlayTimer = null;
function hideOverlay() { $('drop-overlay').hidden = true; }
function setupWindowDrop() {
  window.addEventListener('dragover', (e) => {
    if (![...e.dataTransfer.types].includes('Files')) return;
    e.preventDefault();
    if (S.showMode) { e.dataTransfer.dropEffect = 'none'; return; }
    $('drop-overlay').hidden = false;
    clearTimeout(overlayTimer);
    overlayTimer = setTimeout(hideOverlay, 200);
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    hideOverlay();
    if (!e.dataTransfer.files.length) return;
    const all = [...e.dataTransfer.files].map((f) => api.pathForFile(f));
    const showFile = all.find((p) => /\.cueline$/i.test(p));
    if (showFile) { openShow(showFile); return; }
    if (S.showMode) return;
    addMediaCues(all, insertionAfterSelection());
  });
}

// ---------- startup ----------

function buildAddCueButtons() {
  const box = $('add-cues');
  const items = [
    ['audio', 'Audio', '1'], ['video', 'Video', '2'], ['image', 'Image', '3'],
    ['fade', 'Fade', '4', true], ['wait', 'Wait', '5'], ['group', 'Group', '6'],
    ['start', 'Start', '7', true], ['stop', 'Stop', '8'], ['pause', 'Pause'], ['goto', 'Go to'], ['memo', 'Memo', '9'],
    ['broadcast', 'Broadcast', '0', true],
  ];
  for (const [type, label, n, sep] of items) {
    const b = el('button', `add-cue${sep ? ' sep' : ''}`);
    b.innerHTML = TYPE_ICONS[type];
    b.title = `New ${label.toLowerCase()} cue${n ? ` (${MOD}${n})` : ''}`;
    b.setAttribute('aria-label', b.title);
    b.addEventListener('click', () => onMenu(`new:${type}`));
    box.append(b);
  }
  const xf = el('button', 'add-cue sep xfade');
  xf.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 4h5l7 8"/><path d="M1.5 13.5h13"/></svg>';
  xf.title = 'Fade out';
  xf.setAttribute('aria-label', xf.title);
  xf.addEventListener('click', fadesBetweenAudio);
  box.append(xf);
}

async function init() {
  applyAppearance();
  renderHead();
  buildAddCueButtons();
  setupListEvents();
  setupWindowDrop();
  setupTransport();
  setupSplitter();
  $('btn-settings').innerHTML = T_ICONS.gear;
  $('video-btn').querySelector('.ico').innerHTML = T_ICONS.screen;
  $('find-ico').innerHTML = T_ICONS.search;
  $('go').addEventListener('click', () => act({ type: 'go' }));
  $('estop').addEventListener('click', stopAll);
  $('pad-btn').querySelector('.ico').innerHTML = TYPE_ICONS.group;
  $('link-btn').querySelector('.ico').innerHTML = LINK_ICON;
  $('pad-btn').addEventListener('click', () => api.padToggle());
  $('pl-btn').querySelector('.ico').innerHTML = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M2 3.5h8v1.4H2zM2 7h8v1.4H2zM2 10.5h5v1.4H2zM13 3v6.6a2.1 2.1 0 1 1-1.4-2V3z"/></svg>';
  $('pl-btn').addEventListener('click', () => api.playlistToggle?.());
  $('link-btn').addEventListener('click', () => {
    if (S.takenOver) { followMainPrompt(); return; }
    openSettings(settingsContext(), 'network');
  });
  $('tp-open').innerHTML = TYPE_ICONS.group;
  $('tp-stop').innerHTML = T_ICONS.stop;
  $('tp-stopall').innerHTML = ICON_STOP_ALL;
  $('tp-open').addEventListener('click', () => api.padOpen());
  $('tp-stop').addEventListener('click', () => { const id = $('t-pad').dataset.pad; if (id) padHost.stopPad(id); });
  $('tp-stopall').addEventListener('click', () => act({ type: 'padStopAll' }));
  $('btn-pause').addEventListener('click', togglePauseAll);
  $('btn-settings').addEventListener('click', () => openSettings(settingsContext()));
  $('add-list').addEventListener('click', newList);
  $('show-mode').addEventListener('click', () => setShowMode(!S.showMode));
  $('video-btn').addEventListener('click', () => (S.video.open ? api.videoClose() : openVideoOutput()));
  $('master-vol').value = prefs.masterVolume;
  $('master-vol').addEventListener('input', (e) => applyMaster(parseFloat(e.target.value)));
  $('master-vol').addEventListener('change', (e) => setPref('masterVolume', parseFloat(e.target.value)));
  $('master-vol').addEventListener('dblclick', () => setPref('masterVolume', 0));
  const findBox = $('find');
  findBox.addEventListener('input', () => {
    S.filter = findBox.value;
    $('find-wrap').classList.toggle('active', !!S.filter);
    renderList();
  });
  findBox.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { findBox.value = ''; S.filter = ''; $('find-wrap').classList.remove('active'); renderList(); $('cue-list').focus(); }
    if (e.key === 'Enter') {
      const first = visibleRows().find((r) => filterMatches?.hits.has(r.cue.id));
      if (first) { select(first.cue.id); $('cue-list').focus(); }
    }
  });
  // After editing a field in the inspector, Enter (or picking from a list) hands the keyboard
  // back to the show so the next Space is a GO, not a typed space.
  $('inspector-body').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !['checkbox', 'range', 'radio'].includes(e.target.type)) {
      setTimeout(() => { e.target.blur(); $('cue-list').focus({ preventScroll: true }); }, 0);
    }
  });
  $('inspector-body').addEventListener('change', (e) => {
    if (e.target.tagName === 'SELECT' || e.target.type === 'checkbox') setTimeout(() => { if (document.activeElement === e.target) e.target.blur(); }, 0);
  }, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('keyup', onKeyUp, true);

  api.onMenu(onMenu);
  api.onOpenPath((p) => openShow(p));
  api.onCloseRequest(async () => {
    if (await confirmDiscard()) { engine.stopAll(0); api.closeNow(); } else api.closeCancelled();
  });
  api.onVideoState((st) => { S.video = st; renderVideoChip(); });
  api.onPadMessage((msg) => { if (msg.type === 'key') onPadKey(msg); else padHost.handle(msg); });
  api.onPlaylistMessage?.((msg) => { if (msg.type === 'key') onPadKey(msg); else plHost.handle(msg); });
  api.onPlaylistState?.((st) => { S.plOpen = st.open; plHost.setOpen(st.open); renderPlaylistChip(); });
  api.onPadState((st) => { S.padOpen = st.open; padHost.setOpen(st.open); renderPadChip(); updatePadTrack(); });
  api.onNetAction(onNetAction);
  api.onRemoteAction?.(onRemoteAction);
  api.onRemoteClients?.(onRemoteClients);
  api.onRemoteInfo?.((info) => { RC.info = info; });
  configureRemote();
  api.onNetState(onNetState);
  api.onDisplaysChanged(() => { if (S.video.open) flash('Displays changed. Check the video output in Settings › Video.'); });

  if (!prefs.keymap) {
    const km = normalizeKeymap(null);
    km.go = prefs.goKey === 'Enter' ? ['Enter'] : prefs.goKey === 'Space or Enter' ? ['Space', 'Enter'] : ['Space'];
    setPref('keymap', km);
  }
  S.info = await api.info();
  S.outputs = await audio.listOutputs();
  S.video = await api.videoState();
  renderVideoChip();
  applyStreaming();
  applyCueOutput();
  applyPadOutput();
  applyPlaylistOutput();
  renderPlaylistChip();
  applyMaster(prefs.masterVolume);
  padHost.applyVolume();
  S.padOpen = !!(await api.padState()).open;
  renderPadChip();
  engine.initPlayheads();
  render();
  wake();
  document.addEventListener('pointerdown', wake, true);
  document.addEventListener('keydown', wake, true);
  setInterval(sendNetStatus, 500);
  configureLink();
  setupMidi();
  // Let the studio hear and run this show.
  window.cueStreamShow = {
    streams: () => ({ cues: audio.tapStream, pad: padAudio.tapStream, playlist: plAudio.tapStream }),
    programTakes: () => programTakes.frames(),
    action: (a) => onRemoteAction(a),
    menu: (cmd, arg) => onMenu(cmd, arg),
    settings: (tab) => openSettings(settingsContext(), tab),
    focus: () => $('cue-list').focus({ preventScroll: true }),
    unlock: () => { audio.unlock(); padAudio.unlock(); plAudio.unlock(); },
    state: () => {
      const cue = cueById(engine.getPlayhead(S.listId));
      const live = remoteLive();
      return {
        cue: cue ? { number: cue.number || '', name: displayName(cue), notes: cue.notes || '', color: cue.color !== 'none' ? cue.color : '', type: cue.type } : null,
        standbyMode: prefs.goMode === 'standby', standby: !!S.standby, running: live.running, paused: live.paused,
        playlist: live.playlist, show: S.path ? M.basename(S.path).replace(/\.cueline$/i, '') : 'Untitled show', dirty: S.dirty,
      };
    },
  };
  studio()?.showReady();
  const initial = await api.initialFile();
  if (initial) openShow(initial);
  else if (prefs.reopenLastShow && prefs.lastShowPath) {
    const [ok] = await api.exists([prefs.lastShowPath]);
    if (ok) openShow(prefs.lastShowPath);
  }
}

init();

// Exposed for debugging from DevTools.
window.__cueline = { S, engine, audio, video, prefs, padHost, plHost, padAudio, plAudio, programTakes, setPref, remote: { action: (a) => onRemoteAction(a), structure: () => remoteStructure(), live: () => remoteLive() } };
