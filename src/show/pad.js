// Sound pad window: the buttons. The show window owns the pad data and plays the audio;
// this window renders the grid and sends presses and edits back over IPC.
import { prefs, onPrefChange, reloadPrefs } from './prefs.js';
import { comboFromEvent, keyEventData } from './keys.js';
import { CUE_COLORS, formatTime, parseTime, formatDb, SILENCE_DB, basename, cueTypeForFile, outputOptions } from './model.js';
import { ICON_STOP, ICON_PLAY, ICON_PAUSE } from './icons.js';

const ICON_LOOP = '<svg viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6.2V5a2 2 0 0 1 2-2h5.2"/><path d="M7.8 1.4 9.4 3 7.8 4.6"/><path d="M10 5.8V7a2 2 0 0 1-2 2H2.8"/><path d="M4.2 10.6 2.6 9l1.6-1.6"/></svg>';
import { midiLabel } from './midi.js';

// Pads hold audio (plays in the background on its own routing) or video clips (take the
// studio's program feed while they play; their sound uses the pad's routing too).
const isClip = (p) => ['audio', 'video'].includes(cueTypeForFile(p));
const isVideoPad = (pad) => !!pad?.file && cueTypeForFile(pad.file) === 'video';
import { renderFxEditor } from './fx-ui.js';
import { WaveView, formatWaveTime } from './waveform.js';

const bridge = window.cuelinePad;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const send = (msg) => bridge.send(msg);

const P = {
  sp: null, locked: false, bankId: null, edit: false, selected: null,
  status: {}, learning: null, capturing: null, errors: {}, midi: '', onTop: false,
  peaks: {}, // padId -> { mins, maxs, duration }
  outputs: { channels: 2, start: 0 },
};
const tiles = new Map();

// ---------- appearance (shared with the show window through localStorage) ----------

function applyTheme() {
  const root = document.documentElement;
  for (const c of [...root.classList]) if (/^(theme|accent|go|density)-/.test(c)) root.classList.remove(c);
  root.classList.add(`theme-${prefs.theme}`, `accent-${prefs.accent}`, `go-${prefs.goColor}`);
  root.style.setProperty('--fs', `${prefs.fontSize}px`);
}
onPrefChange(applyTheme);
window.addEventListener('storage', (e) => { if (e.key === 'cueline.prefs.v1') reloadPrefs(); });

// ---------- helpers ----------

const bank = () => P.sp?.banks.find((b) => b.id === P.bankId) || P.sp?.banks[0];
const findPad = (id) => P.sp?.banks.flatMap((b) => b.pads).find((p) => p.id === id) || null;
const padName = (p) => p.label || (p.file ? basename(p.file).replace(/\.[^.]+$/, '') : '');
const MODE_TEXT = { oneshot: 'One shot', loop: 'Loop', hold: 'Hold', toggle: 'Toggle' };

function flash(msg) {
  const s = $('status');
  s.textContent = msg;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { s.textContent = statusText(); }, 3500);
}

function statusText() {
  if (P.learning) return 'Press a key or pad on your MIDI controller…';
  if (P.locked) return 'Show mode: pads play, editing is locked';
  return P.edit ? 'Edit mode: click a pad to change it, drag pads to swap them' : 'Click or press a pad’s key to play it. Right-click a pad to edit it.';
}

// ---------- rendering ----------

