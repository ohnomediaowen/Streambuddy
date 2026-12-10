// Tiny DOM helpers.
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k in el && typeof v !== 'string') el[k] = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

// Rebuilds a list without moving it: keeps its scroll position and which row had focus
// (rows mark themselves with data-key).
export function keepView(el, build) {
  if (!el) { build(); return; }
  const top = el.scrollTop, left = el.scrollLeft;
  const ae = document.activeElement;
  const row = ae && el.contains(ae) ? ae.closest('[data-key]') : null;
  const key = row ? row.dataset.key : null;
  // Only for keyboard focus: a clicked row shouldn't keep grabbing keys (Enter = Transition etc.).
  let kb = false;
  try { kb = !!(ae && ae.matches(':focus-visible')); } catch (e) { kb = false; }
  const wasRow = row === ae && kb;
  build();
  el.scrollTop = top; el.scrollLeft = left;
  if (key) {
    const n = [...el.querySelectorAll('[data-key]')].find((x) => x.dataset.key === key);
    if (n && wasRow) n.focus({ preventScroll: true });
  }
}

// Inline SVG icons (stroke style, 16px grid)
const ICONS = {
  plus: 'M8 3v10M3 8h10',
  minus: 'M3 8h10',
  up: 'M8 13V3M4 7l4-4 4 4',
  down: 'M8 3v10M4 9l4 4 4-4',
  gear: 'M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1',
  eye: 'M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  eyeOff: 'M2 2l12 12M6.6 3.7A6.6 6.6 0 0 1 8 3.5c4.1 0 6.5 4.5 6.5 4.5a11 11 0 0 1-1.9 2.4M4.2 4.9A11.4 11.4 0 0 0 1.5 8s2.4 4.5 6.5 4.5a6.3 6.3 0 0 0 2.9-.7',
  lock: 'M4.5 7V5a3.5 3.5 0 0 1 7 0v2M3.5 7h9v6.5h-9z',
  unlock: 'M4.5 7V5a3.5 3.5 0 0 1 6.8-1.2M3.5 7h9v6.5h-9z',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 9h5.8l.6-9',
  mute: 'M2.5 6h2.5l3.5-3v10L5 10H2.5zM11 6l3 4M14 6l-3 4',
  speaker: 'M2.5 6h2.5l3.5-3v10L5 10H2.5zM11 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.3 6.3 0 0 1 0 9',
  headphones: 'M2.5 11V8.5a5.5 5.5 0 0 1 11 0V11M2.5 10h2v3.5h-2zM11.5 10h2v3.5h-2z',
  warn: 'M8 2l6.5 11.5h-13zM8 6.5v3M8 11.5v.5',
  record: 'M8 3.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z',
  live: 'M5.2 5.2a4 4 0 0 0 0 5.6M10.8 5.2a4 4 0 0 1 0 5.6M3.1 3.1a7 7 0 0 0 0 9.8M12.9 3.1a7 7 0 0 1 0 9.8M8 7a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
  edit: 'M10.5 2.5l3 3-8 8h-3v-3z',
  folder: 'M1.5 4h5l1.5 1.5h6.5v8h-13z',
  refresh: 'M13 3v3.5H9.5M13 6.5A5.5 5.5 0 1 0 13.5 9',
  close: 'M4 4l8 8M12 4l-8 8',
  copy: 'M5.5 5.5h8v8h-8zM2.5 10.5v-8h8',
  paste: 'M5 2.5h6v2H5zM4 3.5H2.5v11h11v-11H12M5.5 8.5h5M5.5 11h5',
  popout: 'M9 2.5h4.5V7M13.5 2.5L7.5 8.5M11.5 9.5v4h-9v-9h4',
  import: 'M8 2v8M5 7l3 3 3-3M2.5 11v2.5h11V11',
  screen: 'M1.5 3h13v8.5h-13zM5.5 14h5M8 11.5V14',
  camera: 'M1.5 4.5h9v7h-9zM10.5 7l4-2v6l-4-2',
  mic: 'M8 1.5a2 2 0 0 0-2 2v4a2 2 0 0 0 4 0v-4a2 2 0 0 0-2-2zM4 7.5a4 4 0 0 0 8 0M8 11.5v3',
  image: 'M1.5 2.5h13v11h-13zM1.5 11l4-4 3 3 2-2 4 4M10.5 5.5h.01',
  film: 'M1.5 2.5h13v11h-13zM4.5 2.5v11M11.5 2.5v11M1.5 6h3M1.5 10h3M11.5 6h3M11.5 10h3',
  clock: 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM8 4.5V8l2.5 1.5',
  text: 'M3 3.5h10M8 3.5v9.5M6 13h4',
  color: 'M8 1.5S3.5 7 3.5 10a4.5 4.5 0 0 0 9 0C12.5 7 8 1.5 8 1.5z',
  globe: 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM1.5 8h13M8 1.5c2 2 2.8 4.2 2.8 6.5S10 12.5 8 14.5M8 1.5C6 3.5 5.2 5.7 5.2 8S6 12.5 8 14.5',
  layers: 'M8 1.5l6.5 3.5L8 8.5 1.5 5zM1.5 8L8 11.5 14.5 8M1.5 11L8 14.5l6.5-3.5',
  desktopAudio: 'M1.5 2.5h13v8h-13zM6 13.5h4M9.5 5v3.5M11.5 4v5.5M7.5 6v1.5',
  phone: 'M4.5 1.5h7v13h-7zM7 12.5h2',
  cues: 'M2 3.5h2M6 3.5h8M2 8h2M6 8h8M2 12.5h2M6 12.5h8',
  go: 'M4 2.5v11l9-5.5z',
  stop: 'M3.5 3.5h9v9h-9z',
  qr: 'M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9.5 9.5h1.5v1.5H9.5zM12.5 12.5H14V14h-1.5zM12.5 9.5H14M9.5 12.5V14',
  chat: 'M2 3h12v8H7l-3 2.5V11H2z',
  question: 'M6 6a2 2 0 1 1 2.8 1.8c-.5.3-.8.7-.8 1.2v.5M8 11.5v.5',
};

