// OBS-style audio controls: Advanced Audio Properties (every audio source in one table) and a
// Filters window per source, plus the mixer's "this sound goes out twice" check.
import { h, clear, icon, toast } from './dom.js';
import { modal, contextMenu } from './dialogs.js';
import { AudioEngine } from './audio.js';

const FILTERS = AudioEngine.FILTERS;
const uid = (p) => (window.SBLayout && window.SBLayout.uid ? window.SBLayout.uid(p) : `${p}_${Math.random().toString(36).slice(2, 10)}`);

// Monitoring like OBS: 'off', 'monitor' (Monitor Only — not on stream), 'both' (Monitor and Output).
export function monitoringOf(src) {
  if (src.monitoring) return src.monitoring;
  return src.monitor ? 'both' : 'off';
}
export function setMonitoring(src, mode) {
  src.monitoring = mode;
  src.monitor = mode !== 'off'; // older builds read this
}

export function audioPropsOf(src) {
  const a = src.audio || {};
  return { mono: !!a.mono, balance: +a.balance || 0, syncMs: +a.syncMs || 0, filters: src.filters || [] };
}

const dbOf = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
const fromDb = (d) => (d <= -60 ? 0 : Math.pow(10, d / 20));
const fmtDb = (v) => { const d = dbOf(v); return Number.isFinite(d) ? `${d.toFixed(1)} dB` : '-∞ dB'; };

// Pushes a source's levels, props and filters to the engine without rebuilding any UI.
export function applyAudio(app, src, live = true) {
  app.audio.setLevel(src.id, { volume: src.volume ?? 1, muted: !!src.muted, live, monitoring: monitoringOf(src) });
  app.audio.setProps(src.id, audioPropsOf(src));
  // Noise suppression is done by the input device itself: switching it means reopening the input.
  if (src.type === 'audio_in') {
    const want = (src.filters || []).some((f) => f.type === 'noise_suppress' && f.enabled !== false);
    const s = src.settings || (src.settings = {});
    if (!!s.noiseSuppression !== want) { s.noiseSuppression = want; app.runtimes.reload(src); }
  }
}

const andList = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// ---------- the doubled-sound check ----------
// The same sound reaching the stream twice: once directly, once again a moment later.
export function doubledAudio(app, chans) {
  const live = chans.filter(({ src }) => !src.muted && monitoringOf(src) !== 'monitor' && (src.volume ?? 1) > 0);
  const out = [];
  const desk = live.filter(({ src }) => src.type === 'audio_out');
  const showSrcs = live.filter(({ src }) => src.type === 'show_audio' || src.type === 'show_video');
  for (const d of desk) {
    const rt = app.runtimes.get(d.src.id);
    if (rt && rt.excludesOwn) continue;
    if (showSrcs.length) {
      out.push({
        text: `Doubled sound: “${d.src.name}” also hears Cue Stream’s own playback, so ${andList(showSrcs.map((s) => `“${s.src.name}”`))} ${showSrcs.length > 1 ? 'reach' : 'reaches'} the stream twice.`,
        fixes: [
          { label: `Mute ${d.src.name}`, run: () => { d.src.muted = true; app.commit(); } },
          { label: 'How else to fix it', run: () => toast('Or keep Desktop audio and send the show to a different output than Windows’ default (Show Settings › Audio) — Desktop audio only hears the default output.', 'info', 12000) },
        ],
      });
    }
  }
  // Two show-audio sources carrying the same bus.
  const buses = (s) => { const b = (s.settings || {}).bus; return b && b !== 'all' ? [b] : ['cues', 'pad', 'playlist']; };
  const shows = live.filter(({ src }) => src.type === 'show_audio');
  for (let i = 0; i < shows.length; i++) {
    for (let j = i + 1; j < shows.length; j++) {
      const a = shows[i].src, b = shows[j].src;
      const both = buses(a).filter((x) => buses(b).includes(x));
      if (both.length) {
        out.push({
          text: `“${a.name}” and “${b.name}” both carry the ${andList(both.map((x) => ({ cues: 'cue', pad: 'sound pad', playlist: 'playlist' }[x])))} audio, so it’s on stream twice.`,
          fixes: [{ label: `Mute ${b.name}`, run: () => { b.muted = true; app.commit(); } }],
        });
      }
    }
  }
  // The same input device added twice (e.g. a USB interface as two sources).
  const ins = live.filter(({ src }) => src.type === 'audio_in');
  const seen = new Map();
  for (const { src } of ins) {
    const id = (src.settings || {}).deviceId || 'default';
    if (seen.has(id)) {
      const a = seen.get(id);
      out.push({
        text: `“${a.name}” and “${src.name}” are the same input device, so it’s on stream twice.`,
        fixes: [{ label: `Mute ${src.name}`, run: () => { src.muted = true; app.commit(); } }],
      });
    } else seen.set(id, src);
  }
  return out;
}