function render() {
  if (!P.sp) return;
  if (!P.sp.banks.some((b) => b.id === P.bankId)) P.bankId = P.sp.banks[0].id;
  renderBanks();
  renderGrid();
  renderEditor();
  $('pad-vol').value = P.sp.volume;
  $('pad-vol-val').textContent = formatDb(P.sp.volume);
  $('edit-mode').classList.toggle('on', P.edit);
  $('edit-mode').disabled = P.locked;
  $('bank-add').disabled = P.locked;
  $('grid-size').disabled = P.locked;
  $('on-top').classList.toggle('on', P.onTop);
  const ft = $('fade-time');
  if (!ft.options.length) for (const v of [0.5, 1, 2, 3, 5, 8, 10]) { const o = el('option', null, `${v} s`); o.value = String(v); ft.append(o); }
  if (![...ft.options].some((o) => +o.value === P.sp.fadeTime)) { const o = el('option', null, `${P.sp.fadeTime} s`); o.value = String(P.sp.fadeTime); ft.append(o); }
  ft.value = String(P.sp.fadeTime ?? 3);
  $('status').textContent = statusText();
  $('status').classList.toggle('learning', !!P.learning);
  const gs = $('grid-size');
  if (!gs.options.length) {
    for (const [r, c] of [[2, 2], [2, 4], [3, 3], [3, 4], [4, 4], [4, 6], [5, 5], [4, 8], [6, 6], [6, 8], [8, 8]]) {
      const o = el('option', null, `${r} × ${c}`);
      o.value = `${r}x${c}`;
      gs.append(o);
    }
  }
  const cur = `${P.sp.rows}x${P.sp.cols}`;
  if (![...gs.options].some((o) => o.value === cur)) { const o = el('option', null, `${P.sp.rows} × ${P.sp.cols}`); o.value = cur; gs.append(o); }
  gs.value = cur;
}

function renderBanks() {
  const box = $('banks');
  box.replaceChildren();
  for (const b of P.sp.banks) {
    const btn = el('button', 'bank', b.name);
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(b.id === bank().id));
    btn.dataset.id = b.id;
    btn.title = 'Double-click to rename';
    btn.addEventListener('click', () => { P.bankId = b.id; P.selected = null; render(); });
    btn.addEventListener('dblclick', () => renameBank(btn, b));
    btn.addEventListener('contextmenu', (e) => { e.preventDefault(); bankMenu(b); });
    box.append(btn);
  }
  paintBankLive();
}

function paintBankLive() {
  const live = new Set(Object.keys(P.status));
  for (const btn of $('banks').children) {
    const b = P.sp.banks.find((x) => x.id === btn.dataset.id);
    btn.classList.toggle('live', !!b && b.pads.some((p) => live.has(p.id)));
  }
}

function renameBank(btn, b) {
  if (P.locked) return;
  const inp = el('input');
  inp.value = b.name;
  btn.replaceChildren(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    if (ok && inp.value.trim() && inp.value.trim() !== b.name) send({ type: 'bank:rename', bankId: b.id, name: inp.value.trim() });
    else renderBanks();
  };
  inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
  inp.addEventListener('blur', () => finish(true));
}

function bankMenu(b) {
  if (P.locked || P.sp.banks.length < 2) return;
  // Simple confirmation: right-click a bank twice within 2 s to remove it.
  if (bankMenu.pending === b.id) { send({ type: 'bank:remove', bankId: b.id }); bankMenu.pending = null; return; }
  bankMenu.pending = b.id;
  flash(`Right-click bank ${b.name} again to delete it (you can undo in the show window)`);
  setTimeout(() => { if (bankMenu.pending === b.id) bankMenu.pending = null; }, 2000);
}

