// Video pad clips on the program feed. Firing a video pad puts its clip full-frame over the
// studio's program (both canvases); when the clip ends or is stopped the program is back on the
// scene that was live before. The pad's fade in and fade out also fade the picture, so a pad with
// no fades is a straight cut both ways.
export class ProgramTakes {
  constructor(now = () => performance.now() / 1000) {
    this.now = now;
    this.takes = new Map(); // voice id -> { id, padId, el, t0, fadeIn, stopAt, fadeOut }
    this.listeners = new Set();
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  handle(event, info) {
    if (event === 'start') {
      this.takes.set(info.id, { id: info.id, padId: info.padId, el: info.el, t0: this.now(), fadeIn: Math.max(0, info.fadeIn || 0), stopAt: null, fadeOut: 0 });
    } else if (event === 'stop') {
      const t = this.takes.get(info.id);
      if (!t) return;
      if (!(info.fade > 0.02)) this.takes.delete(info.id);
      else { t.stopAt = this.now(); t.fadeOut = info.fade; }
    }
    this.emit();
  }

  alpha(t, now) {
    let a = t.fadeIn > 0 ? Math.min(1, (now - t.t0) / t.fadeIn) : 1;
    if (t.stopAt != null) a = Math.min(a, Math.max(0, 1 - (now - t.stopAt) / t.fadeOut));
    return a;
  }

  // What the studio should draw over program, oldest first: [{ el, alpha }].
  frames() {
    const now = this.now();
    const out = [];
    for (const t of this.takes.values()) {
      const a = this.alpha(t, now);
      if (t.stopAt != null && a <= 0) { this.takes.delete(t.id); continue; }
      if (a > 0) out.push({ el: t.el, alpha: a });
    }
    return out;
  }

  get active() { return this.takes.size > 0; }

  clear() { this.takes.clear(); this.emit(); }
}