// ---------- Advanced Audio Properties ----------
export function advancedAudioDialog(app) {
  const chans = Object.values(app.collection.sources).filter((s) => app.isAudioSource(s));
  const active = new Set(app.mixerChannels().map((c) => c.src.id));
  const body = h('div', { class: 'aap' });
  const table = h('table', { class: 'aap-table' },
    h('thead', null, h('tr', null, ...['Name', 'Status', 'Volume', 'Mono', 'Balance', 'Sync offset', 'Audio monitoring', 'Record separately', 'Filters'].map((t) => h('th', null, t)))));
  const tb = h('tbody');
  if (!chans.length) tb.append(h('tr', null, h('td', { colSpan: 9, class: 'muted' }, 'No audio sources yet.')));
  for (const src of chans) {
    const a = src.audio || (src.audio = {});
    const live = active.has(src.id);
    const commit = () => { applyAudio(app, src, live); app.markDirty(); app.scheduleRender(); };
    const volIn = h('input', { type: 'number', step: 0.1, min: -60, max: 6, value: Number.isFinite(dbOf(src.volume ?? 1)) ? dbOf(src.volume ?? 1).toFixed(1) : -60, 'aria-label': `${src.name} volume in dB`,
      onChange: (e) => { src.volume = Math.min(fromDb(Math.min(6, +e.target.value)), 2); commit(); } });
    const balIn = h('input', { type: 'range', min: -1, max: 1, step: 0.01, value: +a.balance || 0, 'aria-label': `${src.name} balance`,
      onInput: (e) => { a.balance = Math.abs(+e.target.value) < 0.03 ? 0 : +e.target.value; balOut.textContent = balLabel(a.balance); commit(); },
      onDblclick: (e) => { a.balance = 0; e.target.value = 0; balOut.textContent = balLabel(0); commit(); } });
    const balOut = h('span', { class: 'aap-val' }, balLabel(+a.balance || 0));
    tb.append(h('tr', null,
      h('td', { class: 'aap-name' }, src.name),
      h('td', null, h('span', { class: live ? 'pill pill-on' : 'pill' }, live ? 'Active' : 'Inactive')),
      h('td', null, h('span', { class: 'aap-num' }, volIn, ' dB'),
        h('button', { class: 'icon-btn' + (src.muted ? ' danger' : ''), title: src.muted ? 'Unmute' : 'Mute', 'aria-pressed': String(!!src.muted), onClick: (e) => { src.muted = !src.muted; e.currentTarget.classList.toggle('danger', src.muted); clear(e.currentTarget).append(icon(src.muted ? 'mute' : 'speaker', 14)); commit(); } }, icon(src.muted ? 'mute' : 'speaker', 14))),
      h('td', null, h('input', { type: 'checkbox', checked: !!a.mono, 'aria-label': `${src.name} mono`, onChange: (e) => { a.mono = e.target.checked; commit(); } })),
      h('td', { class: 'aap-bal' }, h('span', { class: 'muted small' }, 'L'), balIn, h('span', { class: 'muted small' }, 'R'), balOut),
      h('td', null, h('span', { class: 'aap-num' }, h('input', { type: 'number', min: 0, max: 20000, step: 10, value: +a.syncMs || 0, 'aria-label': `${src.name} sync offset in ms`,
        onChange: (e) => { a.syncMs = Math.max(0, Math.min(20000, Math.round(+e.target.value || 0))); e.target.value = a.syncMs; commit(); } }), ' ms')),
      h('td', null, h('select', { 'aria-label': `${src.name} monitoring`, onChange: (e) => { setMonitoring(src, e.target.value); commit(); } },
        [['off', 'Monitor Off'], ['monitor', 'Monitor Only (mute output)'], ['both', 'Monitor and Output']].map(([v, t]) => h('option', { value: v, selected: monitoringOf(src) === v }, t)))),
      h('td', null, h('input', { type: 'checkbox', checked: a.record !== false, 'aria-label': `${src.name}: save as its own file while recording`, title: 'Save this source as its own file while recording, for mixing later in the editor',
        onChange: (e) => { a.record = e.target.checked; app.markDirty(); } })),
      h('td', null, h('button', { class: 'btn btn-small', onClick: () => filtersDialog(app, src) }, filterCount(src)))));
  }
  table.append(tb);
  body.append(table,
    h('p', { class: 'field-hint' }, 'Sync offset delays a source to line its sound up with video (e.g. a camera that runs late). Monitor Only lets you hear a source without sending it to the stream or recording. Streams and the video files carry one mix; “Record separately” also saves each ticked source as its own file for mixing later in the editor (Settings › Recording sets the quality).'));
  modal({ title: 'Advanced Audio Properties', body, wide: true, actions: [{ label: 'Close', primary: true, onClick: (c) => c() }] });
}