function renderGrid() {
  const grid = $('grid');
  grid.style.gridTemplateColumns = `repeat(${P.sp.cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${P.sp.rows}, minmax(0, 1fr))`;
  grid.replaceChildren();
  tiles.clear();
  bank().pads.forEach((pad, i) => {
    const t = el('button', 'pad');
    t.dataset.id = pad.id;
    t.classList.toggle('empty', !pad.file);
    if (pad.color && pad.color !== 'none') t.classList.add(`c-${pad.color}`);
    t.classList.toggle('selected', P.edit && P.selected === pad.id);
    t.classList.toggle('broken', !!P.errors[pad.id]);
    const fill = el('span', 'p-fill');
    const top = el('div', 'p-top');
    top.append(el('span', 'p-label', padName(pad) || (P.edit ? 'Empty' : '')));
    const bottom = el('div', 'p-bottom');
    if (pad.key) bottom.append(el('span', 'p-badge', pad.key));
    if (pad.midi) bottom.append(el('span', 'p-badge', midiLabel(pad.midi)));
    if (pad.file && pad.mode !== 'oneshot') bottom.append(el('span', 'p-mode', MODE_TEXT[pad.mode]));
    if (pad.group > 0) bottom.append(el('span', 'p-mode', `G${pad.group}`));
    if (isVideoPad(pad)) { t.classList.add('video'); bottom.append(el('span', 'p-mode p-video', 'VIDEO')); }
    const time = el('span', 'p-time');
    bottom.append(time);
    t.append(fill, top);
    let tx = null;
    if (pad.file && !P.edit) {
      // Small transport: play, pause, stop, loop. Clicks here don't trigger the pad itself.
      tx = el('div', 'p-tx');
      const mk = (op, icon, title) => {
        const b = el('span', `p-tx-btn tx-${op}`);
        b.innerHTML = icon;
        b.title = title;
        b.setAttribute('role', 'button');
        b.setAttribute('aria-label', `${title}: ${padName(pad)}`);
        b.addEventListener('pointerdown', (e) => { e.stopPropagation(); e.preventDefault(); });
        b.addEventListener('pointerup', (e) => e.stopPropagation());
        b.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); send({ type: 'transport', padId: pad.id, op }); });
        return b;
      };
      const loop = mk('loop', ICON_LOOP, pad.mode === 'loop' ? 'Looping (click to play once)' : 'Loop');
      loop.classList.toggle('on', pad.mode === 'loop');
      loop.setAttribute('aria-pressed', String(pad.mode === 'loop'));
      tx.append(mk('play', ICON_PLAY, 'Play'), mk('pause', ICON_PAUSE, 'Pause'), mk('stop', ICON_STOP, 'Stop'), loop);
      t.append(tx);
    }
    t.append(bottom);
    t.title = P.errors[pad.id] || (pad.file ? `${padName(pad)}${isVideoPad(pad) ? ' (video: goes to the program feed)' : ''}\n${pad.file}` : 'Empty pad. Drop an audio or video file here or right-click to set it up.');
    tiles.set(pad.id, { t, fill, time, pad, index: i });
    wireTile(t, pad);
    grid.append(t);
  });
  paintStatus();
}

function paintStatus() {
  for (const { t, fill, time, pad } of tiles.values()) {
    const st = P.status[pad.id];
    t.classList.toggle('playing', !!st);
    t.classList.toggle('paused', !!st?.paused);
    t.classList.toggle('looping', !!st && st.duration === Infinity);
    if (!st) { fill.style.width = '0'; time.textContent = ''; continue; }
    fill.style.width = st.progress != null ? `${st.progress * 100}%` : '0';
    time.textContent = st.loading ? '…' : `${st.paused ? '❚❚ ' : ''}${st.remaining === Infinity ? formatTime(st.elapsed) : `-${formatTime(st.remaining)}`}`;
  }
  paintBankLive();
}

// ---------- pad interaction ----------

