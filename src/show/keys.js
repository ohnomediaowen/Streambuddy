// Trigger-key helpers shared by the show window and the sound pad window.

export const RESERVED_CODES = new Set(['Space', 'Escape', 'Enter', 'NumpadEnter', 'Tab', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home']);
const PUNCT_CODES = new Set(['Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote', 'Backslash', 'PageUp', 'PageDown', 'End', 'Insert']);

// "A", "Shift+3", "Alt+F5", "Num7"... or null for keys that can't be trigger keys.
// Accepts a KeyboardEvent or a plain object with code/altKey/shiftKey/metaKey/ctrlKey.
export function comboFromEvent(e) {
  if (e.metaKey || e.ctrlKey || RESERVED_CODES.has(e.code)) return null;
  let key;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (/^Numpad/.test(e.code)) key = `Num${e.code.slice(6)}`;
  else if (/^F\d{1,2}$/.test(e.code)) key = e.code;
  else if (PUNCT_CODES.has(e.code)) key = e.code;
  else return null;
  return `${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${key}`;
}

export function keyEventData(e, down) {
  return { down, code: e.code, key: e.key, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, repeat: e.repeat };
}

// ---------- show-control shortcuts (remappable) ----------

export const KEY_ACTIONS = [
  ['go', 'GO (first press puts the next cue on standby)'],
  ['stopAll', 'Stop all (fade; press twice to stop instantly)'],
  ['hardStop', 'Stop everything instantly'],
  ['pauseToggle', 'Pause / resume all'],
  ['up', 'Playhead up'],
  ['down', 'Playhead down'],
  ['top', 'Playhead to top'],
  ['levelUp', 'Selected cue level up 1 dB (saved)'],
  ['levelDown', 'Selected cue level down 1 dB (saved)'],
];

export const DEFAULT_KEYMAP = {
  go: ['Space'], stopAll: ['Escape'], hardStop: [], pauseToggle: [], up: ['ArrowUp'], down: ['ArrowDown'], top: ['Home'],
  levelUp: ['Alt+ArrowUp'], levelDown: ['Alt+ArrowDown'],
};

const NAMED = new Set(['Space', 'Enter', 'NumpadEnter', 'Escape', 'Tab', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Insert']);
const PUNCT = new Set(['Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote', 'Backslash']);

// Name of any key that can be a shortcut, e.g. "Space", "PageDown", "Shift+G", "Num5". Null with ⌘/Ctrl.
export function keyName(e) {
  if (!e || e.metaKey || e.ctrlKey) return null;
  const code = e.code || '';
  let base;
  if (NAMED.has(code)) base = code;
  else if (/^Key[A-Z]$/.test(code)) base = code.slice(3);
  else if (/^Digit\d$/.test(code)) base = code.slice(5);
  else if (/^Numpad/.test(code)) base = `Num${code.slice(6)}`;
  else if (/^F\d{1,2}$/.test(code)) base = code;
  else if (PUNCT.has(code)) base = code;
  else if (!code && e.key === ' ') base = 'Space';
  else return null;
  return `${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${base}`;
}

const PRETTY = { Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', PageUp: 'Page Up', PageDown: 'Page Down', NumpadEnter: 'Keypad Enter', Backspace: '⌫' };
export function prettyKey(name) {
  if (!name) return '';
  return name.split('+').map((p) => PRETTY[p] || (p.startsWith('Num') && p.length > 3 ? `Keypad ${p.slice(3)}` : p)).join('+');
}

export function normalizeKeymap(km) {
  const out = {};
  for (const [k] of KEY_ACTIONS) out[k] = Array.isArray(km?.[k]) ? km[k].filter((x) => typeof x === 'string') : [...DEFAULT_KEYMAP[k]];
  return out;
}