function balLabel(b) {
  if (Math.abs(b) < 0.03) return 'Center';
  return `${Math.round(Math.abs(b) * 100)}% ${b < 0 ? 'L' : 'R'}`;
}
function filterCount(src) {
  const n = (src.filters || []).filter((f) => f.enabled !== false).length;
  return n ? `Filters (${n})` : 'Filters…';
}

// ---------- Filters (one source) ----------
const PARAMS = {
  noise_gate: [['close', 'Close threshold', -96, 0, 0.1, 'dB'], ['open', 'Open threshold', -96, 0, 0.1, 'dB'], ['attack', 'Attack', 0, 1000, 1, 'ms'], ['hold', 'Hold', 0, 2000, 1, 'ms'], ['release', 'Release', 0, 2000, 1, 'ms']],
  gain: [['db', 'Gain', -30, 30, 0.1, 'dB']],
  eq3: [['low', 'Low', -20, 20, 0.1, 'dB'], ['mid', 'Mid', -20, 20, 0.1, 'dB'], ['high', 'High', -20, 20, 0.1, 'dB']],
  compressor: [['ratio', 'Ratio', 1, 32, 0.5, ':1'], ['threshold', 'Threshold', -60, 0, 0.1, 'dB'], ['attack', 'Attack', 1, 500, 1, 'ms'], ['release', 'Release', 1, 1000, 1, 'ms'], ['output', 'Output gain', -32, 32, 0.1, 'dB']],
  limiter: [['threshold', 'Threshold', -60, 0, 0.1, 'dB'], ['release', 'Release', 1, 1000, 1, 'ms']],
  noise_suppress: [],
};