let dragFrom = null;
function wireTile(t, pad) {
  t.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (P.edit && !P.locked) { P.selected = pad.id; render(); return; }
    t.setPointerCapture(e.pointerId);
    t.classList.add('down');
    if (!pad.file) { flash('This pad is empty. Right-click it or turn on Edit to set it up.'); return; }
    send({ type: 'press', padId: pad.id });
  });
  const up = () => {
    if (!t.classList.contains('down')) return;
    t.classList.remove('down');
    if (!P.edit) send({ type: 'release', padId: pad.id });
  };
  t.addEventListener('pointerup', up);
  t.addEventListener('pointercancel', up);
  t.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (P.locked) return;
    P.edit = true;
    P.selected = pad.id;
    render();
  });
  // Drag a pad onto another (Edit mode) to swap them; drop audio or video files to assign.
  t.draggable = P.edit && !P.locked;
  t.addEventListener('dragstart', (e) => { dragFrom = pad.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-cueline-pad', pad.id); });
  t.addEventListener('dragover', (e) => {
    const files = [...e.dataTransfer.types].includes('Files');
    if (P.locked || (!files && !dragFrom)) return;
    e.preventDefault();
    t.classList.add('drop');
  });
  t.addEventListener('dragleave', () => t.classList.remove('drop'));
  t.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    t.classList.remove('drop');
    if (P.locked) return;
    const files = [...e.dataTransfer.files].map((f) => bridge.pathForFile(f)).filter((p) => isClip(p));
    if (files.length) { assignFiles(pad.id, files); return; }
    if (dragFrom && dragFrom !== pad.id) send({ type: 'swap', a: dragFrom, b: pad.id });
    dragFrom = null;
  });
  t.addEventListener('dragend', () => { dragFrom = null; });
}

// Several dropped files fill this pad and the following empty pads.
function assignFiles(padId, files) {
  const pads = bank().pads;
  let i = pads.findIndex((p) => p.id === padId);
  const assignments = [];
  for (const f of files) {
    while (i < pads.length && assignments.length > 0 && pads[i].file) i++;
    if (i >= pads.length) break;
    assignments.push({ padId: pads[i].id, path: f });
    i++;
  }
  send({ type: 'assign', assignments });
  if (files.length > assignments.length) flash(`${files.length - assignments.length} file(s) did not fit in this bank`);
}

// ---------- editor ----------

function field(label, control, hint) {
  const f = el('div', 'field');
  const l = el('label', null, label);
  f.append(l);
  if (hint) { const w = el('div'); w.append(control, el('div', 'hint', hint)); f.append(w); } else f.append(control);
  return f;
}

function edit(patch) { send({ type: 'edit', padId: P.selected, patch }); }

