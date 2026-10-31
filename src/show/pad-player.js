// Sound pad playback: instant-play buttons that run independently of the cue list.
import { allPads, fadeValueDb, SILENCE_DB } from './model.js';

export class PadPlayer {
  // audio: { getDuration(cue), ensureLoaded(cue), play(cue, opts) }; clock: { now() }
  // onVideo(event, info): a video pad's clip went on ('start') or off ('stop') the program feed.
  constructor({ audio, clock, getSoundPad, destination = null, onVideo = null }) {
    this.audio = audio;
    this.onVideo = onVideo;
    this.clock = clock;
    this.getSoundPad = getSoundPad;
    this.destination = destination;
    this.voices = new Map(); // voiceId -> { id, padId, voice, start, duration }
    this.seq = 0;
    this.pending = new Set(); // pads waiting for their file to load
    this.listeners = new Set();
  }

  on(fn) { this.listeners.add(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  pad(padId) {
    return allPads(this.getSoundPad()).find((p) => p.id === padId) || null;
  }

  voicesFor(padId) {
    return [...this.voices.values()].filter((v) => v.padId === padId);
  }

  isPlaying(padId) {
    return this.voicesFor(padId).length > 0 || this.pending.has(padId);
  }

  // A pad button went down (mouse, key or MIDI).
  press(padId) {
    const pad = this.pad(padId);
    if (!pad || !pad.file) return false;
    const active = this.voicesFor(padId);
    if (pad.mode === 'toggle') {
      if (active.length || this.pending.has(padId)) this.stopPad(padId);
      else this.start(pad);
    } else if (pad.mode === 'hold') {
      if (!active.length) this.start(pad);
    } else if (active.length || this.pending.has(padId)) {
      // Pressed again while playing (or still loading): stop, by default.
      if (pad.retrigger === 'stop' || !active.length) this.stopPad(padId);
      else if (pad.retrigger === 'overlap') this.start(pad);
      else { this.stopPad(padId, 0.01); this.start(pad); }
    } else {
      this.start(pad);
    }
    this.emit();
    return true;
  }

  // A pad button came up: only hold-mode pads care.
  release(padId) {
    const pad = this.pad(padId);
    if (pad?.mode === 'hold' && this.isPlaying(padId)) { this.stopPad(padId); this.emit(); }
  }

  start(pad) {
    const cue = { type: 'audio', file: pad.file, pan: 0, fx: pad.fx, output: pad.output || '' };
    const dur = this.audio.getDuration(cue);
    if (dur == null) {
      this.pending.add(pad.id);
      Promise.resolve(this.audio.ensureLoaded(cue)).then(() => {
        if (!this.pending.delete(pad.id)) return; // stopped while loading
        const fresh = this.pad(pad.id);
        if (fresh && this.audio.getDuration(cue) != null) this.start(fresh);
        this.emit();
      }, () => { this.pending.delete(pad.id); this.emit(); });
      return;
    }
    const video = !!this.audio.isVideo?.(cue);
    for (const v of [...this.voices.values()]) {
      const other = this.pad(v.padId);
      if (v.padId === pad.id) continue;
      // Same choke group, or another clip on the program feed: only one picture is live at a time.
      if ((pad.group > 0 && other?.group === pad.group) || (video && v.video)) this.stopVoice(v, other?.fadeOut);
    }
    const looping = pad.mode === 'loop' || pad.mode === 'hold';
    const start = Math.min(Math.max(0, pad.startTime || 0), dur);
    const end = pad.endTime > start ? Math.min(pad.endTime, dur) : dur;
    const segment = { start, end, length: Math.max(0.01, end - start) };
    const fadeIn = Math.max(0, pad.fadeIn || 0);
    const voice = this.audio.play(cue, {
      offset: 0,
      volumeDb: fadeIn > 0 ? SILENCE_DB : pad.volume,
      segment,
      loops: looping ? Infinity : 1,
      destination: this.destination,
    });
    if (!voice) return;
    if (fadeIn > 0) {
      const steps = Math.max(2, Math.ceil(fadeIn * 60));
      voice.rampVolume(Array.from({ length: steps + 1 }, (_, i) => fadeValueDb(SILENCE_DB, pad.volume, pad.fadeInCurve || 'scurve', i / steps)), fadeIn);
    }
    const id = ++this.seq;
    this.voices.set(id, { id, padId: pad.id, voice, video, start: this.clock.now(), duration: looping ? Infinity : segment.length, segLength: segment.length, paused: false });
    if (video) this.onVideo?.('start', { id, padId: pad.id, el: voice.el, fadeIn });
  }

  // ---------- the small transport on each pad: play, pause, stop, loop ----------

  isPaused(padId) {
    const vs = this.voicesFor(padId);
    return vs.length > 0 && vs.every((v) => v.paused);
  }

  // Resumes a paused pad, or starts it if it isn't playing. Never restarts or stops it.
  play(padId) {
    const pad = this.pad(padId);
    if (!pad || !pad.file) return false;
    const vs = this.voicesFor(padId);
    if (vs.some((v) => v.paused)) this.resume(padId);
    else if (!vs.length && !this.pending.has(padId)) this.start(pad);
    this.emit();
    return true;
  }

  pause(padId) {
    const now = this.clock.now();
    const pad = this.pad(padId);
    let any = false;
    for (const v of this.voicesFor(padId)) {
      if (v.paused) continue;
      v.paused = true;
      v.pausedAt = now;
      v.voice.pause(pad?.volume ?? 0);
      any = true;
    }
    if (any) this.emit();
    return any;
  }

  resume(padId) {
    const now = this.clock.now();
    for (const v of this.voicesFor(padId)) {
      if (!v.paused) continue;
      v.start += now - v.pausedAt;
      v.paused = false;
      v.voice.resume();
    }
    this.emit();
  }

  // Turns looping on or off for a pad that is playing, without restarting it.
  setLoop(padId, on) {
    const now = this.clock.now();
    for (const v of this.voicesFor(padId)) {
      const len = v.segLength;
      if (!(len > 0)) continue;
      const voice = v.voice;
      const pos = typeof voice.position === 'function' ? voice.position() : now - v.start;
      const within = pos % len;
      voice.loops = on ? Infinity : 1;
      voice.total = on ? Infinity : len;
      if (on) {
        v.duration = Infinity;
        if (typeof voice.seek === 'function') voice.seek(pos);
      } else {
        v.start = (v.paused ? v.pausedAt : now) - within;
        v.duration = len;
        if (typeof voice.seek === 'function') voice.seek(within);
      }
    }
    this.emit();
  }

  stopVoice(v, fade) {
    const f = Math.max(0, fade ?? 0.05);
    v.voice.stop(f);
    this.voices.delete(v.id);
    if (v.video) this.onVideo?.('stop', { id: v.id, padId: v.padId, fade: f });
  }

  stopPad(padId, fade = null) {
    this.pending.delete(padId);
    const pad = this.pad(padId);
    for (const v of this.voicesFor(padId)) this.stopVoice(v, fade ?? pad?.fadeOut ?? 0.05);
  }

  stopAll(fade = null) {
    const any = this.voices.size > 0 || this.pending.size > 0;
    this.pending.clear();
    for (const v of [...this.voices.values()]) this.stopVoice(v, fade ?? this.pad(v.padId)?.fadeOut ?? 0.05);
    if (any) this.emit();
  }

  setPadVolume(padId, db) {
    for (const v of this.voicesFor(padId)) v.voice.setVolumeNow(db);
  }

  setPadFx(padId, fx) {
    for (const v of this.voicesFor(padId)) v.voice.setFx?.(fx);
  }

  // Retires one-shots that reached their end. Returns true when something changed.
  tick() {
    const now = this.clock.now();
    let changed = false;
    for (const v of [...this.voices.values()]) {
      if (!v.paused && now >= v.start + v.duration) {
        this.stopVoice(v, 0);
        changed = true;
      }
    }
    if (changed) this.emit();
    return changed;
  }

  // Newest playing voice per pad, for the pad window and the transport.
  status() {
    const now = this.clock.now();
    const out = {};
    for (const v of this.voices.values()) {
      const elapsed = Math.max(0, (v.paused ? v.pausedAt : now) - v.start);
      const prev = out[v.padId];
      if (prev && prev.start > v.start) continue;
      out[v.padId] = {
        start: v.start,
        elapsed,
        duration: v.duration,
        remaining: v.duration === Infinity ? Infinity : Math.max(0, v.duration - elapsed),
        progress: v.duration === Infinity ? null : Math.min(1, elapsed / v.duration),
        count: this.voicesFor(v.padId).length,
        paused: !!v.paused,
      };
    }
    for (const id of this.pending) if (!out[id]) out[id] = { loading: true, elapsed: 0, duration: null, remaining: null, progress: 0, count: 0, start: now };
    return out;
  }
}
