// MIDI input: turns note and CC messages into press/release events and supports "learn".

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

// Parses a raw MIDI message. Returns null for anything that isn't a note or CC.
export function parseMidi(data) {
  if (!data || data.length < 2) return null;
  const status = data[0] & 0xf0;
  const ch = (data[0] & 0x0f) + 1;
  const num = data[1];
  const val = data[2] ?? 0;
  if (status === 0x90) return { type: 'note', ch, num, on: val > 0, value: val };
  if (status === 0x80) return { type: 'note', ch, num, on: false, value: 0 };
  if (status === 0xb0) return { type: 'cc', ch, num, on: val >= 64, value: val };
  return null;
}

export function midiMatches(mapping, msg) {
  return !!mapping && !!msg && mapping.type === msg.type && mapping.num === msg.num && (!mapping.ch || mapping.ch === msg.ch);
}

export function midiLabel(m) {
  if (!m) return '';
  if (m.type === 'note') return `${NOTE_NAMES[m.num % 12]}${Math.floor(m.num / 12) - 1} ch${m.ch}`;
  return `CC${m.num} ch${m.ch}`;
}

export class MidiInput {
  constructor() {
    this.access = null;
    this.handlers = new Set();
    this.learner = null;
    this.ccState = new Map(); // remembers CC on/off so a held CC fires once
    this.error = null;
    this.onDevices = () => {};
  }

  async init() {
    if (this.access) return true;
    if (!navigator.requestMIDIAccess) { this.error = 'MIDI is not available'; return false; }
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
    } catch (e) {
      this.error = String(e?.message || e);
      return false;
    }
    const attach = () => {
      for (const input of this.access.inputs.values()) input.onmidimessage = (ev) => this.receive(ev.data);
      this.onDevices(this.devices());
    };
    this.access.onstatechange = attach;
    attach();
    return true;
  }

  devices() {
    if (!this.access) return [];
    return [...this.access.inputs.values()].map((i) => ({ id: i.id, name: i.name || 'MIDI input', state: i.state }));
  }

  onMessage(fn) { this.handlers.add(fn); }

  // Calls `fn` with the next note or CC that is pressed, instead of normal handling.
  learn(fn) { this.learner = fn; }
  cancelLearn() { this.learner = null; }

  receive(data) {
    const msg = parseMidi(data);
    if (!msg) return;
    if (msg.type === 'cc') {
      const key = `${msg.ch}:${msg.num}`;
      const was = this.ccState.get(key) || false;
      this.ccState.set(key, msg.on);
      if (was === msg.on) return; // only edges count as press/release
    }
    if (this.learner && msg.on) {
      const fn = this.learner;
      this.learner = null;
      fn({ type: msg.type, ch: msg.ch, num: msg.num });
      return;
    }
    for (const fn of this.handlers) fn(msg);
  }
}