function renderEditor() {
  const box = $('editor');
  const pad = P.edit && !P.locked ? findPad(P.selected) : null;
  box.hidden = !P.edit || P.locked;
  padWave?.view.destroy();
  padWave = null;
  box.replaceChildren();
  if (box.hidden) return;
  if (!pad) { box.append(el('div', 'hint', 'Click a pad to edit it. Drop audio or video files on pads to fill them.')); return; }
  const h3 = el('h3', null, `Pad ${bank().name}${tiles.get(pad.id) ? tiles.get(pad.id).index + 1 : ''}`);
  box.append(h3);
  const form = el('div', 'form');

  const label = el('input', 'inp');
  label.value = pad.label;
  label.placeholder = padName({ ...pad, label: '' }) || 'Label';
  label.addEventListener('change', () => edit({ label: label.value.trim() }));
  form.append(field('Label', label));

  const fileRow = el('div', 'row');
  const fp = el('span', 'filepath');
  fp.append(el('bdi', null, pad.file || 'No file'));
  fp.classList.toggle('missing', !pad.file || !!P.errors[pad.id]);
  fp.title = P.errors[pad.id] || pad.file;
  const choose = el('button', 'btn', pad.file ? 'Replace…' : 'Choose…');
  choose.addEventListener('click', async () => {
    const [p] = await bridge.openMediaDialog({ multiple: false, kind: 'clip' });
    if (p) send({ type: 'assign', assignments: [{ padId: pad.id, path: p }] });
  });
  fileRow.append(fp, choose);
  form.append(field('File', fileRow, P.errors[pad.id] || null));

  const sw = el('div', 'swatches');
  for (const c of CUE_COLORS) {
    const b = el('button', `swatch${c === 'none' ? ' none' : ''}`);
    if (c !== 'none') b.style.background = `var(--q-${c})`;
    b.title = c;
    b.setAttribute('aria-pressed', String(pad.color === c));
    b.addEventListener('click', () => edit({ color: c }));
    sw.append(b);
  }
  form.append(field('Colour', sw));

  const sel = (opts, value, key) => {
    const s = el('select', 'inp');
    for (const [v, t] of opts) { const o = el('option', null, t); o.value = String(v); s.append(o); }
    s.value = String(value);
    s.addEventListener('change', () => edit({ [key]: typeof value === 'number' ? Number(s.value) : s.value }));
    return s;
  };
  form.append(field('When pressed', sel([['oneshot', 'Play once'], ['loop', 'Loop until pressed again'], ['toggle', 'Play / stop (toggle)'], ['hold', 'Play while held']], pad.mode, 'mode')));
  if (pad.mode === 'oneshot' || pad.mode === 'loop') {
    form.append(field('Pressed again', sel([['stop', 'Stop'], ['restart', 'Restart from the top'], ['overlap', 'Play another copy']], pad.retrigger, 'retrigger')));
  }
  form.append(field('Output', sel(outputOptions(P.outputs.channels, P.outputs.start, 'Sound pad'), pad.output || '', 'output'), 'A pad can use its own Dante channels or a single mono output.'));
  form.append(field('Group', sel([[0, 'None'], ...Array.from({ length: 8 }, (_, i) => [i + 1, `Group ${i + 1}`])], pad.group, 'group'), 'Pads in the same group stop each other, like a radio cart wall.'));

  const vol = el('div', 'slider-row');
  const r = el('input'); r.type = 'range'; r.min = -60; r.max = 12; r.step = 0.5; r.value = pad.volume;
  const vb = el('input', 'inp'); vb.value = pad.volume <= SILENCE_DB ? '-∞' : pad.volume.toFixed(1);
  r.addEventListener('input', () => { vb.value = (+r.value <= SILENCE_DB ? '-∞' : (+r.value).toFixed(1)); send({ type: 'edit', padId: pad.id, patch: { volume: +r.value }, live: true }); });
  vb.addEventListener('change', () => { const v = /∞|inf/i.test(vb.value) ? SILENCE_DB : parseFloat(vb.value); if (!Number.isNaN(v)) edit({ volume: Math.max(-60, Math.min(12, v)) }); });
  vol.append(r, vb);
  form.append(field('Volume', vol));

  const time = (key, precise = false) => {
    const fmt = precise ? (v) => formatWaveTime(v || 0, 3) : (v) => formatTime(v || 0);
    const i = el('input', 'inp short');
    i.dataset.key = key;
    i.value = fmt(pad[key]);
    i.addEventListener('change', () => { const v = parseTime(i.value); if (v == null) { i.value = fmt(pad[key]); return; } edit({ [key]: v }); });
    return i;
  };
  form.append(field('Fade in', time('fadeIn'), 'Or drag the white dot on the waveform.'));
  form.append(field('Fade shape', sel([
    ['scurve', 'S-curve'], ['linear', 'Linear'], ['fast-start', 'Fast start'], ['slow-start', 'Slow start'],
  ], pad.fadeInCurve || 'scurve', 'fadeInCurve')));
  form.append(field('Fade out', time('fadeOut'), 'Used when the pad is stopped.'));
  form.append(field('Start', time('startTime', true)));
  const endIn = time('endTime', true);
  if (!pad.endTime) { endIn.value = ''; endIn.placeholder = 'End of file'; }
  form.append(field('End', endIn));
  if (pad.file) form.append(waveBox(pad));

  const keyRow = el('div', 'row');
  const kb = el('button', `btn${P.capturing === pad.id ? ' capture' : ''}`, P.capturing === pad.id ? 'Press a key…' : (pad.key || 'Set key…'));
  kb.addEventListener('click', () => { P.capturing = pad.id; renderEditor(); });
  const kc = el('button', 'btn', 'Clear');
  kc.disabled = !pad.key;
  kc.addEventListener('click', () => edit({ key: '' }));
  keyRow.append(kb, kc);
  form.append(field('Key', keyRow, 'Works in both windows (and on linked computers).'));

  const midiRow = el('div', 'row');
  const learning = P.learning === pad.id;
  const mb = el('button', `btn${learning ? ' capture' : ''}`, learning ? 'Waiting for MIDI… (click to cancel)' : (pad.midi ? midiLabel(pad.midi) : 'Learn MIDI'));
  mb.addEventListener('click', () => send(learning ? { type: 'cancelLearn' } : { type: 'learn', padId: pad.id }));
  const mc = el('button', 'btn', 'Clear');
  mc.disabled = !pad.midi;
  mc.addEventListener('click', () => edit({ midi: null }));
  midiRow.append(mb, mc);
  form.append(field('MIDI', midiRow));

  const actions = el('div', 'row');
  const test = el('button', 'btn go', 'Play');
  test.disabled = !pad.file;
  test.addEventListener('click', () => send({ type: 'press', padId: pad.id }));
  const fadeBtn = el('button', 'btn', `Fade out (${P.sp.fadeTime} s)`);
  fadeBtn.addEventListener('click', () => send({ type: 'fadeOut', padId: pad.id }));
  actions.append(fadeBtn);
  const clear = el('button', 'btn danger', 'Clear pad');
  clear.addEventListener('click', () => send({ type: 'clear', padId: pad.id }));
  actions.append(test, clear);
  form.append(field('', actions));
  box.append(form);
  const fxHead = el('h3', null, 'EQ and dynamics');
  box.append(fxHead);
  renderFxEditor(box, pad.fx, {
    onChange: (fx, live) => {
      const p = findPad(pad.id);
      if (p) p.fx = fx;
      send({ type: 'edit', padId: pad.id, patch: { fx }, live, fxOnly: true });
    },
  });
}