export function icon(name, size = 16) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', ICONS[name] || ICONS.question);
  p.setAttribute('fill', name === 'record' ? 'currentColor' : 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '1.4');
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  svg.append(p);
  return svg;
}

export function fmtDuration(ms) {
  if (!ms || ms < 0) return '0:00:00';
  const s = Math.floor(ms / 1000);
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

export function toast(msg, kind = 'info', ms = 4500, action = null) {
  let host = document.getElementById('toasts');
  if (!host) { host = h('div', { id: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(host); }
  const t = h('div', { class: `toast toast-${kind}` }, msg);
  if (action) t.append(h('button', { class: 'btn toast-action', onClick: () => { t.remove(); action.run(); } }, action.label));
  host.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}

export function mediaUrl(file) {
  if (!file) return '';
  if (/^(https?|sb|data|blob):/i.test(file)) return file;
  let p = file;
  if (/^file:\/\//i.test(p)) p = decodeURIComponent(p.replace(/^file:\/\/(localhost)?/i, '')).replace(/^\/([A-Za-z]:)/, '$1');
  return 'sb://media/?p=' + encodeURIComponent(p);
}

// Video elements the compositor draws are kept in the page, on screen (a 2×2 px, nearly
// transparent corner box), instead of detached. Chromium only advances a video's frames at full
// rate when the video is part of the rendered page; a detached video can fall back to
// "background rendering", which updates its picture a few times a second and looks like jerky
// slow motion when drawn onto the program.
export function hostVideo(el) {
  if (!el) return el;
  let host = document.getElementById('videoHost');
  if (!host) {
    host = document.createElement('div');
    host.id = 'videoHost';
    host.setAttribute('aria-hidden', 'true');
    Object.assign(host.style, { position: 'fixed', left: '0', top: '0', width: '2px', height: '2px', overflow: 'hidden', opacity: '0.01', pointerEvents: 'none', zIndex: '2147483647' });
    document.body.append(host);
  }
  if (el.parentNode !== host) {
    Object.assign(el.style, { position: 'absolute', left: '0', top: '0', width: '2px', height: '2px' });
    host.append(el);
  }
  return el;
}

export function unhostVideo(el) {
  if (el && el.parentNode && el.parentNode.id === 'videoHost') el.remove();
}
