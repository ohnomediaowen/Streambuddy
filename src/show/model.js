import { defaultFx, normalizeFx } from './fx.js';

// Show data model: cue definitions, tree helpers, numbering, (de)serialization.
// Pure JS with no DOM or Electron dependencies so it can be unit tested in Node.

export const SHOW_FORMAT = 'cueline-show';
export const SHOW_VERSION = 1;
export const SILENCE_DB = -60;

export const CUE_TYPES = {
  audio: { label: 'Audio', hasDuration: true, media: true },
  video: { label: 'Video', hasDuration: true, media: true, visual: true },
  image: { label: 'Image', hasDuration: true, media: true, visual: true },
  fade: { label: 'Fade', hasDuration: true, needsTarget: true, targetTypes: ['audio', 'video', 'image', 'group'] },
  wait: { label: 'Wait', hasDuration: true },
  start: { label: 'Start', needsTarget: true },
  stop: { label: 'Stop', needsTarget: true },
  pause: { label: 'Pause', needsTarget: true },
  goto: { label: 'Go To', needsTarget: true },
  group: { label: 'Group', hasDuration: true },
  memo: { label: 'Memo' },
  broadcast: { label: 'Broadcast' },
};

// Broadcast cues drive the studio: scenes, going live, recording and source visibility.
export const BROADCAST_ACTIONS = [
  ['scene', 'Switch scene'],
  ['golive', 'Go live'],
  ['endlive', 'End stream'],
  ['record', 'Start recording'],
  ['stoprecord', 'Stop recording'],
  ['show', 'Show a source'],
  ['hide', 'Hide a source'],
];
export const BROADCAST_CANVASES = [['both', 'Both canvases'], ['horizontal', 'Horizontal only'], ['vertical', 'Vertical only']];

export const CONTINUE_MODES = ['none', 'auto-continue', 'auto-follow'];
export const FADE_CURVES = ['scurve', 'linear', 'fast-start', 'slow-start'];
export const GROUP_MODES = ['parallel', 'sequence'];
export const CUE_COLORS = ['none', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'];
export const VIDEO_FITS = ['contain', 'cover', 'fill', 'none'];
export const AUDIO_EXT = /\.(wav|wave|aif|aiff|aifc|mp3|m4a|aac|flac|ogg|oga|opus)$/i;
export const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|ogv)$/i;
export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

// Which cue type an imported or dropped file becomes.
export function cueTypeForFile(path) {
  if (AUDIO_EXT.test(path)) return 'audio';
  if (VIDEO_EXT.test(path)) return 'video';
  if (IMAGE_EXT.test(path)) return 'image';
  return null;
}

export const isMedia = (type) => !!CUE_TYPES[type]?.media;
export const isVisual = (type) => !!CUE_TYPES[type]?.visual;
export const hasFile = (type) => isMedia(type);

let idCounter = 0;
export function newId() {
  idCounter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `c${Date.now().toString(36)}${idCounter.toString(36)}${rand}`;
}

export function createCue(type, overrides = {}) {
  if (!CUE_TYPES[type]) throw new Error(`Unknown cue type: ${type}`);
  const base = {
    id: newId(),
    type,
    number: '',
    name: '',
    notes: '',
    color: 'none',
    preWait: 0,
    postWait: 0,
    continueMode: 'none',
    armed: true,
    hotkey: '',
  };
  const visual = { fit: 'contain', opacity: 1, fadeIn: 0, fadeOut: 0, layer: 1 };
  const specific = {
    audio: { file: '', fileRelative: '', startTime: 0, endTime: 0, loops: 1, volume: 0, pan: 0, output: '', fadeIn: 0, fadeInCurve: 'scurve', fadeOut: 0, fadeOutCurve: 'scurve', fx: defaultFx() },
    video: { file: '', fileRelative: '', startTime: 0, endTime: 0, loops: 1, volume: 0, mute: false, ...visual },
    image: { file: '', fileRelative: '', duration: 0, ...visual },
    fade: {
      target: null, duration: 5, curve: 'scurve', stopTargetWhenDone: true,
      fadeVolume: true, volume: SILENCE_DB, fadeOpacity: false, opacity: 0,
    },
    wait: { duration: 5 },
    start: { target: null },
    stop: { target: null, fadeTime: 0 },
    pause: { target: null },
    goto: { target: null },
    group: { mode: 'parallel', children: [], collapsed: false },
    memo: {},
    broadcast: { action: 'scene', scene: '', sceneId: '', canvas: 'both', source: '' },
  }[type];
  return { ...base, ...structuredCloneSafe(specific), ...overrides };
}