// Zoomable waveform for setting a pad's start and end points. The show window has the audio,
// so peaks for the visible range are asked for over IPC.
let padWave = null; // { view, padId, file }
const waveMemos = new Map();

function waveBox(pad) {
  const key = `${pad.id}|${pad.file}`;
  if (!waveMemos.has(key)) waveMemos.set(key, {});
  const memo = waveMemos.get(key);
  const view = new WaveView({
    duration: memo.duration || null,
    start: pad.startTime,
    end: pad.endTime,
    fade: true,
    fadeIn: pad.fadeIn,
    fadeCurve: pad.fadeInCurve,
    memo,
    requestPeaks: (t0, t1, buckets, kind) => {
      send({ type: 'peaksRange', padId: pad.id, file: pad.file, t0, t1, buckets, kind });
      return null;
    },
    onMarker: (k, v, final) => {
      const p = findPad(pad.id);
      if (p) p[k] = v;
      const inp = document.querySelector(`#editor [data-key="${k}"]`);
      if (inp && document.activeElement !== inp) {
        if (k === 'fadeIn') inp.value = formatTime(v);
        else inp.value = k === 'endTime' && v === 0 ? '' : formatWaveTime(v, 3);
      }
      if (final && p) send({ type: 'edit', padId: pad.id, patch: { [k]: p[k] } });
    },
  });
  padWave = { view, padId: pad.id, file: pad.file, memo };
  return view.el;
}

function updatePadPlayhead() {
  if (!padWave || !padWave.view.el.isConnected) return;
  const pad = findPad(padWave.padId);
  const st = P.status[padWave.padId];
  const d = padWave.memo.duration;
  if (!pad || !st || st.loading || !d) { padWave.view.setPlayhead(null); return; }
  const end = pad.endTime > 0 ? pad.endTime : d;
  const len = end - pad.startTime;
  padWave.view.setPlayhead(pad.startTime + (len > 0 ? st.elapsed % len : 0));
}

// ---------- keyboard ----------

