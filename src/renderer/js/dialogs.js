// Modal dialogs: source properties, settings, destinations, OBS import, transform.
import { h, clear, icon, toast } from './dom.js';
import { SOURCE_TYPES } from './runtime.js';
import { CHAT_PLATFORMS } from './chat.js';

const L = window.SBLayout;

// ---------- generic modal ----------
export function modal({ title, body, actions = [], wide = false, onClose }) {
  const root = document.getElementById('modalRoot');
  const prevFocus = document.activeElement;
  const close = (result) => {
    back.remove();
    document.removeEventListener('keydown', onKey, true);
    if (prevFocus && prevFocus.focus) prevFocus.focus();
    if (onClose) onClose(result);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(null); }
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') {
      const primary = actions.find((a) => a.primary);
      if (primary) { e.preventDefault(); primary.onClick(close); }
    }
  };
  const box = h('div', { class: 'modal' + (wide ? ' modal-wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-head' },
      h('h2', null, title),
      h('button', { class: 'icon-btn', 'aria-label': 'Close', onClick: () => close(null) }, icon('close'))),
    h('div', { class: 'modal-body' }, body),
    actions.length ? h('div', { class: 'modal-actions' }, actions.map((a) =>
      h('button', { class: a.primary ? 'btn btn-primary' : a.danger ? 'btn btn-danger' : 'btn', onClick: () => a.onClick(close), disabled: a.disabled },
        a.label))) : null);
  const back = h('div', { class: 'modal-back', onMousedown: (e) => { if (e.target === back) close(null); } }, box);
  root.append(back);
  document.addEventListener('keydown', onKey, true);
  setTimeout(() => { const f = box.querySelector('input:not([type=checkbox]), select, textarea, button.btn-primary'); if (f) f.focus(); }, 30);
  return { close, box };
}

export function confirmDialog(message, { okLabel = 'OK', danger = false, detail } = {}) {
  return new Promise((resolve) => {
    modal({
      title: message,
      body: detail ? h('p', { class: 'muted' }, detail) : h('div'),
      actions: [
        { label: 'Cancel', onClick: (c) => c(false) },
        { label: okLabel, primary: !danger, danger, onClick: (c) => c(true) },
      ],
      onClose: (r) => resolve(!!r),
    });
  });
}

export function promptDialog(title, value = '', { okLabel = 'Save', label = 'Name' } = {}) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'text', value, 'aria-label': label });
    modal({
      title,
      body: field(label, input),
      actions: [
        { label: 'Cancel', onClick: (c) => c(null) },
        { label: okLabel, primary: true, onClick: (c) => c(input.value.trim()) },
      ],
      onClose: (r) => resolve(r || null),
    });
    setTimeout(() => input.select(), 40);
  });
}

// ---------- form helpers ----------
export function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'field-hint' }, hint) : null);
}
function check(label, checked, onChange) {
  const input = h('input', { type: 'checkbox', checked: !!checked, onChange: (e) => onChange(e.target.checked) });
  return h('label', { class: 'check' }, input, h('span', null, label));
}
function select(options, value, onChange) {
  const s = h('select', { onChange: (e) => onChange(e.target.value) }, options.map(([v, l]) => h('option', { value: v, selected: String(v) === String(value) }, l)));
  return s;
}
function num(value, onChange, { min, max, step = 1 } = {}) {
  return h('input', { type: 'number', value, min, max, step, onChange: (e) => onChange(parseFloat(e.target.value)) });
}
function text(value, onInput, attrs = {}) {
  return h('input', { type: 'text', value: value ?? '', onInput: (e) => onInput(e.target.value), ...attrs });
}