export function createCueList(name = 'Main Cue List') {
  return { id: newId(), name, cues: [] };
}

export function createShow() {
  return {
    format: SHOW_FORMAT,
    version: SHOW_VERSION,
    settings: {},
    cueLists: [createCueList()],
    soundPad: createSoundPad(),
    playlists: createPlaylists(),
  };
}

// ---------- sound pad ----------
// A grid of instant-play buttons that runs alongside the cue list.

export const PAD_MODES = ['oneshot', 'loop', 'hold', 'toggle'];
export const PAD_RETRIGGER = ['restart', 'stop', 'overlap'];

export function createPad(overrides = {}) {
  return {
    id: newId(), label: '', file: '', fileRelative: '', color: 'none',
    volume: 0, mode: 'oneshot', retrigger: 'stop', fadeIn: 0, fadeInCurve: 'scurve', fadeOut: 0.05, startTime: 0, endTime: 0,
    group: 0, key: '', midi: null, output: '',
    ...overrides,
    fx: normalizeFx(overrides.fx),
  };
}

export function createPadBank(name, count) {
  return { id: newId(), name, pads: Array.from({ length: count }, () => createPad()) };
}

export function createSoundPad(rows = 4, cols = 4) {
  return { rows, cols, volume: 0, fadeTime: 3, secondPressStops: true, banks: ['A', 'B', 'C', 'D'].map((n) => createPadBank(n, rows * cols)) };
}

// Changes the grid size, keeping each pad at the same row and column where it still fits.
export function resizePadGrid(sp, rows, cols) {
  for (const bank of sp.banks) {
    const next = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        next.push(r < sp.rows && c < sp.cols ? bank.pads[r * sp.cols + c] || createPad() : createPad());
      }
    }
    bank.pads = next;
  }
  sp.rows = rows;
  sp.cols = cols;
}

// Output choices for a track on a device with `channels` outputs. '' follows the bus default.
export function outputOptions(channels, defaultStart, busName) {
  const pair = (c) => `${c + 1}–${c + 2}`;
  const opts = [['', `${busName} default (outputs ${pair(Math.min(defaultStart, Math.max(0, channels - 2)))})`]];
  for (let c = 0; c + 1 < channels; c += 2) opts.push([`p:${c}`, `Outputs ${pair(c)}`]);
  for (let c = 0; c < channels; c++) opts.push([`m:${c}`, `Output ${c + 1} (mono)`]);
  return opts;
}

export function allPads(sp) {
  return sp ? sp.banks.flatMap((b) => b.pads) : [];
}

// ---------- playlists ----------
// Background music: lists of tracks that run one into the next, on their own output.

export function createPlaylistTrack(overrides = {}) {
  return { id: newId(), file: '', fileRelative: '', label: '', volume: 0, ...overrides };
}

export function createPlaylist(name = 'Playlist', overrides = {}) {
  return { id: newId(), name, tracks: [], ...overrides };
}

export function createPlaylists() {
  const first = createPlaylist('Preshow');
  return {
    volume: 0, // master level, dB
    crossfade: 3, // seconds one track overlaps the next (0 = back to back)
    curve: 'scurve',
    loop: true, // start again from the top after the last track
    shuffle: false,
    stopFade: 2, // Stop fades out over this many seconds
    currentId: first.id,
    lists: [first],
  };
}

export function allTracks(pl) {
  return pl ? pl.lists.flatMap((l) => l.tracks) : [];
}

