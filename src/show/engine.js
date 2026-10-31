// Playback engine: turns GO presses into running cues.
//
// Timing model (per run of a cue):
//   t0 ─ pre-wait ─▶ actionStart ─ action (duration) ─▶ actionEnd
//                      └─ post-wait ─▶ postWaitAt  (auto-continue fires here)
// Auto-follow fires at actionEnd. A run stays alive until its action has
// finished and any pending auto-continue has fired.
//
// The engine is pure logic. Media playback is delegated to a backend, and time
// comes from a clock ({ now(): seconds }) so it can be driven by AudioContext
// time in the app and by a fake clock in tests.

import { findCue, fadeValueDb, curveProgress, SILENCE_DB, walkCues, isMedia } from './model.js';

const INSTANT = new Set(['start', 'stop', 'pause', 'goto', 'memo', 'broadcast']);
const MAX_SYNC_DEPTH = 64;

// Parameters a fade can move. Volume is interpolated in dB, opacity linearly.
const PARAMS = {
  volume: {
    value: (f, t) => fadeValueDb(f.from, f.to, f.curve, t),
    settle: (v) => Math.max(v, SILENCE_DB),
    setNow: (h, v) => h.setVolumeNow(v),
    ramp: (h, values, dur) => h.rampVolume(values, dur),
    applies: (type) => type === 'audio' || type === 'video',
  },
  opacity: {
    value: (f, t) => f.from + (f.to - f.from) * curveProgress(f.curve, t),
    settle: (v) => Math.min(1, Math.max(0, v)),
    setNow: (h, v) => h.setOpacityNow?.(v),
    ramp: (h, values, dur) => h.rampOpacity?.(values, dur),
    applies: (type) => type === 'video' || type === 'image',
  },
};