function inTextField() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.tagName === 'TEXTAREA' || a.tagName === 'SELECT') return true;
  if (a.tagName === 'INPUT') return !['range', 'checkbox', 'button'].includes(a.type);
  return false;
}

window.addEventListener('keydown', (e) => {
  if (P.capturing) {
    e.preventDefault();
    if (e.key === 'Escape') { P.capturing = null; renderEditor(); return; }
    const combo = comboFromEvent(e);
    if (!combo) { flash('Use a letter, number, F-key or punctuation key, optionally with Shift or Alt'); return; }
    const padId = P.capturing;
    P.capturing = null;
    send({ type: 'edit', padId, patch: { key: combo } });
    return;
  }
  if (inTextField()) return;
  if (e.metaKey || e.ctrlKey) return;
  if (e.key === 'e' && !e.repeat && !e.altKey && !e.shiftKey && !P.locked && !P.sp?.banks.some((b) => b.pads.some((p) => p.key === 'E'))) {
    P.edit = !P.edit; render(); return;
  }
  e.preventDefault();
  // Everything else (GO, Esc, pad and cue keys) is handled by the show window.
  send({ type: 'key', ...keyEventData(e, true) });
});
window.addEventListener('keyup', (e) => {
  if (inTextField() || P.capturing) return;
  send({ type: 'key', ...keyEventData(e, false) });
});

// ---------- header controls ----------

$('stop-pads').querySelector('.ico').innerHTML = ICON_STOP;
$('stop-pads').addEventListener('click', () => send({ type: 'stopAll' }));
$('fade-pads').addEventListener('click', () => send({ type: 'fadeOut', padId: null }));
$('fade-time').addEventListener('change', (e) => send({ type: 'fadeTime', seconds: +e.target.value }));
$('edit-mode').addEventListener('click', () => { P.edit = !P.edit; P.capturing = null; render(); });
$('bank-add').addEventListener('click', () => send({ type: 'bank:add' }));
$('grid-size').addEventListener('change', (e) => {
  const [rows, cols] = e.target.value.split('x').map(Number);
  send({ type: 'grid', rows, cols });
});
$('pad-vol').addEventListener('input', (e) => { $('pad-vol-val').textContent = formatDb(+e.target.value); send({ type: 'volume', db: +e.target.value, final: false }); });
$('pad-vol').addEventListener('change', (e) => send({ type: 'volume', db: +e.target.value, final: true }));
$('pad-vol').addEventListener('dblclick', () => send({ type: 'volume', db: 0, final: true }));
$('on-top').addEventListener('click', async () => { P.onTop = await bridge.setOnTop(!P.onTop); render(); });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

// ---------- messages from the show window ----------

bridge.onMessage((msg) => {
  switch (msg.type) {
    case 'state':
      P.sp = msg.soundPad;
      P.locked = msg.locked;
      P.errors = msg.errors || {};
      if (msg.outputs) P.outputs = msg.outputs;
      if (P.locked) { P.edit = false; P.capturing = null; }
      render();
      break;
    case 'status':
      P.status = msg.status || {};
      paintStatus();
      updatePadPlayhead();
      break;
    case 'learning':
      P.learning = msg.padId;
      renderEditor();
      $('status').textContent = statusText();
      $('status').classList.toggle('learning', !!P.learning);
      break;
    case 'midi':
      $('midi-status').textContent = msg.text || '';
      break;
    case 'flash':
      flash(msg.text);
      break;
    case 'peaksRange':
      if (padWave && padWave.padId === msg.padId && padWave.file === msg.file) {
        padWave.memo.duration = msg.duration;
        padWave.view.setPeaks(msg, msg.kind);
      }
      break;
    default: break;
  }
});

applyTheme();
bridge.padState().then((st) => { P.onTop = !!st.onTop; $('on-top').classList.toggle('on', P.onTop); });
send({ type: 'ready' });