export function normalizePlaylists(data) {
  const base = createPlaylists();
  if (!data || !Array.isArray(data.lists) || !data.lists.length) return base;
  const num = (v, d, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  const lists = data.lists.map((l, i) => ({
    id: l.id || newId(),
    name: String(l.name || `Playlist ${i + 1}`),
    tracks: (Array.isArray(l.tracks) ? l.tracks : []).filter((t) => t && (t.file || t.fileRelative))
      .map((t) => createPlaylistTrack({ ...t, id: t.id || newId(), volume: num(t.volume, 0, SILENCE_DB, 12) })),
  }));
  return {
    volume: num(data.volume, 0, SILENCE_DB, 12),
    crossfade: num(data.crossfade, base.crossfade, 0, 30),
    curve: FADE_CURVES.includes(data.curve) ? data.curve : 'scurve',
    loop: data.loop !== false,
    shuffle: !!data.shuffle,
    stopFade: num(data.stopFade, base.stopFade, 0, 30),
    currentId: lists.some((l) => l.id === data.currentId) ? data.currentId : lists[0].id,
    lists,
  };
}

export function normalizeSoundPad(data) {
  if (!data || !Array.isArray(data.banks) || !data.banks.length) return createSoundPad();
  const rows = Math.min(8, Math.max(1, data.rows | 0 || 4));
  const cols = Math.min(8, Math.max(1, data.cols | 0 || 4));
  // Pads used to restart when pressed again by default; shows from before then switch to stopping.
  const migrate = !data.secondPressStops;
  return {
    rows, cols, volume: typeof data.volume === 'number' ? data.volume : 0,
    secondPressStops: true,
    fadeTime: typeof data.fadeTime === 'number' ? data.fadeTime : 3,
    banks: data.banks.map((b, i) => ({
      id: b.id || newId(),
      name: b.name || String.fromCharCode(65 + i),
      pads: Array.from({ length: rows * cols }, (_, k) => {
        const p = b.pads?.[k];
        if (!p) return createPad();
        const pad = createPad({ ...p, id: p.id || newId() });
        if (migrate && pad.retrigger === 'restart') pad.retrigger = 'stop';
        return pad;
      }),
    })),
  };
}

function structuredCloneSafe(v) {
  return JSON.parse(JSON.stringify(v));
}

export function cloneDeep(v) {
  return structuredCloneSafe(v);
}

// ---------- tree helpers ----------

// Calls fn(cue, parentArray, index, depth, parentCue) for every cue, depth first.
export function walkCues(cues, fn, depth = 0, parentCue = null) {
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (fn(cue, cues, i, depth, parentCue) === false) return false;
    if (cue.type === 'group' && cue.children?.length) {
      if (walkCues(cue.children, fn, depth + 1, cue) === false) return false;
    }
  }
  return true;
}

export function allCues(show) {
  const out = [];
  for (const list of show.cueLists) walkCues(list.cues, (c) => { out.push(c); });
  return out;
}

export function findCue(show, id) {
  if (!id) return null;
  let found = null;
  for (const list of show.cueLists) {
    walkCues(list.cues, (c, arr, index, depth, parent) => {
      if (c.id === id) {
        found = { cue: c, siblings: arr, index, depth, parent, list };
        return false;
      }
      return true;
    });
    if (found) return found;
  }
  return null;
}

// Flattened visible rows for display (respects collapsed groups).
export function flattenList(list, { includeCollapsed = false } = {}) {
  const rows = [];
  const visit = (cues, depth, parent) => {
    for (const cue of cues) {
      rows.push({ cue, depth, parent });
      if (cue.type === 'group' && cue.children?.length && (includeCollapsed || !cue.collapsed)) {
        visit(cue.children, depth + 1, cue);
      }
    }
  };
  visit(list.cues, 0, null);
  return rows;
}

export function isDescendant(group, id) {
  if (!group || group.type !== 'group') return false;
  let hit = false;
  walkCues(group.children, (c) => {
    if (c.id === id) { hit = true; return false; }
    return true;
  });
  return hit;
}

// Remove cue by id from wherever it is; returns the removed cue.
export function removeCue(show, id) {
  const loc = findCue(show, id);
  if (!loc) return null;
  loc.siblings.splice(loc.index, 1);
  return loc.cue;
}

// ---------- numbering ----------

export function existingNumbers(show) {
  const set = new Set();
  for (const c of allCues(show)) if (c.number !== '' && c.number != null) set.add(String(c.number));
  return set;
}