export class Engine {
  constructor({ backend, clock, getShow }) {
    this.backend = backend;
    this.clock = clock;
    this.getShow = getShow;
    this.runs = new Map(); // cueId -> run
    this.playheads = new Map(); // listId -> cueId
    this.listeners = new Set();
    this.depth = 0;
    this.deferred = [];
    this.runSeq = 0;
    this.wrapAtEnd = false;
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(kind, data) { for (const fn of this.listeners) fn(kind, data); }

  get idle() { return this.runs.size === 0 && this.deferred.length === 0; }

  // ---------- playhead ----------

  getPlayhead(listId) {
    const id = this.playheads.get(listId) ?? null;
    if (id && !findCue(this.getShow(), id)) return null;
    return id;
  }

  setPlayhead(listId, cueId) {
    if (this.playheads.get(listId) === cueId) return;
    this.playheads.set(listId, cueId);
    this.emit('playhead');
  }

  // Give each list a playhead (its first cue) if it has none.
  initPlayheads() {
    for (const list of this.getShow().cueLists) {
      const cur = this.playheads.get(list.id);
      const stale = cur && !list.cues.some((c) => c.id === cur);
      if (!this.playheads.has(list.id) || stale) this.playheads.set(list.id, list.cues[0]?.id ?? null);
    }
    this.emit('playhead');
  }

  // The cue the playhead moves to after firing `cueId`: past its whole continue chain.
  nextAfter(list, cueId) {
    const idx = list.cues.findIndex((c) => c.id === cueId);
    if (idx < 0) return null;
    let end = idx;
    while (end < list.cues.length - 1 && list.cues[end].continueMode !== 'none') end++;
    return list.cues[end + 1]?.id ?? (this.wrapAtEnd ? list.cues[0]?.id ?? null : null);
  }

  // GO: fire the cue at the playhead and move the playhead past its continue chain.
  go(listId) {
    const show = this.getShow();
    const list = show.cueLists.find((l) => l.id === listId);
    if (!list) return null;
    const cueId = this.getPlayhead(listId);
    if (!list.cues.some((c) => c.id === cueId)) return null;
    this.playheads.set(listId, this.nextAfter(list, cueId));
    this.startCue(cueId);
    this.emit('playhead');
    this.emit('go', cueId);
    return cueId;
  }

  // ---------- starting ----------

  startCue(cueId, { at = null, parentRunId = null } = {}) {
    const loc = findCue(this.getShow(), cueId);
    if (!loc) return null;
    if (this.depth > MAX_SYNC_DEPTH) {
      this.deferred.push({ cueId, at, parentRunId });
      this.emit('runs');
      return null;
    }
    const now = this.clock.now();
    const t0 = at ?? now;
    const existing = this.runs.get(cueId);
    if (existing) this.stopRun(existing, 0, { silent: true });

    const cue = loc.cue;
    const run = {
      id: ++this.runSeq,
      cueId,
      type: cue.type,
      phase: 'prewait',
      t0,
      actionStart: t0 + (cue.preWait || 0),
      actionEnd: null,
      postWaitAt: null,
      continued: false,
      followed: false,
      actionDone: false,
      paused: false,
      pausedAt: 0,
      parentRunId,
      handle: null,
      levels: { volume: cue.volume ?? 0, opacity: cue.opacity ?? 1 },
      fades: { volume: null, opacity: null },
      fadeTargets: [],
      error: null,
    };
    run.postWaitAt = run.actionStart + (cue.postWait || 0);
    this.runs.set(cueId, run);
    this.depth++;
    try {
      this.processRun(run, now);
    } finally {
      this.depth--;
    }
    this.emit('runs');
    return run;
  }

  // ---------- main loop ----------

  tick() {
    const now = this.clock.now();
    if (this.deferred.length) {
      const pending = this.deferred.splice(0);
      for (const d of pending) this.startCue(d.cueId, { at: d.at, parentRunId: d.parentRunId });
    }
    let changed = false;
    for (const run of [...this.runs.values()]) {
      if (this.runs.get(run.cueId) !== run) continue;
      if (this.processRun(run, now)) changed = true;
    }
    // Groups finish when nothing inside them is alive; repeat for nesting.
    let again = true;
    while (again) {
      again = false;
      for (const run of [...this.runs.values()]) {
        if (run.type !== 'group' || run.phase !== 'action' || run.paused || run.actionDone) continue;
        if (!this.hasLiveChildren(run)) {
          run.actionEnd = Math.min(now, run.actionEnd ?? now);
          this.completeAction(run, now);
          this.maybeRetire(run);
          again = true;
          changed = true;
        }
      }
    }
    if (changed) this.emit('runs');
  }

  hasLiveChildren(groupRun) {
    for (const r of this.runs.values()) if (r.parentRunId === groupRun.id) return true;
    return false;
  }

  // Advances one run through whatever transitions are due. Returns true if anything changed.
  processRun(run, now) {
    if (run.paused || run.phase === 'loading') return false;
    let changed = false;
    if (run.phase === 'prewait' && now >= run.actionStart) {
      this.beginAction(run, now);
      changed = true;
      if (this.runs.get(run.cueId) !== run) return true;
    }
    if (run.phase !== 'action') return changed;
    const cue = this.cueOf(run);
    if (!cue) { this.stopRun(run, 0, { silent: true }); return true; }

    if (!run.continued && cue.continueMode === 'auto-continue' && now >= run.postWaitAt) {
      run.continued = true;
      this.triggerNext(run, run.postWaitAt);
      changed = true;
    }
    if (!run.actionDone && run.type !== 'group' && run.actionEnd != null && now >= run.actionEnd) {
      this.completeAction(run, now);
      changed = true;
    }
    if (run.fadeOutLen > 0 && !run.fadeOutStarted && !run.actionDone && now >= run.actionEnd - run.fadeOutLen) this.startFadeOut(run, now);
    if (isMedia(run.type)) for (const p of Object.keys(PARAMS)) if (run.fades[p]) this.currentValue(run, p, now);
    if (this.maybeRetire(run)) changed = true;
    return changed;
  }

  cueOf(run) {
    return findCue(this.getShow(), run.cueId)?.cue ?? null;
  }

  beginAction(run, now) {
    const cue = this.cueOf(run);
    run.phase = 'action';
    if (!cue.armed) {
      run.actionEnd = run.actionStart;
      return;
    }
    if (isMedia(cue.type)) return this.beginMedia(run, cue, now);
    switch (cue.type) {
      case 'wait': run.actionEnd = run.actionStart + Math.max(0, cue.duration || 0); return;
      case 'fade': return this.beginFade(run, cue, now);
      case 'group': return this.beginGroup(run, cue, now);
      default:
        if (INSTANT.has(cue.type)) {
          run.actionEnd = run.actionStart;
          this.doInstant(cue);
        }
    }
  }

  beginMedia(run, cue, now) {
    const fileDur = this.backend.getDuration(cue);
    if (fileDur == null) {
      run.phase = 'loading';
      Promise.resolve(this.backend.ensureLoaded(cue)).then(() => {
        if (this.runs.get(run.cueId) !== run) return;
        const t = this.clock.now();
        const shift = Math.max(0, t - run.actionStart);
        run.actionStart += shift;
        run.postWaitAt += shift;
        run.phase = 'action';
        this.beginMedia(run, this.cueOf(run) || cue, t);
        if (run.paused) run.handle?.pause(run.levels.volume);
        else this.processRun(run, t);
        this.emit('runs');
      }, (err) => {
        if (this.runs.get(run.cueId) !== run) return;
        run.error = String(err?.message || err);
        run.phase = 'action';
        run.actionEnd = this.clock.now();
        this.emit('error', { cueId: run.cueId, message: run.error });
        this.processRun(run, this.clock.now());
        this.emit('runs');
      });
      return;
    }
    let total;
    let seg = null;
    let loops = 1;
    if (cue.type === 'image') {
      total = cue.duration > 0 ? cue.duration : Infinity;
    } else {
      seg = mediaSegment(cue, fileDur);
      loops = cue.loops === 0 ? Infinity : Math.max(1, Math.round(cue.loops || 1));
      total = seg.length * loops;
    }
    run.actionEnd = run.actionStart + total;
    run.levels = { volume: cue.volume ?? 0, opacity: cue.opacity ?? 1 };
    run.fadeInTotal = total;
    // The cue's own fade-out runs over the last cue.fadeOut seconds (not for endless loops).
    run.fadeOutLen = cue.type === 'audio' && Number.isFinite(total) ? Math.min(Math.max(0, cue.fadeOut || 0), total) : 0;
    run.fadeOutCurve = cue.fadeOutCurve || 'scurve';
    run.fadeOutStarted = false;
    const offset = Math.max(0, now - run.actionStart);
    this.setupFadeIn(run, cue, offset);
    if (offset < total) {
      const startDb = run.fades.volume ? this.currentValue(run, 'volume', now) : run.levels.volume;
      run.handle = this.backend.play(cue, {
        offset, volumeDb: startDb, opacity: run.levels.opacity, segment: seg, loops, total, runId: run.id,
      });
      if (run.fades.volume) this.applyFade(run, 'volume', offset);
    }
  }

  // An audio cue's own fade-in: from silence up to its volume over cue.fadeIn seconds.
  // It is an ordinary volume fade owned by the cue itself, so pause, seek and fade cues all work with it.
  setupFadeIn(run, cue, elapsed) {
    const len = cue.type === 'audio' ? Math.min(Math.max(0, cue.fadeIn || 0), run.fadeInTotal ?? Infinity) : 0;
    if (!(len > 0) || elapsed >= len) {
      if (run.fades.volume?.fadeIn) run.fades.volume = null;
      return false;
    }
    run.fades.volume = {
      ownerRunId: run.id, fadeIn: true, from: SILENCE_DB, to: run.levels.volume,
      start: run.actionStart, duration: len, curve: cue.fadeInCurve || 'scurve',
    };
    return true;
  }

  // Fade the cue to silence so it reaches it exactly at its end. A fade cue that is moving
  // the level wins; the fade-out takes over from the cue's own fade-in.
  startFadeOut(run, now) {
    const cur = run.fades.volume;
    if (cur && !cur.fadeIn) return;
    run.fadeOutStarted = true;
    const from = this.currentValue(run, 'volume', now);
    run.levelBeforeFadeOut = run.levels.volume;
    const start = run.actionEnd - run.fadeOutLen;
    run.fades.volume = {
      ownerRunId: run.id, fadeOut: true, from, to: SILENCE_DB,
      start, duration: run.fadeOutLen, curve: run.fadeOutCurve,
    };
    this.applyFade(run, 'volume', Math.max(0, now - start));
  }

  // Undo a started fade-out (the cue was moved back before it).
  cancelFadeOut(run) {
    if (!run.fadeOutStarted) return;
    run.fadeOutStarted = false;
    if (run.fades.volume?.fadeOut) run.fades.volume = null;
    if (run.levelBeforeFadeOut != null) run.levels.volume = run.levelBeforeFadeOut;
  }

  beginFade(run, cue, now) {
    const dur = Math.max(0, cue.duration || 0);
    run.actionEnd = run.actionStart + dur;
    const elapsed = Math.max(0, now - run.actionStart);
    run.fadeTargets = [];
    const goals = [];
    if (cue.fadeVolume !== false) goals.push(['volume', cue.volume ?? SILENCE_DB]);
    if (cue.fadeOpacity) goals.push(['opacity', cue.opacity ?? 0]);
    for (const target of this.mediaRunsFor(cue.target)) {
      let used = false;
      for (const [param, to] of goals) {
        if (!PARAMS[param].applies(target.type)) continue;
        const from = this.currentValue(target, param, now);
        target.fades[param] = { ownerRunId: run.id, from, to, start: run.actionStart, duration: dur, curve: cue.curve };
        this.applyFade(target, param, elapsed);
        used = true;
      }
      if (used) run.fadeTargets.push(target.cueId);
    }
  }

  beginGroup(run, cue, now) {
    run.actionEnd = null;
    const kids = cue.children || [];
    if (kids.length === 0) { run.actionEnd = run.actionStart; this.completeAction(run, now); return; }
    if (cue.mode === 'sequence') {
      this.startCue(kids[0].id, { at: run.actionStart, parentRunId: run.id });
    } else {
      for (const k of kids) this.startCue(k.id, { at: run.actionStart, parentRunId: run.id });
    }
  }

  doInstant(cue) {
    if (cue.type === 'broadcast') {
      // Handled by the studio (scenes, streams, recording). Errors there never stop the show.
      try { this.onBroadcast?.(cue); } catch (e) { console.error('broadcast cue failed', e); }
      return;
    }
    const show = this.getShow();
    if (!cue.target || !findCue(show, cue.target)) return;
    switch (cue.type) {
      case 'start': this.startCue(cue.target); break;
      case 'stop': this.stopCue(cue.target, cue.fadeTime || 0); break;
      case 'pause': this.togglePauseCue(cue.target); break;
      case 'goto': {
        const loc = findCue(show, cue.target);
        const list = loc.list;
        const top = list.cues.find((c) => c.id === cue.target || isAncestorOf(c, cue.target));
        this.setPlayhead(list.id, top?.id ?? cue.target);
        break;
      }
      default: break;
    }
  }

  completeAction(run, now) {
    if (run.actionDone) return;
    run.actionDone = true;
    const cue = this.cueOf(run);
    if (isMedia(run.type) && run.handle) {
      run.handle.stop(0, { natural: true });
      run.handle = null;
    }
    if (run.type === 'fade' && cue) {
      this.releaseFades(run, now, true);
      if (cue.stopTargetWhenDone && cue.target) this.stopCue(cue.target, 0);
    }
    if (cue && !run.followed && cue.continueMode === 'auto-follow') {
      run.followed = true;
      this.triggerNext(run, run.actionEnd ?? now);
    }
  }

  // Ends the fades a fade run owns: at their goal when finished, or frozen where they are.
  releaseFades(fadeRun, now, finished) {
    for (const tid of fadeRun.fadeTargets) {
      const t = this.runs.get(tid);
      if (!t) continue;
      for (const p of Object.keys(PARAMS)) {
        const f = t.fades[p];
        if (!f || f.ownerRunId !== fadeRun.id) continue;
        t.levels[p] = finished ? f.to : this.currentValue(t, p, now);
        t.fades[p] = null;
        if (t.handle) PARAMS[p].setNow(t.handle, PARAMS[p].settle(t.levels[p]));
      }
    }
  }

  // A run is retired once its action is done and any auto-continue has fired.
  maybeRetire(run) {
    if (!run.actionDone || this.runs.get(run.cueId) !== run) return false;
    const cue = this.cueOf(run);
    if (cue && cue.continueMode === 'auto-continue' && !run.continued) return false;
    this.runs.delete(run.cueId);
    return true;
  }

  triggerNext(run, at) {
    const loc = findCue(this.getShow(), run.cueId);
    if (!loc) return;
    // Children of a parallel group don't chain; the group started them all.
    const parent = run.parentRunId != null ? this.runById(run.parentRunId) : null;
    if (parent) {
      const pcue = this.cueOf(parent);
      if (pcue && pcue.mode !== 'sequence') return;
    }
    const next = loc.siblings[loc.index + 1];
    if (!next) return;
    this.startCue(next.id, { at, parentRunId: run.parentRunId });
  }

  runById(id) {
    for (const r of this.runs.values()) if (r.id === id) return r;
    return null;
  }

  // ---------- levels / fades ----------

  mediaRunsFor(targetId) {
    const out = [];
    if (!targetId) return out;
    const loc = findCue(this.getShow(), targetId);
    if (!loc) return out;
    const push = (id) => {
      const r = this.runs.get(id);
      if (r && isMedia(r.type) && !r.actionDone) out.push(r);
    };
    if (loc.cue.type === 'group') {
      walkCues(loc.cue.children, (c) => { if (isMedia(c.type)) push(c.id); });
    } else {
      push(targetId);
    }
    return out;
  }

  currentValue(run, param, now) {
    const f = run.fades[param];
    if (!f) return run.levels[param];
    if (f.paused) return f.pausedValue;
    const t = f.duration > 0 ? (now - f.start) / f.duration : 1;
    if (t >= 1) {
      run.levels[param] = f.to;
      run.fades[param] = null;
      return f.to;
    }
    return PARAMS[param].value(f, Math.max(0, t));
  }

  currentDb(run, now) { return this.currentValue(run, 'volume', now); }

  // Sends the remaining part of a fade to the media backend.
  applyFade(run, param, elapsed) {
    const f = run.fades[param];
    if (!run.handle || !f) return;
    const P = PARAMS[param];
    const remaining = f.duration - elapsed;
    if (remaining <= 0.005) {
      P.setNow(run.handle, P.settle(f.to));
      return;
    }
    const steps = Math.max(2, Math.min(512, Math.ceil(remaining * 60)));
    const values = [];
    for (let i = 0; i <= steps; i++) {
      const t = (elapsed + (remaining * i) / steps) / f.duration;
      values.push(P.settle(P.value(f, t)));
    }
    P.ramp(run.handle, values, remaining);
  }

  setLiveLevel(cueId, param, value) {
    const r = this.runs.get(cueId);
    if (!r || !isMedia(r.type) || !PARAMS[param].applies(r.type)) return;
    const f = r.fades[param];
    if (f?.fadeOut && !f.paused) {
      // During the cue's own fade-out the new level scales the rest of the fade.
      r.levelBeforeFadeOut = value;
      const now = this.clock.now();
      const t = f.duration > 0 ? Math.min(1, Math.max(0, (now - f.start) / f.duration)) : 1;
      f.from = value;
      f.start = now - t * f.duration;
      this.applyFade(r, param, now - f.start);
      return;
    }
    if (f?.fadeIn && !f.paused) {
      // Changing the volume during a fade-in changes where the fade ends up.
      r.levels[param] = value;
      f.from = this.currentValue(r, param, this.clock.now());
      const now = this.clock.now();
      const left = f.start + f.duration - now;
      f.start = now;
      f.duration = Math.max(0.01, left);
      f.to = value;
      this.applyFade(r, param, 0);
      return;
    }
    if (f) {
      // A level set by hand wins over a fade cue that is moving it.
      r.fades[param] = null;
    }
    r.levels[param] = value;
    if (r.handle) PARAMS[param].setNow(r.handle, PARAMS[param].settle(value));
  }

  setLiveVolume(cueId, db) { this.setLiveLevel(cueId, 'volume', db); }

  // Jump a running media or wait cue to `t` seconds into its action (transport scrubbing).
  seek(cueId, t) {
    const run = this.runs.get(cueId);
    if (!run || run.phase !== 'action' || run.actionDone || run.actionEnd == null) return false;
    if (!isMedia(run.type) && run.type !== 'wait') return false;
    const dur = run.actionEnd - run.actionStart;
    const target = Math.max(0, Number.isFinite(dur) ? Math.min(t, Math.max(0, dur - 0.01)) : t);
    const now = run.paused ? run.pausedAt : this.clock.now();
    const delta = (now - target) - run.actionStart;
    run.t0 += delta;
    run.actionStart += delta;
    run.actionEnd += delta;
    if (!run.continued) run.postWaitAt += delta;
    run.handle?.seek?.(target);
    // Seeking into (or back before the end of) the fade-in replays it from that point.
    const cue = this.cueOf(run);
    // Moving into or out of the fade-out restarts it from the right point on the next tick.
    if (run.type === 'audio') this.cancelFadeOut(run);
    const owned = !run.fades.volume || run.fades.volume.fadeIn;
    if (run.type === 'audio' && cue && owned) {
      if (this.setupFadeIn(run, cue, target)) {
        if (run.paused) {
          const f = run.fades.volume;
          f.paused = true;
          f.pausedAt = now;
          f.pausedValue = this.currentValue(run, 'volume', run.actionStart + target);
          run.handle?.setVolumeNow?.(f.pausedValue);
        } else {
          this.applyFade(run, 'volume', target);
        }
      } else if (run.handle) {
        run.handle.setVolumeNow(run.levels.volume);
      }
    }
    this.emit('runs');
    return true;
  }

  // ---------- stop / pause ----------

  stopCue(cueId, fadeTime = 0) {
    const run = this.runs.get(cueId);
    if (run) this.stopRun(run, fadeTime);
    // Stopping a group that isn't itself running still stops anything inside it.
    const loc = findCue(this.getShow(), cueId);
    if (loc?.cue.type === 'group') {
      walkCues(loc.cue.children, (c) => {
        const r = this.runs.get(c.id);
        if (r) this.stopRun(r, fadeTime, { silent: true });
      });
    }
    this.emit('runs');
  }

  stopRun(run, fadeTime = 0, { silent = false } = {}) {
    if (this.runs.get(run.cueId) !== run) return;
    this.runs.delete(run.cueId);
    const now = this.clock.now();
    if (run.handle) { run.handle.stop(fadeTime); run.handle = null; }
    if (run.type === 'fade') this.releaseFades(run, now, false);
    for (const r of [...this.runs.values()]) {
      if (r.parentRunId === run.id) this.stopRun(r, fadeTime, { silent: true });
    }
    if (!silent) this.emit('runs');
  }

  stopAll(fadeTime = 0) {
    this.deferred = [];
    for (const r of [...this.runs.values()]) this.stopRun(r, fadeTime, { silent: true });
    this.emit('runs');
  }

  togglePauseCue(cueId) {
    const run = this.runs.get(cueId);
    if (!run) return;
    if (run.paused) this.resumeRun(run); else this.pauseRun(run);
    this.emit('runs');
  }

  freezeFade(run, param, now) {
    const f = run.fades[param];
    if (!f || f.paused) return;
    const v = this.currentValue(run, param, now);
    if (!run.fades[param]) return; // finished
    f.paused = true; f.pausedValue = v; f.pausedAt = now;
    if (run.handle) PARAMS[param].setNow(run.handle, PARAMS[param].settle(v));
  }

  thawFade(run, param, now) {
    const f = run.fades[param];
    if (!f?.paused) return;
    f.start += now - f.pausedAt;
    f.paused = false;
    this.applyFade(run, param, now - f.start);
  }

  pauseRun(run) {
    if (run.paused) return;
    const now = this.clock.now();
    run.paused = true;
    run.pausedAt = now;
    if (isMedia(run.type)) {
      for (const p of Object.keys(PARAMS)) this.freezeFade(run, p, now);
      run.handle?.pause(this.currentValue(run, 'volume', now));
    }
    if (run.type === 'fade') {
      for (const tid of run.fadeTargets) {
        const t = this.runs.get(tid);
        if (!t) continue;
        for (const p of Object.keys(PARAMS)) if (t.fades[p]?.ownerRunId === run.id) this.freezeFade(t, p, now);
      }
    }
    for (const r of this.runs.values()) if (r.parentRunId === run.id) this.pauseRun(r);
  }

  resumeRun(run) {
    if (!run.paused) return;
    const now = this.clock.now();
    const delta = now - run.pausedAt;
    run.paused = false;
    run.t0 += delta;
    run.actionStart += delta;
    run.postWaitAt += delta;
    if (run.actionEnd != null) run.actionEnd += delta;
    if (isMedia(run.type)) {
      run.handle?.resume();
      for (const p of Object.keys(PARAMS)) this.thawFade(run, p, now);
    }
    if (run.type === 'fade') {
      for (const tid of run.fadeTargets) {
        const t = this.runs.get(tid);
        if (!t || t.paused) continue;
        for (const p of Object.keys(PARAMS)) if (t.fades[p]?.ownerRunId === run.id) this.thawFade(t, p, now);
      }
    }
    for (const r of this.runs.values()) if (r.parentRunId === run.id) this.resumeRun(r);
  }

  pauseAll() {
    for (const r of this.runs.values()) if (r.parentRunId == null) this.pauseRun(r);
    this.emit('runs');
  }

  resumeAll() {
    for (const r of this.runs.values()) if (r.parentRunId == null) this.resumeRun(r);
    this.emit('runs');
  }

  get anyPaused() {
    for (const r of this.runs.values()) if (r.paused) return true;
    return false;
  }

  // ---------- status for the UI ----------

  status(cueId) {
    const run = this.runs.get(cueId);
    if (!run) return null;
    const now = run.paused ? run.pausedAt : this.clock.now();
    const out = {
      phase: run.phase,
      paused: run.paused,
      error: run.error,
      preWaitElapsed: 0,
      elapsed: 0,
      duration: null,
      remaining: null,
      progress: null,
      postWaitPending: false,
      levelDb: PARAMS.volume.applies(run.type) ? this.currentValue(run, 'volume', now) : null,
      opacity: PARAMS.opacity.applies(run.type) ? this.currentValue(run, 'opacity', now) : null,
    };
    if (run.phase === 'prewait' || run.phase === 'loading') {
      out.preWaitElapsed = Math.max(0, now - run.t0);
      return out;
    }
    out.elapsed = Math.max(0, now - run.actionStart);
    if (run.actionEnd != null) {
      out.duration = run.actionEnd - run.actionStart;
      out.remaining = Math.max(0, run.actionEnd - now);
      out.progress = out.duration === Infinity ? null : out.duration > 0 ? Math.min(1, out.elapsed / out.duration) : 1;
    }
    if (run.actionDone) out.postWaitPending = true;
    return out;
  }

  activeRuns() {
    return [...this.runs.values()].sort((a, b) => a.t0 - b.t0 || a.id - b.id);
  }
}

export function mediaSegment(cue, fileDur) {
  const start = Math.min(Math.max(0, cue.startTime || 0), fileDur);
  const end = cue.endTime > 0 ? Math.min(cue.endTime, fileDur) : fileDur;
  return { start, end: Math.max(start, end), length: Math.max(0, end - start) };
}
export const audioSegment = mediaSegment;

function isAncestorOf(cue, id) {
  if (cue.type !== 'group') return false;
  let hit = false;
  walkCues(cue.children, (c) => { if (c.id === id) { hit = true; return false; } return true; });
  return hit;
}
