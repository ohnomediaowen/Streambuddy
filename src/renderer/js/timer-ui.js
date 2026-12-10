// View > Countdown Timer: a small floating panel with the timer's controls and all of its properties.
// It stays open while you work (it is not a blocking dialog), and can be dragged by its title bar.

import { h, icon } from './dom.js';
import { hms, parseHMS } from './timer.js';

const COLOR_ROWS = [
  ['timer', 'Timer digits'], ['amber', 'Amber warning digits'], ['red', 'Red warning digits'], ['over', 'Overtime digits'],
  ['label', '“OVERTIME” label'], ['clock', 'Clock mode digits'], ['corner', 'Corner time of day'], ['bar', 'Progress bar'],
  ['track', 'Progress bar track'], ['msgBox', 'Message box'], ['msgText', 'Message text'],
];
const JOGS = [[-300, '−5m'], [-60, '−1m'], [-10, '−10s'], [10, '+10s'], [60, '+1m'], [300, '+5m']];
const MODES = [['timer', 'Timer'], ['clock', 'Clock'], ['tp', 'Test pattern'], ['black', 'Black']];

let panel = null;

export function openTimerPanel(app) {
  if (panel) { panel.root.hidden = false; panel.root.querySelector('.tp-run').focus(); return; }
  const hub = app.timer;
  const root = h('div', { class: 'timer-panel', role: 'dialog', 'aria-label': 'Countdown timer' });
  const readout = h('div', { class: 'tp-readout', 'aria-live': 'off' }, '00:00');
  const sub = h('div', { class: 'tp-sub muted' });
  const runBtn = h('button', { class: 'btn btn-primary tp-run', onClick: () => hub.toggle() }, 'Start');
  const modeBtns = new Map();
  const presetBtns = [];
  const setIn = h('input', { type: 'text', class: 'tp-set', placeholder: 'mm:ss', 'aria-label': 'Set the time (ss, mm:ss or hh:mm:ss)' });
  const msgIn = h('input', { type: 'text', placeholder: 'Message to the presenter…', 'aria-label': 'Message shown on the timer' });
  const settingsBox = h('div', { class: 'tp-settings', hidden: true });

  const applySet = () => {
    const v = parseHMS(setIn.value);
    if (v == null) { setIn.classList.add('bad'); return; }
    setIn.classList.remove('bad');
    hub.load(v);
  };
  setIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applySet(); } });
  setIn.addEventListener('input', () => setIn.classList.remove('bad'));
  const send = () => { if (msgIn.value.trim()) hub.say(msgIn.value); };
  msgIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });

  for (let i = 0; i < 9; i++) {
    const b = h('button', { class: 'btn tp-preset', title: `Preset ${i + 1} (right-click to store the current set time here)`, onClick: () => hub.load(hub.settings.presets[i]),
      onContextmenu: (e) => { e.preventDefault(); const p = hub.settings.presets.slice(); p[i] = hub.settings.set; hub.update({ presets: p }); } });
    presetBtns.push(b);
  }
  for (const [m, label] of MODES) {
    modeBtns.set(m, h('button', { class: 'btn tp-mode', 'aria-pressed': 'false', onClick: () => hub.setMode(m) }, label));
  }

  // ---- properties ----
  const bind = (label, key, kind, extra = {}) => {
    const s = hub.settings;
    if (kind === 'check') {
      return h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!s[key], onChange: (e) => hub.update({ [key]: e.target.checked }) }), h('span', null, label));
    }
    if (kind === 'secs') {
      const input = h('input', { type: 'text', value: hms(s[key], false), onChange: (e) => { const v = parseHMS(e.target.value); if (v != null) hub.update({ [key]: v }); else e.target.value = hms(hub.settings[key], false); } });
      return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input, extra.hint ? h('span', { class: 'field-hint' }, extra.hint) : null);
    }
    return null;
  };
  const colorInput = (label, get, set) => h('label', { class: 'tp-color' },
    h('input', { type: 'color', value: get(), onInput: (e) => set(e.target.value) }), h('span', null, label));
  const buildSettings = () => {
    const s = hub.settings;
    settingsBox.replaceChildren(
      h('div', { class: 'tp-grid2' },
        bind('Amber warning at (time left)', 'amber', 'secs', { hint: 'hh:mm:ss' }),
        bind('Red warning at (time left)', 'red', 'secs', { hint: 'hh:mm:ss' })),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'At zero'),
        h('select', { onChange: (e) => hub.update({ over: e.target.value }) },
          h('option', { value: 'count', selected: s.over === 'count' }, 'Keep counting (overtime)'),
          h('option', { value: 'stop', selected: s.over === 'stop' }, 'Stop at 00:00'))),
      h('div', { class: 'tp-checks' },
        bind('Progress bar', 'bar', 'check'), bind('Time of day in the corner', 'clock', 'check'),
        bind('Hide hours when under an hour', 'hideHours', 'check'), bind('12-hour clock', 'clock12', 'check'),
        bind('Transparent background (overlay on video)', 'transparent', 'check')),
      h('div', { class: 'tp-colors' },
        colorInput('Background', () => hub.settings.bg, (v) => hub.update({ bg: v })),
        ...COLOR_ROWS.map(([k, label]) => colorInput(label, () => hub.settings.colors[k], (v) => hub.update({ colors: { [k]: v } })))),
      h('div', { class: 'row' }, h('button', { class: 'btn', onClick: () => {
        const d = app.timerDefaults();
        hub.update({ colors: d.colors, bg: d.bg });
        buildSettings();
      } }, 'Reset colours')));
  };
  const settingsBtn = h('button', { class: 'btn', 'aria-expanded': 'false', onClick: () => {
    settingsBox.hidden = !settingsBox.hidden;
    settingsBtn.setAttribute('aria-expanded', String(!settingsBox.hidden));
    settingsBtn.textContent = settingsBox.hidden ? 'Properties ▾' : 'Properties ▴';
    if (!settingsBox.hidden) buildSettings();
  } }, 'Properties ▾');

  // ---- drag by the title bar ----
  const head = h('div', { class: 'tp-head' },
    h('span', { class: 'tp-title' }, icon('clock', 14), 'Countdown timer'),
    h('button', { class: 'icon-btn', 'aria-label': 'Close timer panel', onClick: () => { root.hidden = true; } }, icon('close')));
  let drag = null;
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = root.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag) return;
    root.style.left = `${Math.max(0, Math.min(window.innerWidth - 80, e.clientX - drag.dx))}px`;
    root.style.top = `${Math.max(0, Math.min(window.innerHeight - 40, e.clientY - drag.dy))}px`;
    root.style.right = 'auto';
  });
  head.addEventListener('pointerup', () => { drag = null; });

  root.append(head,
    h('div', { class: 'tp-body' },
      readout, sub,
      h('div', { class: 'tp-transport' }, runBtn,
        h('button', { class: 'btn', onClick: () => hub.reset() }, 'Reset'),
        ...JOGS.map(([sec, label]) => h('button', { class: 'btn tp-jog', 'aria-label': `${sec > 0 ? 'Add' : 'Remove'} ${Math.abs(sec)} seconds`, onClick: () => hub.jog(sec) }, label))),
      h('div', { class: 'tp-row' }, h('span', { class: 'tp-lbl' }, 'Set'), setIn, h('button', { class: 'btn', onClick: applySet }, 'Set')),
      h('div', { class: 'tp-presets' }, ...presetBtns),
      h('div', { class: 'tp-modes' }, ...modeBtns.values()),
      h('div', { class: 'tp-row' }, msgIn, h('button', { class: 'btn', onClick: send }, 'Send'), h('button', { class: 'btn', onClick: () => { hub.clearMessage(); msgIn.value = ''; } }, 'Clear')),
      h('div', { class: 'tp-row' }, settingsBtn),
      settingsBox));
  document.body.append(root);
  root.addEventListener('keydown', (e) => {
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === ' ') { e.preventDefault(); hub.toggle(); }
    else if (e.key.toLowerCase() === 'r') hub.reset();
    else if (/^[1-9]$/.test(e.key)) hub.load(hub.settings.presets[+e.key - 1]);
  });

  const refresh = () => {
    const { frame, settings } = hub.frame();
    const e = hub.engine;
    readout.textContent = frame.mode === 'clock' ? frame.tod + (frame.ampm ? ` ${frame.ampm}` : '') : (frame.label ? `${frame.label}  ` : '') + frame.digits;
    readout.dataset.state = String(frame.state);
    runBtn.textContent = e.running ? 'Pause' : 'Start';
    const end = e.running && !e.countUp ? new Date(Date.now() + Math.max(0, e.remaining())) : null;
    sub.textContent = e.countUp ? `Counting up · ${hms(Math.floor(e.elapsedMs() / 1000), false)} elapsed`
      : `Elapsed ${hms(Math.floor(e.elapsedMs() / 1000), false)} · Total ${hms(Math.round(e.total / 1000), false)}${end ? ` · Ends ${end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}`;
    for (const [m, b] of modeBtns) b.setAttribute('aria-pressed', String(settings.mode === m));
    presetBtns.forEach((b, i) => { b.textContent = hms(settings.presets[i], true); });
    if (document.activeElement !== setIn && !setIn.dataset.touched) { setIn.value = hms(settings.set, false); }
  };
  setIn.addEventListener('input', () => { setIn.dataset.touched = '1'; });
  setIn.addEventListener('blur', () => { delete setIn.dataset.touched; setIn.value = hms(hub.settings.set, false); });
  const off = hub.on(refresh);
  const tick = setInterval(refresh, 250);
  panel = { root, dispose: () => { off(); clearInterval(tick); root.remove(); panel = null; } };
  refresh();
  runBtn.focus();
}

export function closeTimerPanel() { if (panel) panel.dispose(); }