function fmtNum(n) {
  return String(Math.round(n * 1000) / 1000);
}

// Picks the next unused cue number after `afterNumber` (QLab-like auto numbering).
export function nextCueNumber(show, afterNumber, step = 1) {
  const taken = existingNumbers(show);
  if (!(step > 0)) step = 1;
  const n = parseFloat(afterNumber);
  if (Number.isNaN(n)) {
    // Use one past the highest numeric cue number in the show.
    let max = 0;
    for (const s of taken) {
      const v = parseFloat(s);
      if (!Number.isNaN(v) && v > max) max = v;
    }
    let cand = Math.floor(max / step) * step + step;
    while (taken.has(fmtNum(cand))) cand += step;
    return fmtNum(cand);
  }
  const whole = Math.floor(n / step + 1e-9) * step + step;
  if (!taken.has(fmtNum(whole))) return fmtNum(whole);
  // Squeeze in a decimal between this cue and the next whole number.
  for (const inc of [0.1, 0.01]) {
    for (let cand = n + inc; cand < whole - inc / 2; cand += inc) {
      const s = fmtNum(cand);
      if (!taken.has(s)) return s;
    }
  }
  return '';
}

// ---------- display helpers ----------

export function cueDisplayName(cue) {
  if (cue.name) return cue.name;
  return defaultCueName(cue, null);
}

export function defaultCueName(cue, show) {
  const label = CUE_TYPES[cue.type]?.label || cue.type;
  const targetName = () => {
    if (!show || !cue.target) return '';
    const t = findCue(show, cue.target)?.cue;
    if (!t) return '';
    return t.number ? `${t.number}` : (t.name || CUE_TYPES[t.type].label);
  };
  switch (cue.type) {
    case 'audio':
    case 'video':
    case 'image':
      return cue.file ? basename(cue.file).replace(/\.[^.]+$/, '') : label;
    case 'fade': {
      const t = targetName();
      if (!t) return 'Fade';
      const out = cue.stopTargetWhenDone && (cue.fadeVolume === false || cue.volume <= SILENCE_DB) && (!cue.fadeOpacity || cue.opacity <= 0);
      return out ? `Fade out ${t}` : `Fade ${t}`;
    }
    case 'start':
    case 'stop':
    case 'pause':
    case 'goto': {
      const t = targetName();
      return t ? `${label} ${t}` : label;
    }
    case 'memo':
      return 'Memo';
    case 'broadcast': return broadcastSummary(cue);
    case 'group':
      return 'Group';
    case 'wait':
      return 'Wait';
    default:
      return label;
  }
}

export function broadcastSummary(cue) {
  const where = cue.canvas === 'horizontal' ? ' (horizontal)' : cue.canvas === 'vertical' ? ' (vertical)' : '';
  switch (cue.action) {
    case 'scene': return cue.scene ? `Scene: ${cue.scene}` : 'Switch scene';
    case 'golive': return `Go live${where}`;
    case 'endlive': return `End stream${where}`;
    case 'record': return `Start recording${where}`;
    case 'stoprecord': return `Stop recording${where}`;
    case 'show': return cue.source ? `Show ${cue.source}${where}` : 'Show a source';
    case 'hide': return cue.source ? `Hide ${cue.source}${where}` : 'Hide a source';
    default: return 'Broadcast';
  }
}

export function basename(p) {
  if (!p) return '';
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1];
}

export function formatTime(sec, { showSign = false } = {}) {
  if (sec == null || Number.isNaN(sec)) return '';
  if (sec === Infinity) return '∞';
  const neg = sec < 0;
  let s = Math.abs(sec);
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  let cs = Math.round(s * 100);
  let whole = Math.floor(cs / 100);
  cs %= 100;
  let mm = m;
  let hh = h;
  if (whole >= 60) { whole -= 60; mm += 1; }
  if (mm >= 60) { mm -= 60; hh += 1; }
  const body = `${hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}` : String(mm).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  return `${neg ? '-' : showSign ? '+' : ''}${body}`;
}

