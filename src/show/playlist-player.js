// Playlist playback: background music that runs one track into the next on its own output.
// Pure logic over an audio backend and a clock, so it can be tested with fakes.
import { SILENCE_DB, fadeValueDb } from './model.js';

const RESTART_WINDOW = 3; // "previous" within this many seconds of a track's start goes to the track before

export class PlaylistPlayer {
  // audio: { getDuration(cue), ensureLoaded(cue), play(cue, opts) -> voice }
  // getData(): the show's playlists object; random(): 0..1 (for shuffle)
  constructor({ audio, clock, getData, random = Math.random }) {
    this.audio = audio;
    this.clock = clock;
    this.getData = getData;
    this.random = random;
    this.voices = []; // { id, trackId, listId, voice, start, duration, paused, pausedAt, fading, advanced }
    this.cur = null; // the voice that counts as "now playing"
    this.cueTrackId = null; // what Play starts when nothing is playing
    this.pending = null; // { trackId, listId, fadeIn } while a file loads
    this.played = new Map(); // listId -> Set of trackIds played (shuffle)
    this.plannedNext = null; // { listId, trackId } chosen ahead so the window can show it
    this.queued = null; // trackId picked with "play next"
    this.seq = 0;
    this.listeners = new Set();
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  data() { return this.getData(); }
  list(listId) { const d = this.data(); return d.lists.find((l) => l.id === (listId ?? d.currentId)) || d.lists[0]; }
  findTrack(trackId) {
    for (const l of this.data().lists) {
      const t = l.tracks.find((x) => x.id === trackId);
      if (t) return { list: l, track: t };
    }
    return null;
  }
  playable(list) { return (list?.tracks || []).filter((t) => t.file && this.audio.fileError?.({ type: 'audio', file: t.file }) == null); }

  get playing() { return !!this.cur || !!this.pending; }
  get paused() { return !!this.cur && this.cur.paused; }

  // ---------- choosing the next track ----------

  nextAfter(listId, trackId, { commit = false } = {}) {
    const list = this.list(listId);
    const tracks = this.playable(list);
    if (!tracks.length) return null;
    if (this.queued && tracks.some((t) => t.id === this.queued)) {
      const q = this.queued;
      if (commit) this.queued = null;
      return q;
    }
    const d = this.data();
    if (d.shuffle) {
      if (this.plannedNext?.listId === list.id && this.plannedNext.trackId !== trackId && tracks.some((t) => t.id === this.plannedNext.trackId)) {
        const p = this.plannedNext.trackId;
        if (commit) this.plannedNext = null;
        return p;
      }
      let played = this.played.get(list.id) || new Set();
      let pool = tracks.filter((t) => t.id !== trackId && !played.has(t.id));
      if (!pool.length) {
        if (!d.loop) return null;
        played = new Set();
        this.played.set(list.id, played);
        pool = tracks.filter((t) => t.id !== trackId);
        if (!pool.length) pool = tracks;
      }
      const pick = pool[Math.min(pool.length - 1, Math.floor(this.random() * pool.length))].id;
      if (!commit) this.plannedNext = { listId: list.id, trackId: pick };
      return pick;
    }
    let i = tracks.findIndex((t) => t.id === trackId);
    if (i < 0) {
      // The track that was playing has been removed from the list: carry on from where it was.
      const at = this.cur?.trackId === trackId ? this.cur.index ?? -1 : -1;
      i = Math.min(at, tracks.length) - 1;
    }
    if (i + 1 < tracks.length) return tracks[i + 1].id;
    return d.loop ? tracks[0].id : null;
  }

  previousBefore(listId, trackId) {
    const tracks = this.playable(this.list(listId));
    if (!tracks.length) return null;
    const i = tracks.findIndex((t) => t.id === trackId);
    if (i > 0) return tracks[i - 1].id;
    return this.data().loop ? tracks[tracks.length - 1].id : tracks[0].id;
  }

  // ---------- starting and stopping ----------

  start(trackId, { fadeIn = 0 } = {}) {
    const found = this.findTrack(trackId);
    if (!found?.track.file) return false;
    const { list, track } = found;
    const cue = { type: 'audio', file: track.file, pan: 0, output: '' };
    const dur = this.audio.getDuration(cue);
    if (dur == null) {
      this.pending = { trackId, listId: list.id, fadeIn };
      Promise.resolve(this.audio.ensureLoaded(cue)).then(() => {
        if (this.pending?.trackId !== trackId) return; // stopped or moved on while loading
        this.pending = null;
        if (this.audio.getDuration(cue) != null) this.start(trackId, { fadeIn });
        this.emit();
      }, () => { if (this.pending?.trackId === trackId) this.pending = null; this.emit(); });
      this.emit();
      return true;
    }
    this.pending = null;
    const segment = { start: 0, end: dur, length: Math.max(0.01, dur) };
    const voice = this.audio.play(cue, { offset: 0, volumeDb: fadeIn > 0 ? SILENCE_DB : track.volume, segment, loops: 1 });
    if (!voice) return false;
    if (fadeIn > 0) voice.rampVolume(this.curveValues(SILENCE_DB, track.volume, fadeIn), fadeIn);
    const index = this.playable(list).findIndex((t) => t.id === trackId);
    const v = { id: ++this.seq, trackId, listId: list.id, index, voice, start: this.clock.now(), duration: segment.length, paused: false, fading: false, advanced: false };
    this.voices.push(v);
    this.cur = v;
    this.cueTrackId = trackId;
    if (!this.played.has(list.id)) this.played.set(list.id, new Set());
    this.played.get(list.id).add(trackId);
    this.emit();
    return true;
  }

  curveValues(from, to, secs) {
    const curve = this.data().curve || 'scurve';
    const steps = Math.max(2, Math.min(600, Math.ceil(secs * 60)));
    return Array.from({ length: steps + 1 }, (_, i) => fadeValueDb(from, to, curve, i / steps));
  }

  fadeOutVoice(v, secs) {
    if (v.fading) return;
    v.fading = true;
    const t = this.findTrack(v.trackId)?.track;
    const from = t ? t.volume : 0;
    if (secs <= 0.02) { v.voice.stop(0.02); v.duration = Math.min(v.duration, this.clock.now() - v.start); return; }
    v.voice.rampVolume(this.curveValues(from, SILENCE_DB, secs), secs);
    v.duration = Math.min(v.duration, this.clock.now() - v.start + secs);
  }

  // Play this track now, fading out whatever is playing (crossfade when a crossfade is set).
  playTrack(trackId) {
    const xf = Math.max(0, this.data().crossfade || 0);
    if (this.cur && this.cur.paused) this.stop(0.05);
    const old = this.cur;
    if (old) {
      old.advanced = true;
      this.fadeOutVoice(old, xf > 0 ? xf : 0.08);
    }
    for (const v of this.voices) if (v !== old && !v.fading) this.fadeOutVoice(v, 0.08);
    this.pending = null;
    this.plannedNext = null;
    return this.start(trackId, { fadeIn: old && xf > 0 ? xf : 0 });
  }

  play(trackId = null) {
    if (trackId) return this.playTrack(trackId);
    if (this.cur?.paused) { this.resume(); return true; }
    if (this.cur || this.pending) return true;
    const list = this.list();
    const tracks = this.playable(list);
    if (!tracks.length) return false;
    const want = tracks.some((t) => t.id === this.cueTrackId) ? this.cueTrackId : (this.data().shuffle ? this.nextAfter(list.id, null, { commit: true }) : tracks[0].id);
    return this.start(want);
  }

  toggle() {
    if (this.cur && !this.cur.paused) this.pause();
    else this.play();
  }

  pause() {
    if (!this.cur || this.cur.paused) return;
    const now = this.clock.now();
    for (const v of this.voices) {
      if (v.paused) continue;
      v.paused = true;
      v.pausedAt = now;
      v.voice.pause(this.findTrack(v.trackId)?.track.volume ?? 0);
    }
    this.emit();
  }

  resume() {
    const now = this.clock.now();
    for (const v of this.voices) {
      if (!v.paused) continue;
      v.start += now - v.pausedAt;
      v.paused = false;
      v.voice.resume();
    }
    this.emit();
  }

  stop(fade = null) {
    const secs = Math.max(0, fade ?? this.data().stopFade ?? 0);
    const any = this.voices.length > 0 || !!this.pending;
    if (this.cur) this.cueTrackId = this.cur.trackId;
    for (const v of this.voices) v.voice.stop(v.paused ? 0.02 : Math.max(0.02, secs));
    this.voices = [];
    this.cur = null;
    this.pending = null;
    if (any) this.emit();
  }

  next() {
    const from = this.cur?.trackId ?? this.cueTrackId;
    const listId = this.cur?.listId ?? this.findTrack(from)?.list.id;
    const n = this.nextAfter(listId, from, { commit: true });
    if (!n) return false;
    if (this.cur && !this.cur.paused) return this.playTrack(n);
    if (this.cur) this.stop(0.05);
    this.cueTrackId = n;
    this.emit();
    return true;
  }

  previous() {
    const cur = this.cur;
    if (cur && !cur.paused && this.clock.now() - cur.start > RESTART_WINDOW) { this.seek(0); return true; }
    const from = cur?.trackId ?? this.cueTrackId;
    const p = this.previousBefore(cur?.listId ?? this.findTrack(from)?.list.id, from);
    if (!p) return false;
    if (cur && !cur.paused) return this.playTrack(p);
    if (cur) this.stop(0.05);
    this.cueTrackId = p;
    this.emit();
    return true;
  }

  // The track Play will start (shown as "next" when stopped); also changes on a click in the list.
  cue(trackId) {
    if (!this.findTrack(trackId)) return;
    if (this.cur) this.queued = trackId; else this.cueTrackId = trackId;
    this.plannedNext = null;
    this.emit();
  }

  seek(t) {
    const v = this.cur;
    if (!v) return;
    const to = Math.max(0, Math.min(t, v.duration - 0.05));
    for (const o of this.voices) if (o !== v) { o.voice.stop(0.05); }
    this.voices = [v];
    v.voice.seek?.(to);
    const now = v.paused ? v.pausedAt : this.clock.now();
    v.start = now - to;
    v.advanced = false;
    if (v.fading) { v.fading = false; v.voice.setVolumeNow(this.findTrack(v.trackId)?.track.volume ?? 0); v.duration = this.findDuration(v); }
    this.emit();
  }

  findDuration(v) {
    const t = this.findTrack(v.trackId)?.track;
    const d = t ? this.audio.getDuration({ type: 'audio', file: t.file }) : null;
    return d ?? v.duration;
  }

  setTrackVolume(trackId, db) {
    for (const v of this.voices) if (v.trackId === trackId && !v.fading) v.voice.setVolumeNow(db);
  }

  // Advances the playlist: starts the next track as this one ends (or overlaps it for a crossfade).
  tick() {
    const now = this.clock.now();
    let changed = false;
    const cur = this.cur;
    if (cur && !cur.paused && !cur.advanced) {
      const remaining = cur.start + cur.duration - now;
      const xf = Math.min(Math.max(0, this.data().crossfade || 0), cur.duration / 2);
      if (remaining <= Math.max(xf, 0.025)) {
        cur.advanced = true;
        const n = this.nextAfter(cur.listId, cur.trackId, { commit: true });
        if (n) {
          if (xf > 0.05) this.fadeOutVoice(cur, Math.max(0.05, remaining));
          this.start(n, { fadeIn: xf > 0.05 ? Math.max(0.05, remaining) : 0 });
          changed = true;
        }
      }
    }
    for (const v of [...this.voices]) {
      if (!v.paused && now >= v.start + v.duration) {
        v.voice.stop(0.01);
        this.voices = this.voices.filter((x) => x !== v);
        if (this.cur === v) {
          this.cur = null;
          const first = this.playable(this.list(v.listId))[0];
          this.cueTrackId = first?.id ?? null; // played to the end of a list that doesn't loop
        }
        changed = true;
      }
    }
    if (changed) this.emit();
    return changed;
  }

  status() {
    const now = this.clock.now();
    const v = this.cur;
    const base = { playing: this.playing, paused: this.paused, loading: !!this.pending, queued: this.queued };
    if (!v) {
      const trackId = this.pending?.trackId ?? this.cueTrackId;
      return { ...base, trackId, listId: this.findTrack(trackId)?.list.id ?? null, elapsed: 0, duration: null, remaining: null, progress: 0, nextId: null };
    }
    const elapsed = Math.max(0, (v.paused ? v.pausedAt : now) - v.start);
    const full = this.findDuration(v);
    return {
      ...base,
      trackId: v.trackId,
      listId: v.listId,
      elapsed,
      duration: full,
      remaining: Math.max(0, full - elapsed),
      progress: full > 0 ? Math.min(1, elapsed / full) : 0,
      nextId: v.advanced ? null : this.nextAfter(v.listId, v.trackId),
    };
  }
}
