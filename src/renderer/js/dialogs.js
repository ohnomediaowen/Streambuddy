// Modal dialogs: source properties, settings, destinations, OBS import, transform.
import { h, clear, icon, toast } from './dom.js';
import { SOURCE_TYPES } from './runtime.js';
import { CHAT_PLATFORMS } from './chat.js';
import { titleAccountsBlock } from './titles.js';
import { qrSvg } from './qr.js';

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

// "Ctrl+Shift+F1" style name for a key press, or '' for a lone modifier. Plain keys that
// already do something in the studio (Space, Enter, arrows, Delete, Escape, Tab) are left alone.
export function keyCombo(e) {
  const k = e.key;
  if (!k || ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock'].includes(k)) return '';
  const name = k === ' ' ? 'Space' : k.length === 1 ? k.toUpperCase() : k;
  const mods = [e.ctrlKey && 'Ctrl', e.metaKey && 'Cmd', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
  const reserved = ['Space', 'Enter', 'Escape', 'Tab', 'Delete', 'Backspace', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
  if (!mods.length && reserved.includes(name)) return '';
  return [...mods, name].join('+');
}

// Asks for a key combination. Resolves to the combo, '' to clear it, or null when cancelled.
export function hotkeyDialog(title, current = '') {
  return new Promise((resolve) => {
    let combo = current;
    const shown = h('div', { class: 'hotkey-box', tabIndex: 0 }, current || 'Press a key…');
    const onKey = (e) => {
      if (e.key === 'Escape' || e.key === 'Enter') return; // the dialog's own keys
      e.preventDefault(); e.stopPropagation();
      const c = keyCombo(e);
      if (c) { combo = c; shown.textContent = c; }
    };
    const { box } = modal({
      title,
      body: h('div', null, h('p', { class: 'muted' }, 'Press the key or combination for this scene (for example F1 or Ctrl+1). Works while Cue Stream is focused, in the Studio tab.'), shown),
      actions: [
        { label: 'Clear', danger: true, onClick: (c) => c('') },
        { label: 'Cancel', onClick: (c) => c(null) },
        { label: 'Save', primary: true, onClick: (c) => c(combo) },
      ],
      onClose: (r) => { document.removeEventListener('keydown', onKey, true); resolve(r === undefined ? null : r); },
    });
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => shown.focus(), 40);
    void box;
  });
}

// Stinger transition: a video over the switch, with the scenes changing at its transition point.
export function stingerDialog(current) {
  return new Promise((resolve) => {
    const s = { file: current.file || '', point: current.point ?? 500 };
    const path = h('input', { type: 'text', value: s.file, readOnly: true, placeholder: 'No video chosen' });
    modal({
      title: 'Stinger transition',
      body: h('div', { class: 'form' },
        h('p', { class: 'muted' }, 'A short video (with or without transparency, e.g. a WebM with alpha) plays over the switch. Its sound goes out on the stream.'),
        field('Video', h('div', { class: 'row' }, path, h('button', { class: 'btn', type: 'button', onClick: async () => { const f = await window.api.openFile('media'); if (f) { s.file = f; path.value = f; } } }, 'Browse…'))),
        field('Transition point (ms)', num(s.point, (v) => { s.point = Math.max(0, v || 0); }, { min: 0, max: 20000, step: 10 }), 'When the scenes change, counted from the start of the video. Usually when the stinger covers the whole frame.')),
      actions: [
        { label: 'Cancel', onClick: (c) => c(null) },
        { label: 'Save', primary: true, onClick: (c) => c({ ...s }) },
      ],
      onClose: (r) => resolve(r || null),
    });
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
        extra.append(h('div', { class: 'notice' }, 'macOS needs Screen Recording permission for Cue Stream. ',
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
      extra.append(h('p', { class: 'field-hint' },
        'Iriun Webcam, NDI (through the free NDI Tools “NDI Webcam Input” / “NDI Virtual Input”), Camo, OBS Virtual Camera and capture cards all appear in this list once their app is running. For several iPhones over Wi-Fi without an app, use a Phone camera source.'));
      break;
    }
    case 'phone': {
      const list = h('div', { class: 'phone-pick' });
      const draw = () => {
        clear(list);
        const phones = app.phones.list();
        if (!phones.length) list.append(h('p', { class: 'muted' }, 'No phones yet. Connect one first; it appears here as soon as its camera page opens.'));
        for (const p of phones) {
          list.append(h('label', { class: 'phone-row' + (p.id === s.phoneId ? ' selected' : '') },
            h('input', { type: 'radio', name: 'phonePick', checked: p.id === s.phoneId, onChange: () => { s.phoneId = p.id; s.phoneName = p.name; if (!draft.name || /^Phone camera( \d+)?$/.test(draft.name)) { draft.name = p.name; nameIn.value = p.name; } draw(); } }),
            h('span', { class: 'dot ' + (p.streaming ? 'on' : p.connected ? 'idle' : 'off') }),
            h('span', null, h('strong', null, p.name), h('span', { class: 'muted' }, ` ${p.model || ''} · ${p.streaming ? 'sending video' : p.connected ? 'page open, camera not started' : 'offline'}`))));
        }
      };
      const nameIn = body.querySelector('input');
      draw();
      const off = app.phones.onChange(draw);
      extra.append(field('Phone', list));
      extra.append(h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onClick: () => phonesDialog(app) }, icon('qr'), ' Connect a phone…')));
      extra.append(check('Use the phone’s microphone if it sends one', s.useAudio !== false, (v) => { s.useAudio = v; }));
      draft.__cleanup = off;
      break;
    }
    case 'cuecam': {
      extra.append(field('CueCam camera', select([1,2,3,4,5,6,7,8].map((n) => [n, 'Camera ' + n]), s.slot || 1, (v) => { s.slot = Number(v); })));
      extra.append(field('CueCam port', num(s.port || 5757, (v) => { s.port = v; }, { min: 1024, max: 65535 }), 'The port shown in the CueCam app (5757 unless you changed it).'));
      extra.append(h('p', { class: 'field-hint' }, 'Plays the camera in that CueCam slot directly (low latency) and follows CueCam’s rotate / mirror / flip and its Camera 1–4 order. CueCam must be running on this computer; phones connect to CueCam, not to Cue Stream. Don’t use a Browser source for CueCam — it is much slower.'));
      break;
    }
    case 'show_video': {
      const H = app.settings.canvases.horizontal;
      extra.append(h('p', { class: 'muted' }, 'Shows what the video and image cues in the Show tab are playing, with their fades. Their sound goes to this source’s mixer channel. Add it to any scene; every Show video source shows the same picture.'));
      extra.append(h('div', { class: 'grid2' },
        field('Width', num(s.width || H.width, (v) => { s.width = v; }, { min: 16, max: 7680 })),
        field('Height', num(s.height || H.height, (v) => { s.height = v; }, { min: 16, max: 4320 }))));
      extra.append(colorField('Background while a cue plays', s.background || 'rgba(0, 0, 0, 0)', (v) => { s.background = /,\s*0\)$/.test(v) ? '' : v; }));
      break;
    }
    case 'show_audio':
      extra.append(field('Sound from', select([['all', 'Everything (cues, sound pad and playlist)'], ['cues', 'Cue list only'], ['pad', 'Sound pad only'], ['playlist', 'Playlist only']], s.bus || 'all', (v) => { s.bus = v; })));
      extra.append(h('p', { class: 'field-hint' }, 'The show also plays through its own outputs (Show Settings › Audio), so you can feed a PA or Dante while the same sound goes to your stream.'));
      extra.append(check('Always on (play in every scene)', draft.global, (v) => { draft.global = v; }));
      break;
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
    case 'timer':
      extra.append(h('p', { class: 'muted' }, 'Shows the shared countdown timer as a picture. Start it, set its time and change its colours in View › Countdown Timer.'));
      extra.append(h('div', { class: 'grid2' },
        field('Picture width', num(s.width || 1920, (v) => { s.width = v; }, { min: 64, max: 7680 })),
        field('Picture height', num(s.height || 1080, (v) => { s.height = v; }, { min: 36, max: 4320 }))));
      extra.append(h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onClick: () => app.menu('timer') }, 'Open timer controls')));
      break;
    case 'scene':
      extra.append(h('p', { class: 'muted' }, 'This scene is shown as a layer. Its layout comes from its own horizontal arrangement.'));
      break;
    case 'unsupported':
      extra.append(h('p', { class: 'muted' }, `This came from an OBS source type (${src.obsType || 'unknown'}) that Cue Stream can’t render. Replace it with a supported source.`));
      break;
    default: break;
  }

  // Any existing picture source can be switched to a CueCam camera in place: same layer, position
  // and size in every scene, only what feeds it changes.
  const SWITCHABLE = ['screen', 'camera', 'phone', 'image', 'media', 'browser', 'show_video', 'unsupported'];
  if (!isNew && SWITCHABLE.includes(draft.type)) {
    const sw = { slot: 0, port: 5757 };
    const portField = field('CueCam port', num(5757, (v) => { sw.port = v; }, { min: 1024, max: 65535 }), 'Shown in the CueCam app (5757 unless you changed it).');
    portField.style.display = 'none';
    const pick = select([[0, 'Keep this source as it is'], ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, 'CueCam Camera ' + n])], 0, (v) => {
      sw.slot = Number(v);
      portField.style.display = sw.slot ? '' : 'none';
      draft.__switch = sw.slot ? sw : null;
    });
    body.append(h('hr'), field('Use a CueCam camera instead', pick, 'Keeps this layer’s position, size and place in every scene. Press Save to switch.'), portField);
    draft.__sw = sw;
  }

  return new Promise((resolve) => {
    modal({
      title: isNew ? `Add ${SOURCE_TYPES[draft.type].label.toLowerCase()}` : `${src.name} properties`,
      body,
      wide: draft.type === 'screen',
      actions: [
        { label: 'Cancel', onClick: (c) => c(null) },
        { label: isNew ? 'Add source' : 'Save', primary: true, onClick: (c) => {
          if (draft.__switch) { draft.type = 'cuecam'; draft.settings = { slot: draft.__switch.slot, port: draft.__switch.port || 5757 }; delete draft.needsSetup; }
          delete draft.__switch; delete draft.__sw;
          c(draft);
        } },
      ],
      onClose: (r) => { if (draft.__cleanup) draft.__cleanup(); delete draft.__cleanup; resolve(r); },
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
  // Width and Height stay in proportion unless this is unticked.
  let lock = true;
  const ar = t.w > 0 && t.h > 0 ? t.w / t.h : 0;
  const wIn = num(r2(d.w), (v) => { d.w = v; if (lock && ar && v > 0) { d.h = r2(v / ar); hIn.value = d.h; } }, { min: 1 });
  const hIn = num(r2(d.h), (v) => { d.h = v; if (lock && ar && v > 0) { d.w = r2(v * ar); wIn.value = d.w; } }, { min: 1 });
  const body = h('div', { class: 'form' },
    h('div', { class: 'grid4' },
      field('X', num(r2(d.x), (v) => { d.x = v; })), field('Y', num(r2(d.y), (v) => { d.y = v; })),
      field('Width', wIn), field('Height', hIn)),
    h('div', { class: 'row' }, check('Keep proportions when changing the size', true, (v) => { lock = v; })),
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

// ---------- crop dialog ----------
// Hides edges of a source. The part that stays visible keeps its size and place on the canvas.
export function cropDialog(app, item, key) {
  const tk = key === 'horizontal' ? 'h' : 'v';
  const t = app.compositor.transform(item, key);
  if (!t) { toast('This layer is still loading.'); return; }
  const src = app.collection.sources[item.sourceId];
  const r = app.runtimes.get(item.sourceId);
  let nw = (r && r.nativeW) || 0, nh = (r && r.nativeH) || 0;
  if (src && src.type === 'scene') { const c = app.compositor.size(key); nw = c.width; nh = c.height; }
  const el = r && r.drawable;
  if (el && el.tagName === 'VIDEO' && el.videoWidth) { nw = el.videoWidth; nh = el.videoHeight; }
  if (!nw || !nh) { toast('Crop works once the source has a picture.'); return; }
  const orig = JSON.parse(JSON.stringify(t));
  const c0 = { l: 0, t: 0, r: 0, b: 0, ...(orig.crop || {}) };
  const c = { ...c0 };
  const visW0 = Math.max(1, nw - c0.l - c0.r), visH0 = Math.max(1, nh - c0.t - c0.b);
  const sx = orig.w / visW0, sy = orig.h / visH0;      // on-canvas pixels per source pixel
  const MIN = 8;
  const inputs = {};
  const apply = () => {
    const cur = app.compositor.transform(item, key);
    if (!cur) return;
    cur.crop = { ...c };
    cur.w = Math.max(1, sx * (nw - c.l - c.r)); cur.h = Math.max(1, sy * (nh - c.t - c.b));
    cur.x = orig.x + sx * (c.l - c0.l); cur.y = orig.y + sy * (c.t - c0.t);
    item[tk] = cur;
    app.markDirty();
    if (app.editors) for (const e of Object.values(app.editors)) if (e && e.draw) e.draw();
  };
  const set = (side, v, span, opp) => {
    v = Math.max(0, Math.min(Math.round(Number.isFinite(v) ? v : 0), span - MIN - c[opp]));
    c[side] = v;
    inputs[side].num.value = v; inputs[side].range.value = v;
    apply();
  };
  const row = (label, side, span, opp) => {
    const range = h('input', { type: 'range', min: 0, max: span - MIN, step: 1, value: c[side], 'aria-label': `Crop ${label}`, onInput: (e) => set(side, +e.target.value, span, opp) });
    const numIn = h('input', { type: 'number', min: 0, max: span - MIN, step: 1, value: c[side], onChange: (e) => set(side, +e.target.value, span, opp) });
    inputs[side] = { range, num: numIn };
    return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), h('div', { class: 'row' }, range, numIn));
  };
  const body = h('div', { class: 'form' },
    h('p', { class: 'muted' }, `Hide the edges of this source (in source pixels, ${nw}×${nh}). What stays keeps its size and position.`),
    row('Left', 'l', nw, 'r'), row('Right', 'r', nw, 'l'), row('Top', 't', nh, 'b'), row('Bottom', 'b', nh, 't'));
  let done = false;
  modal({
    title: `Crop ${src ? src.name : 'source'} (${key})`,
    body,
    actions: [
      { label: 'Reset', onClick: () => { for (const [side, span, opp] of [['l', nw, 'r'], ['r', nw, 'l'], ['t', nh, 'b'], ['b', nh, 't']]) set(side, 0, span, opp); } },
      { label: 'Cancel', onClick: (cl) => cl() },
      { label: 'Done', primary: true, onClick: (cl) => { done = true; app.commit(); cl(); } },
    ],
    onClose: () => { if (!done) { item[tk] = { ...app.compositor.transform(item, key), ...orig }; app.markDirty(); if (app.editors) for (const e of Object.values(app.editors)) if (e && e.draw) e.draw(); } },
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
  const tabs = [['destinations', 'Destinations'], ['chat', 'Chat'], ['video', 'Video'], ['output', 'Encoding'], ['recording', 'Recording'], ['audio', 'Audio'], ['phones', 'Phone cameras'], ['about', 'About']];
  s.programOutputs = Array.isArray(s.programOutputs) ? s.programOutputs : [];
  s.phones = s.phones || { enabled: false, port: 8765 };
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
          h('button', { class: 'btn btn-primary', onClick: () => { closeRef.close(); destinationDialog(app, null, 'horizontal'); } }, icon('plus'), ' Add destination')),
          titleAccountsBlock());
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
              try { await window.api.chatAnnounce(s.chat.discordWebhook, 'Cue Stream test message ✅'); toast('Test message sent to Discord', 'ok'); } catch (e) { toast(e.message, 'error'); }
            } }, 'Send test message'))));
      }
      case 'video':
        return h('div', { class: 'form' },
          live ? h('div', { class: 'notice' }, 'Stop streaming and recording to change video settings.') : null,
          canvasForm('horizontal', 'Horizontal canvas'),
          canvasForm('vertical', 'Vertical canvas'),
          field('Scene transition', select([['cut', 'Cut'], ['fade', 'Fade'], ['fade_color', 'Fade to black'], ['slide', 'Slide'], ['wipe', 'Wipe'], ['stinger', 'Stinger']], s.transition.type, (v) => { s.transition.type = v; }), 'Also in the Controls panel. Stingers are set up there.'),
          field('Transition duration (ms)', num(s.transition.duration, (v) => { s.transition.duration = v; }, { min: 50, max: 10000, step: 50 })),
          check('Studio mode: after a transition, put the old program scene back in preview', s.swapAfterTransition !== false, (v) => { s.swapAfterTransition = v; }));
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
          check('Also save every audio source as its own file (for mixing later in the editor)', s.recording.stems !== false, (v) => { s.recording.stems = v; }),
          field('When a recording stops', select([['ask', 'Offer to open it in Cue Edit'], ['auto', 'Open it in Cue Edit automatically'], ['off', 'Do nothing']], s.recording.openInEditor || 'ask', (v) => { s.recording.openInEditor = v; }), 'Cue Edit is a separate program. The Cue Edit button next to Record opens the last recording any time.'),
          field('Separate audio quality', select([['wav16', '16-bit WAV'], ['wav24', '24-bit WAV (recommended)'], ['wav32f', '32-bit float WAV (biggest)'], ['flac24', '24-bit FLAC (about half the size)']], s.recording.stemFormat || 'wav24', (v) => { s.recording.stemFormat = v; })),
          field('Separate audio sample rate', select([[44100, '44.1 kHz'], [48000, '48 kHz (matches the stream)'], [96000, '96 kHz']], s.recording.stemRate || 48000, (v) => { s.recording.stemRate = Number(v); }), 'Other rates and FLAC are converted when the recording stops. Choose which sources are recorded in Advanced Audio.'),
          h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Record button records'),
            check('Horizontal canvas', s.recording.canvases.horizontal, (v) => { s.recording.canvases.horizontal = v; }),
            check('Vertical canvas', s.recording.canvases.vertical, (v) => { s.recording.canvases.vertical = v; })));
      }
      case 'audio': {
        const sel = h('select', { onChange: (e) => { s.monitorDeviceId = e.target.value; } }, h('option', { value: 'default' }, 'System default'));
        const outsBox = h('div', { class: 'dest-list' });
        let devices = [];
        const pairOpts = (n) => Array.from({ length: Math.max(1, Math.floor(n / 2)) }, (_, i) => [i * 2, `Outputs ${i * 2 + 1}–${i * 2 + 2}`]);
        const drawOuts = () => {
          clear(outsBox);
          if (!s.programOutputs.length) outsBox.append(h('p', { class: 'muted' }, 'The stream mix only goes to your stream and recordings. Add an output to also play it on a sound card or Dante channels.'));
          s.programOutputs.forEach((o) => {
            const devSel = select([['', 'Choose a device…'], ...devices.map((d) => [d.deviceId, d.label || 'Output'])], o.deviceId || '', (v) => {
              o.deviceId = v; o.label = (devices.find((d) => d.deviceId === v) || {}).label || '';
            });
            const isDante = /dante/i.test(o.label || '');
            outsBox.append(h('div', { class: 'out-row' },
              devSel,
              select(pairOpts(64), o.channel | 0, (v) => { o.channel = parseInt(v, 10); }),
              check('On', o.enabled !== false, (v) => { o.enabled = v; }),
              h('button', { class: 'icon-btn', 'aria-label': 'Remove output', onClick: () => { s.programOutputs = s.programOutputs.filter((x) => x !== o); drawOuts(); } }, icon('trash', 14)),
              isDante ? h('span', { class: 'pill' }, 'Dante') : null));
          });
        };
        navigator.mediaDevices.enumerateDevices().then((ds) => {
          devices = ds.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
          devices.forEach((d) => sel.append(h('option', { value: d.deviceId, selected: d.deviceId === s.monitorDeviceId }, d.label || 'Output')));
          drawOuts();
        });
        drawOuts();
        return h('div', { class: 'form' },
          field('Monitoring device', sel, 'Where sources play when you turn on monitoring (the headphones button in the mixer).'),
          h('fieldset', null, h('legend', null, 'Program outputs'),
            h('p', { class: 'field-hint' }, 'Play the stream mix (everything in the mixer) on more devices: a second sound card, an audio interface, or Dante channels through Dante Virtual Soundcard or a Dante card. Pick the device and the output pair. On Windows, choose the Dante device’s WDM outputs; a device that offers fewer channels uses its last pair.'),
            outsBox,
            h('div', { class: 'row' }, h('button', { class: 'btn', onClick: () => { s.programOutputs.push({ deviceId: '', label: '', channel: 0, enabled: true }); drawOuts(); } }, icon('plus'), ' Add output'))),
          h('p', { class: 'field-hint' }, 'Cue, sound pad and playlist outputs (including Dante channel routing per cue) are in Show Settings › Audio.'));
      }
      case 'phones': {
        return h('div', { class: 'form' },
          check('Let phones connect as cameras', s.phones.enabled, (v) => { s.phones.enabled = v; }),
          field('Port', num(s.phones.port || 8765, (v) => { s.phones.port = v; }, { min: 1024, max: 65535 }), 'Phones connect to https://<this computer>:<port>. Allow Cue Stream through the firewall when asked.'),
          h('div', { class: 'row' }, h('button', { class: 'btn', onClick: () => { closeRef.close(); phonesDialog(app); } }, icon('qr'), ' Show the QR code…')));
      }
      case 'about':
        return h('div', { class: 'form about' },
          h('p', null, h('strong', null, `Cue Stream ${app.version}`)),
          h('p', { class: 'muted' }, 'Show control and live streaming in one app: run cues, sound pads and playlists, and stream horizontally and vertically to as many platforms as you like.'),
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
      { label: 'Save', primary: true, onClick: async (c) => {
        const { destinations, ...rest } = s;
        rest.programOutputs = (rest.programOutputs || []).filter((o) => o.deviceId);
        const phonesChanged = JSON.stringify(rest.phones) !== JSON.stringify(app.settings.phones);
        await app.applySettings(rest);
        if (phonesChanged) { if (rest.phones.enabled) await window.api.phones.start(rest.phones); else await window.api.phones.stop(); }
        c();
      } },
    ],
  });
  show(tab);
}