// Accepts "83.5", "1:23.5", "0:01:23.5", "1m23s"; returns seconds or null when invalid.
export function parseTime(input) {
  if (input == null) return null;
  const str = String(input).trim();
  if (str === '') return 0;
  const ms = str.match(/^(?:(\d+(?:\.\d+)?)m)?\s*(?:(\d+(?:\.\d+)?)s)?$/i);
  if (ms && (ms[1] || ms[2])) return (parseFloat(ms[1] || 0) * 60) + parseFloat(ms[2] || 0);
  const parts = str.split(':');
  if (parts.length > 3) return null;
  let total = 0;
  for (const p of parts) {
    if (!/^\d*(?:\.\d+)?$/.test(p) || p === '') return null;
    total = total * 60 + parseFloat(p);
  }
  return total;
}

export function dbToGain(db) {
  if (db <= SILENCE_DB) return 0;
  return Math.pow(10, db / 20);
}

export function formatDb(db) {
  if (db <= SILENCE_DB) return '-∞ dB';
  return `${db > 0 ? '+' : ''}${(Math.round(db * 10) / 10).toFixed(1)} dB`;
}

// ---------- fade curve shapes ----------

export function curveProgress(curve, t) {
  const x = Math.min(1, Math.max(0, t));
  switch (curve) {
    case 'linear': return x;
    case 'fast-start': return 1 - (1 - x) * (1 - x);
    case 'slow-start': return x * x;
    case 'scurve':
    default: return x * x * (3 - 2 * x);
  }
}

// Volume in dB along a fade; interpolation happens in dB with -60 as silence.
export function fadeValueDb(fromDb, toDb, curve, t) {
  const a = Math.max(fromDb, SILENCE_DB);
  const b = Math.max(toDb, SILENCE_DB);
  return a + (b - a) * curveProgress(curve, t);
}

// ---------- serialization ----------

export function serializeShow(show, showPath = null, relativeFn = null) {
  const copy = cloneDeep(show);
  if (showPath && relativeFn) {
    for (const list of copy.cueLists) {
      walkCues(list.cues, (c) => {
        if (isMedia(c.type) && c.file) c.fileRelative = relativeFn(showPath, c.file);
      });
    }
  }
  return JSON.stringify(copy, null, 2);
}

export function deserializeShow(text) {
  const data = JSON.parse(text);
  if (data.format !== SHOW_FORMAT) throw new Error('This file is not a Cue Stream show.');
  if (typeof data.version !== 'number' || data.version > SHOW_VERSION) {
    throw new Error('This show was saved by a newer version of Cue Stream.');
  }
  const show = createShow();
  show.settings = { ...show.settings, ...(data.settings || {}) };
  show.cueLists = (data.cueLists || []).map((l) => ({
    id: l.id || newId(),
    name: l.name || 'Cue List',
    cues: normalizeCues(l.cues || []),
  }));
  if (show.cueLists.length === 0) show.cueLists.push(createCueList());
  show.soundPad = normalizeSoundPad(data.soundPad);
  show.playlists = normalizePlaylists(data.playlists);
  return show;
}

function normalizeCues(cues) {
  return cues
    .filter((c) => c && CUE_TYPES[c.type])
    .map((c) => {
      const fresh = createCue(c.type, { id: c.id || newId() });
      const merged = { ...fresh, ...c };
      if (merged.type === 'group') merged.children = normalizeCues(c.children || []);
      if (merged.type === 'audio') merged.fx = normalizeFx(c.fx);
      if (!CONTINUE_MODES.includes(merged.continueMode)) merged.continueMode = 'none';
      return merged;
    });
}

// Gives every cue in a subtree a fresh id (used for paste/duplicate), remapping internal targets.
export function reidCues(cues) {
  const map = new Map();
  const copy = cloneDeep(cues);
  const assign = (list) => {
    for (const c of list) {
      const nid = newId();
      map.set(c.id, nid);
      c.id = nid;
      if (c.type === 'group') assign(c.children);
    }
  };
  assign(copy);
  const remap = (list) => {
    for (const c of list) {
      if (c.target && map.has(c.target)) c.target = map.get(c.target);
      if (c.type === 'group') remap(c.children);
    }
  };
  remap(copy);
  return copy;
}