function cssColorToHexAlpha(c) {
  const m = /rgba?\(([^)]+)\)/.exec(c || '');
  if (m) {
    const [r, g, b, a = 1] = m[1].split(',').map((x) => parseFloat(x));
    return { hex: '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join(''), alpha: a };
  }
  if (/^#[0-9a-f]{6}$/i.test(c || '')) return { hex: c, alpha: 1 };
  return { hex: '#ffffff', alpha: 1 };
}
function hexAlphaToCss(hex, a) {
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${+(+a).toFixed(3)})`;
}
function colorField(label, value, onChange, withAlpha = true) {
  const { hex, alpha } = cssColorToHexAlpha(value);
  let cur = { hex, alpha };
  const picker = h('input', { type: 'color', value: hex, onInput: (e) => { cur.hex = e.target.value; onChange(hexAlphaToCss(cur.hex, cur.alpha)); } });
  const op = withAlpha ? h('input', { type: 'range', min: 0, max: 1, step: 0.01, value: alpha, 'aria-label': `${label} opacity`, onInput: (e) => { cur.alpha = parseFloat(e.target.value); onChange(hexAlphaToCss(cur.hex, cur.alpha)); } }) : null;
  return field(label, h('div', { class: 'row' }, picker, op));
}

// ---------- source properties ----------
export async function sourceProperties(app, src, { isNew = false } = {}) {
  const draft = JSON.parse(JSON.stringify(src));
  draft.settings = draft.settings || {};
  const s = draft.settings;
  const body = h('div', { class: 'form' });
  body.append(field('Name', text(draft.name, (v) => { draft.name = v; })));
  const extra = h('div', { class: 'form' });
  body.append(extra);

  switch (draft.type) {
    case 'screen': {
      const grid = h('div', { class: 'capture-grid' }, h('p', { class: 'muted' }, 'Looking for screens and windows…'));
      extra.append(grid);
      if (app.platform === 'darwin' && app.screenAccess !== 'granted') {
        extra.append(h('div', { class: 'notice' }, 'macOS needs Screen Recording permission for Stream Buddy. ',
          h('button', { class: 'link', onClick: () => window.api.openScreenSettings() }, 'Open Privacy settings'),
          ' then restart the app.'));
      }
      if (app.platform === 'win32') extra.append(check('Capture system audio with the screen', s.captureAudio, (v) => { s.captureAudio = v; }));
      window.api.captureSources().then((list) => {
        clear(grid);
        if (!list.length) grid.append(h('p', { class: 'muted' }, 'No screens or windows found.'));
        for (const c of list) {
          const tile = h('button', { class: 'capture-tile' + (c.id === s.captureId ? ' selected' : ''), type: 'button', onClick: () => {
            s.captureId = c.id; s.captureName = c.name; s.captureKind = c.kind;
            grid.querySelectorAll('.capture-tile').forEach((t) => t.classList.remove('selected'));
            tile.classList.add('selected');
          } },
          c.thumb ? h('img', { src: c.thumb, alt: '' }) : h('div', { class: 'thumb-empty' }),
          h('span', null, (c.kind === 'screen' ? '🖥 ' : '') + c.name));
          grid.append(tile);
        }
      }).catch((e) => { clear(grid); grid.append(h('p', { class: 'error' }, e.message)); });
      break;
    }
    case 'camera': {
      const sel = h('select', { 'aria-label': 'Camera' }, h('option', null, 'Loading…'));
      extra.append(field('Device', sel));
      extra.append(field('Resolution', select([['1280x720', '1280×720'], ['1920x1080', '1920×1080'], ['3840x2160', '3840×2160']], s.resolution || '1920x1080', (v) => { s.resolution = v; })));
      await window.api.askMedia('camera');
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      clear(sel);
      devs.forEach((d, i) => sel.append(h('option', { value: d.deviceId, selected: d.deviceId === s.deviceId }, d.label || `Camera ${i + 1}`)));
      if (!s.deviceId && devs[0]) { s.deviceId = devs[0].deviceId; s.label = devs[0].label; }
      sel.addEventListener('change', () => { const d = devs.find((x) => x.deviceId === sel.value); s.deviceId = d.deviceId; s.label = d.label; });
      break;
    }
    case 'audio_in': {
      const sel = h('select', { 'aria-label': 'Audio input' });
      extra.append(field('Device', sel));
      extra.append(check('Noise suppression', s.noiseSuppression, (v) => { s.noiseSuppression = v; }));
      extra.append(check('Always on (play in every scene)', draft.global, (v) => { draft.global = v; }));
      await window.api.askMedia('microphone');
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
      devs.forEach((d, i) => sel.append(h('option', { value: d.deviceId, selected: d.deviceId === s.deviceId }, d.label || `Input ${i + 1}`)));
      if (!s.deviceId && devs[0]) { s.deviceId = devs[0].deviceId; s.label = devs[0].label; }
      sel.addEventListener('change', () => { const d = devs.find((x) => x.deviceId === sel.value); s.deviceId = d.deviceId; s.label = d.label; });
      break;
    }
    case 'audio_out':
      extra.append(h('p', { class: 'muted' }, app.platform === 'win32'
        ? 'Captures everything you hear on this computer.'
        : 'macOS can’t capture desktop audio directly. Install a free loopback device such as BlackHole, route your audio to it, and add it as a Microphone source.'));
      extra.append(check('Always on (play in every scene)', draft.global, (v) => { draft.global = v; }));
      break;
    case 'image': {
      const path = text(s.file, (v) => { s.file = v; }, { 'aria-label': 'Image file' });
      extra.append(field('Image file', h('div', { class: 'row' }, path, h('button', { class: 'btn', type: 'button', onClick: async () => { const f = await window.api.openFile('image'); if (f) { s.file = f; path.value = f; } } }, 'Browse…'))));
      break;
    }
    case 'media': {
      const path = text(s.file, (v) => { s.file = v; }, { 'aria-label': 'Media file' });
      extra.append(field('File', h('div', { class: 'row' }, path, h('button', { class: 'btn', type: 'button', onClick: async () => { const f = await window.api.openFile('media'); if (f) { s.file = f; path.value = f; s.url = ''; urlIn.value = ''; } } }, 'Browse…'))));
      const urlIn = text(s.url, (v) => { s.url = v; }, { placeholder: 'https://…' });
      extra.append(field('Or a URL', urlIn, 'Leave empty to use the file above'));
      extra.append(check('Loop', s.loop, (v) => { s.loop = v; }));
      extra.append(check('Restart when the scene becomes active', s.restartOnActivate !== false, (v) => { s.restartOnActivate = v; }));
      break;
    }
    case 'text': {
      extra.append(field('Text', h('textarea', { rows: 3, onInput: (e) => { s.text = e.target.value; } }, s.text || '')));
      extra.append(h('div', { class: 'grid2' },
        field('Font', text(s.font || 'Arial', (v) => { s.font = v; }, { list: 'fontList' })),
        field('Size', num(s.size || 64, (v) => { s.size = v; }, { min: 6, max: 512 }))));
      extra.append(h('datalist', { id: 'fontList' }, ['Arial', 'Helvetica', 'Segoe UI', 'Verdana', 'Georgia', 'Times New Roman', 'Courier New', 'Impact', 'Trebuchet MS', 'Futura', 'Avenir', 'Menlo', 'Consolas'].map((f) => h('option', { value: f }))));
      extra.append(h('div', { class: 'row' }, check('Bold', s.bold, (v) => { s.bold = v; }), check('Italic', s.italic, (v) => { s.italic = v; })));
      extra.append(colorField('Color', s.color || '#ffffff', (v) => { s.color = v; }));
      extra.append(field('Alignment', select([['left', 'Left'], ['center', 'Center'], ['right', 'Right']], s.align || 'left', (v) => { s.align = v; })));
      extra.append(check('Outline', s.outline, (v) => { s.outline = v; }));
      extra.append(h('div', { class: 'grid2' },
        colorField('Outline color', s.outlineColor || '#000000', (v) => { s.outlineColor = v; }, false),
        field('Outline size', num(s.outlineSize || 2, (v) => { s.outlineSize = v; }, { min: 1, max: 40 }))));
      break;
    }
    case 'color': {
      extra.append(colorField('Color', s.color || 'rgba(209, 209, 209, 1)', (v) => { s.color = v; }));
      const H = app.settings.canvases.horizontal;
      extra.append(h('div', { class: 'grid2' },
        field('Width', num(s.width || H.width, (v) => { s.width = v; }, { min: 1 })),
        field('Height', num(s.height || H.height, (v) => { s.height = v; }, { min: 1 }))));
      break;
    }
    case 'browser': {
      extra.append(field('URL', text(s.url, (v) => { s.url = v; }, { placeholder: 'https://streamlabs.com/alert-box/…' })));
      extra.append(h('div', { class: 'grid3' },
        field('Width', num(s.width || 800, (v) => { s.width = v; }, { min: 16, max: 4096 })),
        field('Height', num(s.height || 600, (v) => { s.height = v; }, { min: 16, max: 4096 })),
        field('FPS', num(s.fps || 30, (v) => { s.fps = v; }, { min: 1, max: 60 }))));
      extra.append(field('Custom CSS', h('textarea', { rows: 3, onInput: (e) => { s.css = e.target.value; } }, s.css || '')));
      extra.append(check('Play page audio through my speakers', s.playAudio, (v) => { s.playAudio = v; }));
      extra.append(h('p', { class: 'field-hint' }, app.platform === 'win32'
        ? 'Page audio isn’t mixed into the stream directly. Turn this on and add Desktop audio to send alert sounds to your stream.'
        : 'Page audio isn’t mixed into the stream directly; route it through a loopback device to include alert sounds.'));
      if (!isNew) extra.append(h('button', { class: 'btn', type: 'button', onClick: () => window.api.browser.refresh(src.id) }, icon('refresh'), ' Refresh page'));
      break;
    }
    case 'chat':
      extra.append(h('p', { class: 'muted' }, 'Shows the combined chat from every connected platform. Connect chats in Settings → Chat.'));
      extra.append(h('div', { class: 'grid3' },
        field('Width', num(s.width || 520, (v) => { s.width = v; }, { min: 100, max: 3840 })),
        field('Height', num(s.height || 720, (v) => { s.height = v; }, { min: 100, max: 3840 })),
        field('Text size', num(s.size || 30, (v) => { s.size = v; }, { min: 10, max: 120 }))));
      extra.append(h('div', { class: 'grid2' },
        field('Messages shown', num(s.maxMessages || 12, (v) => { s.maxMessages = v; }, { min: 1, max: 50 })),
        field('Hide messages after (seconds, 0 = never)', num(s.fadeAfter || 0, (v) => { s.fadeAfter = v; }, { min: 0, max: 600 }))));
      extra.append(colorField('Bubble background', s.background || 'rgba(10, 14, 20, 0.55)', (v) => { s.background = v; }));
      extra.append(colorField('Text color', s.textColor || '#ffffff', (v) => { s.textColor = v; }, false));
      extra.append(check('Show platform color dot', s.showPlatform !== false, (v) => { s.showPlatform = v; }));
      break;
    case 'scene':
      extra.append(h('p', { class: 'muted' }, 'This scene is shown as a layer. Its layout comes from its own horizontal arrangement.'));
      break;
    case 'unsupported':
      extra.append(h('p', { class: 'muted' }, `This came from an OBS source type (${src.obsType || 'unknown'}) that Stream Buddy can’t render. Replace it with a supported source.`));
      break;
    default: break;
  }

  return new Promise((resolve) => {
    modal({
      title: isNew ? `Add ${SOURCE_TYPES[draft.type].label.toLowerCase()}` : `${src.name} properties`,
      body,
      wide: draft.type === 'screen',
      actions: [
        { label: 'Cancel', onClick: (c) => c(null) },
        { label: isNew ? 'Add source' : 'Save', primary: true, onClick: (c) => c(draft) },
      ],
      onClose: (r) => resolve(r),
    });
  });
}

// ---------- transform dialog ----------
export function transformDialog(app, item, key) {
  const tk = key === 'horizontal' ? 'h' : 'v';
  const t = app.compositor.transform(item, key);
  if (!t) { toast('This layer is still loading.'); return; }
  const d = JSON.parse(JSON.stringify(t));
  d.crop = d.crop || { l: 0, t: 0, r: 0, b: 0 };
  const r2 = (v) => Math.round(v * 100) / 100;
  const body = h('div', { class: 'form' },
    h('div', { class: 'grid4' },
      field('X', num(r2(d.x), (v) => { d.x = v; })), field('Y', num(r2(d.y), (v) => { d.y = v; })),
      field('Width', num(r2(d.w), (v) => { d.w = v; }, { min: 1 })), field('Height', num(r2(d.h), (v) => { d.h = v; }, { min: 1 }))),
    h('div', { class: 'grid2' },
      field('Rotation (°)', num(d.rot || 0, (v) => { d.rot = v; }, { min: -360, max: 360 })),
      field('Fit content', select([['stretch', 'Stretch to box'], ['contain', 'Fit inside box'], ['cover', 'Fill box (crop overflow)']], d.fit || 'stretch', (v) => { d.fit = v; }))),
    h('div', { class: 'grid4' },
      field('Crop left', num(d.crop.l, (v) => { d.crop.l = v; }, { min: 0 })), field('Crop top', num(d.crop.t, (v) => { d.crop.t = v; }, { min: 0 })),
      field('Crop right', num(d.crop.r, (v) => { d.crop.r = v; }, { min: 0 })), field('Crop bottom', num(d.crop.b, (v) => { d.crop.b = v; }, { min: 0 }))),
    h('div', { class: 'row' }, check('Flip horizontally', d.flipH, (v) => { d.flipH = v; }), check('Flip vertically', d.flipV, (v) => { d.flipV = v; })));
  modal({
    title: `Edit ${key} transform`,
    body,
    actions: [
      { label: 'Cancel', onClick: (c) => c() },
      { label: 'Apply', primary: true, onClick: (c) => { item[tk] = { ...t, ...d }; app.commit(); c(); } },
    ],
  });
}

// ---------- destination editor ----------
export function destinationDialog(app, dest, canvasKey) {
  const presets = app.presets;
  const d = dest ? { ...dest } : { platform: 'twitch', canvas: canvasKey || 'horizontal', enabled: true, name: '', server: presets.twitch.server };
  let key;
  let keyDirty = false;
  const serverIn = text(d.server, (v) => { d.server = v; }, { placeholder: 'rtmp://…', 'aria-label': 'Server URL' });
  const nameIn = text(d.name, (v) => { d.name = v; }, { placeholder: presets[d.platform].label });
  const hint = h('span', { class: 'field-hint' }, presets[d.platform].hint || '');
  const keyIn = h('input', { type: 'password', placeholder: dest && dest.hasKey ? '•••••••• (saved — type to replace)' : 'Paste your stream key', autocomplete: 'off', onInput: (e) => { key = e.target.value; keyDirty = true; } });
  const reveal = dest && dest.hasKey ? h('button', { class: 'btn', type: 'button', onClick: async () => {
    if (keyIn.type === 'text') { keyIn.type = 'password'; reveal.textContent = 'Show'; return; }
    if (!keyDirty) keyIn.value = await window.api.revealKey(dest.id);
    keyIn.type = 'text'; reveal.textContent = 'Hide';
  } }, 'Show') : null;
  const platSel = select(Object.entries(presets).map(([k, p]) => [k, p.label]), d.platform, (v) => {
    const prevPreset = presets[d.platform];
    d.platform = v;
    const p = presets[v];
    if (!d.server || d.server === prevPreset.server) { d.server = p.server; serverIn.value = p.server; }
    nameIn.placeholder = p.label;
    hint.textContent = p.hint || '';
    if (!dest) { d.canvas = p.canvas; canvSel.value = p.canvas; }
  });
  const canvSel = select([['horizontal', 'Horizontal (16:9)'], ['vertical', 'Vertical (9:16)']], d.canvas, (v) => { d.canvas = v; });
  const body = h('div', { class: 'form' },
    h('div', { class: 'grid2' }, field('Platform', platSel), field('Canvas', canvSel)),
    field('Name', nameIn),
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Server URL'), serverIn, hint),
    field('Stream key', h('div', { class: 'row' }, keyIn, reveal), 'Stored encrypted on this computer.'));
  const actions = [];
  if (dest) actions.push({ label: 'Delete', danger: true, onClick: async (c) => { app.settings = await window.api.deleteDestination(dest.id); app.renderAll(); c(); } });
  actions.push({ label: 'Cancel', onClick: (c) => c() });
  actions.push({ label: dest ? 'Save' : 'Add destination', primary: true, onClick: async (c) => {
    if (!d.server) { toast('Enter the server URL from your platform’s stream settings.', 'error'); return; }
    if (!dest && !key) { toast('Paste your stream key.', 'error'); return; }
    d.name = d.name || presets[d.platform].label;
    app.settings = await window.api.upsertDestination(d, keyDirty ? key : undefined);
    app.renderAll();
    c();
  } });
  modal({ title: dest ? `Edit ${dest.name}` : 'Add a destination', body, actions });
}

// ---------- settings ----------
export function settingsDialog(app, tab = 'destinations') {
  const s = JSON.parse(JSON.stringify(app.settings));
  const live = app.isEncoding();
  const tabs = [['destinations', 'Destinations'], ['chat', 'Chat'], ['video', 'Video'], ['output', 'Encoding'], ['recording', 'Recording'], ['audio', 'Audio'], ['about', 'About']];
  s.chat = s.chat || { connections: [] };
  s.chat.connections = s.chat.connections || [];
  const nav = h('nav', { class: 'tabs', role: 'tablist' });
  const pane = h('div', { class: 'tab-pane' });
  const show = (id) => {
    nav.querySelectorAll('button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === id)));
    clear(pane).append(render(id));
  };
  tabs.forEach(([id, label]) => nav.append(h('button', { role: 'tab', dataset: { tab: id }, onClick: () => show(id) }, label)));

  function canvasForm(key, label) {
    const c = s.canvases[key];
    const presetsH = key === 'horizontal'
      ? [['1920x1080', '1920×1080'], ['1280x720', '1280×720'], ['2560x1440', '2560×1440'], ['3840x2160', '3840×2160']]
      : [['1080x1920', '1080×1920'], ['720x1280', '720×1280'], ['1440x2560', '1440×2560']];
    return h('fieldset', { class: `canvas-set canvas-${key}`, disabled: live },
      h('legend', null, label),
      h('div', { class: 'grid2' },
        field('Canvas size', select(presetsH, `${c.width}x${c.height}`, (v) => { const [w, hh] = v.split('x').map(Number); c.width = w; c.height = hh; c.outWidth = w; c.outHeight = hh; })),
        field('Stream size', select(presetsH, `${c.outWidth}x${c.outHeight}`, (v) => { const [w, hh] = v.split('x').map(Number); c.outWidth = w; c.outHeight = hh; }), 'Scaled down from the canvas if smaller')),
      h('div', { class: 'grid2' },
        field('Frame rate', select([[24, '24'], [25, '25'], [30, '30'], [48, '48'], [50, '50'], [60, '60']], c.fps, (v) => { c.fps = parseInt(v, 10); })),
        field('Video bitrate (kbps)', num(c.videoBitrate, (v) => { c.videoBitrate = v; }, { min: 500, max: 50000, step: 100 }), 'Twitch max 6000, YouTube 1080p ~8000')));
  }

  function render(id) {
    switch (id) {
      case 'destinations': {
        const list = h('div', { class: 'dest-list' });
        if (!app.settings.destinations.length) list.append(h('p', { class: 'muted' }, 'Add each platform you want to go live on. Every destination streams from either the horizontal or the vertical canvas.'));
        for (const d of app.settings.destinations) {
          list.append(h('div', { class: `dest-row canvas-${d.canvas}` },
            h('span', { class: 'canvas-dot' }),
            h('div', { class: 'dest-meta' }, h('strong', null, d.name), h('span', { class: 'muted' }, `${app.presets[d.platform]?.label || d.platform} · ${d.canvas === 'vertical' ? 'Vertical' : 'Horizontal'}${d.hasKey ? '' : ' · no key'}`)),
            h('button', { class: 'btn', onClick: () => { closeRef.close(); destinationDialog(app, d); } }, 'Edit')));
        }
        return h('div', { class: 'form' }, list, h('div', { class: 'row' },
          h('button', { class: 'btn btn-primary', onClick: () => { closeRef.close(); destinationDialog(app, null, 'horizontal'); } }, icon('plus'), ' Add destination')));
      }
      case 'chat': {
        const list = h('div', { class: 'dest-list' });
        const redraw = () => {
          clear(list);
          if (!s.chat.connections.length) list.append(h('p', { class: 'muted' }, 'No chats connected yet.'));
          s.chat.connections.forEach((c) => {
            const p = CHAT_PLATFORMS[c.platform] || CHAT_PLATFORMS.custom;
            list.append(h('div', { class: 'dest-row' },
              h('span', { class: 'canvas-dot', style: { background: p.color } }),
              h('div', { class: 'dest-meta' }, h('strong', null, c.label || p.label), h('span', { class: 'muted' }, c.channel)),
              h('button', { class: 'btn', onClick: () => { s.chat.connections = s.chat.connections.filter((x) => x !== c); redraw(); } }, 'Remove')));
          });
        };
        redraw();
        const add = { platform: 'twitch', channel: '' };
        const chIn = text('', (v) => { add.channel = v; }, { placeholder: CHAT_PLATFORMS.twitch.placeholder, 'aria-label': 'Channel' });
        const chLabel = h('span', { class: 'field-label' }, CHAT_PLATFORMS.twitch.ask);
        const platSel = select(Object.entries(CHAT_PLATFORMS).map(([k, p]) => [k, p.label]), add.platform, (v) => {
          add.platform = v; chIn.placeholder = CHAT_PLATFORMS[v].placeholder; chLabel.textContent = CHAT_PLATFORMS[v].ask;
        });
        const hookIn = text(s.chat.discordWebhook || '', (v) => { s.chat.discordWebhook = v.trim(); }, { placeholder: 'https://discord.com/api/webhooks/…' });
        return h('div', { class: 'form' },
          h('p', { class: 'muted' }, 'Connected chats appear in the Chat panel: each in its own tab (sign in there to reply) and merged together under All. Add a “Chat on stream” source to show them on your canvases.'),
          list,
          h('div', { class: 'add-chat' },
            field('Platform', platSel),
            h('label', { class: 'field' }, chLabel, chIn),
            h('button', { class: 'btn btn-primary', onClick: () => {
              if (!add.channel.trim()) { toast('Enter a channel, username or link.', 'error'); return; }
              s.chat.connections.push({ id: L.uid('chat'), platform: add.platform, channel: add.channel.trim() });
              add.channel = ''; chIn.value = ''; redraw();
            } }, icon('plus'), ' Add chat')),
          h('fieldset', null, h('legend', null, 'Discord'),
            h('p', { class: 'field-hint' }, 'To read and reply in a Discord channel, add it above with its channel link. To post a message to your server when you go live, paste a webhook (Server Settings → Integrations → Webhooks → New Webhook → Copy URL).'),
            field('Webhook URL', hookIn),
            check('Post when I go live', s.chat.announce !== false, (v) => { s.chat.announce = v; }),
            field('Message', text(s.chat.announceText || '🔴 I’m live now!', (v) => { s.chat.announceText = v; })),
            h('div', { class: 'row' }, h('button', { class: 'btn', onClick: async () => {
              if (!s.chat.discordWebhook) { toast('Paste a webhook URL first.', 'error'); return; }
              try { await window.api.chatAnnounce(s.chat.discordWebhook, 'Stream Buddy test message ✅'); toast('Test message sent to Discord', 'ok'); } catch (e) { toast(e.message, 'error'); }
            } }, 'Send test message'))));
      }
      case 'video':
        return h('div', { class: 'form' },
          live ? h('div', { class: 'notice' }, 'Stop streaming and recording to change video settings.') : null,
          canvasForm('horizontal', 'Horizontal canvas'),
          canvasForm('vertical', 'Vertical canvas'),
          field('Scene transition', select([['fade', 'Fade'], ['cut', 'Cut']], s.transition.type, (v) => { s.transition.type = v; })),
          field('Transition duration (ms)', num(s.transition.duration, (v) => { s.transition.duration = v; }, { min: 50, max: 3000, step: 50 })));
      case 'output': {
        const encs = [['auto', `Automatic (${(app.encoders[0] || { label: 'x264' }).label})`], ...app.encoders.map((e) => [e.id, e.label])];
        return h('div', { class: 'form' },
          !app.ffmpegOk ? h('div', { class: 'notice error' }, 'FFmpeg could not be started, so streaming and recording are unavailable. ', app.ffmpegError || '') : null,
          h('fieldset', { disabled: live, class: 'plain' },
            field('Video encoder', select(encs, s.encoder, (v) => { s.encoder = v; }), 'Hardware encoders use far less CPU. Each canvas gets its own encoder.'),
            field('x264 speed preset', select(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'].map((p) => [p, p]), s.preset, (v) => { s.preset = v; }), 'Only used with the software encoder. Faster = less CPU, lower quality.'),
            field('Audio bitrate (kbps)', select([[96, '96'], [128, '128'], [160, '160'], [192, '192'], [256, '256'], [320, '320']], s.audioBitrate, (v) => { s.audioBitrate = parseInt(v, 10); }))));
      }
      case 'recording': {
        const dirIn = text(s.recording.dir, (v) => { s.recording.dir = v; });
        return h('div', { class: 'form' },
          field('Save recordings to', h('div', { class: 'row' }, dirIn, h('button', { class: 'btn', onClick: async () => { const d = await window.api.chooseDir(s.recording.dir); if (d) { s.recording.dir = d; dirIn.value = d; } } }, 'Choose…'))),
          field('Format', select([['mkv', 'MKV (safe if the app crashes)'], ['mp4', 'MP4 (converted when recording stops)']], s.recording.format, (v) => { s.recording.format = v; })),
          h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Record button records'),
            check('Horizontal canvas', s.recording.canvases.horizontal, (v) => { s.recording.canvases.horizontal = v; }),
            check('Vertical canvas', s.recording.canvases.vertical, (v) => { s.recording.canvases.vertical = v; })));
      }
      case 'audio': {
        const sel = h('select', { onChange: (e) => { s.monitorDeviceId = e.target.value; } }, h('option', { value: 'default' }, 'System default'));
        navigator.mediaDevices.enumerateDevices().then((ds) => ds.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default').forEach((d) => sel.append(h('option', { value: d.deviceId, selected: d.deviceId === s.monitorDeviceId }, d.label || 'Output'))));
        return h('div', { class: 'form' }, field('Monitoring device', sel, 'Where sources play when you turn on monitoring (the headphones button in the mixer).'));
      }
      case 'about':
        return h('div', { class: 'form about' },
          h('p', null, h('strong', null, `Stream Buddy ${app.version}`)),
          h('p', { class: 'muted' }, 'Stream horizontally and vertically at the same time, to as many platforms as you like.'),
          h('p', null, h('button', { class: 'link', onClick: () => window.api.openExternal('https://github.com/ohnomediaowen/Streambuddy') }, 'github.com/ohnomediaowen/Streambuddy')),
          h('p', { class: 'muted' }, 'Encoding by FFmpeg (LGPL/GPL). Built with Electron.'));
      default: return h('div');
    }
  }

  const body = h('div', { class: 'settings' }, nav, pane);
  const closeRef = modal({
    title: 'Settings', body, wide: true,
    actions: [
      { label: 'Cancel', onClick: (c) => c() },
      { label: 'Save', primary: true, onClick: async (c) => { const { destinations, ...rest } = s; await app.applySettings(rest); c(); } },
    ],
  });
  show(tab);
}

// ---------- OBS import ----------
export async function obsImportDialog(app) {
  const found = await window.api.findObs();
  const H = app.settings.canvases.horizontal;
  const opts = { file: null, baseWidth: found.baseWidth || H.width, baseHeight: found.baseHeight || H.height, matchCanvas: true };
  const list = h('div', { class: 'obs-list' });
  const fileLabel = h('span', { class: 'muted' }, 'No file chosen');
  if (found.collections.length) {
    found.collections.forEach((c, i) => {
      const id = 'obsc' + i;
      list.append(h('label', { class: 'radio', for: id },
        h('input', { type: 'radio', name: 'obsc', id, value: c.file, onChange: () => { opts.file = c.file; fileLabel.textContent = 'No file chosen'; } }),
        h('span', null, c.name)));
    });
  } else {
    list.append(h('p', { class: 'muted' }, 'No OBS installation found on this computer. Choose a scene collection file exported from OBS (Scene Collection → Export).'));
  }
  const body = h('div', { class: 'form' },
    h('p', null, 'Bring your OBS scenes over. Sources, positions and sizes are kept; a vertical layout is created for every scene so you can fine-tune it.'),
    found.collections.length ? field('Scene collections found in OBS', list) : list,
    field('Or choose a file', h('div', { class: 'row' }, h('button', { class: 'btn', onClick: async () => {
      const f = await window.api.openFile('obs');
      if (f) { opts.file = f; fileLabel.textContent = f; list.querySelectorAll('input').forEach((i) => { i.checked = false; }); }
    } }, 'Browse…'), fileLabel)),
    h('div', { class: 'grid2' },
      field('OBS base canvas width', num(opts.baseWidth, (v) => { opts.baseWidth = v; }, { min: 16 })),
      field('OBS base canvas height', num(opts.baseHeight, (v) => { opts.baseHeight = v; }, { min: 16 }))),
    found.baseWidth ? h('p', { class: 'field-hint' }, `Detected from your OBS profile: ${found.baseWidth}×${found.baseHeight}.`) : null,
    check('Set my horizontal canvas to the same size', opts.matchCanvas, (v) => { opts.matchCanvas = v; }),
    h('p', { class: 'field-hint' }, 'Your current scenes are backed up before importing.'));

  modal({
    title: 'Import from OBS', body,
    actions: [
      { label: 'Cancel', onClick: (c) => c() },
      { label: 'Import', primary: true, onClick: async (c) => {
        if (!opts.file) { toast('Choose a scene collection first.', 'error'); return; }
        try {
          if (opts.matchCanvas && (opts.baseWidth !== H.width || opts.baseHeight !== H.height)) {
            await app.applySettings({ canvases: { horizontal: { width: opts.baseWidth, height: opts.baseHeight, outWidth: Math.min(H.outWidth, opts.baseWidth), outHeight: Math.round(Math.min(H.outWidth, opts.baseWidth) * opts.baseHeight / opts.baseWidth) } } });
          }
          const res = await window.api.importObs({ file: opts.file, baseWidth: opts.baseWidth, baseHeight: opts.baseHeight });
          c();
          await app.loadCollection(res.collection, true);
          const needs = Object.values(res.collection.sources).filter((x) => x.needsSetup).length;
          showImportSummary(res, needs);
        } catch (e) {
          toast(`Import failed: ${e.message}`, 'error', 8000);
        }
      } },
    ],
  });
}

function showImportSummary(res, needs) {
  const body = h('div', { class: 'form' },
    h('p', null, `Imported ${res.stats.scenes} scene${res.stats.scenes === 1 ? '' : 's'} and ${res.stats.sources - res.stats.scenes} source${res.stats.sources - res.stats.scenes === 1 ? '' : 's'}.`),
    needs ? h('p', null, `${needs} capture device${needs === 1 ? '' : 's'} were matched automatically where possible. Sources marked with `, icon('warn', 14), ' need you to pick the screen, window or device in their properties.') : null,
    res.warnings.length ? h('ul', { class: 'warn-list' }, res.warnings.map((w) => h('li', null, w))) : null);
  modal({ title: 'Import complete', body, actions: [{ label: 'Done', primary: true, onClick: (c) => c() }] });
}

// ---------- context menu ----------
export function contextMenu(x, y, items) {
  document.querySelectorAll('.ctx-menu').forEach((m) => m.remove());
  const menu = h('div', { class: 'ctx-menu', role: 'menu' });
  for (const it of items) {
    if (it === '-') { menu.append(h('div', { class: 'ctx-sep', role: 'separator' })); continue; }
    menu.append(h('button', { role: 'menuitem', disabled: it.disabled, onClick: () => { menu.remove(); it.action(); } }, it.label));
  }
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
  const off = (e) => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('mousedown', off, true); } };
  setTimeout(() => document.addEventListener('mousedown', off, true), 0);
  const first = menu.querySelector('button:not([disabled])');
  if (first) first.focus();
  menu.addEventListener('keydown', (e) => {
    const btns = [...menu.querySelectorAll('button:not([disabled])')];
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
    if (e.key === 'Escape') menu.remove();
  });
}

export { L };