// ---------- OBS / Streamlabs import ----------
export async function obsImportDialog(app) {
  const found = await window.api.findObs();
  const H = app.settings.canvases.horizontal;
  const opts = { file: null, kind: null, baseWidth: found.baseWidth || H.width, baseHeight: found.baseHeight || H.height, matchCanvas: true };
  const fileLabel = h('span', { class: 'muted' }, 'No file chosen');
  const obsOnly = h('div', { class: 'form' });
  const pick = (file, kind) => {
    opts.file = file; opts.kind = kind;
    obsOnly.style.display = kind === 'obs' ? '' : 'none';
  };
  const group = (title, list, kind) => {
    const box = h('div', { class: 'obs-list' });
    list.forEach((c, i) => {
      const id = `imp-${kind}-${i}`;
      box.append(h('label', { class: 'radio', for: id },
        h('input', { type: 'radio', name: 'impc', id, value: c.file, onChange: () => { pick(c.file, kind); fileLabel.textContent = 'No file chosen'; } }),
        h('span', null, c.name)));
    });
    return field(title, box);
  };
  const streamlabs = found.streamlabs || [];
  const body = h('div', { class: 'form' },
    h('p', null, 'Bring your OBS Studio or Streamlabs Desktop scenes over. Sources, positions, sizes and crops are kept. Streamlabs vertical (dual output) layouts come across too; other scenes get a vertical layout to fine-tune.'),
    found.collections.length ? group('OBS Studio scene collections', found.collections, 'obs') : null,
    streamlabs.length ? group('Streamlabs Desktop scene collections', streamlabs, 'streamlabs') : null,
    !found.collections.length && !streamlabs.length ? h('p', { class: 'muted' }, 'No OBS Studio or Streamlabs Desktop scenes were found on this computer. Choose a file instead.') : null,
    field('Or choose a file', h('div', { class: 'row' }, h('button', { class: 'btn', onClick: async () => {
      const f = await window.api.openFile('obs');
      if (!f) return;
      pick(f, /\.overlay$/i.test(f) ? 'overlay' : 'file');
      fileLabel.textContent = f;
      body.querySelectorAll('input[name=impc]').forEach((i) => { i.checked = false; });
    } }, 'Browse…'), fileLabel), 'An OBS scene collection exported as .json (Scene Collection › Export), a Streamlabs scene collection .json, or a Streamlabs .overlay file.'),
    obsOnly,
    check('Set my canvases to the size the scenes were made for', opts.matchCanvas, (v) => { opts.matchCanvas = v; }),
    h('p', { class: 'field-hint' }, 'Your current scenes are backed up before importing.'));
  obsOnly.append(
    h('div', { class: 'grid2' },
      field('OBS base canvas width', num(opts.baseWidth, (v) => { opts.baseWidth = v; }, { min: 16 })),
      field('OBS base canvas height', num(opts.baseHeight, (v) => { opts.baseHeight = v; }, { min: 16 }))),
    found.baseWidth ? h('p', { class: 'field-hint' }, `Detected from your OBS profile: ${found.baseWidth}×${found.baseHeight}. Streamlabs files carry their own size.`) : h('p', { class: 'field-hint' }, 'Only used for OBS files; Streamlabs files carry their own size.'));

  modal({
    title: 'Import from OBS or Streamlabs', body,
    actions: [
      { label: 'Cancel', onClick: (c) => c() },
      { label: 'Import', primary: true, onClick: async (c) => {
        if (!opts.file) { toast('Choose a scene collection first.', 'error'); return; }
        try {
          // Overlays fit any size, so they're laid out on the current canvases.
          const cur = app.settings.canvases;
          const res = await window.api.importObs({ file: opts.file, baseWidth: opts.kind === 'overlay' ? cur.horizontal.width : opts.baseWidth, baseHeight: opts.kind === 'overlay' ? cur.horizontal.height : opts.baseHeight });
          const b = res.base || {};
          if (opts.matchCanvas && !app.isEncoding()) {
            const patch = {};
            const hb = b.horizontal;
            if (hb && (hb.width !== cur.horizontal.width || hb.height !== cur.horizontal.height)) {
              const ow = Math.min(cur.horizontal.outWidth, hb.width);
              patch.horizontal = { width: hb.width, height: hb.height, outWidth: ow, outHeight: Math.round(ow * hb.height / hb.width) };
            }
            const vb = b.vertical;
            if (vb && (vb.width !== cur.vertical.width || vb.height !== cur.vertical.height)) {
              const oh = Math.min(cur.vertical.outHeight, vb.height);
              patch.vertical = { width: vb.width, height: vb.height, outWidth: Math.round(oh * vb.width / vb.height), outHeight: oh };
            }
            if (Object.keys(patch).length) await app.applySettings({ canvases: patch });
          }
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
    if (!it) continue;
    if (it === '-') { menu.append(h('div', { class: 'ctx-sep', role: 'separator' })); continue; }
    const chk = it.checked !== undefined;
    menu.append(h('button', { role: chk ? 'menuitemradio' : 'menuitem', 'aria-checked': chk ? String(!!it.checked) : null, class: chk ? 'ctx-check' + (it.checked ? ' on' : '') : null, disabled: it.disabled, onClick: () => { menu.remove(); it.action(); } }, it.label));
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

// ---------- phone cameras ----------
export async function phonesDialog(app) {
  if (!(app.settings.phones && app.settings.phones.enabled)) {
    await app.applySettings({ phones: { ...(app.settings.phones || {}), enabled: true } });
  }
  let info = await window.api.phones.info();
  if (!info.running) info = await window.api.phones.start(app.settings.phones);
  const body = h('div', { class: 'phones' });
  let urlIndex = 0;
  const draw = () => {
    const urls = info.urls || [];
    clear(body);
    if (info.error) body.append(h('div', { class: 'notice error' }, info.error));
    if (!urls.length) { body.append(h('div', { class: 'notice' }, 'This computer isn’t on a network. Connect it to the same Wi-Fi or switch as your phones.')); }
    const u = urls[Math.min(urlIndex, urls.length - 1)];
    const left = h('div', { class: 'qr-box' });
    if (u && info.running) {
      left.append(qrSvg(u.url, 220));
      if (urls.length > 1) left.append(field('Network', select(urls.map((x, i) => [i, `${x.name}${x.virtual ? ' (virtual)' : ''} — ${x.url.split('/')[2].split(':')[0]}`]), urlIndex, (v) => { urlIndex = parseInt(v, 10); draw(); })));
      left.append(h('code', { class: 'url' }, u.url));
      left.append(h('div', { class: 'row' }, h('button', { class: 'btn btn-small', onClick: () => navigator.clipboard.writeText(u.url).then(() => toast('Link copied', 'ok')) }, icon('copy', 12), ' Copy link')));
    }
    const phones = app.phones.list();
    const right = h('div', { class: 'phone-help' },
      h('ol', null,
        h('li', null, 'Put the phone on the same Wi-Fi as this computer.'),
        h('li', null, 'Scan the code with the Camera app and open the link.'),
        h('li', null, 'The phone warns that the connection isn’t private (the certificate is made by Cue Stream, not a public authority). Tap ', h('b', null, 'Show Details › visit this website'), ' (Safari) or ', h('b', null, 'Advanced › Proceed'), ' (Chrome). You only do this once per phone.'),
        h('li', null, 'Name the camera, tap ', h('b', null, 'Start camera'), ' and allow the camera.'),
        h('li', null, 'Here, add a ', h('b', null, 'Phone camera'), ' source and pick the phone.')),
      h('h4', null, 'Phones'),
      phones.length ? h('ul', { class: 'phone-list' }, phones.map((p) => h('li', null,
        h('span', { class: 'dot ' + (p.streaming ? 'on' : p.connected ? 'idle' : 'off') }),
        h('strong', null, p.name), h('span', { class: 'muted' }, ` ${p.streaming ? 'sending video' : p.connected ? 'page open' : 'offline'}${p.live ? ' · on air' : ''}`),
        h('button', { class: 'btn btn-small', onClick: () => { closeRef.close(); app.addPhoneSource(p); } }, 'Add to scene'))))
        : h('p', { class: 'muted' }, 'None yet.'),
      h('p', { class: 'field-hint' }, 'Several phones can connect at once. The phone shows a red border while its camera is in the scene on air. Iriun Webcam and NDI cameras are added as normal Camera sources instead.'));
    body.append(left, right);
  };
  draw();
  app._phonesDialog = { refresh: () => { window.api.phones.info().then((i) => { info = i; draw(); }); } };
  const closeRef = modal({
    title: 'Connect a phone camera', body, wide: true,
    actions: [
      { label: 'New link (disconnect old phones)', onClick: async () => { info = await window.api.phones.start({ ...app.settings.phones, newKey: true }); draw(); } },
      { label: 'Done', primary: true, onClick: (c) => c() },
    ],
    onClose: () => { app._phonesDialog = null; },
  });
}