export function filtersDialog(app, src) {
  src.filters = src.filters || [];
  let sel = src.filters[0] ? src.filters[0].id : null;
  const listEl = h('ul', { class: 'flt-list', role: 'listbox', 'aria-label': 'Filters' });
  const pane = h('div', { class: 'flt-pane' });
  const push = () => { applyAudio(app, src, app.mixerChannels().some((c) => c.src.id === src.id)); app.markDirty(); };
  const meter = h('canvas', { class: 'meter flt-meter', width: 300, height: 8, dataset: { id: src.id } });

  const drawList = () => {
    clear(listEl);
    if (!src.filters.length) listEl.append(h('li', { class: 'muted flt-empty' }, 'No filters yet. Add one with +'));
    src.filters.forEach((f, i) => {
      const def = FILTERS[f.type] || { label: f.type };
      listEl.append(h('li', { class: 'flt-item' + (f.id === sel ? ' selected' : ''), role: 'option', 'aria-selected': String(f.id === sel), tabIndex: 0,
        onClick: () => { sel = f.id; drawList(); drawPane(); } },
        h('input', { type: 'checkbox', checked: f.enabled !== false, 'aria-label': `Turn ${def.label} on or off`, onClick: (e) => e.stopPropagation(),
          onChange: (e) => { f.enabled = e.target.checked; push(); } }),
        h('span', { class: 'name' }, f.name || def.label),
        h('span', { class: 'flt-move' },
          h('button', { class: 'icon-btn', 'aria-label': 'Move up', disabled: i === 0, onClick: (e) => { e.stopPropagation(); src.filters.splice(i - 1, 0, src.filters.splice(i, 1)[0]); push(); drawList(); } }, icon('up', 12)),
          h('button', { class: 'icon-btn', 'aria-label': 'Move down', disabled: i === src.filters.length - 1, onClick: (e) => { e.stopPropagation(); src.filters.splice(i + 1, 0, src.filters.splice(i, 1)[0]); push(); drawList(); } }, icon('down', 12)))));
    });
  };

  const drawPane = () => {
    clear(pane);
    const f = src.filters.find((x) => x.id === sel);
    if (!f) { pane.append(h('p', { class: 'muted' }, 'Pick a filter on the left, or add one.')); return; }
    const def = FILTERS[f.type];
    pane.append(h('div', { class: 'flt-title' }, h('strong', null, def.label),
      h('button', { class: 'btn btn-small', onClick: () => { const i = src.filters.indexOf(f); src.filters.splice(i, 1); sel = src.filters[Math.max(0, i - 1)] ? src.filters[Math.max(0, i - 1)].id : null; push(); drawList(); drawPane(); } }, 'Remove')));
    if (f.type === 'noise_suppress') {
      pane.append(h('p', null, src.type === 'audio_in'
        ? 'Removes steady background noise (fans, hum, hiss) from this input, using the noise suppression built into your computer’s audio system.'
        : 'Noise suppression works on microphones and audio inputs. For this source, try a Noise gate instead.'));
    }
    for (const [k, label, min, max, step, unit] of PARAMS[f.type] || []) {
      const val = f[k] ?? def.defaults[k];
      const out = h('input', { type: 'number', min, max, step, value: val, class: 'flt-num', 'aria-label': `${label} (${unit})` });
      const range = h('input', { type: 'range', min, max, step, value: val, 'aria-label': label });
      const set = (v) => { v = Math.max(min, Math.min(max, +v)); f[k] = v; range.value = v; out.value = v; push(); };
      range.addEventListener('input', () => set(range.value));
      out.addEventListener('change', () => set(out.value));
      pane.append(h('div', { class: 'flt-row' }, h('span', { class: 'flt-label' }, label), range, h('span', { class: 'flt-numwrap' }, out, h('span', { class: 'muted' }, unit))));
    }
    if (PARAMS[f.type] && PARAMS[f.type].length) {
      pane.append(h('button', { class: 'btn btn-small flt-reset', onClick: () => { Object.assign(f, def.defaults); push(); drawPane(); } }, 'Defaults'));
    }
  };

  const add = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    contextMenu(r.left, r.bottom + 4, Object.entries(FILTERS).map(([type, def]) => ({
      label: def.label,
      action: () => {
        const f = { id: uid('flt'), type, enabled: true, ...def.defaults };
        src.filters.push(f);
        sel = f.id;
        push(); drawList(); drawPane();
      },
    })));
  };

  drawList(); drawPane();
  const body = h('div', { class: 'flt' },
    h('div', { class: 'flt-side' }, listEl, h('div', { class: 'flt-tools' }, h('button', { class: 'btn btn-small', onClick: add }, icon('plus', 13), ' Add filter'))),
    h('div', { class: 'flt-main' }, meter, pane));
  modal({ title: `Filters — ${src.name}`, body, wide: true, actions: [{ label: 'Close', primary: true, onClick: (c) => c() }], onClose: () => app.scheduleRender() });
}
