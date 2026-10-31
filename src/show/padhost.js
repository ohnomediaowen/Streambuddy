// Show-window side of the sound pad: owns the pad data (it lives in the show file),
// plays pads on their own audio engine, and talks to the pad window.
import * as M from './model.js';
import { PadPlayer } from './pad-player.js';
import { midiMatches } from './midi.js';

export function createPadHost({ api, padAudio, getShow, mutate, isLocked, keyOwner, onPress, onTransport = () => {}, onChange, outputInfo = () => ({ channels: 2, start: 0 }), onVideo = null }) {
  const sp = () => getShow().soundPad;
  const player = new PadPlayer({ audio: padAudio, clock: padAudio.clock, getSoundPad: sp, onVideo });
  let open = false;
  let learning = null;
  let lastStatusKey = '';
  let midi = null;

  const findPadLoc = (padId) => {
    for (const bank of sp().banks) {
      const i = bank.pads.findIndex((p) => p.id === padId);
      if (i >= 0) return { bank, index: i, pad: bank.pads[i] };
    }
    return null;
  };

  const tell = (msg) => { if (open) api.padSend(msg); };
  const flash = (text) => tell({ type: 'flash', text });

  function errors() {
    const out = {};
    for (const p of M.allPads(sp())) {
      if (!p.file) continue;
      const err = padAudio.fileError({ type: 'audio', file: p.file });
      if (err) out[p.id] = err;
    }
    return out;
  }

  function sendState() {
    tell({ type: 'state', soundPad: sp(), locked: isLocked(), errors: errors(), outputs: outputInfo() });
  }

  function sendStatus(force = false) {
    if (!open) return;
    const status = player.status();
    const key = Object.keys(status).join(',');
    if (!force && !key && !lastStatusKey) return;
    lastStatusKey = key;
    api.padSend({ type: 'status', status });
  }

  function edit(label, fn, opts = {}) {
    if (isLocked()) { flash('Show mode is on. Turn it off in the show window to edit pads.'); return false; }
    const ok = mutate(label, fn, { render: 'none', ...opts });
    if (ok && !opts.quiet) sendState();
    if (ok) onChange();
    return ok;
  }

  function loadAll() {
    for (const p of M.allPads(sp())) if (p.file) padAudio.ensureLoaded({ type: 'audio', file: p.file }).catch(() => {});
  }

  function applyVolume() {
    padAudio.setMasterDb(sp().volume ?? 0);
  }

  function handle(msg) {
    switch (msg.type) {
      case 'ready':
        open = true;
        sendState();
        sendStatus(true);
        if (midi) tell({ type: 'midi', text: midiText() });
        break;
      case 'press': onPress(msg.padId, true, 'mouse'); break;
      case 'transport': onTransport(msg.padId, msg.op); break;
      case 'release': onPress(msg.padId, false, 'mouse'); break;
      case 'stopAll': player.stopAll(); break;
      case 'fadeOut': {
        const secs = Math.max(0, msg.seconds ?? sp().fadeTime ?? 3);
        if (msg.padId) player.stopPad(msg.padId, secs); else player.stopAll(secs);
        player.emit();
        break;
      }
      case 'peaksRange': {
        // Peaks for the part of a pad's file the pad window is showing (its zoomable waveform).
        const pad = findPadLoc(msg.padId)?.pad;
        if (!pad?.file || pad.file !== msg.file) return;
        const cue = { type: 'audio', file: pad.file };
        let tries = 0;
        const reply = () => {
          const pk = padAudio.peaksRange(cue, msg.t0, msg.t1, msg.buckets);
          if (!pk) { if (++tries < 120) setTimeout(reply, 250); return; } // streamed files and video clips: peaks follow shortly
          tell({ type: 'peaksRange', padId: pad.id, file: pad.file, kind: msg.kind, ...pk });
        };
        padAudio.ensureLoaded(cue).then(reply).catch(() => {});
        break;
      }
      case 'fadeTime':
        edit('Change pad fade time', () => { sp().fadeTime = Math.max(0, msg.seconds); }, { quiet: true });
        break;
      case 'edit': {
        const loc = findPadLoc(msg.padId);
        if (!loc) return;
        const patch = { ...msg.patch };
        if ('key' in patch && patch.key) {
          const owner = keyOwner(patch.key, msg.padId);
          if (owner?.kind === 'cue') { flash(`${patch.key} is already the trigger key of cue ${owner.label}`); sendState(); return; }
          if (owner?.kind === 'pad') { const other = findPadLoc(owner.id); if (other) other.pad.key = ''; }
        }
        if (msg.live || msg.fxOnly) {
          const what = 'fx' in patch ? 'fx' : 'volume';
          edit(what === 'fx' ? 'Change pad EQ and dynamics' : 'Change pad volume', () => Object.assign(loc.pad, patch), { coalesce: msg.live ? `pad:${msg.padId}:${what}` : null, quiet: true });
          if ('volume' in patch) player.setPadVolume(msg.padId, patch.volume);
          if ('fx' in patch) player.setPadFx(msg.padId, patch.fx);
          return;
        }
        edit('Edit pad', () => Object.assign(loc.pad, patch));
        if ('volume' in patch) player.setPadVolume(msg.padId, patch.volume);
        break;
      }
      case 'assign':
        edit(msg.assignments.length > 1 ? 'Fill pads' : 'Set pad file', () => {
          for (const a of msg.assignments) {
            const loc = findPadLoc(a.padId);
            if (loc) { loc.pad.file = a.path; loc.pad.fileRelative = ''; }
          }
        });
        for (const a of msg.assignments) padAudio.ensureLoaded({ type: 'audio', file: a.path }).catch(() => {}).finally(sendState);
        break;
      case 'swap': {
        const a = findPadLoc(msg.a);
        const b = findPadLoc(msg.b);
        if (!a || !b) return;
        edit('Move pad', () => { a.bank.pads[a.index] = b.pad; b.bank.pads[b.index] = a.pad; });
        break;
      }
      case 'clear': {
        const loc = findPadLoc(msg.padId);
        if (!loc) return;
        player.stopPad(msg.padId, 0.05);
        edit('Clear pad', () => { loc.bank.pads[loc.index] = M.createPad({ id: loc.pad.id }); });
        break;
      }
      case 'grid':
        edit('Change pad grid', () => M.resizePadGrid(sp(), Math.max(1, Math.min(8, msg.rows)), Math.max(1, Math.min(8, msg.cols))));
        break;
      case 'bank:add':
        if (sp().banks.length >= 26) { flash('A sound pad can have up to 26 banks'); return; }
        edit('Add pad bank', () => sp().banks.push(M.createPadBank(String.fromCharCode(65 + sp().banks.length), sp().rows * sp().cols)));
        break;
      case 'bank:rename': {
        const b = sp().banks.find((x) => x.id === msg.bankId);
        if (b) edit('Rename pad bank', () => { b.name = msg.name.slice(0, 24); });
        break;
      }
      case 'bank:remove': {
        const b = sp().banks.find((x) => x.id === msg.bankId);
        if (!b || sp().banks.length < 2) return;
        for (const p of b.pads) player.stopPad(p.id, 0.05);
        edit('Delete pad bank', () => { sp().banks = sp().banks.filter((x) => x !== b); });
        break;
      }
      case 'volume':
        padAudio.setMasterDb(msg.db);
        if (msg.final) edit('Change pad volume', () => { sp().volume = msg.db; }, { coalesce: 'pad:master' });
        else if (!isLocked()) { sp().volume = msg.db; }
        break;
      case 'learn':
        if (!midi || !midi.access) { flash('No MIDI available. Connect a controller and check Settings › Sound pad & MIDI.'); return; }
        learning = msg.padId;
        tell({ type: 'learning', padId: learning });
        midi.learn((m) => {
          const padId = learning;
          learning = null;
          tell({ type: 'learning', padId: null });
          edit('Learn pad MIDI', () => {
            for (const p of M.allPads(sp())) if (p.midi && p.midi.type === m.type && p.midi.num === m.num && p.midi.ch === m.ch) p.midi = null;
            const loc = findPadLoc(padId);
            if (loc) loc.pad.midi = m;
          });
        });
        break;
      case 'cancelLearn':
        learning = null;
        midi?.cancelLearn();
        tell({ type: 'learning', padId: null });
        break;
      default: break;
    }
  }

  function midiText() {
    if (!midi) return '';
    if (!midi.access) return midi.error ? `MIDI: ${midi.error}` : 'MIDI off';
    const d = midi.devices().filter((x) => x.state !== 'disconnected');
    return d.length ? `MIDI: ${d.map((x) => x.name).join(', ')}` : 'MIDI: no controller connected';
  }

  // Keep one-shots retiring and the pad window's progress bars moving, only while pads play.
  let timer = null;
  const ensureTimer = () => {
    if (timer) return;
    timer = setInterval(() => {
      player.tick();
      sendStatus();
      if (player.voices.size === 0 && player.pending.size === 0) { sendStatus(true); clearInterval(timer); timer = null; }
    }, 50);
  };
  player.on(ensureTimer);

  return {
    player,
    handle,
    sendState,
    loadAll,
    applyVolume,
    setOpen(v) { open = v; if (!v) { lastStatusKey = ''; learning = null; midi?.cancelLearn(); } },
    get open() { return open; },
    setMidi(m) { midi = m; tell({ type: 'midi', text: midiText() }); },
    midiChanged() { tell({ type: 'midi', text: midiText() }); },
    findPad: (padId) => findPadLoc(padId)?.pad || null,
    padByKey: (combo) => M.allPads(sp()).find((p) => p.key && p.key === combo && p.file) || null,
    padByMidi: (msg) => M.allPads(sp()).find((p) => p.file && midiMatches(p.midi, msg)) || null,
    press(padId) { return player.press(padId); },
    // play / pause / stop / loop from the small transport on a pad. Works in show mode.
    transport(padId, op) {
      const loc = findPadLoc(padId);
      if (!loc?.pad.file) return;
      if (op === 'play') player.play(padId);
      else if (op === 'pause') player.pause(padId);
      else if (op === 'stop') { player.stopPad(padId); player.emit(); }
      else if (op === 'loop') {
        const on = loc.pad.mode !== 'loop';
        const ok = mutate(on ? 'Loop pad' : 'Stop looping pad', () => { loc.pad.mode = on ? 'loop' : 'oneshot'; }, { render: 'none', allowInShowMode: true });
        if (ok) { player.setLoop(padId, on); sendState(); onChange(); }
      }
    },
    release(padId) { player.release(padId); },
    stopAll(fade) { player.stopAll(fade); },
    stopPad(padId) { player.stopPad(padId); },
    status: () => player.status(),
  };
}
